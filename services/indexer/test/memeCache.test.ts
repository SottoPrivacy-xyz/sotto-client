import { test } from 'node:test'
import assert from 'node:assert/strict'
import { memeTokenPath, SwrCache, WarmQueue } from '../src/memeCache'

const tick = () => new Promise((r) => setTimeout(r, 0))

test('stale-while-revalidate: an expired entry is served at once and refreshed once in the background', async () => {
  let now = 0
  const c = new SwrCache(() => now)
  let calls = 0
  const fn = async () => ++calls
  assert.equal(await c.get('k', 1000, fn, { staleMs: 10_000 }), 1)
  now = 1500 // expired, inside the stale window
  const a = c.get('k', 1000, fn, { staleMs: 10_000 }) // old value, no wait
  const b = c.get('k', 1000, fn, { staleMs: 10_000 }) // still one refresh only
  assert.deepEqual(await Promise.all([a, b]), [1, 1])
  await tick()
  assert.equal(calls, 2)
  assert.equal(await c.get('k', 1000, fn, { staleMs: 10_000 }), 2)
  now = 50_000 // past the stale window: wait for a fresh value
  assert.equal(await c.get('k', 1000, fn, { staleMs: 10_000 }), 3)
})

test('failures are never cached; a failed refresh keeps the old value', async () => {
  let now = 0
  const c = new SwrCache(() => now)
  await assert.rejects(c.get('x', 1000, async () => { throw new Error('rpc') }))
  assert.equal(c.map.has('x'), false)
  assert.equal(await c.get('x', 1000, async () => 'ok', { staleMs: 5000 }), 'ok')
  now = 2000
  assert.equal(await c.get('x', 1000, async () => { throw new Error('rpc') }, { staleMs: 5000 }), 'ok')
  await tick()
  assert.equal(await c.get('x', 1000, async () => 'new', { staleMs: 5000 }), 'ok') // the failed refresh may retry
  await tick()
  assert.equal(await c.get('x', 1000, async () => 'never', { staleMs: 5000 }), 'new')
})

test('warm queue: bounded concurrency, dedup per interval, bounded backlog', async () => {
  let inFlight = 0, peak = 0, done = 0
  const release: (() => void)[] = []
  const q = new WarmQueue(async () => {
    inFlight++; peak = Math.max(peak, inFlight)
    await new Promise<void>((r) => release.push(r))
    inFlight--; done++
  }, { concurrency: 2, maxQueued: 3, everyMs: 60_000, now: () => 0 })
  for (const k of ['a', 'b', 'c', 'd', 'e', 'f', 'a']) q.add(k)
  assert.equal(q.active, 2)
  assert.equal(q.size, 3) // c, d, e queued; f dropped (backlog full); a deduplicated
  while (release.length) { release.shift()!(); await tick(); await tick() }
  assert.equal(done, 5)
  assert.equal(peak, 2)
  assert.equal(q.add('a'), false) // warmed less than everyMs ago
})

test('only /v1/memes/:token is the details route: /trades and /candles are not (they fall to 404)', () => {
  const split = (p: string) => p.split('/').filter(Boolean)
  const t = '0xA0D3C65d7DE62931C1A0cf62FB9BbDAC7af29215'
  assert.equal(memeTokenPath(split(`/v1/memes/${t}`)), t)
  assert.equal(memeTokenPath(split(`/v1/memes/${t}/trades`)), null)
  assert.equal(memeTokenPath(split(`/v1/memes/${t}/candles`)), null)
  assert.equal(memeTokenPath(split('/v1/memes')), null)
  assert.equal(memeTokenPath(split(`/v1/pools/${t}`)), null)
})
