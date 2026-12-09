/**
 * The second route source of public swaps (publicSwap.ts): direct DEX routes on Elysium, quoted ON CHAIN (eth_call
 * through the wallet's own RPC, no third-party API, no keeper endpoint) and executed from the public account with a
 * plain, exact-amount ERC-20 approval to the one router the route uses. They compete with KyberSwap by the minimum
 * out, and keep public swaps working when KyberSwap (or the keeper's quote proxy) has no route or no answer.
 *
 * Venues (every router address checked on chain, 2026-12-09):
 *  - Uniswap v3 through SwapRouter02 (`multicall(deadline, [exactInput, (unwrapWETH9 | refundETH)])`), quoted by the
 *    deployment's SottoV3Quoter (`quoteAllTiers`, one eth_call per pool hop); direct or via WHYPE.
 *  - Ramses v3 (the client library's RAMSES.router, `multicall([exactInputSingle, (unwrapWETH9 | refundETH)])`), the direct
 *    WHYPE <-> token pool, quoted by the client library's MontraRouteQuoter (montraRoutes.ts, state-override eth_call).
 *  - Montra LaunchRouter `swapExactIn` for HYPE-quoted Montra launches (native HYPE <-> launch), quoted by its
 *    `quoteExactIn` (the pool key holds Montra's hook, so only a real Montra pool answers).
 * HYPE in: the routers wrap the transaction's value themselves (tokenIn WHYPE + msg.value), refundETH returns what a
 * partial fill left. HYPE out: the router receives WHYPE, unwrapWETH9 pays the account with its own minimum.
 *
 * Nothing built here is signed unchecked: `checkDexSwap` decodes the calldata again, independently of the builder,
 * and refuses anything but the allowlisted router of the venue, exactly the calls above (no sweep, no transfer, no
 * other call that could pay a third party), the account as the recipient, the quoted tokens, exactly the quoted
 * amount in, a minimum at least the shown one, a sane deadline, a Ramses tick spacing the factory uses and the right
 * native value; and the calldata must be canonical (re-encoding the decoded call gives back exactly its bytes: no
 * dirty high bits, no trailing data), a two-hop path only through WHYPE as a distinct middle token.
 *
 * These routers check their minimum on the POOL's output. For HYPE out that is what the account gets (unwrapWETH9
 * with its own minimum); for an ERC-20 out a transfer-taxed or rebasing token pays the account less, so publicSwap.ts
 * uses an on-chain route with an ERC-20 output only when KyberSwap has no route, and only after an eth_simulateV1 from
 * the account shows the account's balance rising by at least the minimum (at the quote and again before signing).
 */
import { MONTRA, RAMSES, hypePoolKey, launchRouterAbi, MONTRA_ROUTE_QUOTER_ADDRESS, MONTRA_ROUTE_QUOTER_CODE, montraRouteQuoterAbi, ramsesRouterAbi, type PoolKey } from '@sotto/client'
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, parseAbi, type Abi, type Address, type DecodeFunctionDataReturnType, type Hex } from 'viem'

/** KyberSwap's marker for the chain's native coin (HYPE): the same marker publicSwap.ts uses */
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Address
const ZERO = '0x0000000000000000000000000000000000000000' as Address

/** the contracts of the on-chain source on one network */
export interface PublicDexVenues {
  /** Uniswap SwapRouter02 (WETH9() = WHYPE, factory() = the Uniswap v3 factory) */
  uniswapV3Router: Address
  /** SottoV3Quoter (deployment v3Quoter): quoteAllTiers(tokenIn, tokenOut, amountIn) */
  uniswapV3Quoter: Address
  /** Ramses v3 SwapRouter (WETH9() = WHYPE) */
  ramsesRouter: Address
  ramsesFactory: Address
  montraLaunchRouter: Address
  montraLens: Address
  /** the hook of HYPE-quoted Montra launch pools (part of the pool key) */
  montraHook: Address
}

/** Elysium mainnet (chain 99901): Uniswap/sdks#782 deployments, packages/contracts/deployments/99901.json, client montra.ts / montraRoutes.ts */
export const ELYSIUM_PUBLIC_VENUES: PublicDexVenues = {
  uniswapV3Router: getAddress('0x2d01411773c8C24805306E89A41F7855C3c4Fe65'),
  uniswapV3Quoter: getAddress('0xf17149318E6e1A99A7b4e6aaea1836f4155c03b4'),
  ramsesRouter: getAddress(RAMSES.router),
  ramsesFactory: getAddress(RAMSES.factory),
  montraLaunchRouter: getAddress(MONTRA.launchRouter),
  montraLens: getAddress(MONTRA.lens),
  montraHook: getAddress(MONTRA.hook),
}

