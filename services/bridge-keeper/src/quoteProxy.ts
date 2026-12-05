/**
 * Stateless Relay quote proxy. Relay's `POST /quote/v3` needs an API key; the wallet must not ship
 * it, and Relay should not see the user's IP next to the one-time addresses. The wallet posts the client library's
 * `relayQuoteRequest(t)` here; the proxy checks it is a bridge quote (bridge chains, address / amount formats, known
 * fields only), adds `x-api-key` and forwards it to Relay from the server's own address. Relay's JSON answer goes back
 * unchanged; the wallet verifies it with `checkRelayQuote` as before (the proxy is not trusted with anything).
 *
 * PRIVACY: nothing is stored or logged: no bodies, no addresses, no IPs, no Relay ids. The rate limiter keeps a salted
 * hash of the client address per minute, in memory, with a salt that rotates (and the table is dropped) every hour.
 * The API key is read from the environment, sent only in the upstream header, never logged and never returned.
 */
import { createHash, randomBytes } from 'node:crypto'

export interface QuoteProxyConfig {
  /** RELAY_API_KEY. Without it the endpoint answers 503 (everything else keeps working) */
  apiKey?: string
  /**
   * RELAY_KEYLESS_FALLBACK=true: while no API key is configured, forward to Relay's keyless legacy `POST /quote`
   * instead of answering 503 (same request validation, same headers minus the key, Relay still sees only this
   * server). The answer is untrusted either way: the wallet's client checks (checkPerpsFundingQuote / checkRelayQuote)
   * verify the legacy answer exactly like a v3 one (live 2026-12-01). Off by default; remove once the key is set.
   */
  keylessFallback?: boolean
  /** Relay API base, e.g. https://api.relay.link */
  upstream: string
  /** chains a quote may go between (the bridge's two chains) */
  chains: number[]
  timeoutMs?: number
  fetch?: typeof fetch
}

export interface ProxyReply {
  status: number
  body: unknown
}

const ADDR = /^0x[0-9a-fA-F]{40}$/
/** Relay's currency ids on HyperCore (chain 1337) are 16 bytes ("USDC (Perps)" = 0x000…0, USDC (Spot) = 0x6d1e…) */
const HYPERCORE_CURRENCY = /^0x[0-9a-fA-F]{32}$/
export const HYPERCORE_CHAIN = 1337
/** the fields `relayQuoteRequest` (packages/client/src/bridge.ts) and the perps quote requests
 *  (packages/client/src/perpsFunding.ts) send; Relay v3 rejects unknown fields anyway */
const FIELDS: Record<string, (v: unknown) => boolean> = {
  user: (v) => typeof v === 'string' && ADDR.test(v),
  recipient: (v) => typeof v === 'string' && ADDR.test(v),
  refundTo: (v) => typeof v === 'string' && ADDR.test(v),
  originCurrency: (v) => typeof v === 'string' && (ADDR.test(v) || HYPERCORE_CURRENCY.test(v)),
  destinationCurrency: (v) => typeof v === 'string' && (ADDR.test(v) || HYPERCORE_CURRENCY.test(v)),
  originChainId: (v) => Number.isSafeInteger(v),
  destinationChainId: (v) => Number.isSafeInteger(v),
  amount: (v) => typeof v === 'string' && /^[1-9][0-9]{0,29}$/.test(v),
  tradeType: (v) => v === 'EXACT_INPUT' || v === 'EXACT_OUTPUT',
  referrer: (v) => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v),
  slippageTolerance: (v) => typeof v === 'string' && /^[0-9]{1,5}$/.test(v),
}
const REQUIRED = ['user', 'recipient', 'refundTo', 'originCurrency', 'destinationCurrency', 'originChainId', 'destinationChainId', 'amount', 'tradeType']

