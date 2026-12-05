/**
 * Honeypot and tax check by simulation: a buy, a transfer and a sell, run in one `eth_call` against the live chain
 * with a state override (TokenProbe code + HYPE balance at a throwaway address). Nothing is sent on-chain.
 *
 *   const r = await simulateTrade(client, token, { whype })   // Montra launches directly, anything else via KyberSwap
 *   r.canSell, r.buyTaxPct, r.transferTaxPct, r.sellTaxPct, r.findings
 *
 * Taxes are measured against the venue's own quote, so pool fees are not counted as tax; what is left is what the
 * token itself takes (or blocks).
 */
import { encodeFunctionData, decodeFunctionResult, parseAbi, getAddress, type Address, type Hex, type PublicClient } from 'viem'
import { TOKEN_PROBE_CODE } from './tokenProbeCode'
import { findBestRoute, type Route } from './uniswap'
import { kyberRoute, kyberBuild } from './kyber'
import type { Finding } from './scanner'

export const PROBE_ADDRESS = '0x00000000000000000000000000000000001e7e00' as const
const PROBE_BALANCE = 10n ** 18n // 1 HYPE of simulated balance

const probeAbi = parseAbi([
  'struct Call { address target; bytes data; uint256 value; address approveToken; uint256 approveAmount; }',
  'struct Result { bool buyOk; uint256 bought; bool transferOk; uint256 transferSent; uint256 transferReceived; bool sellOk; uint256 sold; uint256 sellOutNative; uint256 sellOutToken; bytes buyError; bytes sellError; }',
  'function probe(address token, address whype, uint256 wrapNative, Call buy, Call sell, address sellOutToken, uint16 transferBps) returns (Result)',
])
const balanceOfAbi = parseAbi(['function balanceOf(address) view returns (uint256)'])
const ZERO = '0x0000000000000000000000000000000000000000' as const

export interface ProbeCall { target: Address; data: Hex; value: bigint; approveToken: Address; approveAmount: bigint }
type ProbeResult = { buyOk: boolean; bought: bigint; transferOk: boolean; transferSent: bigint; transferReceived: bigint; sellOk: boolean; sold: bigint; sellOutNative: bigint; sellOutToken: bigint; buyError: Hex; sellError: Hex }

export interface TradeSimulation {
  venue: string | null
  buyOk: boolean
  canSell: boolean
  buyTaxPct: number | null
  transferTaxPct: number | null
  sellTaxPct: number | null
  error?: string
  findings: Finding[]
}

export async function runTokenProbe(client: PublicClient, token: Address, whype: Address, wrapNative: bigint, buy: ProbeCall, sell: ProbeCall, sellOutToken: Address) {
  const data = encodeFunctionData({ abi: probeAbi, functionName: 'probe', args: [token, whype, wrapNative, buy, sell, sellOutToken, 1000] })
  const r = await client.call({
    to: PROBE_ADDRESS, data, gas: 30_000_000n,
    stateOverride: [{ address: PROBE_ADDRESS, code: TOKEN_PROBE_CODE, balance: PROBE_BALANCE }],
  })
  return decodeFunctionResult({ abi: probeAbi, functionName: 'probe', data: r.data! }) as unknown as ProbeResult
}

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600)
const pct = (got: bigint, expected: bigint) => (expected === 0n ? null : Math.max(0, Math.round((1 - Number(got) / Number(expected)) * 10_000) / 100))

/** an execution for the probe (recipient = probe), with how much HYPE to send or wrap */
async function exec(route: Route, tokenIn: Address, whype: Address): Promise<{ call: ProbeCall; wrap: bigint }> {
  if (route.venue === 'kyberswap') {
    const { amountOut: _, ...ex } = await kyberBuild(route, { adapter: PROBE_ADDRESS, slippageBps: 5000, deadline: deadline() })
    const wrap = getAddress(tokenIn) === getAddress(whype) ? route.amountIn : 0n
    return { call: { target: ex.target, data: ex.callData, value: 0n, approveToken: tokenIn, approveAmount: route.amountIn }, wrap }
  }
  const ex = route.build(0n, PROBE_ADDRESS, deadline())
  if (ex.usePermit2) throw new Error('Permit2 routes are not simulated')
  return ex.nativeIn
    ? { call: { target: ex.target, data: ex.callData, value: route.amountIn, approveToken: ZERO, approveAmount: 0n }, wrap: 0n }
    : { call: { target: ex.target, data: ex.callData, value: 0n, approveToken: tokenIn, approveAmount: route.amountIn }, wrap: 0n }
}

async function pickRoute(client: PublicClient, tokenIn: Address, tokenOut: Address, amountIn: bigint, whype: Address, v3Quoter?: Address): Promise<Route | null> {
  const direct = await findBestRoute({ client, tokenIn, tokenOut, amountIn, whype, v3Quoter }).catch(() => [] as Route[])
  const montra = direct.find((r) => r.venue === 'montra')
  if (montra) return montra
  return kyberRoute({ tokenIn, tokenOut, amountIn, adapter: PROBE_ADDRESS }).catch(() => null)
}

