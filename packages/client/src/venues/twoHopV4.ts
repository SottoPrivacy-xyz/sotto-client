/**
 * Two-hop routes into v4 launch pools paired with KNTQ or VOLTA (Ascend, Volta), one private transaction, no Kyber:
 *
 *  A. Universal Router only (venue 'v4-2hop', a normal single-leg order, no new adapter target):
 *       buy : HYPE -(bridge pool)-> KNTQ | VOLTA -(launch pool)-> launch      V4_SWAP SWAP_EXACT_IN with a 2-pool path
 *       sell: launch -(launch pool)-> KNTQ | VOLTA -(bridge pool)-> HYPE
 *     Bridge pools are v4 pools on the official PoolManager: native HYPE / KNTQ (no hook, 1%, ~3,750 swaps a day) and
 *     native HYPE / VOLTA (Volta's own pool). The adapter unwraps WHYPE for a buy (nativeIn) and wraps the HYPE of a
 *     sell (nativeOut); launch-token input of a sell goes through Permit2 (usePermit2).
 *  B. Ramses v3 + Universal Router (venue 'ramses-v4-2hop', a two-leg order):
 *       buy : WHYPE -(Ramses v3)-> KNTQ | VOLTA -(UR V4_SWAP, Permit2, amount patched)-> launch
 *       sell: launch -(UR V4_SWAP, Permit2)-> KNTQ | VOLTA -(Ramses v3, amount patched)-> WHYPE
 *     Cheaper for KNTQ (Ramses WHYPE/KNTQ 0.16% vs the 1% v4 bridge pool); needs the Ramses router whitelisted.
 *
 * Both compete with everything else by amountOut. Quotes: on-chain only (PoolManager extsload for recognition,
 * V4Quoter for v4 legs, MontraRouteQuoter injection for the Ramses leg).
 */
import {
  encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, isAddressEqual, parseAbi,
  type Address, type Hex, type PublicClient,
} from 'viem'
import type { Route, RouteExecution } from '../uniswap'
import { withOut } from '../quoteCache'
import {
  V4, NATIVE_HYPE, V4_SWAP, SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE, sortedKey, findLaunchPools, quoteExactIn, poolId,
  type V4PoolKey, type V4Launchpad, type LaunchPool,
} from './v4'
import { ASCEND, VOLTA } from './launchpads'
import { quoteMontraVia, ramsesCall, RAMSES, RAMSES_AMOUNT_IN_OFFSET } from '../montraRoutes'

export const SWAP_EXACT_IN = 0x07
const MAX_UINT128 = (1n << 128n) - 1n
const KNTQ: Address = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0'
const VOLTA_TOKEN: Address = '0x0f79931689Af199e7CF868ed1107bBA2C83c68f7'

/** v4 pool between native HYPE and a launch pair asset (leg WHYPE <-> pair asset of route A) */
export interface V4Bridge {
  symbol: string
  quote: Address
  key: V4PoolKey
}

/** read on-chain 2026-11-30 (Initialize events + 24h Swap counts on the official PoolManager) */
export const V4_BRIDGES: readonly V4Bridge[] = [
  { symbol: 'KNTQ', quote: KNTQ, key: sortedKey(NATIVE_HYPE, KNTQ, 10_000, 200, NATIVE_HYPE) }, // no hook, 1%
  { symbol: 'VOLTA', quote: VOLTA_TOKEN, key: sortedKey(NATIVE_HYPE, VOLTA_TOKEN, 0, 60, '0x3aB88DDc3CF2A012af88B60828edb4553697E5dC') }, // Volta pool of VOLTA
]

/** launchpads whose pair-asset launches get two-hop routes */
export const TWO_HOP_LAUNCHPADS: readonly V4Launchpad[] = [ASCEND, VOLTA]

const PATH_KEY = {
  type: 'tuple[]',
  components: [
    { name: 'intermediateCurrency', type: 'address' },
    { name: 'fee', type: 'uint24' },
    { name: 'tickSpacing', type: 'int24' },
    { name: 'hooks', type: 'address' },
    { name: 'hookData', type: 'bytes' },
  ],
} as const
const POOL_KEY = {
  type: 'tuple',
  components: [
    { name: 'currency0', type: 'address' },
    { name: 'currency1', type: 'address' },
    { name: 'fee', type: 'uint24' },
    { name: 'tickSpacing', type: 'int24' },
    { name: 'hooks', type: 'address' },
  ],
} as const

export interface PathKey {
  intermediateCurrency: Address
  fee: number
  tickSpacing: number
  hooks: Address
  hookData: Hex
}

