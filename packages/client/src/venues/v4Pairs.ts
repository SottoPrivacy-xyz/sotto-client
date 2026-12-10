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
 *    one eth_getLogs), WHYPE also looked up as native HYPE (1:1, the vault wraps);
 *  - only pools WITHOUT hooks: a hook could make a quote say anything; a hookless pool is plain v4 math;
 *  - and a fee below MAX_FEE_PIPS (a 70 % fee pool "verifies" any price, it would only look like a check);
 *  - the most liquid ones (in-range liquidity, one `extsload` per pool), at most MAX_POOLS, so a ladder reading costs
 *    a bounded number of eth_calls;
 *  - quotes: `V4Quoter.quoteExactInputSingle` (eth_call), per pool. Each pool is its own venue (concave on its own).
 * Privacy: the reads carry the pair and PriceGuard's fixed ladder amounts, never the user's amount.
 */
export const MAX_POOLS = 3
/** pools charging this fee or more (pips: 100_000 = 10 %) are dead pools nobody routes through; they are not a price */
export const MAX_FEE_PIPS = 100_000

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

/** the pair's most liquid hookless v4 pools (cached per client and pair; discovery reads the chain only) */
export function v4PairPools(client: PublicClient, tokenA: Address, tokenB: Address, whype: Address, o: { poolManager?: Address; max?: number } = {}): Promise<V4PairPool[]> {
  const pm = o.poolManager ?? V4.poolManager
  const max = o.max ?? MAX_POOLS
  const [x, y] = sorted(getAddress(tokenA), getAddress(tokenB))
  return discovered(client, `v4pairs:${pm}:${x}:${y}:${max}`, DISCOVERY_TTL_MS, async () => {
    const pairs: [Address, Address][] = []
    for (const a of asCurrencies(x, whype)) for (const b of asCurrencies(y, whype)) if (!isAddressEqual(a, b)) pairs.push(sorted(a, b))
    const logs = (
      await Promise.all(pairs.map(([c0, c1]) =>
        client.getLogs({ address: pm, event: initializeEvent, args: { currency0: c0, currency1: c1 }, fromBlock: 0n, toBlock: 'latest' })))
    ).flat()
    const keys: V4PoolKey[] = []
    for (const l of logs) {
      const a = l.args
      if (!a.currency0 || !a.currency1 || a.fee === undefined || a.tickSpacing === undefined || !a.hooks) continue
      if (!isAddressEqual(a.hooks, NATIVE_HYPE)) continue // hooked pools are not used for an independent price
      if (Number(a.fee) >= MAX_FEE_PIPS) continue
      const key: V4PoolKey = { currency0: getAddress(a.currency0), currency1: getAddress(a.currency1), fee: Number(a.fee), tickSpacing: Number(a.tickSpacing), hooks: NATIVE_HYPE }
      // the event's id must be the key's id (a node answering with a different key is ignored)
      if (a.id && poolId(key).toLowerCase() === a.id.toLowerCase()) keys.push(key)
    }
    if (!keys.length) return []
    const ids = keys.map(poolId)
    // a failed read fails the discovery (not cached, retried): a pool dropped by a busy RPC would weaken the bound
    const words = await Promise.all(ids.map((id) =>
      client.readContract({ address: pm, abi: extsloadOne, functionName: 'extsload', args: [liquiditySlot(id)] }) as Promise<Hex>))
    return keys
      .map((key, i) => ({ key, id: ids[i], liquidity: BigInt(words[i] ?? '0x0') & ((1n << 128n) - 1n) }))
      .filter((p) => p.liquidity > 0n)
      .sort((p, q) => (p.liquidity > q.liquidity ? -1 : p.liquidity < q.liquidity ? 1 : 0))
      .slice(0, max)
  }, { errTtlMs: 5_000 })
}

/**
 * What `amountIn` of tokenIn gives in tokenOut in each of the pair's chosen v4 pools, venue key -> amountOut
 * (PriceGuard `quote`). A pool with no route answers 0 and is left out.
 */
export async function v4PairQuotes(o: { client: PublicClient; tokenIn: Address; tokenOut: Address; amountIn: bigint; whype: Address; poolManager?: Address; quoter?: Address }): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>()
  if (o.amountIn <= 0n || isAddressEqual(o.tokenIn, o.tokenOut)) return out
  const pools = await v4PairPools(o.client, o.tokenIn, o.tokenOut, o.whype, { poolManager: o.poolManager })
  const tin = isAddressEqual(o.tokenIn, o.whype) ? null : getAddress(o.tokenIn)
  await Promise.all(pools.map(async (p) => {
    // tokenIn is the pool's currency0 when it is that address (WHYPE: when currency0 is WHYPE or native HYPE)
    const zeroForOne = tin ? isAddressEqual(p.key.currency0, tin) : isAddressEqual(p.key.currency0, o.whype) || isAddressEqual(p.key.currency0, NATIVE_HYPE)
    const amountOut = await quoteExactIn(o.client, p.key, zeroForOne, o.amountIn, o.quoter ?? V4.quoter, { poolManager: o.poolManager ?? V4.poolManager })
    if (amountOut > 0n) out.set(`v4:${p.id}`, amountOut)
  }))
  return out
}
