import { getAddress, isAddressEqual, parseAbi, parseAbiItem, toHex, type Address, type Hex, type PublicClient } from 'viem'

import { discovered, DISCOVERY_TTL_MS } from '../quoteCache'
import { NATIVE_HYPE, V4, poolId, quoteExactIn, slot0Slot, type V4PoolKey } from './v4'

/**
 * Independent price reading of ANY pair's plain Uniswap v4 pools on Elysium (for PriceGuard, security review 3 M-3).
 *
 * Many pairs (UBTC, UETH, tokenized stocks, ...) trade on the official PoolManager in pools paired with NATIVE HYPE
 * (currency0 = address 0), not WHYPE, and KyberSwap routes through them; without these pools the price check found no
 * independent venue and refused the trade. Everything here is read from the wallet's own RPC, nothing from the keeper:
 *  - discovery: the PoolManager's `Initialize` events for the pair (topics currency0 / currency1, the whole history in
 *    one eth_getLogs the first time; with a DiscoveryStore only the blocks since the last scan), WHYPE also looked up
 *    as native HYPE (1:1, the vault wraps);
 *  - only pools WITHOUT hooks: a hook could make a quote say anything; a hookless pool is plain v4 math. Exception: the
 *    hooks of PRICE_HOOKS (reviewed one by one), and only while their address grants no swap return-delta permission
 *    and, for a proxy, while it runs the reviewed implementation: such a hook cannot change a swap's amounts, only its
 *    LP fee, which the quote includes;
 *  - and a fee below MAX_FEE_PIPS (a 70 % fee pool "verifies" any price, it would only look like a check); a PRICE_HOOKS
 *    pool may have a dynamic fee (DYNAMIC_FEE), set per swap by its hook and part of the quote;
 *  - the most liquid ones (in-range liquidity, one `extsload` per pool), at most MAX_POOLS, so a ladder reading costs
 *    a bounded number of eth_calls;
 *  - quotes: `V4Quoter.quoteExactInputSingle` (eth_call), per pool. Each pool is its own venue (concave on its own).
 * Privacy: the reads carry the pair and PriceGuard's fixed ladder amounts, never the user's amount.
 */
export const MAX_POOLS = 3
/** pools charging this fee or more (pips: 100_000 = 10 %) are dead pools nobody routes through; they are not a price */
export const MAX_FEE_PIPS = 100_000
/** the fee field of a v4 pool whose fee its hook sets per swap (LPFeeLibrary.DYNAMIC_FEE_FLAG) */
export const DYNAMIC_FEE = 0x800000

/** a hook reviewed for PriceGuard: its address and, for an EIP-1967 proxy, the implementation that was reviewed */
export interface PriceHook {
  hook: Address
  /** the reviewed implementation of a proxy hook (null: not a proxy). Any other value read on chain: not trusted */
  impl: Address | null
}

/** EIP-1967 implementation slot: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1) */
export const EIP1967_IMPL_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'

/**
 * Hooked pools that count as an independent price (PriceGuard). Each one reviewed on chain; a hook must also keep
 * BEFORE_SWAP_RETURNS_DELTA / AFTER_SWAP_RETURNS_DELTA off (address bits 3 / 2), checked for every pool.
 *  - 0x005a…bDe3: EQNVDA / USDC (fee DYNAMIC_FEE, tick spacing 50), the pool every EQNVDA route goes through
 *    (KyberSwap "uniswap-v4-fee"; Pharaoh LB holds little). Permissions: before/after initialize, add liquidity, swap,
 *    donate; no swap return delta. An EIP-1967 proxy whose owner can upgrade it: the reviewed implementation is pinned
 *    (0x6dbc…d565, read 2026-12-11) and its slot is read again before every quote (priceHookLive), so after any
 *    upgrade the pool stops counting and EQNVDA swaps are refused until the new code is reviewed. Without it
 *    every private EQNVDA swap was refused "Price check: no on-chain venue of this pair could be quoted independently"
 *    (mainnet fork 2026-12-11, wallet-core/test/stocks-fork.e2e.ts).
 */
