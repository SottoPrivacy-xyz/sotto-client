import { encodeAbiParameters, encodeFunctionData, getAddress, isAddressEqual, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import type { Route, RouteExecution } from '../uniswap'
import { discovered, withOut } from '../quoteCache'
import { NATIVE_HYPE, V4, isInitialized, launchpadRoutes, poolId, quoteExactIn, sortedKey, type V4Launchpad, type V4PoolKey } from './v4'

/**
 * Launchpads whose trades the DEPLOYED swap adapters could execute, but only after the owner allowlists one more target
 * (`setTarget(target, true)` on VaultSwapAdapter and TicketSwapAdapter).
 * Off by default: a venue is used only when `isTarget(target)` is true on every adapter given (read on chain, cached
 * for a minute), so nothing changes until the owner acts, and an un-allowlisted route can never reach a relayer.
 *
 * Research of 2026-12-02. Every path below was run against mainnet state with eth_call
 * through a contract that mimics the adapter (exact input, balance-diff output, native leftover check), not through
 * the adapter itself.
 */

const WHYPE: Address = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81'
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'
const KNTQ: Address = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0'

export interface PendingLaunchpad {
  id: string
  name: string
  /** the contract to allowlist on both swap adapters; the adapter calls it with the route's calldata */
  target: Address
  /** target source verified on the Elysium explorer */
  verified: boolean
  /** what one allowlisting enables, and what it cannot do */
  note: string
  /** exact-input routes (empty when the token / pair is not this launchpad's) */
  routes(opts: { client: PublicClient; tokenIn: Address; tokenOut: Address; amountIn: bigint; whype: Address }): Promise<Route[]>
}

// ------------------------------------------------------------------------------------------------ ElysPump / Nectar

/**
 * The Universal Router bound to the ElysPump PoolManager 0x5fb0...9600 (verified UniversalRouter source, standard
 * Uniswap code, no owner; constructor: Permit2, WHYPE, ElysPump's v2 / v3 factories, v4PoolManager = 0x5fb0...9600).
 * Same calldata as the official UR (V4_SWAP with minHopPriceX36), checked by eth_call round trip on 2026-12-02.
 */
export const ELYSPUMP_UNIVERSAL_ROUTER: Address = '0x751Cefb96AC88DB5327D39E0FBdd5d882d80b430'
export const ELYSPUMP_POOL_MANAGER: Address = '0x5fb015a49f5b35073f9Ce01C2aDb287A75F89600'

/** ElysPump v2 launches: own PoolManager, hook 0xe11c...20cc, native HYPE / token, fee 0, tick spacing 200 (326 pools) */
export const ELYSPUMP: V4Launchpad = {
  id: 'elyspump',
  name: 'ElysPump',
  url: '',
  hooks: ['0xe11CaFA5901B0aaB51eB78251488400f9e4320Cc'],
  fee: 0,
  tickSpacing: 200,
  quotes: [NATIVE_HYPE],
  poolManager: ELYSPUMP_POOL_MANAGER,
  router: ELYSPUMP_UNIVERSAL_ROUTER,
}

/**
 * Nectar (thenectar.fun) graduated coins: Nectar's bonding curve (upgradeable proxy 0x3102...75F4, unverified) graduates
 * a coin into a v4 pool on the ElysPump PoolManager with Nectar's pool hook (0x5307...20Cc); $NECTAR itself trades in a
 * WHYPE pool with hook 0xd2f2...60Cc. Fee 0, tick spacing 200. Only the graduated pools are reachable (same target as
 * ElysPump); the curve is not.
 */
export const NECTAR: V4Launchpad = {
  id: 'nectar',
  name: 'Nectar',
  url: 'https://thenectar.fun',
  hooks: ['0x5307a1C5551cFb8279BF020298F0449672a520Cc', '0xd2f2594637cD6EcA060E439f517D42C4488C60Cc'],
  fee: 0,
  tickSpacing: 200,
  quotes: [WHYPE, USDC, KNTQ],
  poolManager: ELYSPUMP_POOL_MANAGER,
  router: ELYSPUMP_UNIVERSAL_ROUTER,
}

function v4Pending(lp: V4Launchpad, verified: boolean, note: string): PendingLaunchpad {
  return {
    id: lp.id, name: lp.name, target: lp.router!, verified, note,
    routes: ({ client, tokenIn, tokenOut, amountIn, whype }) => launchpadRoutes({ client, launchpad: lp, tokenIn, tokenOut, amountIn, whype }),
  }
}

// ------------------------------------------------------------------------------------------------ LaunchCraft

/** LaunchCraft (uselaunchcraft.xyz): own PoolManager, verified LaunchcraftRouter / LaunchcraftHook / LaunchFactory */
export const LAUNCHCRAFT = {
  router: '0x26Ff15e4c3F09F8924a5145e2Ad2108Bef2433ce',
  poolManager: '0xe5bdc9A87b54ac1624cb51095Dc86636378c4fb6',
  hook: '0x56b0c93965Ec2107060dDBE2285f920019bce0cc',
  factory: '0x36Cb8943A1F0c544cd49F47Ad346f76Db6c05b49',
  fee: 0,
  tickSpacing: 200,
  /**
   * The highest hook fee (bps) a trade accepts, passed to the router and the hook. 1% base + up to 9% creator fee =
   * 10%; the anti-snipe fee (99% decaying over the first seconds) is above it, so those swaps revert (no route).
   */
  maxFeeBps: 1000,
} as const

const launchcraftAbi = parseAbi([
  'function buy(address token, uint256 minTokensOut, uint16 maxFeeBps, address recipient, uint256 deadline, address referrer) payable returns (uint256 tokensOut)',
  'function sell(address token, uint256 tokensIn, uint256 minHypeOut, uint16 maxFeeBps, address recipient, uint256 deadline, address referrer) returns (uint256 hypeOut)',
  'function interfaceFeeBps() view returns (uint16)',
])

export function launchcraftKey(token: Address): V4PoolKey {
  return sortedKey(NATIVE_HYPE, token, LAUNCHCRAFT.fee, LAUNCHCRAFT.tickSpacing, LAUNCHCRAFT.hook)
}

/** hookData the router passes (abi.encode(uint256 maxFeeBps, address payer)); the payer only matters for whitelists */
const launchcraftHookData = (payer: Address = NATIVE_HYPE): Hex =>
  encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], [BigInt(LAUNCHCRAFT.maxFeeBps), payer])

