import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { decodeAbiParameters, decodeFunctionData, encodeFunctionResult, getAddress, type Address, type Hex } from 'viem'
import {
  MONTRA_ROUTE_QUOTER_CODE, MONTRA_ROUTE_QUOTER_ADDRESS, RAMSES, MONTRA, MONTRA_QUOTE_TOKENS, RAMSES_AMOUNT_IN_OFFSET,
  LAUNCH_ROUTER_AMOUNT_IN_OFFSET, montraRouteQuoterAbi, ramsesRouterAbi, launchRouterAbi, montraTwoHopExecution,
  routesFromQuote, montraViaQuoteRoutes, findBestRoute, encodeVaultOrder, VAULT_ORDER_ABI, WHYPE_MAINNET,
  type MontraViaQuote,
} from '../src'

// compiled sotto-contracts (forge build) when SOTTO_CONTRACTS_DIR points at a checkout; skipped otherwise
const artifact = resolve(process.env.SOTTO_CONTRACTS_DIR ?? '/nonexistent', 'out/MontraRouteQuoter.sol/MontraRouteQuoter.json')
const W = WHYPE_MAINNET
const KNTQ = getAddress(MONTRA_QUOTE_TOKENS.KNTQ)
const MONTRA_T = getAddress(MONTRA_QUOTE_TOKENS.MONTRA)
const KAI = getAddress('0x47d8d66f84f1ca6466a201822aa59471f568e499') // KNTQ-quoted, launch is currency0
const IMG = getAddress('0x50406a751c7daf490b38e4ca118243c2e3b6fafc') // MONTRA-quoted, launch is currency1
const ADAPTER = getAddress('0x0000000000000000000000000000000000007ac0')
const DL = 1_900_000_000n
const key = (c0: Address, c1: Address) => ({ currency0: c0, currency1: c1, fee: 0x800000, tickSpacing: 200, hooks: getAddress(MONTRA.hook) })
const kaiQuote: MontraViaQuote = { key: key(KAI, KNTQ), quote: KNTQ, tickSpacing: 50, mid: 280n * 10n ** 18n, out: 2_100_000_000n * 10n ** 18n, directTickSpacing: 0, directOut: 0n }
const imgQuote: MontraViaQuote = { key: key(MONTRA_T, IMG), quote: MONTRA_T, tickSpacing: 100, mid: 2180n * 10n ** 18n, out: 253_000n * 10n ** 18n, directTickSpacing: 0, directOut: 0n }

/** writes `v` at `offset` like SwapLeg2 does */
function patch(data: Hex, offset: bigint, v: bigint): Hex {
  const o = 2 + Number(offset) * 2
  return (data.slice(0, o) + v.toString(16).padStart(64, '0') + data.slice(o + 64)) as Hex
}

test('embedded MontraRouteQuoter bytecode matches the compiled contract', { skip: !existsSync(artifact) && 'contracts not built' }, () => {
  const a = JSON.parse(readFileSync(artifact, 'utf8'))
  const strip = (h: string) => h.slice(0, h.length - (parseInt(h.slice(-4), 16) * 2 + 4))
  assert.equal(strip(MONTRA_ROUTE_QUOTER_CODE), strip(a.deployedBytecode.object), 'regenerate src/montraRouteQuoterCode.ts (forge inspect MontraRouteQuoter deployedBytecode)')
})

test('two-hop buy (KNTQ-quoted, launch = currency0): Ramses leg then Montra leg with the patched amount', () => {
  const minOut = 2_000_000_000n * 10n ** 18n
  const ex = montraTwoHopExecution(kaiQuote, { token: KAI, buy: true, amountIn: 997n * 10n ** 15n, whype: W }, minOut, ADAPTER, DL)
  assert.equal(ex.target, getAddress(RAMSES.router))
  assert.equal(ex.target2, getAddress(MONTRA.launchRouter))
  assert.equal(ex.mid, KNTQ)
  assert.deepEqual([ex.nativeIn, ex.nativeOut, ex.usePermit2], [false, false, false])
  const l1 = decodeFunctionData({ abi: ramsesRouterAbi, data: ex.callData }).args[0]
  assert.deepEqual([l1.tokenIn, l1.tokenOut, l1.tickSpacing, l1.recipient, l1.deadline, l1.amountIn], [W, KNTQ, 50, ADAPTER, DL, 997n * 10n ** 15n])
  assert.equal(l1.amountOutMinimum, (kaiQuote.mid * minOut) / kaiQuote.out) // same fraction as the final bound
  assert.equal(ex.amountOffset2, LAUNCH_ROUTER_AMOUNT_IN_OFFSET)
  const got = 279n * 10n ** 18n + 12345n
  const l2 = decodeFunctionData({ abi: launchRouterAbi, data: patch(ex.callData2!, ex.amountOffset2!, got) }).args[0] as any
  assert.equal(l2.amountIn, got) // the offset hits amountIn and nothing else
  assert.equal(l2.zeroForOne, false) // KNTQ (currency1) -> KAI (currency0)
  assert.equal(l2.minAmountOut, minOut)
  assert.equal(l2.recipient, ADAPTER)
  assert.deepEqual(l2.key, kaiQuote.key)
})

