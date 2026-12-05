/**
 * Post-quantum key directory (packages/client/src/pq.ts): ML-KEM-768 public keys of `sotto2` addresses, content addressed
 * by SHA3-256. A `sotto2` address carries only that hash; a sender downloads the key and checks it against the hash,
 * so this directory can withhold a key but never substitute one. No contract, no gas, no public wallet involved.
 *
 * Privacy:
 *  - lookups are by BUCKET (the first `bits` bits of the hash, sized by the client from the key count): the response
 *    is every key of the bucket, sorted by hash (not by publish order), the same bytes for every sender of the bucket,
 *    so the indexer only learns a bucket, never which address is paid.
 *  - publishing is a plain POST of the key: nothing else is stored (no time, no IP). The per-client publish limit
 *    lives in memory only, is cleared every window and never logged.
 *
 *   GET  /v1/pq-keys                          { count, bucketBits }
 *   GET  /v1/pq-keys/bucket/:bits/:bucket     { bits, bucket, keys: hex[] }
 *   POST /v1/pq-keys  { key: hex }            { hash, added }
 */
import type { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage } from 'node:http'
import { isValidPqPublicKey, pqKeyHash, pqBucketBits, PQ_MAX_BUCKET_BITS, MLKEM768_PUBLIC_KEY_BYTES } from '@sotto/client'

const toHex = (b: Uint8Array) => '0x' + Buffer.from(b).toString('hex')

export class PqKeyDirectory {
  private readonly ins
  private readonly has
  private readonly cnt
  private readonly inRange
  private readonly cntRange
  readonly maxKeys: number
  readonly maxBucketRows: number

  constructor(db: DatabaseSync, o: { maxKeys?: number; maxBucketRows?: number } = {}) {
    this.maxKeys = o.maxKeys ?? 1_000_000
    this.maxBucketRows = o.maxBucketRows ?? 4096
    // b16 = first 16 bits of the hash (bucket index); key = the 1184 raw bytes
    db.exec(`
      CREATE TABLE IF NOT EXISTS pq_keys (hash BLOB PRIMARY KEY, b16 INTEGER NOT NULL, key BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS pq_keys_b16 ON pq_keys (b16, hash);
    `)
    this.ins = db.prepare('INSERT OR IGNORE INTO pq_keys (hash, b16, key) VALUES (?, ?, ?)')
    this.has = db.prepare('SELECT 1 AS x FROM pq_keys WHERE hash = ?')
    this.cnt = db.prepare('SELECT COUNT(*) AS n FROM pq_keys')
    this.inRange = db.prepare('SELECT key FROM pq_keys WHERE b16 >= ? AND b16 <= ? ORDER BY b16, hash')
    this.cntRange = db.prepare('SELECT COUNT(*) AS n FROM pq_keys WHERE b16 >= ? AND b16 <= ?')
  }

  count(): number {
    return Number((this.cnt.get() as { n: number }).n)
  }

  info() {
    const count = this.count()
    return { count, bucketBits: pqBucketBits(count), maxBucketBits: PQ_MAX_BUCKET_BITS }
  }

  /** store a key (idempotent). Throws on anything that is not a valid ML-KEM-768 public key. */
  publish(hexKey: unknown): { hash: string; added: boolean } {
    if (typeof hexKey !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hexKey) || hexKey.length !== 2 + 2 * MLKEM768_PUBLIC_KEY_BYTES) {
      throw new Error(`key must be 0x + ${2 * MLKEM768_PUBLIC_KEY_BYTES} hex characters (an ML-KEM-768 public key)`)
    }
    const key = new Uint8Array(Buffer.from(hexKey.slice(2), 'hex'))
    if (!isValidPqPublicKey(key)) throw new Error('not a valid ML-KEM-768 public key')
    const hash = pqKeyHash(key)
    if (this.count() >= this.maxKeys) {
      // a key that is already there is still "published"
      if (this.has.get(hash)) return { hash: toHex(hash), added: false }
      throw new Error('key directory is full')
    }
    const r = this.ins.run(hash, (hash[0] << 8) | hash[1], key)
    return { hash: toHex(hash), added: Number(r.changes) > 0 }
  }

  /** every key whose hash starts with the `bits`-bit prefix `bucket`, sorted by hash */
  bucket(bits: number, bucket: number): string[] {
    if (!Number.isInteger(bits) || bits < 0 || bits > PQ_MAX_BUCKET_BITS) throw new Error(`bits must be 0..${PQ_MAX_BUCKET_BITS}`)
    if (!Number.isInteger(bucket) || bucket < 0 || bucket >= 2 ** bits) throw new Error('bucket out of range')
    const shift = 16 - bits
    const lo = bucket << shift
    const hi = ((bucket + 1) << shift) - 1
    const n = Number((this.cntRange.get(lo, hi) as { n: number }).n)
    if (n > this.maxBucketRows) throw new Error(`bucket too large (${n} keys): use more bits (GET /v1/pq-keys)`)
    return (this.inRange.all(lo, hi) as { key: Uint8Array }[]).map((r) => toHex(new Uint8Array(r.key)))
  }
}

/**
 * Publishes per client per window, in memory only (cleared every window, never logged or stored). The client is the
 * socket address, or the last x-forwarded-for hop behind our own reverse proxy (trustProxy).
 */
export class PublishLimiter {
  private seen = new Map<string, number>()
  private windowStart: number
  constructor(readonly perWindow: number, readonly windowMs = 3_600_000, private readonly now = () => Date.now()) {
    this.windowStart = now()
  }

  allow(client: string): boolean {
    const t = this.now()
    if (t - this.windowStart >= this.windowMs) {
      this.seen.clear()
      this.windowStart = t
    }
    const n = (this.seen.get(client) ?? 0) + 1
    if (n > this.perWindow) return false
    this.seen.set(client, n)
    return true
  }
}

export function clientOf(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for']
    const hops = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    if (hops.length) return hops[hops.length - 1]
  }
  return req.socket.remoteAddress ?? '?'
}
