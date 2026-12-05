/**
 * Caches of the meme terminal (services/indexer). Cold meme details took 40-57 s (live, 2026-12-01): explorer + RPC
 * lookups of 25 holders, their funding sources, early buyers and a trade simulation. Three things keep the page fast:
 *   - stale-while-revalidate: an expired entry is still served at once while one refresh runs in the background
 *   - failures are never cached (the next request tries again)
 *   - a small background queue warms the details of the tokens the lists show, a few at a time (bounded RPC load)
 */
export interface CacheEntry { at: number; value: Promise<unknown>; settled: boolean; refreshing?: boolean }

export class SwrCache {
  readonly map = new Map<string, CacheEntry>()
  constructor(private readonly now: () => number = Date.now, private readonly max = 5000) {}

  get<T>(key: string, ttlMs: number, fn: () => Promise<T>, o: { staleMs?: number } = {}): Promise<T> {
    const now = this.now()
    const hit = this.map.get(key)
    if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>
    if (hit && hit.settled && o.staleMs && now - hit.at < ttlMs + o.staleMs) {
      if (!hit.refreshing) {
        hit.refreshing = true
        fn().then(
          (v) => this.map.set(key, { at: this.now(), value: Promise.resolve(v), settled: true }),
          () => { hit.refreshing = false }, // keep serving the old value; the next request retries
        )
      }
      return hit.value as Promise<T>
    }
    const value = fn()
    const e: CacheEntry = { at: now, value, settled: false }
    this.map.set(key, e)
    value.then(() => { e.settled = true }, () => { if (this.map.get(key) === e) this.map.delete(key) }) // never cache failures
    if (this.map.size > this.max) for (const [k, v] of this.map) if (now - v.at > 600_000) this.map.delete(k)
    return value
  }

  has(key: string, ttlMs: number) {
    const hit = this.map.get(key)
    return !!hit && this.now() - hit.at < ttlMs
  }
}

/** background warm-up: at most `concurrency` jobs at once, at most `maxQueued` waiting, each key once per `everyMs` */
export class WarmQueue {
  private queue: string[] = []
  private running = 0
  private last = new Map<string, number>()
  constructor(
    private readonly job: (key: string) => Promise<unknown>,
    private readonly o: { concurrency?: number; maxQueued?: number; everyMs?: number; now?: () => number } = {},
  ) {}
  get size() { return this.queue.length }
  get active() { return this.running }
  add(key: string) {
    const now = (this.o.now ?? Date.now)()
    if (this.queue.includes(key) || now - (this.last.get(key) ?? -Infinity) < (this.o.everyMs ?? 300_000)) return false
    if (this.queue.length >= (this.o.maxQueued ?? 50)) return false
    this.last.set(key, now)
    if (this.last.size > 5000) this.last.clear()
    this.queue.push(key)
    this.pump()
    return true
  }
  private pump() {
    while (this.running < (this.o.concurrency ?? 2) && this.queue.length) {
      const k = this.queue.shift()!
      this.running++
      this.job(k).catch(() => {}).finally(() => { this.running--; this.pump() })
    }
  }
}

/**
 * `/v1/memes/:token` and nothing below it. The indexer has no per-token trades or candles: `/v1/memes/:token/trades`
 * used to match the details route and answered 200 with the details object — the site read that as "no trades"
 * (and every trades poll woke the slow details lookup). Sub-paths are 404, so the site uses the public source.
 */
export function memeTokenPath(parts: string[]): string | null {
  return parts.length === 3 && parts[0] === 'v1' && parts[1] === 'memes' && parts[2] ? parts[2] : null
}