/**
 * LaunchCraft exact-input quote through its router: the router's interface fee (<= 2%, owner-set) comes off the HYPE
 * side (before a buy, after a sell); the pool leg is quoted by the patched V4Quoter on LaunchCraft's PoolManager.
 */
export async function quoteLaunchcraft(client: PublicClient, token: Address, buy: boolean, amountIn: bigint): Promise<bigint> {
  if (amountIn <= 0n) return 0n
  const bps = BigInt(await client.readContract({ address: LAUNCHCRAFT.router, abi: launchcraftAbi, functionName: 'interfaceFeeBps' }))
  const opts = { poolManager: LAUNCHCRAFT.poolManager, hookData: launchcraftHookData() }
  if (buy) return quoteExactIn(client, launchcraftKey(token), true, amountIn - (amountIn * bps) / 10_000n, V4.quoter, opts)
  const gross = await quoteExactIn(client, launchcraftKey(token), false, amountIn, V4.quoter, opts)
  return gross - (gross * bps) / 10_000n
}

/** adapter execution: buy = native HYPE in (adapter unwraps WHYPE), sell = plain approve of the token, HYPE out */
export function launchcraftExecution(token: Address, buy: boolean, amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint): RouteExecution {
  if (minOut <= 0n) throw new Error('launchcraft: minOut must be set')
  if (isAddressEqual(recipient, NATIVE_HYPE)) throw new Error('launchcraft: recipient required')
  const callData = buy
    ? encodeFunctionData({ abi: launchcraftAbi, functionName: 'buy', args: [token, minOut, LAUNCHCRAFT.maxFeeBps, recipient, deadline, NATIVE_HYPE] })
    : encodeFunctionData({ abi: launchcraftAbi, functionName: 'sell', args: [token, amountIn, minOut, LAUNCHCRAFT.maxFeeBps, recipient, deadline, NATIVE_HYPE] })
  return { target: LAUNCHCRAFT.router, callData, nativeIn: buy, nativeOut: !buy, usePermit2: false }
}