const pathStep = (key: V4PoolKey, to: Address): PathKey => ({ intermediateCurrency: to, fee: key.fee, tickSpacing: key.tickSpacing, hooks: key.hooks, hookData: '0x' })

const quoterAbi = [{
  type: 'function', name: 'quoteExactInput', stateMutability: 'nonpayable',
  inputs: [{ name: 'params', type: 'tuple', components: [{ name: 'exactCurrency', type: 'address' }, { ...PATH_KEY, name: 'path' }, { name: 'exactAmount', type: 'uint128' }] }],
  outputs: [{ name: 'amountOut', type: 'uint256' }, { name: 'gasEstimate', type: 'uint256' }],
}] as const
const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])

/** multi-hop exact-input quote through the V4Quoter, 0 when a pool reverts */
export async function quoteExactInPath(client: PublicClient, currencyIn: Address, path: PathKey[], amountIn: bigint, quoter: Address = V4.quoter): Promise<bigint> {
  if (amountIn <= 0n || amountIn > MAX_UINT128) return 0n
  try {
    const { result } = await client.simulateContract({ address: quoter, abi: quoterAbi, functionName: 'quoteExactInput', args: [{ exactCurrency: currencyIn, path, exactAmount: amountIn }] })
    return result[0]
  } catch {
    return 0n
  }
}

const urExecute = (actions: number[], params: Hex[], deadline: bigint): Hex => {
  const input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [encodePacked(actions.map(() => 'uint8'), actions), params])
  return encodeFunctionData({ abi: urAbi, functionName: 'execute', args: [encodePacked(['uint8'], [V4_SWAP]), [input], deadline] })
}

const settleAll = (currency: Address, max: bigint): Hex => encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [currency, max])
const takeAll = (currency: Address, recipient: Address): Hex =>
  encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [currency, recipient, 0n]) // 0 = everything

/**
 * Universal Router call for a multi-hop exact-input swap (both URs on Elysium decode ExactInputParams WITH the
 * per-hop `minHopPriceX36` array, checked by eth_call on mainnet; empty = no per-hop floor):
 * SWAP_EXACT_IN{currencyIn, path, [], amountIn, minOut} -> SETTLE_ALL(currencyIn, amountIn) -> TAKE(out, recipient, all)
 */
export function v4PathSwapCall(currencyIn: Address, path: PathKey[], amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint): Hex {
  if (amountIn <= 0n || amountIn > MAX_UINT128) throw new Error('v4 path swap: amountIn out of range')
  if (minOut <= 0n || minOut > MAX_UINT128) throw new Error('v4 path swap: minOut must be set')
  if (path.length < 1) throw new Error('v4 path swap: empty path')
  const swap = encodeAbiParameters(
    [{
      type: 'tuple',
      components: [
        { name: 'currencyIn', type: 'address' }, { ...PATH_KEY, name: 'path' }, { name: 'minHopPriceX36', type: 'uint256[]' },
        { name: 'amountIn', type: 'uint128' }, { name: 'amountOutMinimum', type: 'uint128' },
      ],
    }],
    [{ currencyIn, path, minHopPriceX36: [], amountIn, amountOutMinimum: minOut }],
  )
  const out = path[path.length - 1].intermediateCurrency
  return urExecute([SWAP_EXACT_IN, SETTLE_ALL, TAKE], [swap, settleAll(currencyIn, amountIn), takeAll(out, recipient)], deadline)
}

const SENTINEL = 0x5e7714e15e7714e15e7714e15e7714e1n // < 2^128, unlikely anywhere else in the calldata

/**
 * Universal Router call for leg 2 of a two-leg order: SWAP_EXACT_IN_SINGLE with amountIn left for the adapter to write
 * (returned `amountOffset`), SETTLE_ALL(currencyIn, max = 2^128-1: the Permit2 allowance of exactly the leg-1 output is
 * the real cap), TAKE everything to `recipient`.
 */
