import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { keccak256, type Address } from 'viem'
import { SottoKeys, planFunding, relayQuoteRequest, fetchRelayQuote, aliasIdOf } from '@sotto/client'
import { createQuoteProxy, validateQuoteRequest, SaltedRateLimiter, clientAddress } from '../src/quoteProxy'

const KEY = 'test-relay-key-0123456789'
const CHAINS = [99901, 999]
const keys = new SottoKeys(new TextEncoder().encode('proxy-test'.padEnd(32, '_')))
const a = (n: number) => ('0x' + n.toString(16).padStart(40, '0')) as Address
const ends = { elysiumBridge: a(0xe1), elysiumCodeHash: keccak256('0x01'), hyperBridge: a(0x41), hyperCodeHash: keccak256('0x02') }
const t = planFunding(keys, 1, ends, { amount: 100_000_000n, aliasId: aliasIdOf(a(0xa11a5)), minArrival: 95_000_000n, now: 1_800_000_000 })
const goodBody = () => JSON.parse(JSON.stringify(relayQuoteRequest(t)))

type Call = { url: string; init: RequestInit }
function upstream(status = 200, body: unknown = { requestId: '0x01', steps: [] }) {
  const calls: Call[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, f }
}

test('forwards a bridge quote to /quote/v3 with the API key and nothing about the client', async () => {
  const up = upstream()
  const proxy = createQuoteProxy({ apiKey: KEY, upstream: 'https://relay.test/', chains: CHAINS, fetch: up.f })
  const r = await proxy(goodBody())
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { requestId: '0x01', steps: [] })
  assert.equal(up.calls.length, 1)
  assert.equal(up.calls[0].url, 'https://relay.test/quote/v3')
  const h = up.calls[0].init.headers as Record<string, string>
  assert.deepEqual(Object.keys(h).sort(), ['accept', 'content-type', 'x-api-key'], 'no forwarded-for, no user agent, no cookies')
  assert.equal(h['x-api-key'], KEY)
  assert.deepEqual(JSON.parse(String(up.calls[0].init.body)), goodBody())
})

test('without RELAY_API_KEY: 503, nothing sent upstream', async () => {
  const up = upstream()
  const r = await createQuoteProxy({ upstream: 'https://relay.test', chains: CHAINS, fetch: up.f })(goodBody())
  assert.equal(r.status, 503)
  assert.equal(up.calls.length, 0)
})

test('RELAY_KEYLESS_FALLBACK without a key: the same checked request goes to the keyless legacy /quote, no key header', async () => {
  const up = upstream()
  const r = await createQuoteProxy({ upstream: 'https://relay.test/', chains: CHAINS, fetch: up.f, keylessFallback: true })(goodBody())
  assert.equal(r.status, 200)
  assert.equal(up.calls.length, 1)
  assert.equal(up.calls[0].url, 'https://relay.test/quote')
  assert.deepEqual(Object.keys(up.calls[0].init.headers as Record<string, string>).sort(), ['accept', 'content-type'])
  assert.deepEqual(JSON.parse(String(up.calls[0].init.body)), goodBody())
  // still validated before anything leaves
  const bad = await createQuoteProxy({ upstream: 'https://relay.test', chains: CHAINS, fetch: up.f, keylessFallback: true })({ ...goodBody(), evil: 1 })
  assert.equal(bad.status, 400)
  assert.equal(up.calls.length, 1)
  // with a key the fallback is irrelevant: v3 with the key
  const withKey = upstream()
  await createQuoteProxy({ apiKey: KEY, upstream: 'https://relay.test', chains: CHAINS, fetch: withKey.f, keylessFallback: true })(goodBody())
  assert.equal(withKey.calls[0].url, 'https://relay.test/quote/v3')
})

test('only bridge quotes: unknown fields, other chains, malformed values are refused before Relay', async () => {
  const up = upstream()
  const proxy = createQuoteProxy({ apiKey: KEY, upstream: 'https://relay.test', chains: CHAINS, fetch: up.f })
  const bad = [
    { ...goodBody(), txs: [{ to: a(1), data: '0x', value: '0' }] },
    { ...goodBody(), originChainId: 1 },
    { ...goodBody(), destinationChainId: 99901 },
    { ...goodBody(), user: 'vitalik.eth' },
    { ...goodBody(), amount: '-1' },
    { ...goodBody(), amount: 100 },
    { ...goodBody(), tradeType: 'EXPECTED_OUTPUT' },
    JSON.parse('{"__proto__":{"x":1}}'),
    [goodBody()],
    null,
  ]
  for (const b of bad) assert.equal((await proxy(b)).status, 400, JSON.stringify(b))
  const { amount: _drop, ...missing } = goodBody()
  assert.equal((await proxy(missing)).status, 400)
  assert.equal(up.calls.length, 0)
  assert.deepEqual(validateQuoteRequest({ ...goodBody(), referrer: 'debug-force-refund' }, CHAINS).referrer, 'debug-force-refund')
})

