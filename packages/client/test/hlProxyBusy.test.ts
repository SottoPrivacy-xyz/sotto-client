/** live 2026-12-01: hl-proxy "proxy busy" (shared weight budget) made an end-session fail instead of waiting */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HyperliquidClient, setInfoBusyBackoff } from '../src'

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
