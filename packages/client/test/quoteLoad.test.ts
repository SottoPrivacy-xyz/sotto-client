/**
 * Quote load of an open token panel: the QuoteBook re-quotes only the best route between full venue scans, display
 * quotes share the book's stream, venue discovery is remembered, identical calls are coalesced (quoteCache.ts).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, http, createPublicClient, custom, type Address } from 'viem'
import {
  QuoteBook, quoteTransport, coalescingFetch, discovered, setDiscoveryCache, isMontraHypeLaunch, launchpadRoutes, kyberRoute,
  ASCEND, V4, poolId, slot0Slot, sortedKey, type Route, type V4PoolKey,
} from '../src'

const WHYPE = getAddress('0xbA876237B0F021A6c6D852d6c26E107997cC5E81')
const MEME = getAddress('0x000000000000000000000000000000000000b0b0')
const ADAPTER = getAddress('0x0000000000000000000000000000000000007ac0')

/** a fake venue: full scans return [best, second]; the best route's requote is one "quoter call" */
function venueHost(o: { out: () => bigint; second?: () => bigint; requote?: 'ok' | 'fail' | 'none' }) {
  const calls = { full: 0, requote: 0, exec: 0 }
  const route = (description: string, amountOut: bigint, withRequote: boolean): Route => ({
    venue: 'uniswap-v2', description, tokenIn: WHYPE, tokenOut: MEME, amountIn: 1000n, amountOut,
    build: () => ({ target: ADAPTER, callData: '0x', nativeIn: false, nativeOut: false, usePermit2: true }),
    ...(withRequote ? {
      requote: async () => {
        calls.requote++
        if (o.requote === 'fail') throw new Error('quoter reverted')
        return route(description, o.out(), true)
      },
    } : {}),
  })
  const host = {
    routes: async () => {
      calls.full++
      return [route('best pool', o.out(), (o.requote ?? 'ok') !== 'none'), route('second pool', o.second?.() ?? 1n, true)]
    },
    execution: async (r: Route, minOut: bigint, adapter: Address, deadline: bigint) => (calls.exec++, r.build(minOut, adapter, deadline)),
    adapter: (k: 'swap' | 'ticket') => (k === 'ticket' ? getAddress('0x0000000000000000000000000000000000007ac1') : ADAPTER),
  }
  return { host, calls }
}

async function at<T>(t: number, f: () => Promise<T> | T): Promise<T> {
  const real = Date.now
  Date.now = () => t
  try {
    return await f()
  } finally {
    Date.now = real
  }
}

const KEY = { tokenIn: WHYPE, tokenOut: MEME, amountIn: 1000n, adapter: 'swap' as const }

test('quote book: between full venue scans only the best route is re-quoted; a full scan every fullEveryMs', async () => {
  let out = 10_000n
  const { host, calls } = venueHost({ out: () => out })
  const book = new QuoteBook(host, { refreshMs: 0, fullEveryMs: 30_000 })
  const t0 = Date.now()
  await at(t0, () => book.watch([KEY]))
  assert.deepEqual([calls.full, calls.requote], [1, 0])
  for (let i = 1; i <= 5; i++) await at(t0 + i * 5_000, () => book.refresh())
  assert.deepEqual([calls.full, calls.requote], [1, 5], 'five ticks, five single-route re-quotes')
  out = 10_050n // a small move: still the re-quote
  await at(t0 + 29_000, () => book.refresh())
  assert.equal(book.get(WHYPE, MEME, 1000n, 'swap', Infinity)?.routes[0].amountOut, 10_050n, 'the fresh number is served')
  assert.equal(book.get(WHYPE, MEME, 1000n, 'swap', Infinity)?.routes[1].description, 'second pool', 'the other routes are kept')
  await at(t0 + 30_001, () => book.refresh())
  assert.deepEqual([calls.full, calls.requote], [2, 6], 'a full scan once 30 s passed')
})