/** the on-chain venues of a network (undefined: KyberSwap only) */
export function publicDexVenues(chainId: number | undefined): PublicDexVenues | undefined {
  return chainId === 99901 ? ELYSIUM_PUBLIC_VENUES : undefined
}

/** the routers a public swap may send to or approve (the spender allowlist of the on-chain source) */
export const dexRouters = (v: PublicDexVenues): Address[] => [v.uniswapV3Router, v.ramsesRouter, v.montraLaunchRouter]

/** one eth_call through the wallet's RPC (publicSwap.ts PublicSwapChain.call) */
export type DexCall = (req: { to: Address; data: Hex; stateOverride?: { address: Address; code: Hex }[] }) => Promise<Hex>

export type PublicDexRoute =
  /** `tokens`: the pool path (WHYPE for HYPE), 2 or 3 tokens; `fees`: one per hop */
  | { venue: 'uniswap-v3'; tokens: Address[]; fees: number[]; amountOut: bigint }
  /** the direct Ramses v3 pool of WHYPE and the token */
  | { venue: 'ramses-v3'; tickSpacing: number; amountOut: bigint }
  /** a HYPE-quoted Montra launch: buy = HYPE in */
  | { venue: 'montra'; token: Address; buy: boolean; amountOut: bigint }

export const UNISWAP_FEES = [100, 500, 3000, 10_000] as const
/** the Ramses v3 tick spacings the factory pools use (the ones MontraRouteQuoter.quoteCl tries); any other is refused */
export const RAMSES_TICK_SPACINGS = [1, 5, 10, 50, 100, 200] as const

const quoterAbi = parseAbi(['function quoteAllTiers(address tokenIn, address tokenOut, uint256 amountIn) returns (uint24[4] fees, uint256[4] amounts)'])
/** SwapRouter02 (no deadline in its structs: multicall(deadline, ...)) */
export const swapRouter02Abi = parseAbi([
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)',
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function refundETH() payable',
])
/** Ramses v3 SwapRouter (Uniswap v3 periphery v1 style: deadline in the struct, multicall(bytes[])) */
export const ramsesSwapAbi = parseAbi([
  'function multicall(bytes[] data) payable returns (bytes[] results)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function refundETH() payable',
])

const isNative = (t: Address) => isAddressEqual(t, NATIVE)
const wrapped = (t: Address, whype: Address) => (isNative(t) ? whype : t)
const U128 = (1n << 128n) - 1n

// ---------------------------------------------------------------- quotes

/** a single quote read, null on a revert / no pool / RPC error (an on-chain quote never throws into the swap) */
async function attempt<T>(f: () => Promise<T>): Promise<T | null> {
  try {
    return await f()
  } catch {
    return null
  }
}

async function uniTiers(call: DexCall, v: PublicDexVenues, a: Address, b: Address, amountIn: bigint): Promise<{ fee: number; out: bigint } | null> {
  return attempt(async () => {
    const raw = await call({ to: v.uniswapV3Quoter, data: encodeFunctionData({ abi: quoterAbi, functionName: 'quoteAllTiers', args: [a, b, amountIn] }) })
    const [fees, amounts] = decodeFunctionResult({ abi: quoterAbi, functionName: 'quoteAllTiers', data: raw }) as readonly [readonly number[], readonly bigint[]]
    let best = { fee: 0, out: 0n }
    fees.forEach((f, i) => {
      if ((UNISWAP_FEES as readonly number[]).includes(Number(f)) && amounts[i] > best.out) best = { fee: Number(f), out: amounts[i] }
    })
    return best.out > 0n ? best : null
  })
}

/**
 * Every on-chain route of the pair for `amountIn`, best first (amountOut). `tokenIn` / `tokenOut` are publicSwap's
 * (the native marker for HYPE). Each venue that has no pool or reverts is simply absent; [] = no on-chain route.
 */