const launchcraftPending: PendingLaunchpad = {
  id: 'launchcraft', name: 'LaunchCraft', target: LAUNCHCRAFT.router, verified: true,
  note: 'LaunchcraftRouter (verified): buys and sells of every LaunchCraft launch, its own PoolManager',
  async routes({ client, tokenIn, tokenOut, amountIn, whype }) {
    const buy = isAddressEqual(tokenIn, whype)
    if (!buy && !isAddressEqual(tokenOut, whype)) return []
    const token = getAddress(buy ? tokenOut : tokenIn)
    if (!(await isInitialized(client, launchcraftKey(token), LAUNCHCRAFT.poolManager).catch(() => false))) return []
    const amountOut = await quoteLaunchcraft(client, token, buy, amountIn).catch(() => 0n)
    if (amountOut <= 0n) return []
    const r: Route = {
      venue: 'launchcraft' as any,
      description: `LaunchCraft ${buy ? 'buy' : 'sell'}`,
      tokenIn: getAddress(tokenIn), tokenOut: getAddress(tokenOut), amountIn, amountOut,
      build: (minOut, recipient, deadline) => launchcraftExecution(token, buy, amountIn, minOut, recipient, deadline),
      requote: async () => withOut(r, await quoteLaunchcraft(client, token, buy, amountIn).catch(() => 0n)),
      ...({ launchPool: { launchpad: 'launchcraft', poolId: poolId(launchcraftKey(token)), key: launchcraftKey(token) } } as object),
    } as Route
    return [r]
  },
}

// ------------------------------------------------------------------------------------------------ Obol curve (sells only)

/**
 * Obol's current pad (unverified, owner = an EOA): bonding curve `buy(coin, amountIn, minOut, deadline)` (payable,
 * msg.value must equal amountIn) and `sell(coin, amountIn, minOut, deadline)` (pulls the coin with transferFrom, pays
 * native HYPE to msg.sender), quotes `quoteBuy` / `quoteSell`.
 *
 * BUYS CANNOT GO THROUGH THE ADAPTERS: every curve buy refunds 1 wei of HYPE (24 of 24 amounts tried on mainnet state),
 * and the adapter reverts a nativeIn swap that leaves any HYPE behind ("native leftover"). Only sells of coins still
 * on the curve would work after allowlisting. Graduated coins trade in a v4 pool (launchpads.ts, OBOL, integrated).
 */
export const OBOL_PAD: Address = '0x4De07902f28D00736E29AA5739deA2D4ce98aACC'

const obolAbi = parseAbi([
  'function coins(address coin) view returns (address a, address b, address poolManager, uint256 c, uint256 d, uint256 e, uint256 f, uint256 g, uint256 h)',
  'function quoteSell(address coin, uint256 amountIn) view returns (uint256 amountOut, uint256 fee)',
  'function sell(address coin, uint256 amountIn, uint256 minOut, uint256 deadline)',
])

/** 'curve' = an Obol coin still on the bonding curve, 'graduated' = it trades in its v4 pool, null = not an Obol coin */
export async function obolCoinState(client: PublicClient, token: Address): Promise<'curve' | 'graduated' | null> {
  const c = await client.readContract({ address: OBOL_PAD, abi: obolAbi, functionName: 'coins', args: [token] })
  if (isAddressEqual(c[0], NATIVE_HYPE)) return null
  return isAddressEqual(c[2], NATIVE_HYPE) ? 'curve' : 'graduated'
}

export function obolSellExecution(token: Address, amountIn: bigint, minOut: bigint, deadline: bigint): RouteExecution {
  if (minOut <= 0n) throw new Error('obol: minOut must be set')
  return {
    target: OBOL_PAD,
    callData: encodeFunctionData({ abi: obolAbi, functionName: 'sell', args: [token, amountIn, minOut, deadline] }),
    nativeIn: false, nativeOut: true, usePermit2: false,
  }
}