test('quote book: a move beyond half the slippage, a failed re-quote, a best route below the second one, or no cheap re-quote: a full scan at once', async () => {
  let out = 10_000n
  let second = 1n
  const m = venueHost({ out: () => out, second: () => second })
  const book = new QuoteBook(m.host, { refreshMs: 0 })
  const t0 = Date.now()
  await at(t0, () => book.watch([KEY]))
  out = 10_200n // +2 % > 1.5 % (half of the default 3 % slippage)
  await at(t0 + 5_000, () => book.refresh())
  assert.deepEqual([m.calls.full, m.calls.requote], [2, 1])
  // a small move after that full scan: re-quote only (the second route's number is from the last full scan)
  second = 10_300n
  out = 10_210n
  await at(t0 + 10_000, () => book.refresh())
  assert.deepEqual([m.calls.full, m.calls.requote], [2, 2], 'within half the slippage: re-quote only')
  const f = venueHost({ out: () => out, requote: 'fail' })
  const b2 = new QuoteBook(f.host, { refreshMs: 0 })
  await at(t0, () => b2.watch([KEY]))
  await at(t0 + 5_000, () => b2.refresh())
  assert.deepEqual([f.calls.full, f.calls.requote], [2, 1], 'failed re-quote -> full scan')
  // the re-quoted best falls below the second route's last number
  let o2 = 10_000n
  const s2 = venueHost({ out: () => o2, second: () => 9_900n })
  const b5 = new QuoteBook(s2.host, { refreshMs: 0, slippageBps: { swap: 1_000 } })
  await at(t0, () => b5.watch([KEY]))
  o2 = 9_800n // -2 %: within half of 10 %, but below the second route
  await at(t0 + 5_000, () => b5.refresh())
  assert.deepEqual([s2.calls.full, s2.calls.requote], [2, 1])
  const n = venueHost({ out: () => out, requote: 'none' })
  const b3 = new QuoteBook(n.host, { refreshMs: 0 })
  await at(t0, () => b3.watch([KEY]))
  await at(t0 + 5_000, () => b3.refresh())
  assert.equal(n.calls.full, 2, 'a route without a cheap re-quote: full scans as before')
  const o = venueHost({ out: () => out })
  const b4 = new QuoteBook(o.host, { refreshMs: 0, incremental: false })
  await at(t0, () => b4.watch([KEY]))
  await at(t0 + 5_000, () => b4.refresh())
  assert.deepEqual([o.calls.full, o.calls.requote], [2, 0], 'incremental: false = the previous behaviour')
  assert.ok(book.stats.requote >= 2 && book.stats.full >= 2)
})

test('quote book: private-swap entries are pre-built on full scans only; ticket entries on every new quote', async () => {
  let out = 10_000n
  const s = venueHost({ out: () => out })
  const book = new QuoteBook(s.host, { refreshMs: 0 })
  const t0 = Date.now()
  await at(t0, () => book.watch([KEY, { ...KEY, adapter: 'ticket' }]))
  assert.equal(s.calls.exec, 2)
  out = 10_010n
  await at(t0 + 5_000, () => book.refresh())
  assert.equal(s.calls.exec, 3, 'only the ticket entry was built again')
})

test('quote book: shared() serves display quotes from one stream per key, leased; first call waits for the first quote', async () => {
  const { host, calls } = venueHost({ out: () => 5_000n })
  const book = new QuoteBook(host, { refreshMs: 0 })
  const [a, b] = await Promise.all([book.shared(KEY, { leaseMs: 300 }), book.shared(KEY, { leaseMs: 300 })])
  assert.equal(a?.routes[0].amountOut, 5_000n)
  assert.equal(a, b)
  assert.equal(calls.full, 1, 'two panels, one quote')
  await book.shared(KEY, { leaseMs: 300 })
  assert.equal(calls.full + calls.requote, 1, 'a fresh entry is served as it is')
  assert.equal(book.watched().length, 1)
  await new Promise((r) => setTimeout(r, 1_400))
  assert.equal(book.watched().length, 0, 'the lease ended: no background quotes for a closed panel')
})

test('quote transport: identical reads in flight / within the ttl share one call; others and errors do not', async () => {
  let n = 0
  let fail = false
  const inner = custom({
    request: async ({ method, params }: any) => {
      n++
      if (fail) throw new Error('boom')
      return method === 'eth_call' ? '0x' + String(params[0].data).slice(2).padStart(64, '0') : '0x1'
    },
  })
  const c = createPublicClient({ transport: quoteTransport(inner, { ttlMs: 200 }) })
  const call = (data: `0x${string}`) => c.call({ to: ADAPTER, data })
  await Promise.all([call('0x01'), call('0x01'), call('0x02')])
  assert.equal(n, 2)
  await call('0x01')
  assert.equal(n, 2, 'within the ttl')
  await new Promise((r) => setTimeout(r, 250))
  await call('0x01')
  assert.equal(n, 3, 'after the ttl')
  fail = true
  await assert.rejects(() => call('0x03'))
  fail = false
  const before = n
  await call('0x03')
  assert.equal(n, before + 1, 'errors are not kept')
})