export async function quoteDexRoutes(call: DexCall, v: PublicDexVenues, o: { tokenIn: Address; tokenOut: Address; amountIn: bigint; whype: Address }): Promise<PublicDexRoute[]> {
  const whype = getAddress(o.whype)
  const a = wrapped(o.tokenIn, whype)
  const b = wrapped(o.tokenOut, whype)
  if (isAddressEqual(a, b) || o.amountIn <= 0n) return []
  const jobs: Promise<PublicDexRoute | null>[] = []

  // Uniswap v3: the best fee tier of the direct pool, and via WHYPE when neither side is (W)HYPE
  jobs.push(uniTiers(call, v, a, b, o.amountIn).then((d) => (d ? { venue: 'uniswap-v3', tokens: [a, b], fees: [d.fee], amountOut: d.out } : null)))
  if (!isAddressEqual(a, whype) && !isAddressEqual(b, whype)) {
    jobs.push((async () => {
      const l1 = await uniTiers(call, v, a, whype, o.amountIn)
      const l2 = l1 ? await uniTiers(call, v, whype, b, l1.out) : null
      return l1 && l2 ? { venue: 'uniswap-v3', tokens: [a, whype, b], fees: [l1.fee, l2.fee], amountOut: l2.out } : null
    })())
  }

  // Ramses v3: the direct WHYPE <-> token pool, from the client library's route quoter (one eth_call, code injected, never deployed)
  if (isAddressEqual(a, whype) || isAddressEqual(b, whype)) {
    const buy = isAddressEqual(a, whype)
    const token = buy ? b : a
    jobs.push(attempt(async () => {
      const data = encodeFunctionData({
        abi: montraRouteQuoterAbi, functionName: 'quote',
        args: [{ lens: v.montraLens, launchRouter: v.montraLaunchRouter, clFactory: v.ramsesFactory, whype }, token, buy, o.amountIn],
      })
      const raw = await call({ to: MONTRA_ROUTE_QUOTER_ADDRESS, data, stateOverride: [{ address: MONTRA_ROUTE_QUOTER_ADDRESS, code: MONTRA_ROUTE_QUOTER_CODE as Hex }] })
      const [, ts, out] = decodeFunctionResult({ abi: montraRouteQuoterAbi, functionName: 'quote', data: raw })
      // the tick spacing comes from the RPC: only one of the factory's own
      return out > 0n && (RAMSES_TICK_SPACINGS as readonly number[]).includes(Number(ts)) ? ({ venue: 'ramses-v3', tickSpacing: Number(ts), amountOut: out } as const) : null
    }))
  }

  // Montra: native HYPE <-> a HYPE-quoted launch (not WHYPE as an ERC-20: the launch pool is native HYPE)
  if ((isNative(o.tokenIn) || isNative(o.tokenOut)) && o.amountIn <= U128) {
    const buy = isNative(o.tokenIn)
    const token = buy ? b : a
    jobs.push(attempt(async () => {
      const key = hypePoolKey(token, v.montraHook)
      const raw = await call({ to: v.montraLaunchRouter, data: encodeFunctionData({ abi: launchRouterAbi, functionName: 'quoteExactIn', args: [key, buy, o.amountIn] }) })
      const out = decodeFunctionResult({ abi: launchRouterAbi, functionName: 'quoteExactIn', data: raw }) as bigint
      return out > 0n ? ({ venue: 'montra', token, buy, amountOut: out } as const) : null
    }))
  }

  const routes = (await Promise.all(jobs)).filter((r): r is PublicDexRoute => !!r)
  return routes.sort((x, y) => (x.amountOut > y.amountOut ? -1 : x.amountOut < y.amountOut ? 1 : 0))
}

/** the router a route's transaction goes to (and the only spender its approval names) */
export function dexTarget(v: PublicDexVenues, r: PublicDexRoute): Address {
  return r.venue === 'uniswap-v3' ? v.uniswapV3Router : r.venue === 'ramses-v3' ? v.ramsesRouter : v.montraLaunchRouter
}

/** what the UI shows after "via" */
export function dexLabel(r: PublicDexRoute): string {
  const pct = (f: number) => `${f / 10_000}%`
  if (r.venue === 'uniswap-v3') return r.tokens.length === 2 ? `Uniswap v3 (${pct(r.fees[0])} pool, on-chain route)` : `Uniswap v3 (via WHYPE, ${r.fees.map(pct).join(' + ')} pools, on-chain route)`
  if (r.venue === 'ramses-v3') return `Ramses v3 (tick spacing ${r.tickSpacing}, on-chain route)`
  return `Montra (launch pool ${r.buy ? 'buy' : 'sell'}, on-chain route)`
}