test('upstream errors: Relay 4xx passed as errorCode, key refusal and 5xx become 502; the key never comes back', async () => {
  const cases: [number, unknown, number][] = [
    [400, { message: 'Invalid amount', errorCode: 'INVALID_REQUEST_PARAMS' }, 400],
    [401, { message: 'unauthorized', errorCode: 'UNAUTHORIZED_QUOTE' }, 502],
    [429, { message: 'slow', errorCode: 'RATE_LIMITED' }, 429],
    [503, { message: 'x', errorCode: 'SERVICE_UNAVAILABLE' }, 502],
  ]
  for (const [status, body, expect] of cases) {
    const up = upstream(status, body)
    const r = await createQuoteProxy({ apiKey: KEY, upstream: 'https://relay.test', chains: CHAINS, fetch: up.f })(goodBody())
    assert.equal(r.status, expect)
    assert.equal((r.body as any).errorCode, (body as any).errorCode)
    assert.ok(!JSON.stringify(r.body).includes(KEY))
  }
  const down = (async () => { throw new Error(`connect failed with key ${KEY}`) }) as unknown as typeof fetch
  const r = await createQuoteProxy({ apiKey: KEY, upstream: 'https://relay.test', chains: CHAINS, fetch: down })(goodBody())
  assert.equal(r.status, 502)
  assert.ok(!JSON.stringify(r.body).includes(KEY))
})

test('rate limiter: per client per minute, stores salted hashes only, forgets on rotation', () => {
  const l = new SaltedRateLimiter(3, 3_600_000, 0)
  for (let i = 0; i < 3; i++) assert.equal(l.limited('203.0.113.7', 1000 + i), false)
  assert.equal(l.limited('203.0.113.7', 1004), true)
  assert.equal(l.limited('198.51.100.1', 1005), false, 'other clients unaffected')
  assert.equal(l.limited('203.0.113.7', 62_000), false, 'window of one minute')
  assert.ok(l.keys().every((k) => !k.includes('203') && k.length === 16))
  l.limited('203.0.113.7', 3_600_001) // rotation drops the table
  assert.equal(l.keys().length, 1)
  assert.equal(new SaltedRateLimiter(0).limited('x'), false, '0 = off')
})

test('end to end: client fetchRelayQuote -> proxy over HTTP -> mocked Relay; client IP never reaches Relay', async () => {
  const up = upstream(200, { requestId: '0xabc', steps: [] })
  const proxy = createQuoteProxy({ apiKey: KEY, upstream: 'https://relay.test', chains: CHAINS, fetch: up.f })
  const logs: string[] = []
  const orig = console.log
  console.log = (...x: unknown[]) => { logs.push(x.join(' ')) }
  const server = createServer(async (req, res) => {
    let s = ''
    for await (const c of req) s += c
    const r = await proxy(JSON.parse(s))
    res.writeHead(r.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(r.body))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  try {
    const port = (server.address() as AddressInfo).port
    const q = await fetchRelayQuote(t, { proxyUrl: `http://127.0.0.1:${port}` })
    assert.equal(q.requestId, '0xabc')
    const sent = JSON.stringify(up.calls[0].init)
    assert.ok(!sent.includes('127.0.0.1'), 'the client address is not forwarded')
    assert.equal(logs.length, 0, 'nothing logged')
  } finally {
    console.log = orig
    server.close()
  }
})

test('clientAddress: behind the proxy the LAST X-Forwarded-For hop (the client cannot pick its bucket); else the socket', () => {
  const req = (xff: string | string[] | undefined) => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '10.0.0.2' } })
  assert.equal(clientAddress(req('6.6.6.6, 1.2.3.4'), true), '1.2.3.4', 'a spoofed first hop is ignored')
  assert.equal(clientAddress(req('7.7.7.7, 1.2.3.4'), true), '1.2.3.4')
  assert.equal(clientAddress(req(['6.6.6.6', '1.2.3.4']), true), '1.2.3.4')
  assert.equal(clientAddress(req('1.2.3.4'), true), '1.2.3.4')
  assert.equal(clientAddress(req(undefined), true), '10.0.0.2')
  assert.equal(clientAddress(req('6.6.6.6, 1.2.3.4'), false), '10.0.0.2', 'without TRUST_PROXY the header is ignored')
})