test('coalescing fetch: identical GETs share one response (each caller its own clone); POSTs pass through', async () => {
  let n = 0
  const f = coalescingFetch((async () => (n++, new Response(JSON.stringify({ ok: n }), { status: 200 }))) as unknown as typeof fetch)
  const [a, b] = await Promise.all([f('http://k/routes?x=1'), f('http://k/routes?x=1')])
  assert.deepEqual([await a.json(), await b.json()], [{ ok: 1 }, { ok: 1 }])
  await f('http://k/routes?x=2')
  await f('http://k/build', { method: 'POST', body: '{}' })
  await f('http://k/build', { method: 'POST', body: '{}' })
  assert.equal(n, 4)
})

test('discovery cache: remembered per client and key; unknown answers and errors are asked again; can be switched off', async () => {
  const c1 = {}
  const c2 = {}
  let n = 0
  const f = async () => ++n
  assert.equal(await discovered(c1, 'k', 1_000, f), 1)
  assert.equal(await discovered(c1, 'k', 1_000, f), 1)
  assert.equal(await discovered(c2, 'k', 1_000, f), 2, 'another quote client asks itself')
  assert.equal(await discovered(c1, 'u', 1_000, f, { keep: () => false }), 3)
  assert.equal(await discovered(c1, 'u', 1_000, f, { keep: () => false }), 4, 'not kept')
  await assert.rejects(() => discovered(c1, 'e', 1_000, async () => Promise.reject(new Error('x'))))
  assert.equal(await discovered(c1, 'e', 1_000, f), 5, 'errors are not kept by default')
  setDiscoveryCache(false)
  try {
    assert.equal(await discovered(c1, 'k', 1_000, f), 6)
    assert.equal(await discovered(c1, 'k', 1_000, f), 7)
  } finally {
    setDiscoveryCache(true)
  }
})

test('discovery cache: a Montra launch check reads the code and asks the API once per few minutes', async () => {
  let code = 0
  const client = { getCode: async () => (code++, '0x6001') } as any
  const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  assert.equal(await isMontraHypeLaunch(client, MEME, { fetchImpl }), false)
  assert.equal(await isMontraHypeLaunch(client, MEME, { fetchImpl }), false)
  assert.equal(code, 1)
})

test('launch pools are found once; the pool route re-quotes with one quoter call', async () => {
  const key = sortedKey(MEME, WHYPE, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  const calls = { extsload: 0, quote: 0 }
  let out = 777n
  const client = {
    readContract: async ({ args }: any) => (calls.extsload++, args[0] === slot0Slot(poolId(key as V4PoolKey)) ? `0x${(1n << 96n).toString(16).padStart(64, '0')}` : `0x${'0'.repeat(64)}`),
    simulateContract: async () => (calls.quote++, { result: [out, 1n] }),
  } as any
  const [r] = await launchpadRoutes({ client, launchpad: ASCEND, tokenIn: WHYPE, tokenOut: MEME, amountIn: 1000n, whype: WHYPE })
  const e = calls.extsload
  assert.ok(e > 0 && r.amountOut === 777n)
  await launchpadRoutes({ client, launchpad: ASCEND, tokenIn: WHYPE, tokenOut: MEME, amountIn: 1000n, whype: WHYPE })
  assert.equal(calls.extsload, e, 'pool discovery remembered')
  out = 800n
  const q = calls.quote
  const again = await r.requote!()
  assert.equal(again?.amountOut, 800n)
  assert.equal(calls.quote, q + 1)
  assert.equal(calls.extsload, e)
  assert.equal(V4.quoter.length, 42)
})

test('KyberSwap route re-quotes with one /routes call', async () => {
  const urls: string[] = []
  let out = 900
  const fetchImpl = (async (u: string) => {
    urls.push(u)
    return new Response(JSON.stringify({ code: 0, data: { routeSummary: { amountOut: String(out), route: [[{ exchange: 'x' }]] }, routerAddress: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5' } }), { status: 200 })
  }) as unknown as typeof fetch
  const r = await kyberRoute({ tokenIn: WHYPE, tokenOut: MEME, amountIn: 1000n, adapter: ADAPTER, fetchImpl, quoteProxyUrl: 'http://keeper' })
  out = 950
  const again = await r!.requote!()
  assert.equal(again?.amountOut, 950n)
  assert.equal(urls.length, 2)
  assert.ok(urls.every((u) => u.startsWith('http://keeper/v1/swap/kyber/routes?')), 'through the quote proxy')
  void http
})
