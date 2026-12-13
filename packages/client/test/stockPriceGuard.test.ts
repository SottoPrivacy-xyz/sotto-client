/**
 * Mainnet fork 2026-12-11 (wallet-core/test/stocks-fork.e2e.ts): every private EQNVDA swap was refused before proving,
 * "Price check: no on-chain venue of this pair could be quoted independently". EQNVDA trades in one Uniswap v4 pool,
 * EQNVDA / USDC with a dynamic-fee hook, and in no WHYPE pool: the independent check skipped hooked pools, took a sell's
 * ladder only from WHYPE and bounded a pair without venues only through WHYPE. Now: reviewed hooks (PRICE_HOOKS, no swap
 * return delta) count, a USDC-only token takes its ladder from the USDC ladder, and pairs are bounded through USDC too.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeAbiParameters, getAddress, type Address, type Hex } from 'viem'
import { PriceGuard, isPriceCheckError, type Route, type VenueQuotes } from '../src'
import { PRICE_HOOKS, DYNAMIC_FEE, EIP1967_IMPL_SLOT, priceHookOk, priceHookLive, v4PairPools, v4PairQuotes } from '../src/venues/v4Pairs'
import { poolId, NATIVE_HYPE } from '../src/venues/v4'
import { WHYPE, E18 } from './mockVault'

const USDC6 = '0x000000000000000000000000000000000000c5dc' as Address
const EQ = '0x5CeFf5C7316067b81B537a9aE011d6882f0A558A' as Address // 8 decimals
const E8 = 10n ** 8n
/** x*y=k with 0.3% fee */
const cp = (a: bigint, rin: bigint, rout: bigint) => {
  const ain = (a * 997n) / 1000n
  return (ain * rout) / (rin + ain)
}
// pools: WHYPE / USDC (1 HYPE = 30 USDC), EQNVDA / USDC (1 EQNVDA = 124 USDC); no WHYPE / EQNVDA pool
const W_U = { w: 10_000n * E18, u: 300_000n * 10n ** 6n }
const E_U = { e: 2_000n * E8, u: 248_000n * 10n ** 6n }
const pools = async (i: Address, o: Address, a: bigint): Promise<VenueQuotes> => {
  const k = `${getAddress(i)}>${getAddress(o)}`
  const m = new Map<string, bigint>()
  if (k === `${getAddress(WHYPE)}>${getAddress(USDC6)}`) m.set('v4:wu', cp(a, W_U.w, W_U.u))
  if (k === `${getAddress(USDC6)}>${getAddress(WHYPE)}`) m.set('v4:wu', cp(a, W_U.u, W_U.w))
  if (k === `${getAddress(EQ)}>${getAddress(USDC6)}`) m.set('v4:eu', cp(a, E_U.e, E_U.u))
  if (k === `${getAddress(USDC6)}>${getAddress(EQ)}`) m.set('v4:eu', cp(a, E_U.u, E_U.e))
  return m
}
const guard = () => new PriceGuard({ whype: WHYPE, usdc: USDC6, quote: pools })
const route = (tokenIn: Address, tokenOut: Address, amountIn: bigint, amountOut: bigint): Route => ({
  venue: 'kyberswap' as Route['venue'], description: 'KyberSwap (uniswap-v4-fee)', tokenIn, tokenOut, amountIn, amountOut, build: () => { throw new Error('not built') },
})

test('a stock that trades only against USDC: sells to USDC and to WHYPE are checked (not refused as unverified)', async () => {
  const g = guard()
  const a = 5n * E8 / 100n // 0.05 EQNVDA
  const toUsdc = cp(a, E_U.e, E_U.u)
  await g.check(route(EQ, USDC6, a, toUsdc), 300)
  const toW = cp(toUsdc, W_U.u, W_U.w)
  await g.check(route(EQ, WHYPE, a, toW), 300)
  // an understated quote is still refused
  await assert.rejects(g.check(route(EQ, WHYPE, a, (toW * 90n) / 100n), 300), (e) => isPriceCheckError(e) && (e as any).detail.reason === 'diverged')
})

test('a stock that trades only against USDC: buys with WHYPE are bounded through USDC', async () => {
  const g = guard()
  const a = E18 / 2n
  const out = cp(cp(a, W_U.w, W_U.u), E_U.u, E_U.e)
  await g.check(route(WHYPE, EQ, a, out), 300)
  await assert.rejects(g.check(route(WHYPE, EQ, a, (out * 80n) / 100n), 300), isPriceCheckError)
})

test('PRICE_HOOKS: the EQNVDA pool hook counts; an unknown hook or one with a swap return delta never does', () => {
  assert.ok(priceHookOk(NATIVE_HYPE))
  assert.ok(priceHookOk(PRICE_HOOKS[0].hook), 'the reviewed EQNVDA / USDC hook')
  assert.equal(priceHookOk('0x00000000000000000000000000000000000000C0' as Address), false, 'not reviewed')
  // a reviewed address whose permission bits include BEFORE_SWAP_RETURNS_DELTA (bit 3) is refused anyway
  const withDelta = '0x0000000000000000000000000000000000000008' as Address
  assert.equal(priceHookOk(withDelta, [{ hook: withDelta, impl: null }]), false)
})

