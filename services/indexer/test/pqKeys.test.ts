import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SottoKeys, IndexerClient, pqKeyHash, pqBucketBits, pqBucketOf, bytesToHex, encodeAddress, decodeAddress, withPqPubkey } from '@sotto/client'
import { PqKeyDirectory, PublishLimiter, clientOf } from '../src/pqKeys'

const keys = (s: string) => new SottoKeys(new TextEncoder().encode(s.padEnd(32, '_')))
const hex = (b: Uint8Array) => bytesToHex(b) as string

test('directory: publish is validated, idempotent and content addressed; buckets are sorted by hash', () => {
  const dir = new PqKeyDirectory(new DatabaseSync(':memory:'))
  const a = keys('alice').pq
  const r = dir.publish(hex(a.publicKey))
  assert.deepEqual(r, { hash: hex(a.keyHash), added: true })
  assert.equal(dir.publish(hex(a.publicKey)).added, false)
  assert.equal(dir.count(), 1)
  for (const bad of [undefined, 42, '0x', hex(a.publicKey).slice(0, -2), hex(a.publicKey) + '00', '0x' + 'zz'.repeat(1184)]) {
    assert.throws(() => dir.publish(bad), /ML-KEM-768 public key/)
  }
  const nonCanon = a.publicKey.slice()
  nonCanon[0] = 0xff
  nonCanon[1] |= 0x0f
  assert.throws(() => dir.publish(hex(nonCanon)), /not a valid ML-KEM-768 public key/)
  assert.equal(dir.count(), 1)

  const many = Array.from({ length: 40 }, (_, i) => keys(`user${i}`).pq)
  for (const k of many) dir.publish(hex(k.publicKey))
  assert.deepEqual(dir.info(), { count: 41, bucketBits: 0, maxBucketBits: 16 })
  const all = dir.bucket(0, 0)
  assert.equal(all.length, 41)
  const hashes = all.map((k) => hex(pqKeyHash(Buffer.from(k.slice(2), 'hex'))))
  assert.deepEqual(hashes, [...hashes].sort(), 'sorted by hash, not by publish order')
  // a 2-bit bucket holds exactly the keys whose hash starts with those bits
  for (let b = 0; b < 4; b++) {
    const got = dir.bucket(2, b).map((k) => pqBucketOf(pqKeyHash(Buffer.from(k.slice(2), 'hex')), 2))
    assert.ok(got.every((x) => x === b))
  }
  assert.equal([0, 1, 2, 3].reduce((n, b) => n + dir.bucket(2, b).length, 0), 41)
  assert.throws(() => dir.bucket(17, 0), /bits/)
  assert.throws(() => dir.bucket(2, 4), /out of range/)
  assert.throws(() => dir.bucket(1.5, 0), /bits/)
})

test('directory: limits (max keys, oversized bucket) and the in-memory publish limiter', () => {
  const dir = new PqKeyDirectory(new DatabaseSync(':memory:'), { maxKeys: 2, maxBucketRows: 1 })
  const [a, b, c] = ['a1', 'b1', 'c1'].map((s) => keys(s).pq)
  dir.publish(hex(a.publicKey))
  dir.publish(hex(b.publicKey))
  assert.throws(() => dir.publish(hex(c.publicKey)), /full/)
  assert.equal(dir.publish(hex(a.publicKey)).added, false, 'a known key is still accepted when full')
  assert.throws(() => dir.bucket(0, 0), /bucket too large/)

  let now = 0
  const lim = new PublishLimiter(2, 1000, () => now)
  assert.ok(lim.allow('x'))
  assert.ok(lim.allow('x'))
  assert.ok(!lim.allow('x'))
  assert.ok(lim.allow('y'))
  now = 1000
  assert.ok(lim.allow('x'), 'a new window forgets everything')
  const req = (xff?: string) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: '10.0.0.1' } }) as any
  assert.equal(clientOf(req('1.1.1.1, 2.2.2.2'), false), '10.0.0.1', 'x-forwarded-for ignored without TRUST_PROXY')
  assert.equal(clientOf(req('1.1.1.1, 2.2.2.2'), true), '2.2.2.2', 'the last hop (our proxy), not the client-chosen first')
})

test('client IndexerClient against the directory: publish, bucketed lookup, verified against the key hash in the address', async () => {
  const dir = new PqKeyDirectory(new DatabaseSync(':memory:'))
  const urls: string[] = []
  const f = (async (url: string, init?: RequestInit) => {
    const u = new URL(url)
    urls.push(u.pathname)
    const parts = u.pathname.split('/').filter(Boolean)
    const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 })
    try {
      if (init?.method === 'POST') return ok(dir.publish(JSON.parse(String(init.body)).key))
      if (parts.length === 2) return ok(dir.info())
      return ok({ keys: dir.bucket(Number(parts[3]), Number(parts[4])) })
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 400 })
    }
  }) as unknown as typeof fetch
  const idx = new IndexerClient('http://idx', { fetch: f })
  const bob = keys('bob')
  // 300 other keys: the lookup uses a 1-bit bucket (>= 128 keys on average), never the hash itself
  for (let i = 0; i < 300; i++) dir.publish(hex(keys(`k${i}`).pq.publicKey))
  assert.equal((await idx.publishPqKey(bob.pq.publicKey)).added, true)
  const addr = decodeAddress(encodeAddress(bob.address))
  const resolved = await withPqPubkey(addr, (h) => idx.pqKey(h))
  assert.deepEqual(resolved.pqPubkey, bob.pq.publicKey)
  const bits = pqBucketBits(301)
  assert.equal(bits, 1)
  assert.ok(urls.includes(`/v1/pq-keys/bucket/1/${pqBucketOf(bob.pq.keyHash, 1)}`))
  assert.ok(!urls.some((p) => p.includes(hex(bob.pq.keyHash).slice(2, 10))))
  await assert.rejects(idx.pqKey(keys('nobody').pq.keyHash), /not in the key directory/)
})