export function v4SingleSwapLeg2(key: V4PoolKey, zeroForOne: boolean, minOut: bigint, recipient: Address, deadline: bigint): { callData: Hex; amountOffset: bigint } {
  if (minOut <= 0n || minOut > MAX_UINT128) throw new Error('v4 leg 2: minOut must be set')
  const currencyIn = zeroForOne ? key.currency0 : key.currency1
  const currencyOut = zeroForOne ? key.currency1 : key.currency0
  const swap = encodeAbiParameters(
    [{
      type: 'tuple',
      components: [
        { ...POOL_KEY, name: 'poolKey' }, { name: 'zeroForOne', type: 'bool' }, { name: 'amountIn', type: 'uint128' },
        { name: 'amountOutMinimum', type: 'uint128' }, { name: 'minHopPriceX36', type: 'uint256' }, { name: 'hookData', type: 'bytes' },
      ],
    }],
    [{ poolKey: key, zeroForOne, amountIn: SENTINEL, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: '0x' }],
  )
  const data = urExecute([SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE], [swap, settleAll(currencyIn, MAX_UINT128), takeAll(currencyOut, recipient)], deadline)
  const word = SENTINEL.toString(16).padStart(64, '0')
  const at = data.indexOf(word, 2)
  if (at < 0 || data.indexOf(word, at + 64) >= 0 || (at - 2) % 2 !== 0) throw new Error('v4 leg 2: amount word not unique')
  return { callData: (data.slice(0, at) + '0'.repeat(64) + data.slice(at + 64)) as Hex, amountOffset: BigInt((at - 2) / 2) }
}

export interface TwoHopV4Candidate {
  pool: LaunchPool
  bridge: V4Bridge
}

/** launch pools of `token` paired with a bridge asset, on the two-hop launchpads (extsload only) */
export async function findTwoHopPools(client: PublicClient, token: Address, launchpads: readonly V4Launchpad[] = TWO_HOP_LAUNCHPADS): Promise<TwoHopV4Candidate[]> {
  const res = await Promise.all(launchpads.map(async (lp) => {
    const bridges = V4_BRIDGES.filter((b) => lp.quotes.some((q) => isAddressEqual(q, b.quote)))
    if (!bridges.length) return []
    const pools = await findLaunchPools(client, lp, token, bridges.map((b) => b.quote)).catch(() => [] as LaunchPool[])
    return pools.map((pool) => ({ pool, bridge: bridges.find((b) => isAddressEqual(b.quote, pool.quote))! }))
  }))
  return res.flat()
}

/** the adapter execution of route A for one candidate (exported for tests) */
export function v4TwoHopExecution(c: TwoHopV4Candidate, buy: boolean, amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint): RouteExecution {
  const { pool, bridge } = c
  const path = buy
    ? [pathStep(bridge.key, bridge.quote), pathStep(pool.key, pool.token)]
    : [pathStep(pool.key, bridge.quote), pathStep(bridge.key, NATIVE_HYPE)]
  return {
    target: getAddress(V4.universalRouter),
    callData: v4PathSwapCall(buy ? NATIVE_HYPE : pool.token, path, amountIn, minOut, recipient, deadline),
    nativeIn: buy, nativeOut: !buy, usePermit2: !buy,
  }
}

/** the adapter execution of route B (Ramses leg + Universal Router leg, two-leg order; exported for tests) */
export function ramsesV4TwoHopExecution(
  c: TwoHopV4Candidate, q: { tickSpacing: number; mid: bigint; out: bigint }, buy: boolean, amountIn: bigint, whype: Address,
  minOut: bigint, recipient: Address, deadline: bigint,
): RouteExecution {
  const { pool } = c
  const midMin = q.out > 0n ? (q.mid * minOut) / q.out : 0n
  const quoteIs0 = isAddressEqual(pool.key.currency0, pool.quote)
  if (buy) {
    const leg2 = v4SingleSwapLeg2(pool.key, quoteIs0, minOut, recipient, deadline)
    return {
      target: getAddress(RAMSES.router),
      callData: ramsesCall({ tokenIn: whype, tokenOut: pool.quote, tickSpacing: q.tickSpacing, recipient, deadline, amountIn, minOut: midMin }),
      nativeIn: false, nativeOut: false, usePermit2: false,
      mid: getAddress(pool.quote), target2: getAddress(V4.universalRouter), callData2: leg2.callData, amountOffset2: leg2.amountOffset,
      usePermit2Leg2: true,
    }
  }
  // sell: leg 1 is a plain v4 single swap (amount known), paid through Permit2 like any UR route
  const leg1 = v4SingleSwapLeg2(pool.key, !quoteIs0, midMin > 0n ? midMin : 1n, recipient, deadline)
  const word = amountIn.toString(16).padStart(64, '0')
  const o = 2 + Number(leg1.amountOffset) * 2
  return {
    target: getAddress(V4.universalRouter),
    callData: (leg1.callData.slice(0, o) + word + leg1.callData.slice(o + 64)) as Hex,
    nativeIn: false, nativeOut: false, usePermit2: true,
    mid: getAddress(pool.quote), target2: getAddress(RAMSES.router),
    callData2: ramsesCall({ tokenIn: pool.quote, tokenOut: whype, tickSpacing: q.tickSpacing, recipient, deadline, amountIn: 0n, minOut }),
    amountOffset2: RAMSES_AMOUNT_IN_OFFSET,
  }
}

