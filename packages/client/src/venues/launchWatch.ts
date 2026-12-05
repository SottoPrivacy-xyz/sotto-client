import { getAddress, isAddressEqual, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem'
import { MONTRA, DYNAMIC_FEE, TICK_SPACING, launchRouterAbi } from '../montra'
import { NATIVE_HYPE, V4, quoteExactIn, type V4Launchpad, type V4PoolKey } from './v4'
import { LAUNCHPADS } from './launchpads'
import { ELYSPUMP, NECTAR, LAUNCHCRAFT, isAllowlisted, quoteLaunchcraft } from './pendingLaunchpads'

/**
 * Launch detection for sniping (pure RPC reads: eth_getLogs + eth_call, no HTTP).
 *
 * Every supported launchpad opens a launch by initializing a Uniswap v4 pool whose key commits to the launchpad's hook,
 * so one `Initialize` log filter per PoolManager finds them all, in the block they happen:
 *   - integrated (tradable now through the deployed adapters): Montra (LaunchRouter), Ascend, Volta, Clanker, Obol
 *     (graduations: an Obol coin's first DEX liquidity), Mesa;
 *   - pending owner allowlist (`includePending`): ElysPump and Nectar (graduations) on the ElysPump PoolManager, and
 *     LaunchCraft on its own PoolManager.
 *
 *   const launches = await findNewLaunches(client, { fromBlock: last + 1n, toBlock: head })
 *   for (const l of launches) if ((await isLaunchTradable(client, l)).tradable) ... wallet.swap(WHYPE -> l.token)
 *
 * The pool key's pair asset is the launch's quote (NATIVE_HYPE = native HYPE, traded from WHYPE notes: the adapter
 * unwraps). KNTQ / MONTRA / VOLTA-quoted launches are reached from WHYPE by the two-hop routes.
 */

export interface LaunchSource {
  /** route venue id ('montra', 'ascend', ...) */
  id: string
  name: string
  poolManager: Address
  hooks: Address[]
  fee: number
  tickSpacing: number
  /** pair assets recognised (NATIVE_HYPE = native HYPE) */
  quotes: Address[]
  /** tradable through the deployed adapters with no allowlist change */
  integrated: boolean
  /** the adapter target that executes its trades */
  target: Address
  /** how a buy is quoted */
  quoter: 'v4' | 'montra' | 'launchcraft'
  /**
   * false: it is NOT established that only the launchpad can initialise a pool with this hook, so anyone could emit
   * a look-alike `Initialize` (a spoofed "launch"). Such sources stay trading venues but are left out of the launch
   * feed unless `includeUngated` (review client-1 L8: Mesa, Obol)
   */
  initGated?: boolean
}

/** launchpads whose hooks are not shown to gate pool initialisation (spoofable launch events) */
export const UNGATED_LAUNCHPADS: readonly string[] = ['mesa', 'obol']

const KNTQ: Address = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0'
const MONTRA_TOKEN: Address = '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327'
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'

const fromV4 = (lp: V4Launchpad, integrated: boolean): LaunchSource => ({
  id: lp.id, name: lp.name, poolManager: lp.poolManager ?? V4.poolManager, hooks: lp.hooks, fee: lp.fee, tickSpacing: lp.tickSpacing,
  quotes: lp.quotes, integrated, target: lp.router ?? V4.universalRouter, quoter: 'v4', initGated: !UNGATED_LAUNCHPADS.includes(lp.id),
})

export const MONTRA_LAUNCH_SOURCE: LaunchSource = {
  id: 'montra', name: 'Montra', poolManager: V4.poolManager, hooks: [MONTRA.hook], fee: DYNAMIC_FEE, tickSpacing: TICK_SPACING,
  quotes: [NATIVE_HYPE, KNTQ, MONTRA_TOKEN], integrated: true, target: MONTRA.launchRouter, quoter: 'montra',
}

export const LAUNCHCRAFT_LAUNCH_SOURCE: LaunchSource = {
  id: 'launchcraft', name: 'LaunchCraft', poolManager: LAUNCHCRAFT.poolManager, hooks: [LAUNCHCRAFT.hook], fee: LAUNCHCRAFT.fee,
  tickSpacing: LAUNCHCRAFT.tickSpacing, quotes: [NATIVE_HYPE], integrated: false, target: LAUNCHCRAFT.router, quoter: 'launchcraft',
}

/** integrated launch sources (Montra + launchpads.ts LAUNCHPADS) */
export const LAUNCH_SOURCES: readonly LaunchSource[] = [MONTRA_LAUNCH_SOURCE, ...LAUNCHPADS.map((lp) => fromV4(lp, true))]

/** launch sources waiting for an owner allowlist (pendingLaunchpads.ts) */
export const PENDING_LAUNCH_SOURCES: readonly LaunchSource[] = [fromV4(ELYSPUMP, false), fromV4(NECTAR, false), LAUNCHCRAFT_LAUNCH_SOURCE]

export interface Launch {
  /** LaunchSource.id */
  launchpad: string
  name: string
  token: Address
  /** pair asset (NATIVE_HYPE = native HYPE) */
  quote: Address
  poolKey: V4PoolKey
  poolId: Hex
  poolManager: Address
  /** adapter target of its trades */
  target: Address
  /** tradable with no allowlist change */
  integrated: boolean
  blockNumber: bigint
  txHash: Hex
  logIndex: number
}

export const INITIALIZE_EVENT = parseAbiItem(
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)',
)

