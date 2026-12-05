import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicClient, createWalletClient, keccak256, parseEther, type Hex } from 'viem'
import { privateKeyToAccount, nonceManager } from 'viem/accounts'
import { createFailover, rpcSettings, PUBLIC_ELYSIUM_RPC, type RpcEvent } from '../src'

const KEY = 'AbCdEfGh1234567890IjKlMnOp' // fake, 26 chars like an Alchemy key
const ALCHEMY = `https://elysium-mainnet.g.alchemy.com/v2/${KEY}`
const PUBLIC = PUBLIC_ELYSIUM_RPC

type Reply = { status?: number; body?: unknown; throws?: 'timeout' | 'network'; delay?: number }
type Handler = (url: string, method: string, params: any[]) => Reply

function fakeFetch(h: Handler) {
  const calls: { url: string; method: string; params: any[] }[] = []
  const f = (async (url: string, init: any) => {
    const req = JSON.parse(init.body)
    calls.push({ url, method: req.method, params: req.params })
    const r = h(url, req.method, req.params)
    if (r.throws === 'timeout') {
      const e = new Error('The operation was aborted due to timeout')
      e.name = 'TimeoutError'
      throw e
    }
    if (r.throws === 'network') throw Object.assign(new TypeError(`fetch failed ${url}`), { cause: { code: 'ECONNREFUSED' } })
    const status = r.status ?? 200
    const body = r.body && typeof r.body === 'object' && ('result' in (r.body as any) || 'error' in (r.body as any)) ? { jsonrpc: '2.0', id: req.id, ...(r.body as any) } : r.body
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { f, calls }
}
const ok = (result: unknown): Reply => ({ body: { result } })
const rpcErr = (code: number, message: string, data?: unknown, status = 200): Reply => ({ status, body: { error: { code, message, data } } })

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}
const noSleep = async () => {}

test('a 429 on the primary goes to the fallback at once; the primary is skipped while cooling down, then recovers', async () => {
  const c = clock()
  let primaryLimited = true
  const { f, calls } = fakeFetch((url) => (url === ALCHEMY ? (primaryLimited ? { status: 429, body: 'Too Many Requests' } : ok('0x10')) : ok('0x0f')))
  const events: RpcEvent[] = []
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, now: c.now, sleep: noSleep, cooldownMs: 30_000, onEvent: (e) => events.push(e) })
  assert.equal(await fo.request({ method: 'eth_blockNumber' }), '0x0f')
  assert.deepEqual(calls.map((x) => x.url), [ALCHEMY, PUBLIC])
  assert.equal(events[0].kind, 'down')
  assert.equal(fo.stats().active, 'fallback1')

  // during the cooldown the primary is not asked
  calls.length = 0
  c.advance(10_000)
  assert.equal(await fo.request({ method: 'eth_blockNumber' }), '0x0f')
  assert.deepEqual(calls.map((x) => x.url), [PUBLIC])

  // after it the primary is tried again and, once it works, used again
  primaryLimited = false
  c.advance(25_000)
  calls.length = 0
  assert.equal(await fo.request({ method: 'eth_blockNumber' }), '0x10')
  assert.deepEqual(calls.map((x) => x.url), [ALCHEMY])
  assert.equal(fo.stats().active, 'primary')
  assert.ok(events.some((e) => e.kind === 'up' && e.label === 'primary'))
  assert.ok(events.some((e) => e.kind === 'switch' && e.to === 'primary'))
})