test('v4PairPools: a PRICE_HOOKS pool with a dynamic fee is used, a hooked pool of any other hook is not', async () => {
  const PM = '0x00000000000000000000000000000000000000aa' as Address
  const [c0, c1] = BigInt(EQ) < BigInt(USDC6) ? [EQ, USDC6] : [USDC6, EQ]
  const trusted = { currency0: getAddress(c0), currency1: getAddress(c1), fee: DYNAMIC_FEE, tickSpacing: 50, hooks: getAddress(PRICE_HOOKS[0].hook) }
  const other = { ...trusted, hooks: getAddress('0x00000000000000000000000000000000000000c0'), tickSpacing: 10 }
  const log = (k: typeof trusted) => ({ args: { id: poolId(k), currency0: k.currency0, currency1: k.currency1, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks } })
  const client = {
    getLogs: async () => [log(trusted), log(other)],
    readContract: async () => encodeAbiParameters([{ type: 'uint256' }], [10n ** 18n]),
  } as any
  const got = await v4PairPools(client, EQ, USDC6, WHYPE, { poolManager: PM })
  assert.deepEqual(got.map((p) => p.key.hooks), [getAddress(PRICE_HOOKS[0].hook)])
  assert.equal(got[0].key.fee, DYNAMIC_FEE)
})

/** a storage word holding an address (EIP-1967 slot) */
const word = (a: Address) => encodeAbiParameters([{ type: 'address' }], [a])
const IMPL = PRICE_HOOKS[0].impl!
const UPGRADED = '0x00000000000000000000000000000000DeaDBeef' as Address

test('priceHookLive: the EQNVDA hook counts only while its EIP-1967 slot holds the reviewed implementation', async () => {
  const hook = PRICE_HOOKS[0].hook
  const slots: Record<string, unknown>[] = []
  const at = (v: Hex | undefined | Error) => ({
    getStorageAt: async (a: Record<string, unknown>) => { slots.push(a); if (v instanceof Error) throw v; return v },
  }) as any
  assert.equal(await priceHookLive(at(word(IMPL)), hook), true, 'the reviewed implementation')
  assert.equal(slots[0].slot, EIP1967_IMPL_SLOT)
  assert.equal(getAddress(slots[0].address as Address), getAddress(hook))
  assert.equal(await priceHookLive(at(word(UPGRADED)), hook), false, 'upgraded: no longer trusted')
  assert.equal(await priceHookLive(at(word('0x0000000000000000000000000000000000000000')), hook), false, 'empty slot')
  assert.equal(await priceHookLive(at(undefined), hook), false, 'no answer')
  assert.equal(await priceHookLive(at(new Error('rpc down')), hook), false, 'a failed read fails closed')
  assert.equal(await priceHookLive(at(word(IMPL)), '0x00000000000000000000000000000000000000C0' as Address), false, 'not reviewed')
  assert.equal(await priceHookLive({} as any, NATIVE_HYPE), true, 'hookless: nothing to read')
})

test('v4PairQuotes: after an upgrade of the hook the EQNVDA pool gives no price, so the guard refuses (never a weak check)', async () => {
  const [c0, c1] = BigInt(EQ) < BigInt(USDC6) ? [EQ, USDC6] : [USDC6, EQ]
  const k = { currency0: getAddress(c0), currency1: getAddress(c1), fee: DYNAMIC_FEE, tickSpacing: 50, hooks: getAddress(PRICE_HOOKS[0].hook) }
  const client = (impl: Address) => ({
    getLogs: async () => [{ args: { id: poolId(k), currency0: k.currency0, currency1: k.currency1, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks } }],
    readContract: async () => encodeAbiParameters([{ type: 'uint256' }], [10n ** 18n]),
    simulateContract: async () => ({ result: [124n * 10n ** 6n, 0n] }),
    getStorageAt: async () => word(impl),
  }) as any
  const q = (impl: Address) => v4PairQuotes({ client: client(impl), tokenIn: EQ, tokenOut: USDC6, amountIn: E8, whype: WHYPE })
  assert.equal([...(await q(IMPL)).values()].length, 1, 'reviewed implementation: the pool is a price')
  assert.equal((await q(UPGRADED)).size, 0, 'upgraded: no price from this pool')

  // the guard over a venue set that is empty after the upgrade refuses an EQNVDA sell as unverified
  const g = new PriceGuard({ quote: async () => new Map(), whype: WHYPE, usdc: USDC6 })
  await assert.rejects(g.check({ venue: 'kyberswap', description: 'k', tokenIn: EQ, tokenOut: USDC6, amountIn: E8, amountOut: 124n * 10n ** 6n } as Route, 300),
    (e) => isPriceCheckError(e) && (e as any).detail.reason === 'unverified')
})
