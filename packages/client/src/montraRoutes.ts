/**
 * Montra launches quoted in an ERC-20 (KNTQ, MONTRA, ...) as ONE private transaction, without KyberSwap:
 *
 *   buy : WHYPE -(Ramses v3 SwapRouter)-> quote token -(Montra LaunchRouter)-> launch
 *   sell: launch -(Montra LaunchRouter)-> quote token -(Ramses v3 SwapRouter)-> WHYPE
 *
 * The adapter runs both legs from one two-leg order (VaultSwapAdapter / TicketSwapAdapter `mid`, `target2`,
 * `callData2`, `amountOffset2`): leg 2 swaps exactly what leg 1 delivered (the adapter writes that amount into
 * callData2), the final output is checked against minOut. Quotes come from ONE eth_call of MontraRouteQuoter
 * (runtime code injected with a state override, never deployed): pool key from Montra's LaunchLens, both legs quoted
 * on-chain, plus the direct Ramses v3 quote of the pair. Works for launches seconds old (no indexer involved).
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import { MONTRA, launchRouterAbi, type PoolKey } from './montra'
import type { Route, RouteExecution } from './uniswap'
import { MONTRA_ROUTE_QUOTER_CODE } from './montraRouteQuoterCode'

/** Ramses v3 (concentrated liquidity, Uniswap-v3 fork keyed by tick spacing) on Elysium mainnet, verified on-chain */
export const RAMSES = {
  /** SwapRouter: exactInputSingle((tokenIn, tokenOut, int24 tickSpacing, recipient, deadline, amountIn, amountOutMinimum, sqrtPriceLimitX96)), WETH9() = WHYPE */
  router: '0x0B4478e810D48B5882D4019D435A2f864Bab4F39',
  /** factory of the WHYPE/KNTQ (ts 50) and WHYPE/MONTRA (ts 100) pools */
  factory: '0x29cd8852FF040CfE74fb20277A121eD1293AFb41',
} as const

/** Montra quote tokens with Ramses v3 liquidity against WHYPE (the quoter finds any other one with a pool too) */
export const MONTRA_QUOTE_TOKENS = {
  KNTQ: '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0',
  MONTRA: '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327',
} as const

/** where the quoter's runtime code is placed for the eth_call (any address without code) */
export const MONTRA_ROUTE_QUOTER_ADDRESS = '0x0000000000000000000000000000000000002f02' as const

/** byte offset of `amountIn` in Ramses `exactInputSingle` calldata: selector + 5 static words */
export const RAMSES_AMOUNT_IN_OFFSET = 4n + 5n * 32n
/** byte offset of `amountIn` in Montra `LaunchRouter.swapExactIn` calldata: selector + pool key (5) + zeroForOne */
export const LAUNCH_ROUTER_AMOUNT_IN_OFFSET = 4n + 6n * 32n

export const ramsesRouterAbi = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p) payable returns (uint256 amountOut)',
])

export const montraRouteQuoterAbi = parseAbi([
  'function quote((address lens, address launchRouter, address clFactory, address whype) v, address token, bool buy, uint256 amountIn) returns (((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, address quote, int24 tickSpacing, uint256 mid, uint256 out) q, int24 directTickSpacing, uint256 directOut)',
])

export interface MontraViaQuote {
  key: PoolKey
  /** quote token of the launch (ZERO = HYPE-quoted or not a Montra launch) */
  quote: Address
  /** Ramses tick spacing of the WHYPE / quote token pool */
  tickSpacing: number
  mid: bigint
  out: bigint
  /** direct Ramses v3 quote WHYPE <-> token (0 = no pool) */
  directTickSpacing: number
  directOut: bigint
}

export interface MontraRouteVenues {
  lens: Address
  launchRouter: Address
  clFactory: Address
  ramsesRouter: Address
}

const MAINNET_VENUES: MontraRouteVenues = {
  lens: MONTRA.lens, launchRouter: MONTRA.launchRouter, clFactory: RAMSES.factory, ramsesRouter: RAMSES.router,
}