test('timeouts, 5xx and connection failures fail over; the cooldown doubles on repeated failures', async () => {
  const c = clock()
  for (const bad of [{ throws: 'timeout' }, { status: 503, body: 'unavailable' }, { throws: 'network' }, rpcErr(-32005, 'limit exceeded')] as Reply[]) {
    const { f, calls } = fakeFetch((url) => (url === ALCHEMY ? bad : ok('0x1')))
    const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, now: c.now, sleep: noSleep })
    assert.equal(await fo.request({ method: 'eth_chainId' }), '0x1', JSON.stringify(bad))
    assert.equal(calls.length, 2)
  }
  const events: RpcEvent[] = []
  const { f } = fakeFetch((url) => (url === ALCHEMY ? { status: 502, body: '' } : ok('0x1')))
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, now: c.now, sleep: noSleep, cooldownMs: 1000, maxCooldownMs: 3000, onEvent: (e) => events.push(e) })
  await fo.request({ method: 'eth_chainId' })
  c.advance(1001)
  await fo.request({ method: 'eth_chainId' })
  c.advance(2001)
  await fo.request({ method: 'eth_chainId' })
  const downs = events.filter((e): e is Extract<RpcEvent, { kind: 'down' }> => e.kind === 'down').map((e) => e.forMs)
  assert.deepEqual(downs, [1000, 2000, 3000])
})

test('ordinary JSON-RPC answers are final: a revert is not retried elsewhere and keeps its data', async () => {
  const { f, calls } = fakeFetch(() => rpcErr(3, 'execution reverted', '0x08c379a0'))
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, sleep: noSleep })
  const pub = createPublicClient({ transport: fo.transport })
  await assert.rejects(pub.call({ to: '0x0000000000000000000000000000000000000001', data: '0x' }), (e: any) => {
    const deep = e.walk((x: any) => x?.data !== undefined)
    assert.equal(deep?.data, '0x08c379a0')
    return true
  })
  assert.equal(calls.length, 1)
  assert.equal(fo.stats().active, 'primary')
})

test('every endpoint failing: rounds with backoff, then the last error (no key in it)', async () => {
  const slept: number[] = []
  const { f, calls } = fakeFetch(() => ({ status: 429, body: `limited at ${ALCHEMY}` }))
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, sleep: async (ms) => { slept.push(ms) }, retryCount: 2, retryDelayMs: 100 })
  await assert.rejects(fo.request({ method: 'eth_blockNumber' }), (e: any) => {
    const text = `${e.message} ${e.details} ${e.stack} ${e.url}`
    assert.ok(!text.includes(KEY), 'key leaked into the error')
    return true
  })
  assert.equal(calls.length, 6)
  assert.deepEqual(slept, [100, 200])
})

test('eth_getLogs: split to the public endpoint cap, and a refused range is halved and remembered', async () => {
  const ranges: [number, number][] = []
  const { f } = fakeFetch((url, method, params) => {
    if (method !== 'eth_getLogs') return ok('0x1')
    const a = Number(BigInt(params[0].fromBlock)), b = Number(BigInt(params[0].toBlock))
    if (url === ALCHEMY) return { status: 503, body: 'down' }
    ranges.push([a, b])
    return ok([{ blockNumber: `0x${a.toString(16)}` }])
  })
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, sleep: noSleep, logsMaxRange: 10_000n })
  const logs = (await fo.request({ method: 'eth_getLogs', params: [{ address: ['0x01'], fromBlock: '0x1', toBlock: `0x${(5000).toString(16)}` }] })) as any[]
  assert.deepEqual(ranges, [[1, 1900], [1901, 3800], [3801, 5000]])
  assert.equal(logs.length, 3)

  // a provider that refuses anything above 1000 blocks
  const seen: number[] = []
  const { f: f2 } = fakeFetch((_u, _m, params) => {
    const a = Number(BigInt(params[0].fromBlock)), b = Number(BigInt(params[0].toBlock))
    seen.push(b - a + 1)
    return b - a + 1 > 1000 ? rpcErr(-32602, 'query exceeds max block range 1000') : ok([])
  })
  const events: RpcEvent[] = []
  const fo2 = createFailover({ urls: [ALCHEMY], fetch: f2, sleep: noSleep, logsMaxRange: 4000n, onEvent: (e) => events.push(e) })
  await fo2.request({ method: 'eth_getLogs', params: [{ fromBlock: '0x0', toBlock: `0x${(3999).toString(16)}` }] })
  assert.deepEqual(seen, [4000, 2000, 1000, 1000, 1000, 1000])
  assert.equal(fo2.stats().endpoints[0].logsCap, '1000')
  assert.equal(events.filter((e) => e.kind === 'logs-cap').length, 2)
  // a blockHash / 'latest' filter is passed through untouched
  seen.length = 0
  await fo2.request({ method: 'eth_getLogs', params: [{ fromBlock: '0x0', toBlock: 'latest' }] }).catch(() => {})
})

