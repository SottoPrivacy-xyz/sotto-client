import {
  encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, isAddressEqual, keccak256, parseAbi,
  type Address, type Hex, type PublicClient,
} from 'viem'
import type { Route, RouteExecution } from '../uniswap'
import { discovered, withOut, DISCOVERY_TTL_MS } from '../quoteCache'

/**
 * Uniswap v4 launch pools traded through the Universal Router (command V4_SWAP).
 *
 * Most launchpads on Elysium (Ascend, Volta, ElysPump v3, BOXA v2, ...) do not run a separate bonding-curve contract:
 * a launch is a one-sided Uniswap v4 pool on the official PoolManager whose hook is the launchpad (it owns the
 * liquidity and charges the launch's fees). From the first block such a pool trades through any v4 router, so the
 * SwapAdapter reaches it through the Universal Router, which is already a whitelisted target: no launchpad contract is
 * ever whitelisted, approved or called directly, and the hook only sees the router as the swap sender.
 *
 * Quotes are on-chain (`V4Quoter.quoteExactInputSingle`, eth_call), recognition is on-chain (`PoolManager.extsload` of
 * the pool's slot0 for the launchpad's pool key): no HTTP at click.
 */
export const V4 = {
  poolManager: '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1',
  quoter: '0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5', // V4Quoter on Elysium, poolManager() = the PoolManager above
  /**
   * Universal Router 2.1.2 (the one uniswap.ts uses; already a whitelisted adapter target). Both URs on Elysium
   * (also 2.2.0 at 0x1B341FDD55d56F8E08409A2C25DDFad93Eb03C1a) are wired to the PoolManager above and decode
   * ExactInputSingleParams WITH the per-hop `minHopPriceX36` field; checked on a mainnet fork for both
   * (scripts/launchpads-fork.ts, UR=... to switch). An encoding without that field only "works" by accident on pools
   * whose currency0 is native HYPE, so never drop it.
   */
  universalRouter: '0xA13f7611115752DEB2B13813BDDE16A5073e4b45',
} as const

export const NATIVE_HYPE: Address = '0x0000000000000000000000000000000000000000'

export interface V4PoolKey {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}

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

const quoterAbi = [
  {
    type: 'function',
    name: 'quoteExactInputSingle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { ...POOL_KEY, name: 'poolKey' },
          { name: 'zeroForOne', type: 'bool' },
          { name: 'exactAmount', type: 'uint128' },
          { name: 'hookData', type: 'bytes' },
        ],
      },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const

const pmAbi = parseAbi(['function extsload(bytes32 slot) view returns (bytes32)'])
const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])

// Universal Router command and v4-periphery actions (Actions.sol)
export const V4_SWAP = 0x10
export const SWAP_EXACT_IN_SINGLE = 0x06
export const SETTLE_ALL = 0x0c
export const TAKE = 0x0e
/** PoolManager storage slot of `mapping(PoolId => Pool.State) _pools` (StateLibrary.POOLS_SLOT) */
const POOLS_SLOT = 6n

/** v4 sorts currencies by address; native HYPE (address 0) is always currency0 */
export function sortedKey(a: Address, b: Address, fee: number, tickSpacing: number, hooks: Address): V4PoolKey {
  const [c0, c1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a]
  return { currency0: getAddress(c0), currency1: getAddress(c1), fee, tickSpacing, hooks: getAddress(hooks) }
}

export function poolId(key: V4PoolKey): Hex {
  return keccak256(encodeAbiParameters([POOL_KEY], [key]))
}

/** storage slot of the pool's slot0 (sqrtPriceX96 in the low 160 bits, 0 = not initialized) */
export function slot0Slot(id: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [id, POOLS_SLOT]))
}

export async function isInitialized(client: PublicClient, key: V4PoolKey, poolManager: Address = V4.poolManager): Promise<boolean> {
  const word = await client.readContract({ address: poolManager, abi: pmAbi, functionName: 'extsload', args: [slot0Slot(poolId(key))] })
  return (BigInt(word) & ((1n << 160n) - 1n)) !== 0n
}

/**
 * Where the V4Quoter runtime code patched for another PoolManager is injected (eth_call state override, never
 * deployed). Launchpads running their own PoolManager (ElysPump / Nectar, LaunchCraft) have no quoter of their own;
 * the official V4Quoter's only PoolManager reference is its immutable `poolManager`, so its code with that address
 * replaced quotes the other PoolManager exactly like the official one (checked on mainnet, 2026-12-02).
 */
export const PATCHED_QUOTER_ADDRESS: Address = '0x0000000000000000000000000000000000c0dE45'

/** the official V4Quoter's runtime code with `poolManager` in place of the official PoolManager (one getCode, cached) */
export async function patchedQuoterCode(client: PublicClient, poolManager: Address): Promise<Hex> {
  const code = await discovered(client, 'v4-quoter-code', 60 * 60_000, async () => {
    const c = await client.getCode({ address: V4.quoter })
    if (!c || c === '0x') throw new Error('V4Quoter: no code')
    return c.toLowerCase() as Hex
  })
  const official = V4.poolManager.slice(2).toLowerCase()
  if (!code.includes(official)) throw new Error('V4Quoter: no PoolManager immutable to patch')
  return code.split(official).join(poolManager.slice(2).toLowerCase()) as Hex
}