export const PRICE_HOOKS: readonly PriceHook[] = [
  { hook: getAddress('0x005a4e0Cbf74C3f02f112143B3d04f175833bDe3'), impl: getAddress('0x6dbc540577afc158c6f7759f5016088b9d00d565') },
]
const SWAP_RETURNS_DELTA_BITS = (1n << 3n) | (1n << 2n)

/** a pool's hooks may give an independent price: none, or a PRICE_HOOKS hook that cannot change swap amounts */
export function priceHookOk(hooks: Address, trusted: readonly PriceHook[] = PRICE_HOOKS): boolean {
  if (isAddressEqual(hooks, NATIVE_HYPE)) return true
  return trusted.some((h) => isAddressEqual(h.hook, hooks)) && (BigInt(hooks) & SWAP_RETURNS_DELTA_BITS) === 0n
}

/**
 * priceHookOk, and a proxy hook still runs its reviewed implementation: the EIP-1967 slot is read now (not cached).
 * Fails closed: an upgrade, an empty slot or a failed read gives false, and the pool is no price.
 */
export async function priceHookLive(client: PublicClient, hooks: Address, trusted: readonly PriceHook[] = PRICE_HOOKS): Promise<boolean> {
  if (!priceHookOk(hooks, trusted)) return false
  if (isAddressEqual(hooks, NATIVE_HYPE)) return true
  const h = trusted.find((t) => isAddressEqual(t.hook, hooks))
  if (!h?.impl) return true
  try {
    const word = await client.getStorageAt({ address: hooks, slot: EIP1967_IMPL_SLOT })
    if (!word || word === '0x') return false
    return (BigInt(word) & ((1n << 160n) - 1n)) === BigInt(h.impl)
  } catch {
    return false
  }
}

const initializeEvent = parseAbiItem(
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)',
)
const extsloadOne = parseAbi(['function extsload(bytes32 slot) view returns (bytes32)'])

export interface V4PairPool {
  key: V4PoolKey
  id: Hex
  liquidity: bigint
}

const sorted = (a: Address, b: Address): [Address, Address] => (BigInt(a) < BigInt(b) ? [a, b] : [b, a])

/** the currencies a token is traded as in v4: WHYPE also as native HYPE */
const asCurrencies = (t: Address, whype: Address): Address[] => (isAddressEqual(t, whype) ? [getAddress(whype), NATIVE_HYPE] : [getAddress(t)])

/** liquidity slot of a pool: Pool.State = slot0, feeGrowthGlobal0X128, feeGrowthGlobal1X128, liquidity */
const liquiditySlot = (id: Hex): Hex => toHex(BigInt(slot0Slot(id)) + 3n, { size: 32 })

/**
 * Where a pair's discovered pools are remembered across restarts (the wallet's encrypted store): the pool keys that
 * passed the filters below and the last block scanned. Later readings scan only the blocks after it.
 */
export interface DiscoveryStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}
/** blocks scanned again below the last one remembered (a node behind another one, a short reorg); duplicates merge */
export const RESCAN_BLOCKS = 64n

const keyJson = (k: V4PoolKey) => ({ c0: k.currency0, c1: k.currency1, f: k.fee, s: k.tickSpacing, h: k.hooks })
const keyOf = (j: any): V4PoolKey | null => {
  try {
    const key: V4PoolKey = { currency0: getAddress(j.c0), currency1: getAddress(j.c1), fee: Number(j.f), tickSpacing: Number(j.s), hooks: getAddress(j.h) }
    return Number.isInteger(key.fee) && Number.isInteger(key.tickSpacing) ? key : null
  } catch {
    return null
  }
}

/**
 * The pair's most liquid hookless v4 pools (cached per client and pair; discovery reads the chain only).
 * With `store`: the pools found before are kept there with the last block scanned; a reading scans only the blocks
 * after it (never the whole history again) and reads the known pools' liquidity at the same time. The filters below
 * run again on every key read back, and the liquidity is read fresh every time.
 */