/** Simulate buy -> transfer -> sell of `token` with `amountIn` HYPE (default 0.01) */
export async function simulateTrade(client: PublicClient, token: Address, o: { whype: Address; amountIn?: bigint; v3Quoter?: Address }): Promise<TradeSimulation> {
  const whype = getAddress(o.whype)
  const amountIn = o.amountIn ?? 10n ** 16n
  const empty = (error: string): TradeSimulation => ({ venue: null, buyOk: false, canSell: false, buyTaxPct: null, transferTaxPct: null, sellTaxPct: null, error, findings: [] })
  try {
    const buyRoute = await pickRoute(client, whype, token, amountIn, whype, o.v3Quoter)
    if (!buyRoute || buyRoute.amountOut === 0n) return empty('no route to buy this token')
    const buy = await exec(buyRoute, whype, whype)
    // phase 1: how much does the buy really deliver? (the sell is a harmless balanceOf call)
    const noop: ProbeCall = { target: token, data: encodeFunctionData({ abi: balanceOfAbi, functionName: 'balanceOf', args: [PROBE_ADDRESS] }), value: 0n, approveToken: ZERO, approveAmount: 0n }
    const p1 = await runTokenProbe(client, token, whype, buy.wrap, buy.call, noop, ZERO)
    const venue = buyRoute.venue
    if (!p1.buyOk) {
      return { ...empty('the buy reverted'), venue, findings: [{ level: 'caution', code: 'BUY_FAILS', message: 'A small buy fails in simulation' }] }
    }
    // phase 2: buy, send 10% to a fresh address, sell half back
    const sellAmount = p1.bought / 2n
    const sellRoute = buyRoute.venue === 'montra'
      ? (await findBestRoute({ client, tokenIn: token, tokenOut: whype, amountIn: sellAmount, whype, v3Quoter: o.v3Quoter }).catch(() => [] as Route[])).find((r) => r.venue === 'montra') ?? null
      : await kyberRoute({ tokenIn: token, tokenOut: whype, amountIn: sellAmount, adapter: PROBE_ADDRESS }).catch(() => null)
    const buyTaxPct = pct(p1.bought, buyRoute.amountOut)
    if (!sellRoute || sellRoute.amountOut === 0n) {
      return { venue, buyOk: true, canSell: false, buyTaxPct, transferTaxPct: null, sellTaxPct: null, error: 'no route to sell', findings: classify(true, false, buyTaxPct, null, null, 'no sell route') }
    }
    const sell = await exec(sellRoute, token, whype)
    const p2 = await runTokenProbe(client, token, whype, buy.wrap, buy.call, sell.call, venue === 'kyberswap' ? whype : ZERO)
    const out = p2.sellOutNative + p2.sellOutToken
    const canSell = p2.sellOk && out > 0n
    const transferTaxPct = p2.transferOk ? pct(p2.transferReceived, p2.transferSent) : null
    const sellTaxPct = canSell ? pct(out, sellRoute.amountOut) : null
    return {
      venue, buyOk: true, canSell, buyTaxPct, transferTaxPct, sellTaxPct,
      error: canSell ? undefined : 'the sell reverted or paid nothing',
      findings: classify(true, canSell, buyTaxPct, transferTaxPct, sellTaxPct, p2.transferOk ? undefined : 'transfer to a fresh address failed'),
    }
  } catch (e) {
    return empty((e as Error).message.slice(0, 200))
  }
}

function classify(buyOk: boolean, canSell: boolean, buyTax: number | null, transferTax: number | null, sellTax: number | null, note?: string): Finding[] {
  const f: Finding[] = []
  if (buyOk && !canSell) f.push({ level: 'danger', code: 'HONEYPOT', message: `Bought in simulation but could not sell${note ? ` (${note})` : ''}` })
  if (note === 'transfer to a fresh address failed') f.push({ level: 'danger', code: 'TRANSFER_BLOCKED', message: 'Tokens cannot be sent to a new address' })
  const worst = Math.max(buyTax ?? 0, transferTax ?? 0, sellTax ?? 0)
  const msg = `Measured tax: buy ${buyTax ?? '-'}%, transfer ${transferTax ?? '-'}%, sell ${sellTax ?? '-'}%`
  if (worst > 10) f.push({ level: 'danger', code: 'HIGH_TAX', message: msg })
  else if (worst > 2) f.push({ level: 'caution', code: 'TAX', message: msg })
  else if (canSell) f.push({ level: 'safe', code: 'SELLABLE', message: `Buy and sell work in simulation (${msg.toLowerCase()})` })
  return f
}