/** @returns a fresh object with the known fields only; throws (without echoing values) on anything else */
export function validateQuoteRequest(body: unknown, chains: number[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('quote request must be an object')
  const b = body as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(b)) {
    const ok = Object.prototype.hasOwnProperty.call(FIELDS, k) ? FIELDS[k] : undefined
    if (!ok) throw new Error(`unexpected field ${k.slice(0, 32).replace(/[^A-Za-z0-9_]/g, '?')}`)
    if (!ok(v)) throw new Error(`bad ${k}`)
    out[k] = v
  }
  for (const k of REQUIRED) if (!(k in out)) throw new Error(`missing ${k}`)
  const o = out.originChainId as number, d = out.destinationChainId as number
  if (!chains.includes(o) || !chains.includes(d) || o === d) throw new Error('not a bridge route')
  // a currency id must have the format of its own chain (16 bytes on HyperCore, an address elsewhere)
  const fits = (chain: number, c: unknown) => (chain === HYPERCORE_CHAIN ? HYPERCORE_CURRENCY : ADDR).test(String(c))
  if (!fits(o, out.originCurrency)) throw new Error('bad originCurrency')
  if (!fits(d, out.destinationCurrency)) throw new Error('bad destinationCurrency')
  return out
}

export function createQuoteProxy(cfg: QuoteProxyConfig) {
  const doFetch = cfg.fetch ?? fetch
  const base = cfg.upstream.replace(/\/+$/, '')
  const keyless = !cfg.apiKey && !!cfg.keylessFallback
  const url = keyless ? `${base}/quote` : `${base}/quote/v3`
  return async function quote(body: unknown): Promise<ProxyReply> {
    if (!cfg.apiKey && !keyless) return { status: 503, body: { error: 'quote proxy not configured' } }
    let req: Record<string, unknown>
    try {
      req = validateQuoteRequest(body, cfg.chains)
    } catch (e) {
      return { status: 400, body: { error: (e as Error).message } }
    }
    let r: Response
    try {
      // only these headers go upstream: no client IP, no forwarded-for, no user agent of the wallet
      r = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(cfg.apiKey ? { 'x-api-key': cfg.apiKey } : {}) },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000),
      })
    } catch {
      return { status: 502, body: { error: 'relay unavailable' } }
    }
    const j = (await r.json().catch(() => null)) as any
    if (r.ok && j && typeof j === 'object') return { status: 200, body: j }
    if (r.status >= 500 || !j) return { status: 502, body: { error: 'relay unavailable', errorCode: j?.errorCode } }
    // Relay's own 4xx ({ message, errorCode, requestId }); a 401/403 means OUR key was refused, not the wallet's fault
    if (r.status === 401 || r.status === 403) return { status: 502, body: { error: 'relay refused the proxy key', errorCode: j.errorCode } }
    return { status: r.status, body: { error: String(j.message ?? 'relay error').slice(0, 300), errorCode: j.errorCode } }
  }
}

/**
 * Requests per minute per client, keyed by a salted hash of the client address (never the address itself). The salt
 * rotates and the table is dropped every hour, so nothing links clients across hours or survives a restart.
 */
export class SaltedRateLimiter {
  private salt = randomBytes(32)
  private hits = new Map<string, number[]>()
  private rotatedAt: number

  /** `perMinute` hits per `windowMs` (default one minute; e.g. one hour for the job-submission cap) */
  constructor(readonly perMinute: number, private readonly rotateMs = 3_600_000, now = Date.now(), private readonly windowMs = 60_000) {
    this.rotatedAt = now
  }