/** quote options for pools outside the official PoolManager or whose hook reads hookData */
export interface V4QuoteOptions {
  /** PoolManager of the pool (default: the official one; another one is quoted through the patched quoter) */
  poolManager?: Address
  hookData?: Hex
}

/** exact-input quote, 0 when the pool reverts (anti-snipe cap, paused launch, no liquidity, ...) */
export async function quoteExactIn(
  client: PublicClient, key: V4PoolKey, zeroForOne: boolean, amountIn: bigint, quoter: Address = V4.quoter, opts: V4QuoteOptions = {},
): Promise<bigint> {
  if (amountIn <= 0n || amountIn >= 1n << 128n) return 0n
  try {
    const pm = opts.poolManager ?? V4.poolManager
    const own = isAddressEqual(pm, V4.poolManager)
    const { result } = await client.simulateContract({
      address: own ? quoter : PATCHED_QUOTER_ADDRESS, abi: quoterAbi, functionName: 'quoteExactInputSingle',
      args: [{ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: opts.hookData ?? '0x' }],
      ...(own ? {} : { stateOverride: [{ address: PATCHED_QUOTER_ADDRESS, code: await patchedQuoterCode(client, pm) }] }),
    })
    return result[0]
  } catch {
    return 0n
  }
}

/**
 * Universal Router `execute` for one exact-input swap in `key`:
 *   SWAP_EXACT_IN_SINGLE(amountIn, amountOutMinimum = minOut) -> SETTLE_ALL(input, max = amountIn) -> TAKE(output, recipient, all)
 * ERC-20 input is paid by the caller through Permit2 (the SwapAdapter's usePermit2 path); native HYPE input is paid from
 * the call's value. The router ends the call holding nothing: the whole input is settled, the whole output taken.
 */
export function v4SwapCall(key: V4PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint): Hex {
  if (amountIn <= 0n || amountIn >= 1n << 128n) throw new Error('v4 swap: amountIn out of range')
  if (minOut <= 0n || minOut >= 1n << 128n) throw new Error('v4 swap: minOut must be set')
  if (isAddressEqual(recipient, NATIVE_HYPE)) throw new Error('v4 swap: recipient required')
  const currencyIn = zeroForOne ? key.currency0 : key.currency1
  const currencyOut = zeroForOne ? key.currency1 : key.currency0
  const swap = encodeAbiParameters(
    [{
      type: 'tuple',
      components: [
        { ...POOL_KEY, name: 'poolKey' },
        { name: 'zeroForOne', type: 'bool' },
        { name: 'amountIn', type: 'uint128' },
        { name: 'amountOutMinimum', type: 'uint128' },
        { name: 'minHopPriceX36', type: 'uint256' }, // v4-periphery per-hop price floor, 0 = off
        { name: 'hookData', type: 'bytes' },
      ],
    }],
    [{ poolKey: key, zeroForOne, amountIn, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: '0x' }],
  )
  const settle = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [currencyIn, amountIn])
  const take = encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [currencyOut, recipient, 0n]) // 0 = OPEN_DELTA: all of it
  const actions = encodePacked(['uint8', 'uint8', 'uint8'], [SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE])
  const input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, [swap, settle, take]])
  return encodeFunctionData({ abi: urAbi, functionName: 'execute', args: [encodePacked(['uint8'], [V4_SWAP]), [input], deadline] })
}

/** the SwapAdapter execution for a launch-pool swap (`recipient` must be the adapter) */
export function v4Execution(key: V4PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint, router: Address = V4.universalRouter): RouteExecution {
  const currencyIn = zeroForOne ? key.currency0 : key.currency1
  const currencyOut = zeroForOne ? key.currency1 : key.currency0
  const nativeIn = isAddressEqual(currencyIn, NATIVE_HYPE)
  return {
    target: router,
    callData: v4SwapCall(key, zeroForOne, amountIn, minOut, recipient, deadline),
    nativeIn,
    nativeOut: isAddressEqual(currencyOut, NATIVE_HYPE),
    usePermit2: !nativeIn,
  }
}

/** Launchpad whose launches are Uniswap v4 pools on the official PoolManager, all with one (fee, tickSpacing, hook) shape */
export interface V4Launchpad {
  id: string
  name: string
  url: string
  /** every launch pool uses one of these hooks (current first) */
  hooks: Address[]
  /** pool fee field (0x800000 = dynamic fee set by the hook) */
  fee: number
  tickSpacing: number
  /** pair assets the launchpad allows; NATIVE_HYPE = native HYPE */
  quotes: Address[]
  /** PoolManager of the launch pools (default: the official one, V4.poolManager) */
  poolManager?: Address
  /** Universal Router bound to that PoolManager = the adapter target (default: V4.universalRouter, whitelisted) */
  router?: Address
}

