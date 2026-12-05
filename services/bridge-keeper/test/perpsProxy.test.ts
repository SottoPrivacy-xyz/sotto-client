import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keccak256, type Address } from 'viem'
import {
  SottoKeys, planPerpsFunding, planPerpsReturn, planGasDrop, perpsFundingQuoteRequest, perpsReturnQuoteRequest,
  gasDropQuoteRequest, HYPERCORE,
} from '@sotto/client'
import { createQuoteProxy, createAuthorizeProxy, validateQuoteRequest, validateAuthorizeRequest } from '../src/quoteProxy'

const KEY = 'test-relay-key-0123456789'
const CHAINS = [99901, 999, 1337]
const keys = new SottoKeys(new TextEncoder().encode('perps-proxy'.padEnd(32, '_')))
const a = (n: number) => ('0x' + n.toString(16).padStart(40, '0')) as Address
const ends = { elysiumBridge: a(0xe1), elysiumCodeHash: keccak256('0x01') }
const NOW = 1_800_000_000
const fund = () => JSON.parse(JSON.stringify(perpsFundingQuoteRequest(planPerpsFunding(keys, ends, { accountIndex: 0, transferIndex: 0, amount: 500_000_000n, now: NOW }))))
const ret = () => JSON.parse(JSON.stringify(perpsReturnQuoteRequest(planPerpsReturn(keys, ends, { accountIndex: 0, transferIndex: 1, amount: 250_000_000n, now: NOW }))))
const gas = () => JSON.parse(JSON.stringify(gasDropQuoteRequest(planGasDrop(keys, { accountIndex: 0, transferIndex: 2 }))))

function upstream(status = 200, body: unknown = { ok: true }) {
  const calls: { url: string; init: RequestInit }[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, f }
}

test('quote proxy accepts the perps routes (Elysium <-> HyperCore, HyperCore -> HYPE) with 16-byte HyperCore currencies', async () => {
  const up = upstream()
  const proxy = createQuoteProxy({ apiKey: KEY, upstream: 'https://relay.test', chains: CHAINS, fetch: up.f })
  for (const b of [fund(), ret(), gas()]) assert.equal((await proxy(b)).status, 200, JSON.stringify(b))
  assert.equal(up.calls.length, 3)
  assert.equal(JSON.parse(String(up.calls[0].init.body)).destinationCurrency, HYPERCORE.perpsUsdc)
})

test('quote proxy: a currency must have its own chain\'s format; HyperCore is refused when not configured', async () => {
  assert.throws(() => validateQuoteRequest({ ...fund(), destinationCurrency: a(5) }, CHAINS), /destinationCurrency/)
  assert.throws(() => validateQuoteRequest({ ...ret(), originCurrency: a(5) }, CHAINS), /originCurrency/)
  assert.throws(() => validateQuoteRequest({ ...ret(), destinationCurrency: HYPERCORE.perpsUsdc }, CHAINS), /destinationCurrency/)
  assert.throws(() => validateQuoteRequest({ ...fund(), destinationCurrency: '0x1234' }, CHAINS), /destinationCurrency/)
  assert.throws(() => validateQuoteRequest(fund(), [99901, 999]), /not a bridge route/)
})

const goodAuth = () => ({
  signature: '0x' + 'ab'.repeat(65),
  body: { type: 'nonce-mapping', walletChainId: 1337, wallet: a(7), depositor: a(7), id: keccak256('0x02'), nonce: 1796067109089, signatureChainId: 1 },
})

test('authorize proxy: forwards exactly one nonce-mapping body to /authorize with the key, nothing about the client', async () => {
  const up = upstream(200, { message: 'ok' })
  const proxy = createAuthorizeProxy({ apiKey: KEY, upstream: 'https://relay.test/', fetch: up.f })
  const r = await proxy(goodAuth())
  assert.equal(r.status, 200)
  assert.equal(up.calls[0].url, `https://relay.test/authorize?signature=${goodAuth().signature}`)
  const h = up.calls[0].init.headers as Record<string, string>
  assert.deepEqual(Object.keys(h).sort(), ['accept', 'content-type', 'x-api-key'])
  assert.deepEqual(JSON.parse(String(up.calls[0].init.body)), goodAuth().body)
  // without a key it still forwards (IP privacy), just without the header
  const up2 = upstream()
  await createAuthorizeProxy({ upstream: 'https://relay.test', fetch: up2.f })(goodAuth())
  assert.ok(!('x-api-key' in (up2.calls[0].init.headers as Record<string, string>)))
})

test('authorize proxy: anything else is refused before Relay; upstream errors mapped, key never echoed', async () => {
  const up = upstream()
  const proxy = createAuthorizeProxy({ apiKey: KEY, upstream: 'https://relay.test', fetch: up.f })
  const g = goodAuth()
  const bad = [
    { ...g, extra: 1 },
    { ...g, signature: '0x1234' },
    { ...g, body: { ...g.body, type: 'withdrawal' } },
    { ...g, body: { ...g.body, walletChainId: 999 } },
    { ...g, body: { ...g.body, wallet: 'x' } },
    { ...g, body: { ...g.body, id: '0x12' } },
    { ...g, body: { ...g.body, nonce: -1 } },
    { ...g, body: { ...g.body, other: 1 } },
    { signature: g.signature, body: { type: 'nonce-mapping' } },
    [g],
    null,
  ]
  for (const b of bad) assert.equal((await proxy(b)).status, 400, JSON.stringify(b))
  assert.equal(up.calls.length, 0)
  assert.equal(validateAuthorizeRequest({ ...g, body: { ...g.body, referrer: 'sotto' } }).body.referrer, 'sotto')
  for (const [status, expect] of [[400, 400], [401, 502], [500, 502]] as const) {
    const u = upstream(status, { message: 'm', errorCode: 'E' })
    const r = await createAuthorizeProxy({ apiKey: KEY, upstream: 'https://relay.test', fetch: u.f })(g)
    assert.equal(r.status, expect)
    assert.ok(!JSON.stringify(r.body).includes(KEY))
  }
})