/**
 * New launches of the supported launchpads in [fromBlock, toBlock] (default toBlock: latest), oldest first.
 * One eth_getLogs per PoolManager per `maxBlockRange` blocks (default 50,000, ~1.5 h on Elysium; a range the RPC
 * refuses is split in halves). `includePending` adds ElysPump / Nectar / LaunchCraft (Launch.integrated = false).
 */
export async function findNewLaunches(client: PublicClient, opts: {
  fromBlock: bigint
  toBlock?: bigint
  includePending?: boolean
  /** also launchpads whose initialisation is not gated (Mesa, Obol): their launch events can be spoofed */
  includeUngated?: boolean
  sources?: readonly LaunchSource[]
  maxBlockRange?: bigint
}): Promise<Launch[]> {
  const sources = opts.sources ?? [...LAUNCH_SOURCES, ...(opts.includePending ? PENDING_LAUNCH_SOURCES : [])].filter((s) => opts.includeUngated || s.initGated !== false)
  const toBlock = opts.toBlock ?? (await client.getBlockNumber())
  if (toBlock < opts.fromBlock) return []
  const step = opts.maxBlockRange && opts.maxBlockRange > 0n ? opts.maxBlockRange : 50_000n
  const byPm = new Map<string, LaunchSource[]>()
  for (const s of sources) {
    const k = s.poolManager.toLowerCase()
    byPm.set(k, [...(byPm.get(k) ?? []), s])
  }
  const out: Launch[] = []
  for (const [pm, list] of byPm) {
    const byHook = new Map<string, LaunchSource[]>()
    for (const s of list) for (const h of s.hooks) byHook.set(h.toLowerCase(), [...(byHook.get(h.toLowerCase()) ?? []), s])
    for (let a = opts.fromBlock; a <= toBlock; a += step) {
      const b = a + step - 1n > toBlock ? toBlock : a + step - 1n
      for (const log of await initializeLogs(client, getAddress(pm), a, b)) {
        const { id, currency0, currency1, fee, tickSpacing, hooks } = log.args
        const src = (byHook.get(hooks.toLowerCase()) ?? []).find((s) => s.fee === Number(fee) && s.tickSpacing === Number(tickSpacing))
        if (!src) continue
        const isQuote = (c: Address) => src.quotes.some((q) => isAddressEqual(q, c))
        const [token, quote] = isQuote(currency0) ? [currency1, currency0] : isQuote(currency1) ? [currency0, currency1] : [null, null]
        if (!token || !quote) continue // pair asset we do not route (e.g. a Montra launch quoted in a stock token)
        const poolKey: V4PoolKey = { currency0: getAddress(currency0), currency1: getAddress(currency1), fee: Number(fee), tickSpacing: Number(tickSpacing), hooks: getAddress(hooks) }
        out.push({
          launchpad: src.id, name: src.name, token: getAddress(token), quote: getAddress(quote), poolKey, poolId: id,
          poolManager: getAddress(pm), target: src.target, integrated: src.integrated,
          blockNumber: log.blockNumber, txHash: log.transactionHash, logIndex: log.logIndex,
        })
      }
    }
  }
  return out.sort((x, y) => (x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1))
}