export interface LaunchPool {
  launchpad: V4Launchpad
  key: V4PoolKey
  token: Address
  quote: Address
}

/**
 * The launch pools of `token` on `lp` paired with any of `quotes` (on-chain: one extsload per candidate key).
 * Recognition is by pool key, which commits to the launchpad's hook address.
 */
export async function findLaunchPools(client: PublicClient, lp: V4Launchpad, token: Address, quotes: Address[] = lp.quotes): Promise<LaunchPool[]> {
  // pool existence changes rarely (a new launch pool): found pools are remembered per quote client for a few minutes
  // (quoteCache.ts). "No pool" only for NO_POOL_TTL_MS: a token quoted just before its launch pool exists (sniping
  // a launch, launchWatch.ts) must find the pool within seconds, not minutes.
  const k = `launch-pools:${lp.id}:${token.toLowerCase()}:${quotes.map((q) => q.toLowerCase()).join(',')}`
  return discovered(client, `${k}:any`, NO_POOL_TTL_MS, () =>
    discovered(client, k, DISCOVERY_TTL_MS, () => findLaunchPoolsNow(client, lp, token, quotes), { keep: (v) => v.length > 0 }),
  )
}

/** how long "this token has no launch pool" is remembered (found pools: DISCOVERY_TTL_MS) */
export const NO_POOL_TTL_MS = 3_000

async function findLaunchPoolsNow(client: PublicClient, lp: V4Launchpad, token: Address, quotes: Address[]): Promise<LaunchPool[]> {
  const candidates: LaunchPool[] = []
  for (const hook of lp.hooks) {
    for (const q of quotes) {
      if (!lp.quotes.some((x) => isAddressEqual(x, q)) || isAddressEqual(q, token)) continue
      candidates.push({ launchpad: lp, key: sortedKey(q, token, lp.fee, lp.tickSpacing, hook), token: getAddress(token), quote: getAddress(q) })
    }
  }
  const live = await Promise.all(candidates.map((c) => isInitialized(client, c.key, lp.poolManager ?? V4.poolManager).catch(() => false)))
  return candidates.filter((_, i) => live[i])
}

/**
 * Exact-input routes between `tokenIn` and `tokenOut` through `lp`'s launch pools. WHYPE on our side also matches pools
 * paired with native HYPE (the adapter unwraps / wraps: nativeIn / nativeOut).
 */
export async function launchpadRoutes(opts: {
  client: PublicClient
  launchpad: V4Launchpad
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  whype: Address
}): Promise<Route[]> {
  const { client, launchpad: lp, amountIn } = opts
  const tokenIn = getAddress(opts.tokenIn)
  const tokenOut = getAddress(opts.tokenOut)
  const whype = getAddress(opts.whype)
  const quoteSides = (a: Address): Address[] => {
    const q: Address[] = []
    if (lp.quotes.some((x) => isAddressEqual(x, a))) q.push(a)
    if (isAddressEqual(a, whype) && lp.quotes.some((x) => isAddressEqual(x, NATIVE_HYPE))) q.push(NATIVE_HYPE)
    return q
  }
  const routes: Route[] = []
  // buy: tokenIn is a pair asset, tokenOut the launch; sell: the reverse
  for (const buy of [true, false]) {
    const quoteSide = buy ? tokenIn : tokenOut
    const token = buy ? tokenOut : tokenIn
    const quotes = quoteSides(quoteSide)
    if (!quotes.length) continue
    const pools = await findLaunchPools(client, lp, token, quotes).catch(() => [] as LaunchPool[])
    for (const p of pools) {
      const zeroForOne = isAddressEqual(buy ? p.quote : p.token, p.key.currency0)
      const qo: V4QuoteOptions = { poolManager: lp.poolManager }
      const amountOut = await quoteExactIn(client, p.key, zeroForOne, amountIn, V4.quoter, qo)
      if (amountOut <= 0n) continue
      const key = p.key
      const router = lp.router ?? V4.universalRouter
      const r: Route = {
        venue: lp.id as any,
        description: `${lp.name} ${buy ? 'buy' : 'sell'}${isAddressEqual(p.quote, NATIVE_HYPE) ? '' : ` (${isAddressEqual(p.quote, whype) ? 'WHYPE' : p.quote.slice(0, 6)} pool)`}`,
        tokenIn, tokenOut, amountIn, amountOut,
        build: (minOut, recipient, deadline) => v4Execution(key, zeroForOne, amountIn, minOut, recipient, deadline, router),
        // one quoter call for the same pool
        requote: async () => withOut(r, await quoteExactIn(client, key, zeroForOne, amountIn, V4.quoter, qo)),
        ...({ launchPool: { launchpad: lp.id, poolId: poolId(key), key } } as object),
      } as Route
      routes.push(r)
    }
  }
  return routes
}
