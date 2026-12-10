/** live 2026-12-01: hl-proxy "proxy busy" (shared weight budget) made an end-session fail instead of waiting */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HyperliquidClient, setInfoBusyBackoff, isHlBusy, retryAfterMs } from '../src'

test('info: a 503 "proxy busy" from our hl-proxy is retried; other errors are not', async () => {
  setInfoBusyBackoff([1, 1, 1])
  let n = 0
  const busyTwice = (async () => (++n <= 2 ? new Response('{"error":"proxy busy, retry shortly"}', { status: 503 }) : new Response('{"ok":1}'))) as unknown as typeof fetch
  assert.deepEqual(await new HyperliquidClient({ api: 'http://hl.test', fetch: busyTwice }).info({ type: 'meta' }), { ok: 1 })
  assert.equal(n, 3)
  let m = 0
  const down = (async () => (++m, new Response('bad gateway', { status: 502 }))) as unknown as typeof fetch
  await assert.rejects(new HyperliquidClient({ api: 'http://hl.test', fetch: down }).info({ type: 'meta' }), /502/)
  assert.equal(m, 1)
  let s = 0
  const slowDown = (async () => (++s === 1 ? new Response('{"error":"slow down"}', { status: 429 }) : new Response('{"ok":2}'))) as unknown as typeof fetch
  assert.deepEqual(await new HyperliquidClient({ api: 'http://hl.test', fetch: slowDown }).info({ type: 'meta' }), { ok: 2 }, 'per-client 429 of the proxy is retried too')
  let k = 0
  const alwaysBusy = (async () => (++k, new Response('{"error":"proxy busy, retry shortly"}', { status: 503 }))) as unknown as typeof fetch
  await assert.rejects(new HyperliquidClient({ api: 'http://hl.test', fetch: alwaysBusy }).info({ type: 'meta' }), /503/)
  assert.equal(k, 4, 'gives up after the backoff list')
})

const busy503 = (headers: Record<string, string> = {}) => new Response('{"error":"proxy busy, retry shortly"}', { status: 503, headers })

test('info: one cool-down for every read of the client (no hammering), Retry-After honoured, HlBusyError at the end', async () => {
  setInfoBusyBackoff([20, 20, 20])
  // Retry-After (seconds) is waited out even when the backoff list says less
  let n = 0
  const at: number[] = []
  const once = (async () => (at.push(Date.now()), ++n === 1 ? busy503({ 'retry-after': '0.15' }) : new Response('{"ok":1}'))) as unknown as typeof fetch
  const c = new HyperliquidClient({ api: 'http://hl.test', fetch: once })
  assert.deepEqual(await c.info({ type: 'meta' }), { ok: 1 })
  assert.ok(at[1] - at[0] >= 140, `waited ${at[1] - at[0]} ms for Retry-After`)
  assert.equal(c.coolingDownMs(), 0)

  // while the client cools down, a second caller does not send anything either
  let m = 0
  const sent: number[] = []
  const busyThenOk = (async () => (sent.push(Date.now()), ++m === 1 ? busy503({ 'retry-after': '0.2' }) : new Response('{"ok":2}'))) as unknown as typeof fetch
  const d = new HyperliquidClient({ api: 'http://hl.test', fetch: busyThenOk })
  const first = d.info({ type: 'meta' })
  await new Promise((ok) => setTimeout(ok, 30))
  assert.ok(d.coolingDownMs() > 100, 'cooling down after the busy answer')
  const second = d.info({ type: 'allMids' })
  assert.deepEqual(await Promise.all([first, second]), [{ ok: 2 }, { ok: 2 }])
  assert.equal(m, 3)
  assert.ok(sent.slice(1).every((t) => t - sent[0] >= 190), 'nothing sent before the Retry-After passed')

  // a read that stays refused ends with HlBusyError (message as before, for callers that match on it)
  const always = (async () => busy503()) as unknown as typeof fetch
  const e = await new HyperliquidClient({ api: 'http://hl.test', fetch: always }).info({ type: 'meta' }).catch((x) => x)
  assert.equal(e.name, 'HlBusyError')
  assert.match(e.message, /^hyperliquid info 503: .*proxy busy/)
  assert.ok(isHlBusy(e))
  assert.ok(isHlBusy(new Error('hyperliquid: {"error":"proxy busy, retry shortly"}')), 'an action the proxy refused')
  assert.ok(!isHlBusy(new Error('hyperliquid info 502: bad gateway')))
  assert.ok(!isHlBusy(new Error('hyperliquid: Order has invalid size')))

  // Hyperliquid's own 429 (forwarded) is not the proxy refusing: not retried
  let k = 0
  const hlLimit = (async () => (++k, new Response('{"error":"hyperliquid rate limit"}', { status: 429 }))) as unknown as typeof fetch
  await assert.rejects(new HyperliquidClient({ api: 'http://hl.test', fetch: hlLimit }).info({ type: 'meta' }), /429/)
  assert.equal(k, 1)
  assert.equal(retryAfterMs('2'), 2000)
  assert.equal(retryAfterMs('999'), 30_000, 'capped')
  assert.equal(retryAfterMs(null), undefined)
  setInfoBusyBackoff([1_000, 2_000, 4_000, 8_000, 10_000])
})

test('exchange: a refusal of the proxy (nothing forwarded) is sent again, the same signed body; anything else is returned as is', async () => {
  setInfoBusyBackoff([5, 5, 5])
  const bodies: string[] = []
  let n = 0
  const f = (async (_u: string, init: RequestInit) => (bodies.push(String(init.body)), ++n <= 2 ? busy503() : new Response('{"status":"ok","response":{"type":"default"}}'))) as unknown as typeof fetch
  const c = new HyperliquidClient({ api: 'http://hl.test', fetch: f })
  const sig = { r: '0x01', s: '0x02', v: 27 } as const
  assert.deepEqual(await c.exchangeRaw({ type: 'noop' }, sig as never, 7), { status: 'ok', response: { type: 'default' } })
  assert.equal(bodies.length, 3)
  assert.ok(bodies.every((b) => b === bodies[0]), 'the same nonce and signature every time')
  let m = 0
  const err = (async () => (++m, new Response('{"status":"err","response":"Order has invalid size"}', { status: 200 }))) as unknown as typeof fetch
  assert.equal((await new HyperliquidClient({ api: 'http://hl.test', fetch: err }).exchangeRaw({ type: 'noop' }, sig as never, 8)).status, 'err')
  assert.equal(m, 1)
  let k = 0
  const stuck = (async () => (++k, busy503())) as unknown as typeof fetch
  assert.deepEqual(await new HyperliquidClient({ api: 'http://hl.test', fetch: stuck }).exchangeRaw({ type: 'noop' }, sig as never, 9), { error: 'proxy busy, retry shortly' })
  assert.equal(k, 4, 'three more tries, then the refusal is returned (sendL1 throws on it)')
  setInfoBusyBackoff([1_000, 2_000, 4_000, 8_000, 10_000])
})
