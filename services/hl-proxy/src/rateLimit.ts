/**
 * Requests per minute per client, keyed by a salted hash of the client address (never the address itself). The salt
 * rotates and the table is dropped every hour, so nothing links clients across hours or survives a restart.
 * (Same pattern as services/bridge-keeper/src/quoteProxy.ts and services/relayer.)
 */
import { createHash, randomBytes } from 'node:crypto'

export class SaltedRateLimiter {
  private salt = randomBytes(32)
  private hits = new Map<string, number[]>()
  private rotatedAt: number

  constructor(readonly perMinute: number, private readonly rotateMs = 3_600_000, now = Date.now()) {
    this.rotatedAt = now
  }

  private key(client: string, now: number) {
    if (now - this.rotatedAt >= this.rotateMs) this.rotate(now)
    return createHash('sha256').update(this.salt).update(client).digest('base64').slice(0, 16)
  }

  /** @returns true when the client is over the limit (counts this request) */
  limited(client: string, now = Date.now()): boolean {
    if (this.perMinute <= 0) return false
    const k = this.key(client, now)
    const h = (this.hits.get(k) ?? []).filter((t) => now - t < 60_000)
    h.push(now)
    this.hits.set(k, h)
    return h.length > this.perMinute
  }

  /**
   * ms until `client` may send again (0: now). Refused requests count too (limited() keeps them), so a client that keeps
   * sending while limited stays limited: it is told how long to wait (Retry-After) instead.
   */
  retryAfterMs(client: string, now = Date.now()): number {
    if (this.perMinute <= 0) return 0
    const h = (this.hits.get(this.key(client, now)) ?? []).filter((t) => now - t < 60_000)
    const k = h.length - this.perMinute
    return k < 0 ? 0 : Math.max(0, h[k] + 60_000 - now)
  }

  rotate(now = Date.now()) {
    this.salt = randomBytes(32)
    this.hits = new Map()
    this.rotatedAt = now
  }

  /** for tests: the stored keys (salted hashes only) */
  keys(): string[] {
    return [...this.hits.keys()]
  }
}

/** Open connections per client (WebSocket), keyed the same way; counts go down on close */
export class SaltedCounter {
  private salt = randomBytes(32)
  private counts = new Map<string, number>()
  private rotatedAt = Date.now()

  constructor(readonly max: number, private readonly rotateMs = 3_600_000) {}

  /** reserve a slot; returns a release function, or null when the client is at the limit */
  acquire(client: string): (() => void) | null {
    if (Date.now() - this.rotatedAt >= this.rotateMs) {
      // keep counting open connections across the rotation: re-key lazily (old entries expire with their sockets)
      this.salt = randomBytes(32)
      this.counts = new Map()
      this.rotatedAt = Date.now()
    }
    const k = createHash('sha256').update(this.salt).update(client).digest('base64').slice(0, 16)
    const map = this.counts
    const n = map.get(k) ?? 0
    if (this.max > 0 && n >= this.max) return null
    map.set(k, n + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      const m = map.get(k) ?? 0
      if (m <= 1) map.delete(k)
      else map.set(k, m - 1)
    }
  }
}

/**
 * The client address for rate limiting. Behind our own reverse proxy (`trustProxy`, Caddy) it is the LAST
 * X-Forwarded-For hop: Caddy appends the address it saw, while everything before it is whatever the client sent
 * (spoofable). Same rule as the relayer. Without `trustProxy` the socket address.
 */
export function clientAddress(req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }, trustProxy: boolean): string {
  if (trustProxy) {
    const h = req.headers['x-forwarded-for']
    const hops = (Array.isArray(h) ? h.join(',') : h ?? '').split(',').map((x) => x.trim()).filter(Boolean)
    if (hops.length) return hops[hops.length - 1]
  }
  return req.socket.remoteAddress ?? '?'
}