/** WHYPE <-> launch routes via KNTQ / VOLTA for Ascend and Volta launches (A and B), best first */
export async function v4TwoHopRoutes(opts: {
  client: PublicClient
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  whype: Address
  launchpads?: readonly V4Launchpad[]
  /** include route B (needs the Ramses router whitelisted on the adapter; default true) */
  ramses?: boolean
}): Promise<Route[]> {
  const { client, amountIn } = opts
  const tokenIn = getAddress(opts.tokenIn)
  const tokenOut = getAddress(opts.tokenOut)
  const whype = getAddress(opts.whype)
  const buy = isAddressEqual(tokenIn, whype)
  if (!buy && !isAddressEqual(tokenOut, whype)) return []
  const token = buy ? tokenOut : tokenIn
  if (V4_BRIDGES.some((b) => isAddressEqual(b.quote, token))) return []
  const useRamses = opts.ramses ?? true
  // round 1: recognition (remembered per quote client for a few minutes, quoteCache.ts), then only for a token that has
  // such pools: for buys the Ramses WHYPE -> bridge asset quotes
  const cands = await findTwoHopPools(client, token, opts.launchpads)
  if (!cands.length) return []
  const ramsesBuy = buy && useRamses
    ? await Promise.all(V4_BRIDGES.map((b) => quoteMontraVia(client, { token: b.quote, buy: true, amountIn, whype }).catch(() => null)))
    : ([] as null[])
  const routes: Route[] = []
  const base = { tokenIn, tokenOut, amountIn }
  await Promise.all(cands.map(async (c) => {
    const { pool, bridge } = c
    const name = `${pool.launchpad.name} ${buy ? 'buy' : 'sell'} via ${bridge.symbol}`
    const extra = { launchPool: { launchpad: pool.launchpad.id, poolId: poolId(pool.key), key: pool.key, bridge: bridge.symbol } }
    const tasks: Promise<void>[] = []
    // A: one Universal Router call through both v4 pools
    const path = buy
      ? [pathStep(bridge.key, bridge.quote), pathStep(pool.key, pool.token)]
      : [pathStep(pool.key, bridge.quote), pathStep(bridge.key, NATIVE_HYPE)]
    const quoteA = () => quoteExactInPath(client, buy ? NATIVE_HYPE : pool.token, path, amountIn)
    tasks.push(quoteA().then((out) => {
      if (out <= 0n) return
      const r: Route = {
        venue: 'v4-2hop', ...base, amountOut: out, description: `${name} (Universal Router, both v4 pools)`,
        build: (minOut, recipient, deadline) => v4TwoHopExecution(c, buy, amountIn, minOut, recipient, deadline),
        // one quoter call through the same two pools
        requote: async () => withOut(r, await quoteA()),
        ...extra,
      } as Route
      routes.push(r)
    }))
    // B: Ramses leg + Universal Router leg (two-leg order)
    if (useRamses) {
      const quoteIs0 = isAddressEqual(pool.key.currency0, pool.quote)
      tasks.push((async () => {
        let q: { tickSpacing: number; mid: bigint; out: bigint } | null = null
        if (buy) {
          const r = ramsesBuy[V4_BRIDGES.indexOf(bridge)]
          if (!r || r.directOut <= 0n) return
          const out = await quoteExactIn(client, pool.key, quoteIs0, r.directOut)
          q = { tickSpacing: r.directTickSpacing, mid: r.directOut, out }
        } else {
          const mid = await quoteExactIn(client, pool.key, !quoteIs0, amountIn)
          if (mid <= 0n) return
          const r = await quoteMontraVia(client, { token: pool.quote, buy: false, amountIn: mid, whype }).catch(() => null)
          if (!r || r.directOut <= 0n) return
          q = { tickSpacing: r.directTickSpacing, mid, out: r.directOut }
        }
        if (!q || q.out <= 0n) return
        const qq = q
        routes.push({
          venue: 'ramses-v4-2hop', ...base, amountOut: qq.out, description: `${name} (Ramses v3 + Universal Router, one transaction)`,
          build: (minOut, recipient, deadline) => ramsesV4TwoHopExecution(c, qq, buy, amountIn, whype, minOut, recipient, deadline),
          ...extra,
        } as Route)
      })().catch(() => {}))
    }
    await Promise.all(tasks)
  }))
  return routes.sort((a, b) => (a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0))
}