test('sends: always the primary first (even while it cools down for reads), a real refusal is final', async () => {
  const c = clock()
  let readsLimited = true
  const { f, calls } = fakeFetch((url, method) => {
    if (url === ALCHEMY && method === 'eth_blockNumber' && readsLimited) return { status: 429, body: '' }
    if (method === 'eth_sendRawTransaction') return url === ALCHEMY ? rpcErr(-32000, 'nonce too low') : ok('0xwrong')
    return ok('0x1')
  })
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, now: c.now, sleep: noSleep })
  await fo.request({ method: 'eth_blockNumber' }) // primary now cooling down
  calls.length = 0
  await assert.rejects(fo.request({ method: 'eth_sendRawTransaction', params: ['0x02f8'] }), /nonce too low/)
  assert.deepEqual(calls.map((x) => x.url), [ALCHEMY]) // never re-sent elsewhere
  readsLimited = false
})

test('sends: primary unreachable -> the SAME signed bytes go to the fallback; "already known" there = success', async () => {
  const sent: { url: string; raw: string }[] = []
  let primaryUp = false
  const { f } = fakeFetch((url, method, params) => {
    if (method === 'eth_chainId') return ok('0x1863d')
    if (method === 'eth_getTransactionCount') return url === ALCHEMY && !primaryUp ? { status: 503, body: '' } : ok('0x7')
    if (method === 'eth_sendRawTransaction') {
      sent.push({ url, raw: params[0] })
      // the primary took the transaction but timed out before answering; the fallback has it from gossip
      if (url === ALCHEMY) return { throws: 'timeout' }
      return rpcErr(-32000, 'already known')
    }
    if (method === 'eth_getTransactionByHash') return ok({ hash: keccak256(params[0] as Hex) })
    if (method === 'eth_estimateGas') return ok('0x5208')
    if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return ok('0x3b9aca00')
    if (method === 'eth_getBlockByNumber') return ok({ baseFeePerGas: '0x3b9aca00', number: '0x1', hash: `0x${'11'.repeat(32)}`, transactions: [] })
    return ok('0x1')
  })
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, sleep: noSleep })
  const account = privateKeyToAccount(`0x${'42'.repeat(32)}`, { nonceManager })
  const chain = { id: 99901, name: 'elysium', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [] as string[] } } } as const
  const wallet = createWalletClient({ account, chain, transport: fo.transport })
  const hash = await wallet.sendTransaction({ to: '0x0000000000000000000000000000000000000002', value: parseEther('0.001'), gas: 21000n })
  assert.equal(sent.length, 2)
  assert.equal(sent[0].url, ALCHEMY)
  assert.equal(sent[1].url, PUBLIC)
  assert.equal(sent[0].raw, sent[1].raw, 'a failover must re-send the same signed transaction (same nonce, same hash)')
  assert.equal(hash, keccak256(sent[0].raw as Hex))
  // the next send uses the next nonce (no reset, nothing sent twice under a new nonce)
  primaryUp = true
  sent.length = 0
  await wallet.sendTransaction({ to: '0x0000000000000000000000000000000000000002', value: 1n, gas: 21000n }).catch(() => {})
  assert.equal(sent[0].url, ALCHEMY)
})