  /** @returns true when the client is over the limit; `weight` hits are counted at once (e.g. calls in a batch) */
  limited(client: string, now = Date.now(), weight = 1): boolean {
    if (this.perMinute <= 0) return false
    if (now - this.rotatedAt >= this.rotateMs) this.rotate(now)
    const k = createHash('sha256').update(this.salt).update(client).digest('base64').slice(0, 16)
    const h = (this.hits.get(k) ?? []).filter((t) => now - t < this.windowMs)
    for (let i = 0; i < Math.max(1, Math.floor(weight)); i++) h.push(now)
    this.hits.set(k, h)
    return h.length > this.perMinute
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

// ------------------------------------------------------------------ Relay /authorize (HyperCore-origin deposits)

const BYTES32 = /^0x[0-9a-fA-F]{64}$/
const SIG = /^0x[0-9a-fA-F]{130}$/

/**
 * A HyperCore-origin Relay deposit (perps return, gas drop) needs the one-time account's
 * "nonce-mapping" signature posted to Relay's `POST /authorize?signature=...` before the sendAsset. The wallet posts
 * `{ signature, body }` here so Relay sees this server's IP, not the user's. Only that one body shape passes; Relay
 * checks the signature, which binds account, nonce and order id, so the proxy cannot alter anything without the post
 * being refused. Nothing is stored or logged.
 */
export function validateAuthorizeRequest(x: unknown): { signature: string; body: Record<string, unknown> } {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error('authorize request must be an object')
  const { signature, body, ...rest } = x as Record<string, unknown>
  if (Object.keys(rest).length) throw new Error('unexpected field')
  if (typeof signature !== 'string' || !SIG.test(signature)) throw new Error('bad signature')
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('bad body')
  const allowed: Record<string, (v: unknown) => boolean> = {
    type: (v) => v === 'nonce-mapping',
    walletChainId: (v) => v === HYPERCORE_CHAIN,
    wallet: (v) => typeof v === 'string' && ADDR.test(v),
    depositor: (v) => typeof v === 'string' && ADDR.test(v),
    id: (v) => typeof v === 'string' && BYTES32.test(v),
    nonce: (v) => Number.isSafeInteger(v) && (v as number) > 0,
    signatureChainId: (v) => Number.isSafeInteger(v) && (v as number) > 0,
    referrer: (v) => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v),
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const ok = Object.prototype.hasOwnProperty.call(allowed, k) ? allowed[k] : undefined
    if (!ok) throw new Error('unexpected body field')
    if (!ok(v)) throw new Error(`bad ${k}`)
    out[k] = v
  }
  for (const k of ['type', 'walletChainId', 'wallet', 'depositor', 'id', 'nonce', 'signatureChainId']) {
    if (!(k in out)) throw new Error(`missing ${k}`)
  }
  return { signature, body: out }
}

export function createAuthorizeProxy(cfg: { apiKey?: string; upstream: string; timeoutMs?: number; fetch?: typeof fetch }) {
  const doFetch = cfg.fetch ?? fetch
  const base = `${cfg.upstream.replace(/\/+$/, '')}/authorize`
  return async function authorize(x: unknown): Promise<ProxyReply> {
    let req: { signature: string; body: Record<string, unknown> }
    try {
      req = validateAuthorizeRequest(x)
    } catch (e) {
      return { status: 400, body: { error: (e as Error).message } }
    }
    // the key is sent when configured (Relay's client sends it too); /authorize may also work without one (unverified)
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
    if (cfg.apiKey) headers['x-api-key'] = cfg.apiKey
    let r: Response
    try {
      r = await doFetch(`${base}?signature=${req.signature}`, {
        method: 'POST', headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000),
      })
    } catch {
      return { status: 502, body: { error: 'relay unavailable' } }
    }
    const j = (await r.json().catch(() => null)) as any
    if (r.ok) return { status: 200, body: j && typeof j === 'object' ? j : {} }
    if (r.status >= 500 || !j) return { status: 502, body: { error: 'relay unavailable', errorCode: j?.errorCode } }
    if (r.status === 401 || r.status === 403) return { status: 502, body: { error: 'relay refused the proxy key', errorCode: j.errorCode } }
    return { status: r.status, body: { error: String(j.message ?? 'relay error').slice(0, 300), errorCode: j.errorCode } }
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