test('two-hop sell (MONTRA-quoted, launch = currency1): Montra leg then Ramses leg with the patched amount', () => {
  const amountIn = 250_000n * 10n ** 18n
  const minOut = 85n * 10n ** 16n
  const q = { ...imgQuote, mid: 1961n * 10n ** 18n, out: 88n * 10n ** 16n }
  const ex = montraTwoHopExecution(q, { token: IMG, buy: false, amountIn, whype: W }, minOut, ADAPTER, DL)
  assert.equal(ex.target, getAddress(MONTRA.launchRouter))
  assert.equal(ex.target2, getAddress(RAMSES.router))
  assert.equal(ex.mid, MONTRA_T)
  const l1 = decodeFunctionData({ abi: launchRouterAbi, data: ex.callData }).args[0] as any
  assert.equal(l1.zeroForOne, false) // IMG (currency1) -> MONTRA (currency0)
  assert.equal(l1.amountIn, amountIn)
  assert.equal(l1.minAmountOut, (q.mid * minOut) / q.out)
  assert.equal(ex.amountOffset2, RAMSES_AMOUNT_IN_OFFSET)
  const got = 1960n * 10n ** 18n + 7n
  const l2 = decodeFunctionData({ abi: ramsesRouterAbi, data: patch(ex.callData2!, ex.amountOffset2!, got) }).args[0]
  assert.deepEqual([l2.tokenIn, l2.tokenOut, l2.tickSpacing, l2.amountIn, l2.amountOutMinimum, l2.recipient], [MONTRA_T, W, 100, got, minOut, ADAPTER])
})

test('buy direction for a launch that is currency1 / sell for currency0', () => {
  const buyImg = montraTwoHopExecution(imgQuote, { token: IMG, buy: true, amountIn: 1n, whype: W }, 1n, ADAPTER, DL)
  assert.equal((decodeFunctionData({ abi: launchRouterAbi, data: buyImg.callData2! }).args[0] as any).zeroForOne, true) // MONTRA(c0) -> IMG
  const sellKai = montraTwoHopExecution(kaiQuote, { token: KAI, buy: false, amountIn: 1n, whype: W }, 1n, ADAPTER, DL)
  assert.equal((decodeFunctionData({ abi: launchRouterAbi, data: sellKai.callData }).args[0] as any).zeroForOne, true) // KAI(c0) -> KNTQ
})

test('routesFromQuote: two-hop + direct Ramses, none for HYPE-quoted or empty quotes', () => {
  const both = routesFromQuote({ ...kaiQuote, directOut: 5n, directTickSpacing: 50 }, { tokenIn: W, tokenOut: KAI, amountIn: 10n, whype: W })
  assert.deepEqual(both.map((r) => r.venue), ['montra-2hop', 'ramses-v3'])
  assert.match(both[0].description, /via KNTQ/)
  const direct = both[1].build(4n, ADAPTER, DL)
  assert.equal(direct.mid, undefined) // single leg
  assert.equal(decodeFunctionData({ abi: ramsesRouterAbi, data: direct.callData }).args[0].amountOutMinimum, 4n)
  assert.deepEqual(routesFromQuote({ ...kaiQuote, out: 0n }, { tokenIn: W, tokenOut: KAI, amountIn: 10n, whype: W }), [])
  const hype = { ...kaiQuote, quote: '0x0000000000000000000000000000000000000000' as Address }
  assert.deepEqual(routesFromQuote(hype, { tokenIn: W, tokenOut: KAI, amountIn: 10n, whype: W }), [])
  assert.match(routesFromQuote(imgQuote, { tokenIn: IMG, tokenOut: W, amountIn: 10n, whype: W })[0].description, /sell via MONTRA/)
})