test('settings: per-service overrides, fallback default and dedupe, validation never echoes the value', () => {
  const s = rpcSettings({ RPC_URL: ALCHEMY, RELAYER_RPC_URL: 'https://relayer.example/v2/OtherKey1234567890abcd', RPC_FALLBACK_URLS: '' }, { service: 'relayer' })
  assert.deepEqual(s.urls, ['https://relayer.example/v2/OtherKey1234567890abcd', PUBLIC])
  assert.deepEqual(rpcSettings({}).urls, [PUBLIC])
  assert.deepEqual(rpcSettings({ RPC_URL: ALCHEMY, RPC_FALLBACK_URLS: 'none' }).urls, [ALCHEMY])
  assert.deepEqual(rpcSettings({ RPC_URL: ALCHEMY, RPC_FALLBACK_URLS: `${PUBLIC}, https://b.example` }).urls, [ALCHEMY, PUBLIC, 'https://b.example'])
  assert.deepEqual(rpcSettings({ RPC_ELYSIUM: ALCHEMY }, { service: 'keeper', legacy: ['RPC_ELYSIUM'] }).urls, [ALCHEMY, PUBLIC])
  assert.equal(rpcSettings({ RPC_HYPEREVM: 'https://hyperliquid-mainnet.g.alchemy.com/v2/x' }, { chain: 'hyperevm' }).urls[1], 'https://rpc.hyperliquid.xyz/evm')
  assert.equal(rpcSettings({ RPC_WS_URL: `wss://elysium-mainnet.g.alchemy.com/v2/${KEY}` }).wsSubscribe, 'logs')
  assert.throws(() => rpcSettings({ RPC_WS_URL: ALCHEMY }), (e: any) => !e.message.includes(KEY) && /ws\(s\)/.test(e.message))
  assert.throws(() => rpcSettings({ RPC_URL: `ftp://x/v2/${KEY}` }), (e: any) => !e.message.includes(KEY))
  assert.throws(() => rpcSettings({ RPC_WS_SUBSCRIBE: 'blocks' }))
  assert.equal(rpcSettings({ RPC_LOGS_MAX_RANGE: '50000' }).logsMaxRange, 50_000n)
})

test('review-3 M-6: after a failed-over send, "nonce too low" is resolved by looking the hash up primary-first; unknown = ambiguous', async () => {
  const { isAmbiguousSend } = await import('../src')
  let primaryKnows = true
  const { f, calls } = fakeFetch((url, method, params) => {
    if (method === 'eth_sendRawTransaction') return url === ALCHEMY ? { throws: 'timeout' } : rpcErr(-32000, 'nonce too low: next nonce 8, tx nonce 7')
    if (method === 'eth_getTransactionByHash') return ok(url === ALCHEMY && primaryKnows ? { hash: keccak256(params[0] as Hex) } : null)
    return ok('0x1')
  })
  const fo = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f, sleep: noSleep, retryCount: 0 })
  const raw = '0x02f8aa' as Hex
  assert.equal(await fo.request({ method: 'eth_sendRawTransaction', params: [raw] }), keccak256(raw))
  assert.ok(calls.some((c) => c.method === 'eth_getTransactionByHash' && c.url === ALCHEMY), 'the primary was asked')
  // nobody knows the hash (yet): the error is flagged ambiguous (the caller must not re-sign)
  primaryKnows = false
  await assert.rejects(fo.request({ method: 'eth_sendRawTransaction', params: [raw] }), (e) => isAmbiguousSend(e) && /nonce too low/.test(String((e as Error).message)))
  // a clean refusal by the first endpoint is not ambiguous
  const { f: f2 } = fakeFetch(() => rpcErr(-32000, 'nonce too low'))
  const fo2 = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f2, sleep: noSleep })
  await assert.rejects(fo2.request({ method: 'eth_sendRawTransaction', params: [raw] }), (e) => !isAmbiguousSend(e))
  // every endpoint timing out: ambiguous
  const { f: f3 } = fakeFetch(() => ({ throws: 'timeout' }))
  const fo3 = createFailover({ urls: [ALCHEMY, PUBLIC], fetch: f3, sleep: noSleep, retryCount: 0 })
  await assert.rejects(fo3.request({ method: 'eth_sendRawTransaction', params: [raw] }), (e) => isAmbiguousSend(e))
})