/** One eth_call: Montra pool key + quote token, both legs of the two-hop and the direct Ramses quote */
export async function quoteMontraVia(
  client: PublicClient,
  o: { token: Address; buy: boolean; amountIn: bigint; whype: Address; venues?: MontraRouteVenues },
): Promise<MontraViaQuote> {
  const v = o.venues ?? MAINNET_VENUES
  const data = encodeFunctionData({
    abi: montraRouteQuoterAbi, functionName: 'quote',
    args: [{ lens: v.lens, launchRouter: v.launchRouter, clFactory: v.clFactory, whype: o.whype }, o.token, o.buy, o.amountIn],
  })
  const r = await client.call({
    to: MONTRA_ROUTE_QUOTER_ADDRESS, data, gas: 30_000_000n,
    stateOverride: [{ address: MONTRA_ROUTE_QUOTER_ADDRESS, code: MONTRA_ROUTE_QUOTER_CODE }],
  })
  const [q, directTickSpacing, directOut] = decodeFunctionResult({ abi: montraRouteQuoterAbi, functionName: 'quote', data: r.data! })
  return {
    key: { ...q.key, fee: Number(q.key.fee), tickSpacing: Number(q.key.tickSpacing) },
    quote: q.quote, tickSpacing: Number(q.tickSpacing), mid: q.mid, out: q.out,
    directTickSpacing: Number(directTickSpacing), directOut,
  }
}

export const ramsesCall = (p: { tokenIn: Address; tokenOut: Address; tickSpacing: number; recipient: Address; deadline: bigint; amountIn: bigint; minOut: bigint }): Hex =>
  encodeFunctionData({
    abi: ramsesRouterAbi, functionName: 'exactInputSingle',
    args: [{ tokenIn: p.tokenIn, tokenOut: p.tokenOut, tickSpacing: p.tickSpacing, recipient: p.recipient, deadline: p.deadline, amountIn: p.amountIn, amountOutMinimum: p.minOut, sqrtPriceLimitX96: 0n }],
  })

const montraCall = (key: PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint): Hex =>
  encodeFunctionData({
    abi: launchRouterAbi, functionName: 'swapExactIn',
    args: [{ key, zeroForOne, amountIn, minAmountOut: minOut, recipient, deadline }],
  })

/** the intermediate leg's own minimum: the same fraction of its quote as minOut is of the final quote */
const midMinOf = (q: MontraViaQuote, minOut: bigint) => (q.out > 0n ? (q.mid * minOut) / q.out : 0n)

/** Two-leg execution for the adapter (exported for tests) */
export function montraTwoHopExecution(
  q: MontraViaQuote,
  o: { token: Address; buy: boolean; amountIn: bigint; whype: Address; venues?: MontraRouteVenues },
  minOut: bigint, recipient: Address, deadline: bigint,
): RouteExecution {
  const v = o.venues ?? MAINNET_VENUES
  const midMin = midMinOf(q, minOut)
  const quoteIs0 = isAddressEqual(q.key.currency0, q.quote)
  if (o.buy) {
    return {
      target: getAddress(v.ramsesRouter),
      callData: ramsesCall({ tokenIn: o.whype, tokenOut: q.quote, tickSpacing: q.tickSpacing, recipient, deadline, amountIn: o.amountIn, minOut: midMin }),
      nativeIn: false, nativeOut: false, usePermit2: false,
      mid: getAddress(q.quote),
      target2: getAddress(v.launchRouter),
      // amountIn 0 here: the adapter writes what leg 1 delivered
      callData2: montraCall(q.key, quoteIs0, 0n, minOut, recipient, deadline),
      amountOffset2: LAUNCH_ROUTER_AMOUNT_IN_OFFSET,
    }
  }
  return {
    target: getAddress(v.launchRouter),
    callData: montraCall(q.key, !quoteIs0, o.amountIn, midMin, recipient, deadline),
    nativeIn: false, nativeOut: false, usePermit2: false,
    mid: getAddress(q.quote),
    target2: getAddress(v.ramsesRouter),
    callData2: ramsesCall({ tokenIn: q.quote, tokenOut: o.whype, tickSpacing: q.tickSpacing, recipient, deadline, amountIn: 0n, minOut }),
    amountOffset2: RAMSES_AMOUNT_IN_OFFSET,
  }
}