/** gas of the swap transaction, before an estimate is possible (the estimate decides at the click) */
export function dexGasGuess(r: PublicDexRoute, nativeOut: boolean): bigint {
  const base = r.venue === 'uniswap-v3' ? (r.tokens.length === 2 ? 180_000n : 280_000n) : r.venue === 'ramses-v3' ? 200_000n : 320_000n
  return base + (nativeOut && r.venue !== 'montra' ? 40_000n : 0n)
}

// ---------------------------------------------------------------- build

export interface DexSwapRequest {
  account: Address
  /** publicSwap's tokens (the native marker for HYPE) */
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  /** the on-chain minimum of the transaction */
  minOut: bigint
  deadline: bigint
  whype: Address
}

const v3PathBytes = (tokens: Address[], fees: number[]): Hex => {
  let s = tokens[0].slice(2).toLowerCase()
  for (let i = 0; i < fees.length; i++) s += fees[i].toString(16).padStart(6, '0') + tokens[i + 1].slice(2).toLowerCase()
  return `0x${s}`
}

/** the swap transaction of an on-chain route (always passed through `checkDexSwap` before it is returned to be signed) */
export function buildDexSwap(v: PublicDexVenues, r: PublicDexRoute, q: DexSwapRequest): { to: Address; data: Hex; value: bigint } {
  const whype = getAddress(q.whype)
  const nativeIn = isNative(q.tokenIn)
  const nativeOut = isNative(q.tokenOut)
  const value = nativeIn ? q.amountIn : 0n
  if (r.venue === 'montra') {
    const data = encodeFunctionData({
      abi: launchRouterAbi, functionName: 'swapExactIn',
      args: [{ key: hypePoolKey(r.token, v.montraHook), zeroForOne: r.buy, amountIn: q.amountIn, minAmountOut: q.minOut, recipient: q.account, deadline: q.deadline }],
    })
    return { to: v.montraLaunchRouter, data, value }
  }
  const router = dexTarget(v, r)
  // HYPE out: the router receives WHYPE and unwraps it to the account with the same minimum
  const swapRecipient = nativeOut ? router : q.account
  const tail: Hex[] = nativeOut
    ? [encodeFunctionData({ abi: swapRouter02Abi, functionName: 'unwrapWETH9', args: [q.minOut, q.account] })]
    : nativeIn
      ? [encodeFunctionData({ abi: swapRouter02Abi, functionName: 'refundETH' })]
      : []
  if (r.venue === 'uniswap-v3') {
    const swap = encodeFunctionData({
      abi: swapRouter02Abi, functionName: 'exactInput',
      args: [{ path: v3PathBytes(r.tokens, r.fees), recipient: swapRecipient, amountIn: q.amountIn, amountOutMinimum: q.minOut }],
    })
    return { to: router, data: encodeFunctionData({ abi: swapRouter02Abi, functionName: 'multicall', args: [q.deadline, [swap, ...tail]] }), value }
  }
  const swap = encodeFunctionData({
    abi: ramsesRouterAbi, functionName: 'exactInputSingle',
    args: [{
      tokenIn: wrapped(q.tokenIn, whype), tokenOut: wrapped(q.tokenOut, whype), tickSpacing: r.tickSpacing, recipient: swapRecipient,
      deadline: q.deadline, amountIn: q.amountIn, amountOutMinimum: q.minOut, sqrtPriceLimitX96: 0n,
    }],
  })
  return { to: router, data: encodeFunctionData({ abi: ramsesSwapAbi, functionName: 'multicall', args: [[swap, ...tail]] }), value }
}

// ---------------------------------------------------------------- check

/** why a built on-chain swap is refused (publicSwap.ts turns it into a PublicSwapError) */
export class DexCheckError extends Error {
  constructor(message: string, readonly reason: 'UNAVAILABLE' | 'PRICE_MOVED' = 'UNAVAILABLE') {
    super(message)
    this.name = 'DexCheckError'
  }
}

export interface DexCheckExpect extends Omit<DexSwapRequest, 'deadline'> {
  /** the router this swap must go to (the quote's target, also the approval's spender) */
  target: Address
  /** seconds; the deadline must lie after it and at most an hour ahead */
  nowSec: number
}