const obolCurvePending: PendingLaunchpad = {
  id: 'obol-curve', name: 'Obol (curve)', target: OBOL_PAD, verified: false,
  note: 'Obol pad (unverified): SELLS of coins still on the curve only; curve buys refund 1 wei and revert in the adapter',
  async routes({ client, tokenIn, tokenOut, amountIn, whype }) {
    if (!isAddressEqual(tokenOut, whype) || amountIn <= 0n) return []
    const token = getAddress(tokenIn)
    if ((await obolCoinState(client, token).catch(() => null)) !== 'curve') return []
    const q = async () => (await client.readContract({ address: OBOL_PAD, abi: obolAbi, functionName: 'quoteSell', args: [token, amountIn] }).catch(() => [0n, 0n] as const))[0]
    const amountOut = await q()
    if (amountOut <= 0n) return []
    const r: Route = {
      venue: 'obol-curve' as any,
      description: 'Obol curve sell',
      tokenIn: token, tokenOut: getAddress(tokenOut), amountIn, amountOut,
      build: (minOut, _recipient, deadline) => obolSellExecution(token, amountIn, minOut, deadline), // pays msg.sender = the adapter
      requote: async () => withOut(r, await q()),
    } as Route
    return [r]
  },
}

// ------------------------------------------------------------------------------------------------ registry

/** venues waiting for an owner allowlist, off until `isTarget(target)` is true */
export const PENDING_ALLOWLIST_LAUNCHPADS: readonly PendingLaunchpad[] = [
  v4Pending(ELYSPUMP, true, 'ElysPump Universal Router (verified Uniswap code): every pool on the ElysPump PoolManager (ElysPump v2 launches)'),
  v4Pending(NECTAR, true, 'same target as ElysPump: Nectar coins after graduation (pools on the ElysPump PoolManager)'),
  launchcraftPending,
  obolCurvePending,
]

const isTargetAbi = parseAbi(['function isTarget(address) view returns (bool)'])

/** true when `target` is allowlisted on every adapter (one eth_call each, remembered for a minute per client) */
export async function isAllowlisted(client: PublicClient, target: Address, adapters: readonly Address[]): Promise<boolean> {
  if (!adapters.length) return false
  const k = `is-target:${target.toLowerCase()}:${adapters.map((a) => a.toLowerCase()).join(',')}`
  return discovered(client, k, 60_000, async () => {
    const res = await Promise.all(adapters.map((a) => client.readContract({ address: a, abi: isTargetAbi, functionName: 'isTarget', args: [target] }).catch(() => false)))
    return res.every(Boolean)
  })
}

/** the pending launchpads whose target is allowlisted on every adapter given */
export async function enabledPendingLaunchpads(client: PublicClient, adapters: readonly Address[], list: readonly PendingLaunchpad[] = PENDING_ALLOWLIST_LAUNCHPADS): Promise<PendingLaunchpad[]> {
  const on = await Promise.all(list.map((p) => isAllowlisted(client, p.target, adapters).catch(() => false)))
  return list.filter((_, i) => on[i])
}

/** exact-input routes through the enabled pending launchpads (none until the owner allowlists a target), best first */
export async function pendingLaunchpadRoutes(opts: {
  client: PublicClient
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  whype?: Address
  adapters: readonly Address[]
  launchpads?: readonly PendingLaunchpad[]
}): Promise<Route[]> {
  const enabled = await enabledPendingLaunchpads(opts.client, opts.adapters, opts.launchpads ?? PENDING_ALLOWLIST_LAUNCHPADS)
  const whype = getAddress(opts.whype ?? WHYPE)
  const res = await Promise.all(
    enabled.map((p) => p.routes({ client: opts.client, tokenIn: getAddress(opts.tokenIn), tokenOut: getAddress(opts.tokenOut), amountIn: opts.amountIn, whype }).catch(() => [] as Route[])),
  )
  return res.flat().sort((a, b) => (a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0))
}