export function v4PairPools(client: PublicClient, tokenA: Address, tokenB: Address, whype: Address, o: { poolManager?: Address; max?: number; hooks?: readonly PriceHook[]; store?: DiscoveryStore } = {}): Promise<V4PairPool[]> {
  const pm = o.poolManager ?? V4.poolManager
  const max = o.max ?? MAX_POOLS
  const trusted = o.hooks ?? PRICE_HOOKS
  const [x, y] = sorted(getAddress(tokenA), getAddress(tokenB))
  const trustKey = trusted.map((h) => `${h.hook}/${h.impl}`).join(',')
  return discovered(client, `v4pairs:${pm}:${x}:${y}:${max}:${trustKey}`, DISCOVERY_TTL_MS, async () => {
    const pairs: [Address, Address][] = []
    for (const a of asCurrencies(x, whype)) for (const b of asCurrencies(y, whype)) if (!isAddressEqual(a, b)) pairs.push(sorted(a, b))
    /** a key passes: no hook or a PRICE_HOOKS hook (see priceHookOk), a fee below MAX_FEE_PIPS unless such a hook sets it */
    const usable = (key: V4PoolKey) => {
      if (!priceHookOk(key.hooks, trusted)) return false
      const hooked = !isAddressEqual(key.hooks, NATIVE_HYPE)
      if (key.fee >= MAX_FEE_PIPS && !(hooked && key.fee === DYNAMIC_FEE)) return false
      return pairs.some(([c0, c1]) => isAddressEqual(key.currency0, c0) && isAddressEqual(key.currency1, c1))
    }
    const storeKey = `v4pairs/v1/${pm}/${x}/${y}/${trustKey}`
    let known: V4PoolKey[] = []
    let from = 0n
    if (o.store) {
      try {
        const j = JSON.parse((await o.store.get(storeKey)) ?? 'null')
        if (j && typeof j.block === 'string' && Array.isArray(j.keys)) {
          known = j.keys.map(keyOf).filter((k: V4PoolKey | null): k is V4PoolKey => k !== null && usable(k))
          const b = BigInt(j.block)
          from = b > RESCAN_BLOCKS ? b - RESCAN_BLOCKS : 0n
        }
      } catch {
        known = []
        from = 0n
      }
    }
    // a failed read fails the discovery (not cached, retried): a pool dropped by a busy RPC would weaken the bound
    const liquidity = (keys: V4PoolKey[]) => Promise.all(keys.map((key) =>
      client.readContract({ address: pm, abi: extsloadOne, functionName: 'extsload', args: [liquiditySlot(poolId(key))] }) as Promise<Hex>))
    const [logs, head, knownWords] = await Promise.all([
      Promise.all(pairs.map(([c0, c1]) =>
        client.getLogs({ address: pm, event: initializeEvent, args: { currency0: c0, currency1: c1 }, fromBlock: from, toBlock: 'latest' }))).then((l) => l.flat()),
      o.store ? client.getBlockNumber().catch(() => null) : null,
      liquidity(known),
    ])
    const ids = new Set(known.map((k) => poolId(k).toLowerCase()))
    const found: V4PoolKey[] = []
    for (const l of logs) {
      const a = l.args
      if (!a.currency0 || !a.currency1 || a.fee === undefined || a.tickSpacing === undefined || !a.hooks) continue
      const key: V4PoolKey = { currency0: getAddress(a.currency0), currency1: getAddress(a.currency1), fee: Number(a.fee), tickSpacing: Number(a.tickSpacing), hooks: getAddress(a.hooks) }
      // hooked pools are not used for an independent price, except those of PRICE_HOOKS (see priceHookOk)
      if (!usable(key)) continue
      // the event's id must be the key's id (a node answering with a different key is ignored)
      const id = poolId(key).toLowerCase()
      if (!a.id || id !== a.id.toLowerCase() || ids.has(id)) continue
      ids.add(id)
      found.push(key)
    }
    const foundWords = found.length ? await liquidity(found) : []
    const keys = [...known, ...found]
    const words = [...knownWords, ...foundWords]
    // remembered only after every read answered (a scan that failed is not marked as done)
    if (o.store && head !== null) await o.store.set(storeKey, JSON.stringify({ block: head.toString(), keys: keys.map(keyJson) })).catch(() => {})
    return keys
      .map((key, i) => ({ key, id: poolId(key), liquidity: BigInt(words[i] ?? '0x0') & ((1n << 128n) - 1n) }))
      .filter((p) => p.liquidity > 0n)
      .sort((p, q) => (p.liquidity > q.liquidity ? -1 : p.liquidity < q.liquidity ? 1 : 0))
      .slice(0, max)
  }, { errTtlMs: 5_000 })
}

