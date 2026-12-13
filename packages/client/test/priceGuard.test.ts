/**
 * Security review 3, M-3: the route a swap / ticket order is built for is checked against an independent on-chain
 * quote (the wallet's own RPC) before anything is proved or signed. The keeper's quote proxy alone can no longer set
 * minOut for everyone.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { type Address } from 'viem'
import { PriceGuard, concaveLowerBound, isPriceCheckError, roundSig, type Route, type VenueQuotes } from '../src'
import { mockVault, WHYPE, MEME, LAUNCHPAD, E18, GWEI, relayerFee } from './mockVault'

const USDC6 = '0x000000000000000000000000000000000000c5dc' as Address
/** a constant-product pool: x*y=k with 1,000 WHYPE / 1,000,000 MEME, 0.3% fee (increasing and concave) */
const cp = (a: bigint, rin = 1_000n * E18, rout = 1_000_000n * E18) => {
  const ain = (a * 997n) / 1000n
  return (ain * rout) / (rin + ain)
}
const route = (amountIn: bigint, amountOut: bigint, tokenIn: Address = WHYPE, tokenOut: Address = MEME): Route => ({
  venue: 'uniswap-v2', description: 'test', tokenIn, tokenOut, amountIn, amountOut, build: () => { throw new Error('not built') },
})

test('concaveLowerBound: chord bound is below a concave curve and tight on the ladder points', () => {
  const ladder = Array.from({ length: 9 }, (_, k) => (E18 / 40n) * 4n ** BigInt(k))
  const pts = ladder.map((a) => ({ a, out: cp(a) }))
  for (const a of [E18 / 100n, E18 / 10n, E18, 3n * E18, 37n * E18, 500n * E18, 5_000n * E18]) {
    const b = concaveLowerBound(pts, a)
    assert.ok(b <= cp(a), `bound ${b} <= true ${cp(a)} at ${a}`)
    assert.ok(b > 0n)
  }
  assert.equal(concaveLowerBound(pts, ladder[3]), cp(ladder[3]))
  // for typical sizes on a liquid pool the bound is within 1% of the truth
  assert.ok(concaveLowerBound(pts, E18) * 10_000n >= cp(E18) * 9_900n)
  assert.equal(roundSig(123_456n), 120_000n)
})

function guard(o: { quote?: (i: Address, out: Address, a: bigint) => Promise<VenueQuotes>; seen?: bigint[][]; unverified?: 'allow' | 'refuse' } = {}) {
  const seen: bigint[] = []
  o.seen?.push(seen)
  return new PriceGuard({
    whype: WHYPE, usdc: USDC6, unverified: o.unverified,
    quote: o.quote ?? (async (_i, _o, a) => (seen.push(a), new Map([['uniswap-v2:direct', cp(a)]]))),
  })
}

test('review-3 regression (M-3): an honest keeper quote passes the independent check', async () => {
  const g = guard()
  for (const a of [E18 / 10n, E18, 5n * E18, 50n * E18]) await g.check(route(a, cp(a)), 300)
})

test('review-3 regression (M-3): an understated keeper quote (sandwich setup) is refused before proving', async () => {
  const g = guard()
  const a = 5n * E18
  // the keeper says 60% of the real output: minOut would allow a ~40% sandwich
  await assert.rejects(g.check(route(a, (cp(a) * 60n) / 100n), 300), (e) => isPriceCheckError(e) && (e as any).detail.reason === 'diverged')
  // just beyond half the slippage (1.5%) is refused too; within it passes
  await assert.rejects(g.check(route(a, (cp(a) * 9_800n) / 10_000n), 300), isPriceCheckError)
  await g.check(route(a, (cp(a) * 9_900n) / 10_000n), 300)
})

test('review-3 regression (M-3): the independent reads never carry the user amount (fixed ladder, same for any size)', async () => {
  const seen: bigint[][] = []
  for (const a of [E18 / 3n, 7n * E18 + 12345n]) {
    const g = guard({ seen })
    await g.check(route(a, cp(a)), 300)
  }
  assert.deepEqual(seen[0], seen[1], 'the same reference amounts for both trades')
  for (const s of seen) for (const a of [E18 / 3n, 7n * E18 + 12345n]) assert.ok(!s.includes(a))
})

test('review-3 regression (M-3): sells use the outputs of the WHYPE ladder (not the sell amount); no venue = refused', async () => {
  const asked: { i: Address; a: bigint }[] = []
  const g = guard({
    quote: async (i, _o, a) => {
      asked.push({ i, a })
      // MEME -> WHYPE on the same pool, reversed reserves
      return new Map([['v2', i === WHYPE ? cp(a) : cp(a, 1_000_000n * E18, 1_000n * E18)]])
    },
  })
  const sell = 12_345n * E18
  await g.check(route(sell, cp(sell, 1_000_000n * E18, 1_000n * E18), MEME, WHYPE), 300)
  assert.ok(asked.every((x) => x.a !== sell))
  const none = guard({ quote: async () => new Map() })
  await assert.rejects(none.check(route(E18, cp(E18)), 300), (e) => isPriceCheckError(e) && (e as any).detail.reason === 'unverified')
  await guard({ quote: async () => new Map(), unverified: 'allow' }).check(route(E18, cp(E18)), 300)
})

