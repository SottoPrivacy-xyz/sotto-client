/**
 * Quote-load reducers (one open token panel used to send several hundred quote RPC calls per minute through the
 * keeper's /v1/swap/rpc):
 *
 *  - `discovered(client, key, ttlMs, f)`: venue DISCOVERY results (is this a Montra HYPE launch, which launch pools
 *    exist for a token, a quoter the proxy refuses) are remembered per quote client for a few minutes. Discovery
 *    answers change rarely (a new pool, a graduation); prices are never cached here.
 *  - `quoteTransport(http(url, { batch: true }))`: identical read calls (eth_call / eth_getCode / eth_chainId /
 *    eth_blockNumber with the same params) made while one is in flight, or within `ttlMs` (default 1 s) of its answer,
 *    share that answer. Several quote entries refreshed in the same tick ask the same things.
 *  - `coalescingFetch(fetch)`: the same for identical GETs (KyberSwap routes, Montra token lookups through the proxy).
 *
 * Privacy: nothing new is sent anywhere; fewer identical requests go to the same servers.
 */
import type { Transport } from 'viem'
import type { Route } from './uniswap'

/** how long venue discovery answers (launch recognition, pool existence) are remembered */
export const DISCOVERY_TTL_MS = 5 * 60_000

/** the same route with a new output (build / requote carried over), or null when there is none */
export const withOut = (r: Route, amountOut: bigint): Route | null => (amountOut > 0n ? { ...r, amountOut } : null)

let enabled = true
const caches = new WeakMap<object, Map<string, { until: number; p: Promise<unknown> }>>()
const NO_CLIENT = {}

/** turn the discovery cache off / on (benchmarks of the previous behaviour; tests) and clear it */
export function setDiscoveryCache(on: boolean) {
  enabled = on
  clearDiscoveryCache()
}

/** forget every remembered discovery answer (all clients) */
export function clearDiscoveryCache() {
  generation++
}
let generation = 0

/**
 * `f()` once per `ttlMs` for this client and key (concurrent callers share the request). A failure is remembered for
 * `errTtlMs` (default: not at all) and rethrown to every caller meanwhile; `keep(value)` false: not remembered.
 */
export function discovered<T>(client: unknown, key: string, ttlMs: number, f: () => Promise<T>, o: { errTtlMs?: number; keep?: (v: T) => boolean } = {}): Promise<T> {
  if (!enabled) return f()
  const owner = (client && typeof client === 'object' ? client : NO_CLIENT) as object
  let m = caches.get(owner)
  if (!m) caches.set(owner, (m = new Map()))
  const k = `${generation}:${key}`
  const now = Date.now()
  const hit = m.get(k)
  if (hit && hit.until > now) return hit.p as Promise<T>
  if (m.size > 2_000) m.clear()
  const p = f()
  const e = { until: now + ttlMs, p: p as Promise<unknown> }
  m.set(k, e)
  p.then(
    (v) => {
      if (o.keep && !o.keep(v) && m!.get(k) === e) m!.delete(k)
    },
    () => {
      if (m!.get(k) !== e) return
      if (o.errTtlMs) e.until = Date.now() + o.errTtlMs
      else m!.delete(k)
    },
  )
  return p
}

const READS = new Set(['eth_call', 'eth_getCode', 'eth_chainId', 'eth_blockNumber'])
const keyOf = (method: string, params: unknown) =>
  method + JSON.stringify(params ?? null, (_, x) => (typeof x === 'bigint' ? x.toString() : x))

/**
 * Wrap a viem transport so identical read calls share one request: while one is in flight, and for `ttlMs` (default
 * 1000 ms) after its answer. Errors are not kept. Everything else passes through unchanged.
 */
export function quoteTransport(inner: Transport, o: { ttlMs?: number; max?: number } = {}): Transport {
  const ttl = o.ttlMs ?? 1_000
  const max = o.max ?? 500
  return ((cfg: Parameters<Transport>[0]) => {
    const t = inner(cfg)
    const m = new Map<string, { until: number; p: Promise<unknown> }>()
    const request = (async (args: { method: string; params?: unknown }, opts?: unknown) => {
      if (!READS.has(args.method)) return (t.request as any)(args, opts)
      const k = keyOf(args.method, args.params)
      const now = Date.now()
      const hit = m.get(k)
      if (hit && hit.until > now) return hit.p
      if (m.size > max) for (const [x, v] of m) if (v.until <= now) m.delete(x)
      const p = (t.request as any)(args, opts) as Promise<unknown>
      const e = { until: Number.POSITIVE_INFINITY, p }
      m.set(k, e)
      p.then(
        () => void (e.until = Date.now() + ttl),
        () => void (m.get(k) === e && m.delete(k)),
      )
      return p
    }) as typeof t.request
    return { ...t, request }
  }) as Transport
}

/** a quote service without a complete answer after this time is left out */
export const QUOTE_MS = 10_000

/**
 * A fetch whose identical GETs (same URL, no body) share one response while in flight and for `ttlMs` (default 1 s)
 * after it; each caller gets its own clone. Other requests pass through.
 */
export function coalescingFetch(f: typeof fetch, o: { ttlMs?: number } = {}): typeof fetch {
  const ttl = o.ttlMs ?? 1_000
  const m = new Map<string, { until: number; p: Promise<Response> }>()
  return (async (input: any, init?: any) => {
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase()
    if (method !== 'GET' || init?.body) return f(input, init)
    const k = String(input?.url ?? input)
    const now = Date.now()
    let hit = m.get(k)
    if (!hit || hit.until <= now) {
      if (m.size > 200) for (const [x, v] of m) if (v.until <= now) m.delete(x)
      const p = f(input, init)
      // one that never answers is asked again
      const e = { until: now + QUOTE_MS, p }
      m.set(k, e)
      p.then(
        (r) => {
          if (r.ok) e.until = Date.now() + ttl
          else if (m.get(k) === e) m.delete(k)
        },
        () => void (m.get(k) === e && m.delete(k)),
      )
      hit = e
    }
    return (await hit.p).clone()
  }) as typeof fetch
}