const refuse = (m: string): never => {
  throw new DexCheckError(`${m}: refused.`)
}
const priceMoved = (): never => {
  throw new DexCheckError('The price moved since the quote: check the new numbers and swap again.', 'PRICE_MOVED')
}

function decodeV3Path(path: Hex): { tokens: Address[]; fees: number[] } {
  const hex = path.slice(2)
  // 20-byte token, then (3-byte fee, 20-byte token) per hop: 1 or 2 hops
  if (!(hex.length === 2 * 43 || hex.length === 2 * 66)) refuse('The on-chain route has a pool path that could not be checked')
  const tokens: Address[] = [getAddress(`0x${hex.slice(0, 40)}`)]
  const fees: number[] = []
  for (let i = 40; i < hex.length; i += 46) {
    fees.push(parseInt(hex.slice(i, i + 6), 16))
    tokens.push(getAddress(`0x${hex.slice(i + 6, i + 46)}`))
  }
  return { tokens, fees }
}

/**
 * The pre-signing check of an on-chain route's transaction, from the calldata alone (not from the route that built
 * it): throws DexCheckError unless the transaction is exactly a swap of the expected tokens and amount, by the
 * allowlisted router of its venue, paying `account` at least `minOut`, with nothing else in it.
 */
export function checkDexSwap(v: PublicDexVenues, tx: { to: Address; data: Hex; value: bigint }, e: DexCheckExpect): void {
  const whype = getAddress(e.whype)
  const to = getAddress(tx.to)
  if (!dexRouters(v).some((r) => isAddressEqual(r, to))) refuse(`The on-chain route sends the swap to an unknown router ${to}`)
  if (!isAddressEqual(to, e.target)) refuse('The on-chain route was built for another router than the quote')
  const nativeIn = isNative(e.tokenIn)
  const nativeOut = isNative(e.tokenOut)
  if (tx.value !== (nativeIn ? e.amountIn : 0n)) refuse('The on-chain route carries a different HYPE value')
  const deadlineOk = (d: bigint) => d > BigInt(e.nowSec) && d <= BigInt(e.nowSec) + 3600n
  // decode, then require that encoding the decoded call gives back exactly these bytes: viem decodes leniently (dirty
  // high bits in address / small-int words, trailing bytes), and what is signed must be exactly what was checked
  const strict = <const A extends Abi>(abi: A, data: Hex): DecodeFunctionDataReturnType<A> => {
    let d: DecodeFunctionDataReturnType<A>
    let again: Hex
    try {
      d = decodeFunctionData({ abi, data })
      again = encodeFunctionData({ abi, functionName: d.functionName, args: d.args } as never)
    } catch {
      return refuse('The on-chain route has calldata that could not be checked')
    }
    if (again.toLowerCase() !== data.toLowerCase()) refuse('The on-chain route has calldata with extra or non-canonical bytes')
    return d
  }

  if (isAddressEqual(to, v.montraLaunchRouter)) {
    const d = strict(launchRouterAbi, tx.data)
    if (d.functionName !== 'swapExactIn') refuse('The Montra call is not a swap')
    const s = d.args[0] as { key: PoolKey; zeroForOne: boolean; amountIn: bigint; minAmountOut: bigint; recipient: Address; deadline: bigint }
    if (nativeIn === nativeOut) refuse('A Montra launch route needs HYPE on one side')
    const token = nativeIn ? getAddress(e.tokenOut) : getAddress(e.tokenIn)
    const want = hypePoolKey(token, v.montraHook)
    const k = s.key
    if (!isAddressEqual(k.currency0, ZERO) || !isAddressEqual(k.currency1, want.currency1) || Number(k.fee) !== want.fee || Number(k.tickSpacing) !== want.tickSpacing || !isAddressEqual(k.hooks, want.hooks)) {
      refuse('The Montra swap trades another pool or other tokens than the quote')
    }
    if (s.zeroForOne !== nativeIn) refuse('The Montra swap trades in the other direction')
    if (!isAddressEqual(s.recipient, e.account)) refuse(`The built swap pays ${getAddress(s.recipient)}, not this address`)
    if (s.amountIn !== e.amountIn) refuse('The built swap spends another amount than the quote')
    if (!deadlineOk(s.deadline)) refuse('The built swap has an odd deadline')
    if (s.minAmountOut < e.minOut || s.minAmountOut === 0n) priceMoved()
    return
  }

  const uni = isAddressEqual(to, v.uniswapV3Router)
  let calls: readonly Hex[]
  if (uni) {
    const m = strict(swapRouter02Abi, tx.data)
    if (m.functionName !== 'multicall') refuse('The on-chain route is not the expected router multicall')
    const [deadline, inner] = m.args as readonly [bigint, readonly Hex[]]
    if (!deadlineOk(deadline)) refuse('The built swap has an odd deadline')
    calls = inner
  } else {
    const m = strict(ramsesSwapAbi, tx.data)
    if (m.functionName !== 'multicall') refuse('The on-chain route is not the expected router multicall')
    calls = m.args[0] as readonly Hex[]
  }
  // exactly: the swap, then unwrapWETH9 (HYPE out) or refundETH (HYPE in), nothing else
  if (calls.length !== (nativeIn || nativeOut ? 2 : 1)) refuse('The built swap has calls in it that the route does not need (they could pay someone else)')

  let tokens: Address[]
  let recipient: Address
  let amountIn: bigint
  let minOut: bigint
  if (uni) {
    const s = strict(swapRouter02Abi, calls[0])
    if (s.functionName !== 'exactInput') refuse('The first call of the built swap is not the swap')
    const p = s.args[0] as { path: Hex; recipient: Address; amountIn: bigint; amountOutMinimum: bigint }
    const path = decodeV3Path(p.path)
    if (!path.fees.every((f) => (UNISWAP_FEES as readonly number[]).includes(f))) refuse('The built swap uses an unknown Uniswap pool fee')
    if (path.tokens.length === 3 && !isAddressEqual(path.tokens[1], whype)) refuse('The built swap routes through another token than WHYPE')
    if (path.tokens.length === 3 && (isAddressEqual(path.tokens[1], path.tokens[0]) || isAddressEqual(path.tokens[1], path.tokens[2]))) refuse('The built swap routes through one of its own tokens')
    tokens = [path.tokens[0], path.tokens[path.tokens.length - 1]]
    ;({ recipient, amountIn, amountOutMinimum: minOut } = p)
  } else {
    const s = strict(ramsesRouterAbi, calls[0])
    const p = s.args[0] as { tokenIn: Address; tokenOut: Address; tickSpacing: number; recipient: Address; deadline: bigint; amountIn: bigint; amountOutMinimum: bigint; sqrtPriceLimitX96: bigint }
    if (!deadlineOk(p.deadline)) refuse('The built swap has an odd deadline')
    if (p.sqrtPriceLimitX96 !== 0n) refuse('The built swap has a price limit (a partial fill)')
    if (!(RAMSES_TICK_SPACINGS as readonly number[]).includes(Number(p.tickSpacing))) refuse(`The built swap names a Ramses pool tick spacing (${p.tickSpacing}) the factory does not use`)
    tokens = [p.tokenIn, p.tokenOut]
    ;({ recipient, amountIn, amountOutMinimum: minOut } = p)
  }
  if (!isAddressEqual(tokens[0], wrapped(e.tokenIn, whype)) || !isAddressEqual(tokens[1], wrapped(e.tokenOut, whype))) refuse('The built swap trades other tokens than the quote')
  if (amountIn !== e.amountIn) refuse('The built swap spends another amount than the quote')
  if (nativeOut) {
    // WHYPE to the router itself, then unwrapWETH9 pays the account
    if (!isAddressEqual(recipient, to)) refuse(`The built swap pays ${getAddress(recipient)}, not the router that unwraps it for this address`)
    const u = strict(ramsesSwapAbi, calls[1])
    if (u.functionName !== 'unwrapWETH9') refuse('The built swap does not unwrap the HYPE it promised')
    const [uMin, uTo] = u.args as readonly [bigint, Address]
    if (!isAddressEqual(uTo, e.account)) refuse(`The built swap pays ${getAddress(uTo)}, not this address`)
    if (uMin < e.minOut || uMin === 0n) priceMoved()
  } else {
    if (!isAddressEqual(recipient, e.account)) refuse(`The built swap pays ${getAddress(recipient)}, not this address`)
    if (nativeIn) {
      const r = strict(ramsesSwapAbi, calls[1])
      if (r.functionName !== 'refundETH') refuse('The built swap has a call after the swap that the route does not need')
    }
  }
  if (minOut < e.minOut || minOut === 0n) priceMoved()
}