/** fake client: answers the quoter eth_call (and checks it carries the state override) */
function fakeClient(q: MontraViaQuote, calls: any[] = []) {
  return {
    chain: { id: 99901 },
    async call(req: any) {
      calls.push(req)
      assert.equal(req.to, MONTRA_ROUTE_QUOTER_ADDRESS)
      assert.equal(req.stateOverride[0].code, MONTRA_ROUTE_QUOTER_CODE)
      const data = encodeFunctionResult({
        abi: montraRouteQuoterAbi, functionName: 'quote',
        result: [{ key: q.key, quote: q.quote, tickSpacing: q.tickSpacing, mid: q.mid, out: q.out }, q.directTickSpacing, q.directOut] as any,
      })
      return { data }
    },
    async getCode() { return '0x' }, // not a HYPE-quoted Montra clone: findBestRoute's direct Montra block skips (no HTTP)
    async readContract() { throw new Error('no v2 pair') },
    async simulateContract() { throw new Error('no') },
  } as any
}

test('montraViaQuoteRoutes: one eth_call with the injected quoter, WHYPE pairs only', async () => {
  const calls: any[] = []
  const rs = await montraViaQuoteRoutes({ client: fakeClient(kaiQuote, calls), tokenIn: W, tokenOut: KAI, amountIn: 10n ** 18n, whype: W })
  assert.equal(calls.length, 1)
  const args = decodeFunctionData({ abi: montraRouteQuoterAbi, data: calls[0].data }).args
  assert.deepEqual([args[1], args[2], args[3]], [KAI, true, 10n ** 18n])
  assert.equal(args[0].whype, W)
  assert.equal(rs[0].amountOut, kaiQuote.out)
  assert.deepEqual(await montraViaQuoteRoutes({ client: fakeClient(kaiQuote, calls), tokenIn: KNTQ, tokenOut: KAI, amountIn: 1n, whype: W }), [])
  assert.equal(calls.length, 1)
})

test('findBestRoute: mainnet includes the two-hop route (competes by amountOut); off-mainnet or opted out it does not call', async () => {
  const calls: any[] = []
  const rs = await findBestRoute({ client: fakeClient(kaiQuote, calls), tokenIn: W, tokenOut: KAI, amountIn: 10n ** 18n })
  assert.equal(rs[0].venue, 'montra-2hop')
  const off = await findBestRoute({ client: { ...fakeClient(kaiQuote, calls), chain: { id: 31337 } }, tokenIn: W, tokenOut: KAI, amountIn: 1n })
  const opted = await findBestRoute({ client: fakeClient(kaiQuote, calls), tokenIn: W, tokenOut: KAI, amountIn: 1n, montraTwoHop: false })
  assert.deepEqual([off.length, opted.length, calls.length], [0, 0, 1])
})

test('encodeVaultOrder: leg 2 fields encoded, single-leg orders carry empty ones', () => {
  const base = {
    target: ADAPTER, callData: '0x12' as Hex, nativeIn: false, nativeOut: false, usePermit2: false, tokenOut: KAI,
    minOut: 5n, notePubkey: 1n, blinding: 2n, encryptedOutput: '0xff' as Hex,
  }
  const [single] = decodeAbiParameters(VAULT_ORDER_ABI, encodeVaultOrder(base))
  assert.deepEqual([single.mid, single.target2, single.callData2, single.amountOffset2], ['0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000000', '0x', 0n])
  const ex = montraTwoHopExecution(kaiQuote, { token: KAI, buy: true, amountIn: 1n, whype: W }, 1n, ADAPTER, DL)
  const [two] = decodeAbiParameters(VAULT_ORDER_ABI, encodeVaultOrder({ ...base, ...ex }))
  assert.deepEqual([two.mid, two.target2, two.callData2, two.amountOffset2], [KNTQ, getAddress(MONTRA.launchRouter), ex.callData2, LAUNCH_ROUTER_AMOUNT_IN_OFFSET])
})

test('meme lists: KNTQ- and MONTRA-quoted launches are privately tradable, other quotes are not', async () => {
  const { normalizeMontraToken } = await import('../src')
  const t = (address: string, native = false) => normalizeMontraToken({ address: KAI, name: 'x', symbol: 'X', quote: { address, native, symbol: 'Q' } })
  assert.equal(t('0x0000000000000000000000000000000000000000', true).privateBuy, true)
  assert.equal(t(KNTQ.toLowerCase()).privateBuy, true)
  assert.equal(t(MONTRA_T.toLowerCase()).privateBuy, true)
  assert.equal(t('0x11265018bf2d5a99fb71efae73ad670203c1df44').privateBuy, false) // wNVDAx: no route yet
})