const SYMBOLS: Record<string, string> = Object.fromEntries(Object.entries(MONTRA_QUOTE_TOKENS).map(([k, a]) => [a.toLowerCase(), k]))

/** Routes from one quote: Montra via the launch's quote token (two legs) and the direct Ramses v3 pool (one leg) */
export function routesFromQuote(
  q: MontraViaQuote,
  o: { tokenIn: Address; tokenOut: Address; amountIn: bigint; whype: Address; venues?: MontraRouteVenues },
): Route[] {
  const v = o.venues ?? MAINNET_VENUES
  const buy = isAddressEqual(o.tokenIn, o.whype)
  const token = buy ? o.tokenOut : o.tokenIn
  const routes: Route[] = []
  const base = { tokenIn: getAddress(o.tokenIn), tokenOut: getAddress(o.tokenOut), amountIn: o.amountIn }
  if (q.out > 0n && !isAddressEqual(q.quote, '0x0000000000000000000000000000000000000000')) {
    const sym = SYMBOLS[q.quote.toLowerCase()] ?? q.quote.slice(0, 8)
    routes.push({
      venue: 'montra-2hop', ...base, amountOut: q.out,
      description: `Montra ${buy ? 'buy' : 'sell'} via ${sym} (Ramses v3 + Montra, one transaction)`,
      build: (minOut, recipient, deadline) => montraTwoHopExecution(q, { token, buy, amountIn: o.amountIn, whype: o.whype, venues: v }, minOut, recipient, deadline),
    })
  }
  if (q.directOut > 0n) {
    routes.push({
      venue: 'ramses-v3', ...base, amountOut: q.directOut,
      description: `Ramses v3 (tick spacing ${q.directTickSpacing})`,
      build: (minOut, recipient, deadline) => ({
        target: getAddress(v.ramsesRouter),
        callData: ramsesCall({ tokenIn: base.tokenIn, tokenOut: base.tokenOut, tickSpacing: q.directTickSpacing, recipient, deadline, amountIn: o.amountIn, minOut }),
        nativeIn: false, nativeOut: false, usePermit2: false,
      }),
    })
  }
  return routes
}

/** findBestRoute's hook: WHYPE <-> token pairs only */
export async function montraViaQuoteRoutes(o: {
  client: PublicClient
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  whype: Address
  venues?: MontraRouteVenues
}): Promise<Route[]> {
  const buy = isAddressEqual(o.tokenIn, o.whype)
  if (!buy && !isAddressEqual(o.tokenOut, o.whype)) return []
  const token = buy ? o.tokenOut : o.tokenIn
  // a quote client that refuses the state override (a proxy without the quoter allowance) refuses it every time: that
  // answer is remembered for a while instead of being asked again on every quote
  const q = await refusedRecently(o.client, token, buy, () => quoteMontraVia(o.client, { token, buy, amountIn: o.amountIn, whype: o.whype, venues: o.venues }))
  const routes = routesFromQuote(q, o)
  // re-quote: the same one eth_call, the route of the same venue taken from it
  for (const r of routes) {
    r.requote = async () => (await montraViaQuoteRoutes(o)).find((x) => x.venue === r.venue) ?? null
  }
  return routes
}

/** quoteMontraVia refusals (state override not allowed by the quote client) are remembered for VIA_REFUSED_MS */
const VIA_REFUSED_MS = 5 * 60_000
const refusals = new WeakMap<object, Map<string, number>>()
async function refusedRecently<T>(client: unknown, token: Address, buy: boolean, f: () => Promise<T>): Promise<T> {
  const owner = (client && typeof client === 'object' ? client : refusals) as object
  let m = refusals.get(owner)
  if (!m) refusals.set(owner, (m = new Map()))
  const k = `${token.toLowerCase()}:${buy}`
  if ((m.get(k) ?? 0) > Date.now()) throw new Error('montra route quoter refused by this quote client (remembered)')
  try {
    return await f()
  } catch (e) {
    // a refusal of the call itself (RPC error), not a revert of the quoter: the proxy answers the same every time
    if (/override|not allowed|forbidden|unsupported|refus|403|-32601|-32602/i.test(String((e as Error)?.message ?? e))) m.set(k, Date.now() + VIA_REFUSED_MS)
    throw e
  }
}
