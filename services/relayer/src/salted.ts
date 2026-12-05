/**
 * In-memory tables keyed by SALTED hashes only (never a client address, nullifier or request in the clear). Salts
 * rotate lazily (on the next access after the period), so nothing links entries across periods or survives a restart.
 */
import { createHash, randomBytes } from 'node:crypto'

const digest = (salt: Buffer, id: string) => createHash('sha256').update(salt).update(id).digest('base64').slice(0, 22)

/** requests per minute per client; the salt and the whole table rotate every `rotateMs` */
export class SaltedRateLimiter {
  private salt = randomBytes(32)
  private hits = new Map<string, number[]>()
  private rotatedAt: number

  constructor(readonly perMinute: number, private readonly rotateMs = 3_600_000, now = Date.now()) {
    this.rotatedAt = now
  }

  /** @returns true when the client is over the limit (counts this request) */
  limited(client: string, now = Date.now()): boolean {
    if (this.perMinute <= 0) return false
    if (now - this.rotatedAt >= this.rotateMs) {
      this.salt = randomBytes(32)
      this.hits = new Map()
      this.rotatedAt = now
    }
    const k = digest(this.salt, client)
    const h = (this.hits.get(k) ?? []).filter((t) => now - t < 60_000)
    h.push(now)
    this.hits.set(k, h)
    return h.length > this.perMinute
  }
}

/**
 * A set of ids with a time-to-live, stored as salted hashes. Two salt generations (current + previous) rotate every
 * `periodMs`, and lookups hash with both salts, so an entry added with ttl <= periodMs is always found until it
 * expires, while an old salt (and everything hashed with it) is dropped after two periods.
 */
export class SaltedExpiringSet {
  private gens: { salt: Buffer; start: number; map: Map<string, number> }[]

  constructor(private readonly periodMs: number, now = Date.now()) {
    this.gens = [{ salt: randomBytes(32), start: now, map: new Map() }]
  }

  private rotate(now: number) {
    if (now - this.gens[0].start < this.periodMs) return
    // a long idle gap: both generations are stale
    const prev = now - this.gens[0].start < 2 * this.periodMs ? [this.gens[0]] : []
    this.gens = [{ salt: randomBytes(32), start: now, map: new Map() }, ...prev]
  }

  add(id: string, ttlMs: number, now = Date.now()) {
    if (ttlMs <= 0) return
    this.rotate(now)
    const ttl = Math.min(ttlMs, this.periodMs)
    const g = this.gens[0]
    const k = digest(g.salt, id)
    g.map.set(k, Math.max(g.map.get(k) ?? 0, now + ttl))
  }

  has(id: string, now = Date.now()): boolean {
    this.rotate(now)
    return this.gens.some((g) => (g.map.get(digest(g.salt, id)) ?? 0) > now)
  }

  /** unix ms until which `id` is in the set, or 0 */
  until(id: string, now = Date.now()): number {
    this.rotate(now)
    const t = Math.max(0, ...this.gens.map((g) => g.map.get(digest(g.salt, id)) ?? 0))
    return t > now ? t : 0
  }

  delete(id: string, now = Date.now()) {
    this.rotate(now)
    for (const g of this.gens) g.map.delete(digest(g.salt, id))
  }

  /** number of live entries (aggregate only, for metrics/tests) */
  size(now = Date.now()): number {
    this.rotate(now)
    let n = 0
    for (const g of this.gens) for (const t of g.map.values()) if (t > now) n++
    return n
  }
}

/**
 * Events per id within a sliding window (e.g. on-chain reverts per client per hour), keyed by salted hashes only. The
 * salt and the table rotate every `rotateMs` (>= the window would lose counts at a rotation: a fresh start is the
 * privacy-preserving choice, the window restarts with it).
 */
export class SaltedWindowCounter {
  private salt = randomBytes(32)
  private hits = new Map<string, number[]>()
  private rotatedAt: number

  constructor(private readonly windowMs: number, private readonly rotateMs = 2 * windowMs, now = Date.now()) {
    this.rotatedAt = now
  }

  private rotate(now: number) {
    if (now - this.rotatedAt < this.rotateMs) return
    this.salt = randomBytes(32)
    this.hits = new Map()
    this.rotatedAt = now
  }

  /** the salted key of `id` in the current period (to count distinct ids elsewhere without keeping them) */
  key(id: string, now = Date.now()): string {
    this.rotate(now)
    return digest(this.salt, id)
  }

  /** records one event of `id`; @returns its events within the window */
  add(id: string, now = Date.now()): number {
    const k = this.key(id, now)
    const h = (this.hits.get(k) ?? []).filter((t) => now - t < this.windowMs)
    h.push(now)
    this.hits.set(k, h)
    return h.length
  }

  /** events of `id` within the window */
  count(id: string, now = Date.now()): number {
    const k = this.key(id, now)
    const h = (this.hits.get(k) ?? []).filter((t) => now - t < this.windowMs)
    if (h.length) this.hits.set(k, h)
    else this.hits.delete(k)
    return h.length
  }
}