test('review-3 regression (M-3): wallet with a keeper quote client refuses an understated swap; nothing is sent', async () => {
  // the keeper (quoteClient) understates the test launchpad's output 10x; the user's own RPC (publicClient) is honest
  const truth = (a: bigint) => cp(a)
  const keeper = {
    readContract: async ({ functionName, args }: { functionName: string; args: any[] }) => {
      if (functionName === 'quoteExactIn') return truth(args[2]) / 10n
      throw new Error('no')
    },
    simulateContract: async () => Promise.reject(new Error('no')),
    getCode: async () => '0x',
    call: async () => Promise.reject(new Error('no')),
  }
  const fees = { swap: { [WHYPE]: relayerFee('swap', GWEI) }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) } }
  const m = mockVault({ notes: [{ amount: 2n * E18, token: WHYPE }, { amount: E18 / 10n, token: WHYPE }], deployment: { launchpad: LAUNCHPAD }, env: { fees }, options: { quoteClient: keeper } })
  const own = m.client.readContract
  const ownReads: bigint[] = []
  m.client.readContract = (async (a: { functionName: string; args: any[] }) => {
    if (a.functionName === 'quoteExactIn') return (ownReads.push(a.args[2]), truth(a.args[2]))
    return own(a as any)
  }) as any
  ;(m.client as any).getCode = async () => "0x"
  ;(m.client as any).simulateContract = async () => Promise.reject(new Error('no'))
  ;(m.client as any).call = async () => Promise.reject(new Error('no'))
  assert.ok(m.w.priceGuard, 'on by default when quotes come through the keeper')
  await assert.rejects(m.w.swap(WHYPE, MEME, E18), isPriceCheckError)
  // since 2026-12-11 the check may run beside the proof (a cold ladder read takes 7-9 s): the relay waits for it, so a
  // proof can exist but is never handed over; its notes are free again
  assert.ok(m.env.proofs <= 1, 'at most the one proof made beside the check')
  assert.equal(m.env.submitted.length, 0, 'nothing sent')
  assert.equal((m.w as any).pending.size, 0, 'no note left held')
  assert.ok(ownReads.length > 0 && !ownReads.includes(E18) && !ownReads.includes((E18 * 997n) / 1000n), 'own RPC read only ladder amounts')
  // without a separate quote client the guard is off (quotes already come from the user's RPC)
  assert.equal(mockVault().w.priceGuard, undefined)
})

test('final mainnet run: a transient RPC failure of every ladder read is read again, not refused (and not cached)', async () => {
  let fail = 9 // the first reading: every ladder point fails (the RPC hiccup)
  const g = guard({ quote: async (_i, _o, a) => { if (fail > 0) { fail--; throw new Error('RPC Request failed') } return new Map([['uniswap-v2', cp(a)]]) } })
  const r = await g.check(route(E18, cp(E18)), 300)
  assert.ok(r.bound > 0n, 'checked against the second reading')
})

test('a pair without a venue of its own is bounded through WHYPE: an honest two-hop quote passes, an understated one is refused', async () => {
  // USDC -> WHYPE pool (1,000,000 USDC / 25,000 WHYPE) and WHYPE -> MEME pool; no USDC <-> MEME venue at all
  const usdcToW = (a: bigint) => cp(a, 1_000_000n * 10n ** 6n, 25_000n * E18)
  const asked: { i: Address; o: Address; a: bigint }[] = []
  const g = guard({
    quote: async (i, o, a) => {
      asked.push({ i, o, a })
      if (i === USDC6 && o === WHYPE) return new Map([['v2:usdc', usdcToW(a)]])
      if (i === WHYPE && o === MEME) return new Map([['v2:meme', cp(a)]])
      return new Map()
    },
  })
  const a = 250n * 10n ** 6n // 250 USDC
  const honest = cp(usdcToW(a))
  await g.check(route(a, honest, USDC6, MEME), 300)
  await assert.rejects(g.check(route(a, (honest * 60n) / 100n, USDC6, MEME), 300), (e) => isPriceCheckError(e) && (e as any).detail.reason === 'diverged')
  assert.ok(asked.every((x) => x.a !== a), 'the legs are read on the ladders, never at the user amount')
  // a leg without a venue: still refused as unverified
  const oneLeg = guard({ quote: async (i, o, x) => (i === USDC6 && o === WHYPE ? new Map([['v2:usdc', usdcToW(x)]]) : new Map()) })
  await assert.rejects(oneLeg.check(route(a, honest, USDC6, MEME), 300), (e) => isPriceCheckError(e) && (e as any).detail.reason === 'unverified')
})