interface InitLog {
  args: { id: Hex; currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
  blockNumber: bigint
  transactionHash: Hex
  logIndex: number
}

async function initializeLogs(client: PublicClient, address: Address, fromBlock: bigint, toBlock: bigint): Promise<InitLog[]> {
  try {
    return (await client.getLogs({ address, event: INITIALIZE_EVENT, fromBlock, toBlock })) as unknown as InitLog[]
  } catch (e) {
    if (toBlock - fromBlock < 500n) throw e
    const mid = (fromBlock + toBlock) / 2n
    return [...(await initializeLogs(client, address, fromBlock, mid)), ...(await initializeLogs(client, address, mid + 1n, toBlock))]
  }
}

export interface LaunchTradability {
  /** a buy of `amountIn` of the pair asset quotes > 0 AND the adapters may call the target */
  tradable: boolean
  /** launch tokens out for `amountIn` (after the launchpad's fees / taxes; 0 = no liquidity, anti-snipe cap, not open) */
  amountOut: bigint
  /** integrated, or the pending target is allowlisted on every adapter given */
  allowlisted: boolean
  reason?: string
}

/**
 * Whether a launch can be bought now: the launch pool (or LaunchRouter / LaunchCraft router) quotes a buy of `amountIn`
 * of its pair asset (default 0.01 HYPE / KNTQ / ..., 1 USDC) above 0, uncached (one eth_call, plus the isTarget reads for
 * a pending launchpad when `adapters` is given). This is the "first liquidity" check: a v4 launch pool has its liquidity
 * from the launch transaction; a quote of 0 means one-sided / not yet open / an anti-snipe limit below `amountIn`.
 */
export async function isLaunchTradable(client: PublicClient, launch: Launch, opts: { amountIn?: bigint; adapters?: readonly Address[] } = {}): Promise<LaunchTradability> {
  const amountIn = opts.amountIn ?? (isAddressEqual(launch.quote, USDC) ? 1_000_000n : 10n ** 16n)
  const allowlisted = launch.integrated || (opts.adapters?.length ? await isAllowlisted(client, launch.target, opts.adapters).catch(() => false) : false)
  const buyZeroForOne = isAddressEqual(launch.quote, launch.poolKey.currency0)
  let amountOut = 0n
  try {
    if (launch.launchpad === MONTRA_LAUNCH_SOURCE.id) {
      const { result } = await client.simulateContract({
        address: MONTRA.launchRouter, abi: launchRouterAbi, functionName: 'quoteExactIn', args: [launch.poolKey, buyZeroForOne, amountIn],
      })
      amountOut = result
    } else if (launch.launchpad === LAUNCHCRAFT_LAUNCH_SOURCE.id) {
      amountOut = await quoteLaunchcraft(client, launch.token, true, amountIn)
    } else {
      amountOut = await quoteExactIn(client, launch.poolKey, buyZeroForOne, amountIn, V4.quoter, { poolManager: launch.poolManager })
    }
  } catch {
    amountOut = 0n
  }
  const reason = amountOut <= 0n ? 'no buy quote yet (no liquidity, not open, or an anti-snipe limit)' : !allowlisted ? `target ${launch.target} not allowlisted on the adapters` : undefined
  return { tradable: amountOut > 0n && allowlisted, amountOut, allowlisted, ...(reason ? { reason } : {}) }
}
