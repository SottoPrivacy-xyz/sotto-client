/**
 * Token logos for the wallet (extension token lists, swap picker), served by the indexer so the user's browser never
 * contacts the image hosts (Montra's CDN for memes, Hyperliquid's app for HL coins) and the images carry the
 * Cross-Origin-Resource-Policy header the extension's cross-origin-isolated pages require.
 *
 *   GET /v1/memes/:token/image   the meme's own image (its URL comes from the meme list the indexer already reads)
 *   GET /v1/icons/hl/:name       Hyperliquid coin icon (`HYPE`, `PURR_spot`, `xyz:TSLA`) from app.hyperliquid.xyz
 *
 * Meme image URLs are chosen by token creators, so every fetch is treated as hostile (security review 3, L-4):
 *  - https only, default port only, no credentials in the URL;
 *  - the host is resolved first and refused when ANY address is private / loopback / link-local / CGNAT / ULA /
 *    multicast / reserved / cloud metadata (IP literals in any spelling are normalised by the URL parser first; an
 *    IPv4-mapped IPv6 address is checked as IPv4); the connection is then PINNED to the checked address (no second
 *    DNS answer can point it elsewhere), with TLS still verified against the host name;
 *  - redirects are not followed blindly: at most MAX_REDIRECTS hops, each one re-validated like the first URL;
 *  - the body is streamed and the download aborted as soon as it passes IMAGE_MAX_BYTES (no buffering of an unbounded
 *    chunked body), 8 s timeout for the whole load;
 *  - images only (png / jpeg / webp / gif / svg); an SVG must pass a strict check (no script, event handlers,
 *    foreignObject, external references, entities) and is served with a sandboxing CSP anyway;
 *  - concurrent requests for one key share one load (ImageCache); new Hyperliquid icon names are fetched at most
 *    HL_ICON_FETCHES_PER_MIN per minute in total (fetchHlIcon), so random names cannot turn the indexer into a request
 *    amplifier towards app.hyperliquid.xyz.
 * Unit-tested in test/imageProxy.test.ts and test/poc-review3.test.ts.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP, BlockList } from 'node:net'

export const IMAGE_MAX_BYTES = 512 * 1024
export const MAX_REDIRECTS = 3
const TIMEOUT_MS = 8_000
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'])
export const HL_ICON = /^[A-Za-z0-9_-]{1,32}(:[A-Za-z0-9_-]{1,32})?$/
export const hlIconUrl = (name: string) => `https://app.hyperliquid.xyz/coins/${name}.svg`

export interface ProxiedImage {
  type: string
  body: Buffer
}

export const imageHeaders = (type: string): Record<string, string> => ({
  'content-type': type,
  'cache-control': 'public, max-age=86400',
  'cross-origin-resource-policy': 'cross-origin',
  'access-control-allow-origin': '*',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
})

// ------------------------------------------------------------------ address checks

const blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net, bits, 'ipv6')

/** an address the indexer must never connect to (private, loopback, link-local incl. 169.254.169.254, CGNAT, ULA, ...) */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip)
  if (v === 4) return blocked.check(ip, 'ipv4')
  if (v === 6) {
    const lower = ip.toLowerCase()
    // IPv4-mapped / -compatible (::ffff:a.b.c.d, ::ffff:7f00:1): judge the embedded IPv4 address
    const m = lower.match(/^::(?:ffff:)?(?:0+:)?((?:\d{1,3}\.){3}\d{1,3})$/) ?? null
    if (m) return isPrivateAddress(m[1])
    const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hex) {
      const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16)
      return isPrivateAddress(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`)
    }
    return blocked.check(ip, 'ipv6')
  }
  return true // not an address at all: refuse
}

export type Resolve = (host: string) => Promise<string[]>
const systemResolve: Resolve = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address)

/** the URL if it may be fetched (https, default port, no credentials), else null */
function checkUrl(raw: string, base?: URL): URL | null {
  let u: URL
  try {
    u = new URL(raw, base) // normalises 2130706433 / 0x7f.1 / 0177.0.0.1 to 127.0.0.1
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null
  return u
}

/** the host's addresses, or null when any of them is not public (or it does not resolve) */
async function publicAddresses(u: URL, resolve: Resolve): Promise<string[] | null> {
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return isPrivateAddress(host) ? null : [host]
  if (!host.includes('.') || /\.(local|internal|localhost|lan|home|corp)$/i.test(host) || /^localhost$/i.test(host)) return null
  let all: string[]
  try {
    all = await resolve(host)
  } catch {
    return null
  }
  if (!all.length || all.some(isPrivateAddress)) return null
  return all
}

// ------------------------------------------------------------------ transport

/** one HTTP answer, body not yet read */
interface Hop {
  status: number
  header(name: string): string | undefined
  body: AsyncIterable<Uint8Array> | null
  cancel(): void
}

/** a test seam: a WHATWG fetch (manual redirects) instead of the pinned https client */
export type FetchLike = typeof fetch

function viaFetch(f: FetchLike): (u: URL, ip: string, signal: AbortSignal) => Promise<Hop> {
  return async (u, _ip, signal) => {
    const r = await f(u.toString(), { signal, redirect: 'manual', headers: { accept: 'image/*' } })
    const body = r.body as unknown as (AsyncIterable<Uint8Array> & { cancel(): Promise<void> }) | null
    return { status: r.status, header: (n) => r.headers.get(n) ?? undefined, body, cancel: () => void body?.cancel().catch(() => {}) }
  }
}

/** https to the checked address only (DNS pinned), TLS verified against the host name, no redirect handling */
function pinnedHttps(u: URL, ip: string, signal: AbortSignal): Promise<Hop> {
  return new Promise((ok, fail) => {
    const family = isIP(ip)
    const req = httpsRequest(u, {
      method: 'GET', signal, headers: { accept: 'image/*', 'user-agent': 'sotto-indexer' }, servername: isIP(u.hostname.replace(/^\[|\]$/g, '')) ? undefined : u.hostname,
      lookup: ((_h: string, o: any, cb: any) => (o?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family))) as any,
    }, (res) => ok({
      status: res.statusCode ?? 0,
      header: (n) => { const v = res.headers[n.toLowerCase()]; return Array.isArray(v) ? v[0] : v },
      body: res,
      cancel: () => res.destroy(),
    }))
    req.on('error', fail)
    req.end()
  })
}

// ------------------------------------------------------------------ SVG

/** a strict allow check: anything that could run, load or expand is refused (served sandboxed in any case) */
export function safeSvg(text: string): boolean {
  if (!/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s/>]/i.test(text)) return false
  if (/<!DOCTYPE|<!ENTITY|<script|<foreignObject|<iframe|<object|<embed|<image[\s>]|@import/i.test(text)) return false
  if (/\son[a-z]+\s*=/i.test(text)) return false // event handlers
  if (/javascript:|data:text\/html|vbscript:/i.test(text)) return false
  // only fragment references (#id) or data:image
  for (const m of text.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']/gi)) if (!/^#|^data:image\/(png|jpeg|gif|webp);/i.test(m[1])) return false
  if (/url\(\s*(?!["']?#)/i.test(text)) return false
  return true
}

// ------------------------------------------------------------------ fetch

/**
 * Fetch one image (see the file comment for every rule); null when it is not a usable, safe image.
 * @param f test seam: a WHATWG fetch used instead of the pinned https client (the URL / address checks still apply)
 * @param o.resolve test seam: the DNS resolver (default: the system's)
 */
export async function fetchImage(url: string, f?: FetchLike, o: { resolve?: Resolve; maxBytes?: number; timeoutMs?: number } = {}): Promise<ProxiedImage | null> {
  const resolve = o.resolve ?? systemResolve
  const max = o.maxBytes ?? IMAGE_MAX_BYTES
  const send = f ? viaFetch(f) : pinnedHttps
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), o.timeoutMs ?? TIMEOUT_MS)
  let hop: Hop | undefined
  try {
    let u = checkUrl(url)
    for (let i = 0; u && i <= MAX_REDIRECTS; i++) {
      const ips = await publicAddresses(u, resolve)
      if (!ips) return null
      hop = await send(u, ips[0], ctl.signal)
      if (hop.status >= 300 && hop.status < 400) {
        const loc = hop.header('location')
        hop.cancel()
        hop = undefined
        u = loc ? checkUrl(loc, u) : null // re-validated like the first URL (https only, public address)
        continue
      }
      if (hop.status !== 200) return null
      const type = String(hop.header('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!TYPES.has(type)) return null // e.g. Hyperliquid answers unknown coins with its HTML app page
      if (Number(hop.header('content-length') ?? 0) > max) return null
      const parts: Buffer[] = []
      let n = 0
      for await (const c of hop.body ?? []) {
        n += c.length
        if (n > max) return null // stop reading now: the finally block aborts the download
        parts.push(Buffer.from(c))
      }
      if (n === 0) return null
      const body = Buffer.concat(parts)
      if (type === 'image/svg+xml' && !safeSvg(body.toString('utf8'))) return null
      return { type, body }
    }
    return null // too many redirects, or a redirect to a refused URL
  } catch {
    return null
  } finally {
    clearTimeout(t)
    hop?.cancel()
    ctl.abort()
  }
}

// ------------------------------------------------------------------ cache + HL budget

/** small in-memory cache (also remembers misses for a while); concurrent requests for one key share one load */
export class ImageCache {
  private m = new Map<string, { at: number; v: ProxiedImage | null }>()
  private inflight = new Map<string, Promise<ProxiedImage | null>>()
  constructor(private readonly ttlMs = 6 * 3600_000, private readonly missMs = 10 * 60_000, private readonly max = 3_000, private readonly now = Date.now) {}
  async get(key: string, load: () => Promise<ProxiedImage | null>): Promise<ProxiedImage | null> {
    const hit = this.m.get(key)
    if (hit && this.now() - hit.at < (hit.v ? this.ttlMs : this.missMs)) return hit.v
    const running = this.inflight.get(key)
    if (running) return running
    const p = (async () => {
      let v: ProxiedImage | null
      try {
        v = await load()
      } catch {
        return null // e.g. OverBudget: answered as a miss, not remembered
      }
      if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value!)
      this.m.set(key, { at: this.now(), v })
      return v
    })().finally(() => this.inflight.delete(key))
    this.inflight.set(key, p)
    return p
  }
}

/**
 * Upstream budget for Hyperliquid icons: at most `perMinute` fetches of not-yet-cached names per minute in total (the
 * indexer sees no client IP to limit per client). Over budget the name is answered 404 without a fetch (and without
 * caching the miss, so a real coin's icon loads once the budget recovers).
 */
export class FetchBudget {
  private hits: number[] = []
  constructor(readonly perMinute = Number(process.env.HL_ICON_FETCHES_PER_MIN ?? 30), private readonly now = Date.now) {}
  take(): boolean {
    const t = this.now()
    this.hits = this.hits.filter((x) => t - x < 60_000)
    if (this.hits.length >= this.perMinute) return false
    this.hits.push(t)
    return true
  }
}

export class OverBudget extends Error {}

/** load function for an HL icon through the budget: throws OverBudget (not cached) when the budget is used up */
export function hlIconLoader(name: string, budget: FetchBudget, f?: FetchLike, o?: { resolve?: Resolve }) {
  return async () => {
    if (!budget.take()) throw new OverBudget()
    return fetchImage(hlIconUrl(name), f, o)
  }
}