/**
 * priceHookLive, one read shared by the calls made while it is in flight (the 9 points of one ladder reading ask at
 * the same moment): nothing is kept once it answered, so every later quote reads the slot again.
 */
const hookReads = new WeakMap<object, Map<string, Promise<boolean>>>()
function sharedHookLive(client: PublicClient, hooks: Address, trusted: readonly PriceHook[]): Promise<boolean> {
  let m = hookReads.get(client)
  if (!m) hookReads.set(client, (m = new Map()))
  const k = `${hooks.toLowerCase()}:${trusted.map((h) => `${h.hook}/${h.impl}`).join(',')}`
  const running = m.get(k)
  if (running) return running
  const p = priceHookLive(client, hooks, trusted).finally(() => m!.delete(k))
  m.set(k, p)
  return p
}

/**
 * What `amountIn` of tokenIn gives in tokenOut in each of the pair's chosen v4 pools, venue key -> amountOut
 * (PriceGuard `quote`). A pool with no route answers 0 and is left out; so is a hooked pool whose proxy no longer runs
 * the reviewed implementation (priceHookLive, read for every quote: discovery is cached, an upgrade is not).
 */
export async function v4PairQuotes(o: { client: PublicClient; tokenIn: Address; tokenOut: Address; amountIn: bigint; whype: Address; poolManager?: Address; quoter?: Address; hooks?: readonly PriceHook[]; store?: DiscoveryStore }): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>()
  if (o.amountIn <= 0n || isAddressEqual(o.tokenIn, o.tokenOut)) return out
  const trusted = o.hooks ?? PRICE_HOOKS
  const found = await v4PairPools(o.client, o.tokenIn, o.tokenOut, o.whype, { poolManager: o.poolManager, hooks: trusted, store: o.store })
  const live = new Map<string, Promise<boolean>>()
  const hookLive = (h: Address) => {
    const k = h.toLowerCase()
    if (!live.has(k)) live.set(k, sharedHookLive(o.client, h, trusted))
    return live.get(k)!
  }
  const pools = (await Promise.all(found.map(async (p) => ((await hookLive(p.key.hooks)) ? p : null)))).filter((p): p is V4PairPool => p !== null)
  const tin = isAddressEqual(o.tokenIn, o.whype) ? null : getAddress(o.tokenIn)
  await Promise.all(pools.map(async (p) => {
    // tokenIn is the pool's currency0 when it is that address (WHYPE: when currency0 is WHYPE or native HYPE)
    const zeroForOne = tin ? isAddressEqual(p.key.currency0, tin) : isAddressEqual(p.key.currency0, o.whype) || isAddressEqual(p.key.currency0, NATIVE_HYPE)
    const amountOut = await quoteExactIn(o.client, p.key, zeroForOne, o.amountIn, o.quoter ?? V4.quoter, { poolManager: o.poolManager ?? V4.poolManager })
    if (amountOut > 0n) out.set(`v4:${p.id}`, amountOut)
  }))
  return out
}
