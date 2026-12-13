/**
 * Stateless Hyperliquid API proxy. The wallet talks to Hyperliquid only through this
 * service, so Hyperliquid sees the proxy's IP, never the user's. It forwards POST /info and POST /exchange bodies to
 * the upstream API after checking them against a whitelist; it holds no keys and cannot sign anything (every action
 * is signed on the device by the one-time account).
 *
 * What is checked:
 *   /info      known request types only, known fields only, typed values, size limit
 *   /exchange  known action types only (trading + the money path's transfers), top-level fields only,
 *              vaultAddress must be null (no vault / sub-account trading), integers only inside the action,
 *              optional: every order carries OUR builder code (REQUIRE_BUILDER), approveBuilderFee only for it,
 *              spotSend / sendAsset only move USDC (owner decision: only USDC leaves Hyperliquid)
 *
 * The body forwarded upstream is the re-serialized parsed body (duplicate JSON keys cannot smuggle a different action
 * past the checks). Only `content-type` goes upstream: no forwarded-for, no user agent, no cookies.
 *
 * Public market data (meta, allMids, l2Book…) is cached for a moment; user data never is. An upstream weight budget
 * keeps the proxy under Hyperliquid's per-IP limit (1200 weight / minute) and reserves room for /exchange.
 *
 * PRIVACY: nothing is stored or logged: no bodies, no addresses, no IPs. Rate limits use salted hashes (rateLimit.ts).
 */

export interface ProxyReply {
  status: number
  /** JSON text */
  body: string
  cached?: boolean
  /** seconds a refused client should wait (503 busy / 429), sent as Retry-After */
  retryAfter?: number
}

export interface HlProxyConfig {
  /** Hyperliquid API base, default https://api.hyperliquid.xyz */
  upstream?: string
  fetch?: typeof fetch
  timeoutMs?: number
  maxInfoBytes?: number
  maxExchangeBytes?: number
  /** allowed /exchange action types (default EXCHANGE_ACTIONS) */
  exchangeActions?: readonly string[]
  /** refuse order actions without this builder code (address, minimum fee in tenths of a bp) */
  requireBuilder?: { address: string; minFee: number } | null
  /** spotSend / sendAsset may move USDC only (default true) */
  usdcOnly?: boolean
  maxOrdersPerAction?: number
  /** cache lifetimes of public data, ms */
  cacheMs?: { fast: number; meta: number }
  /** upstream request weight per minute (Hyperliquid allows 1200 per IP); default 1000 */
  weightPerMinute?: number
  /** part of the budget only /exchange may use; default 200 */
  exchangeReserve?: number
}

export const EXCHANGE_ACTIONS = [
  // trading (hlTrading.ts)
  'order', 'cancel', 'cancelByCloid', 'modify', 'batchModify', 'updateLeverage', 'updateIsolatedMargin', 'scheduleCancel',
  'approveBuilderFee', 'userSetAbstraction', 'usdClassTransfer', 'sendAsset', 'noop',
  // money path (vault <-> one-time account)
  'usdSend', 'spotSend', 'withdraw3',
] as const

const ADDR = /^0x[0-9a-fA-F]{40}$/
const HEX_SIG = /^0x[0-9a-fA-F]{1,64}$/
const CLOID = /^0x[0-9a-fA-F]{32}$/
// '#<n>': a HIP-4 outcome side's book (l2Book, candleSnapshot, WebSocket); docs: asset ids, outcomes
const COIN = /^(?:[A-Za-z0-9:/@._-]{1,40}|#\d{1,12})$/
const DEX = /^[a-z0-9]{0,16}$/
const USDC_TOKEN = /^USDC:0x[0-9a-fA-F]{32}$/
type Check = (v: unknown) => boolean
const isInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const F: Record<string, Check> = {
  user: (v) => typeof v === 'string' && ADDR.test(v),
  builder: (v) => typeof v === 'string' && ADDR.test(v),
  dex: (v) => typeof v === 'string' && DEX.test(v),
  coin: (v) => typeof v === 'string' && COIN.test(v),
  startTime: isInt,
  outcome: isInt,
  endTime: (v) => v === null || isInt(v),
  oid: (v) => isInt(v) || (typeof v === 'string' && CLOID.test(v)),
  aggregateByTime: (v) => typeof v === 'boolean',
  nSigFigs: (v) => v === null || (isInt(v) && (v as number) >= 2 && (v as number) <= 5),
  mantissa: (v) => v === null || v === 1 || v === 2 || v === 5,
  req: (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false
    const r = v as Record<string, unknown>
    return Object.keys(r).every((k) => ['coin', 'interval', 'startTime', 'endTime'].includes(k)) && F.coin(r.coin) &&
      typeof r.interval === 'string' && /^[0-9]{1,2}[mhdwM]$/.test(r.interval) && isInt(r.startTime) && (r.endTime === undefined || isInt(r.endTime))
  },
}

/** info request types: [required fields, optional fields, upstream weight, cache class] */
type InfoSpec = [string[], string[], number, ('fast' | 'meta')?]
export const INFO_TYPES: Record<string, InfoSpec> = {
  // public market data (cached)
  meta: [[], ['dex'], 20, 'meta'],
  metaAndAssetCtxs: [[], ['dex'], 20, 'fast'],
  spotMeta: [[], [], 20, 'meta'],
  spotMetaAndAssetCtxs: [[], [], 20, 'fast'],
  perpDexs: [[], [], 20, 'meta'],
  allMids: [[], ['dex'], 2, 'fast'],
  l2Book: [['coin'], ['nSigFigs', 'mantissa'], 2, 'fast'],
  predictedFundings: [[], [], 20, 'fast'],
  exchangeStatus: [[], [], 2, 'fast'],
  // HIP-4 outcome markets (docs: info endpoint / spot, "outcome metadata", "settled outcome"); weights are not
  // published for them: 20 like the other metadata reads
  outcomeMeta: [[], [], 20, 'meta'],
  outcomeTemplates: [[], [], 20, 'meta'],
  settledOutcome: [['outcome'], [], 20, 'meta'],
  candleSnapshot: [['req'], [], 20],
  fundingHistory: [['coin', 'startTime'], ['endTime'], 20],
  // user data (never cached)
  clearinghouseState: [['user'], ['dex'], 2],
  spotClearinghouseState: [['user'], ['dex'], 2],
  openOrders: [['user'], ['dex'], 20],
  frontendOpenOrders: [['user'], ['dex'], 20],
  userFills: [['user'], ['aggregateByTime'], 20],
  userFillsByTime: [['user', 'startTime'], ['endTime', 'aggregateByTime'], 20],
  userFunding: [['user', 'startTime'], ['endTime'], 20],
  userNonFundingLedgerUpdates: [['user', 'startTime'], ['endTime'], 20],
  historicalOrders: [['user'], [], 20],
  orderStatus: [['user', 'oid'], [], 2],
  maxBuilderFee: [['user', 'builder'], [], 20],
  userAbstraction: [['user'], [], 20],
  userRateLimit: [['user'], [], 20],
  userFees: [['user'], [], 20],
  activeAssetData: [['user', 'coin'], [], 20],
  portfolio: [['user'], [], 20],
}

class BadRequest extends Error {}
const bad = (m: string): never => {
  throw new BadRequest(m)
}
const safeName = (k: string) => k.slice(0, 32).replace(/[^A-Za-z0-9_]/g, '?')

function parseJson(raw: string, max: number): unknown {
  if (Buffer.byteLength(raw) > max) bad('body too large')
  try {
    return JSON.parse(raw)
  } catch {
    return bad('body is not JSON')
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** @returns a fresh object with known fields only, and its spec; throws BadRequest (never echoing values) */
export function validateInfo(body: unknown): { req: Record<string, unknown>; spec: InfoSpec } {
  if (!isObj(body)) bad('info request must be an object')
  const b = body as Record<string, unknown>
  const type = b.type
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(INFO_TYPES, type)) bad('info type not allowed')
  const spec = INFO_TYPES[type as string]
  const [required, optional] = spec
  const req: Record<string, unknown> = { type }
  for (const [k, v] of Object.entries(b)) {
    if (k === 'type') continue
    if (!required.includes(k) && !optional.includes(k)) bad(`unexpected field ${safeName(k)}`)
    if (v === undefined) continue
    if (!F[k](v)) bad(`bad ${k}`)
    req[k] = v
  }
  for (const k of required) if (!(k in req)) bad(`missing ${k}`)
  return { req, spec }
}

/** every number inside an action must be a safe integer (Hyperliquid actions carry decimals as strings) */
function integersOnly(v: unknown, depth = 0): void {
  if (depth > 8) bad('action too deep')
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) bad('non-integer number in action')
  } else if (Array.isArray(v)) {
    if (v.length > 100) bad('array too long')
    for (const x of v) integersOnly(x, depth + 1)
  } else if (isObj(v)) {
    for (const x of Object.values(v)) integersOnly(x, depth + 1)
  } else if (v !== null && typeof v !== 'string' && typeof v !== 'boolean') bad('bad value in action')
}

export function validateExchange(body: unknown, cfg: HlProxyConfig = {}): { req: Record<string, unknown>; weight: number } {
  if (!isObj(body)) bad('exchange request must be an object')
  const b = body as Record<string, unknown>
  for (const k of Object.keys(b)) if (!['action', 'nonce', 'signature', 'vaultAddress', 'expiresAfter'].includes(k)) bad(`unexpected field ${safeName(k)}`)
  if (!isInt(b.nonce) || (b.nonce as number) === 0) bad('bad nonce')
  const sig = b.signature as Record<string, unknown>
  if (!isObj(sig) || Object.keys(sig).length !== 3 || typeof sig.r !== 'string' || !HEX_SIG.test(sig.r) || typeof sig.s !== 'string' || !HEX_SIG.test(sig.s) || (sig.v !== 27 && sig.v !== 28)) bad('bad signature')
  if (b.vaultAddress !== undefined && b.vaultAddress !== null) bad('vaultAddress is not allowed')
  if (b.expiresAfter !== undefined && b.expiresAfter !== null && !isInt(b.expiresAfter)) bad('bad expiresAfter')
  const a = b.action
  if (!isObj(a) || typeof a.type !== 'string') bad('bad action')
  const action = a as Record<string, unknown> & { type: string }
  if (!(cfg.exchangeActions ?? EXCHANGE_ACTIONS).includes(action.type)) bad('action type not allowed')
  integersOnly(action)
  const maxOrders = cfg.maxOrdersPerAction ?? 20
  const builder = cfg.requireBuilder ? { b: cfg.requireBuilder.address.toLowerCase(), f: cfg.requireBuilder.minFee } : null
  let batch = 1
  switch (action.type) {
    case 'order': {
      const orders = action.orders
      if (!Array.isArray(orders) || orders.length < 1 || orders.length > maxOrders) bad('bad orders')
      if (!['na', 'normalTpsl', 'positionTpsl'].includes(action.grouping as string)) bad('bad grouping')
      if (builder) {
        const ab = action.builder
        if (!isObj(ab) || typeof ab.b !== 'string' || ab.b.toLowerCase() !== builder.b || typeof ab.f !== 'number' || ab.f < builder.f) bad('order must carry the builder code')
      }
      batch = (orders as unknown[]).length
      break
    }
    case 'cancel': case 'cancelByCloid': {
      const c = action.cancels as unknown[]
      if (!Array.isArray(c) || c.length < 1 || c.length > 100) bad('bad cancels')
      batch = c.length
      break
    }
    case 'batchModify': {
      // modifies carry no builder field (UNVERIFIED whether the original order's builder fee carries over)
      const m = action.modifies as unknown[]
      if (!Array.isArray(m) || m.length < 1 || m.length > maxOrders) bad('bad modifies')
      batch = m.length
      break
    }
    case 'approveBuilderFee':
      if (builder && (typeof action.builder !== 'string' || action.builder.toLowerCase() !== builder.b)) bad('approveBuilderFee is only for our builder')
      break
    case 'spotSend': case 'sendAsset':
      if ((cfg.usdcOnly ?? true) && (typeof action.token !== 'string' || !USDC_TOKEN.test(action.token))) bad('only USDC transfers are allowed')
      break
  }
  return { req: { action, nonce: b.nonce, signature: { r: sig.r, s: sig.s, v: sig.v }, vaultAddress: null, ...(b.expiresAfter != null ? { expiresAfter: b.expiresAfter } : {}) }, weight: 1 + Math.floor(batch / 40) }
}

/** sliding one-minute window of upstream request weight */
export class WeightBudget {
  private used: [number, number][] = []
  constructor(readonly perMinute: number, readonly exchangeReserve: number) {}
  private total(now: number) {
    this.used = this.used.filter(([t]) => now - t < 60_000)
    return this.used.reduce((a, [, w]) => a + w, 0)
  }
  /** ms until `weight` would fit again (0: now) */
  retryAfterMs(weight: number, kind: 'info' | 'exchange', now = Date.now()): number {
    if (this.perMinute <= 0) return 0
    const cap = kind === 'exchange' ? this.perMinute : this.perMinute - this.exchangeReserve
    let over = this.total(now) + weight - cap
    if (over <= 0) return 0
    for (const [t, w] of this.used) {
      over -= w
      if (over <= 0) return Math.max(0, t + 60_000 - now)
    }
    return 60_000
  }

  /** take `weight` if available; info may not dip into the exchange reserve */
  take(weight: number, kind: 'info' | 'exchange', now = Date.now()): boolean {
    if (this.perMinute <= 0) return true
    const cap = kind === 'exchange' ? this.perMinute : this.perMinute - this.exchangeReserve
    if (this.total(now) + weight > cap) return false
    this.used.push([now, weight])
    return true
  }
}

const json = (status: number, v: unknown): ProxyReply => ({ status, body: JSON.stringify(v) })
/** 503 "proxy busy" with the seconds until the budget has room again (at least 1) */
const busy = (ms: number): ProxyReply => ({ ...json(503, { error: 'proxy busy, retry shortly' }), retryAfter: Math.max(1, Math.ceil(ms / 1000)) })

export function createHlProxy(cfg: HlProxyConfig = {}) {
  const upstream = (cfg.upstream ?? 'https://api.hyperliquid.xyz').replace(/\/+$/, '')
  const doFetch = cfg.fetch ?? fetch
  const ttl = cfg.cacheMs ?? { fast: 1000, meta: 30_000 }
  const budget = new WeightBudget(cfg.weightPerMinute ?? 1000, cfg.exchangeReserve ?? 200)
  const cache = new Map<string, { at: number; body: string }>()
  const inflight = new Map<string, Promise<ProxyReply>>()

  async function forward(path: '/info' | '/exchange', req: unknown): Promise<ProxyReply> {
    let r: Response
    try {
      r = await doFetch(`${upstream}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000),
      })
    } catch {
      return json(502, { error: 'hyperliquid unavailable' })
    }
    const text = await r.text().catch(() => '')
    if (r.status >= 500) return json(502, { error: 'hyperliquid unavailable' })
    if (r.status === 429) return json(429, { error: 'hyperliquid rate limit' })
    // 2xx and 4xx: Hyperliquid's own answer (JSON, or a short error text that we wrap)
    try {
      JSON.parse(text)
      return { status: r.status, body: text }
    } catch {
      return json(r.status === 200 ? 502 : r.status, { error: text.slice(0, 300) })
    }
  }

  async function info(raw: string, now = Date.now()): Promise<ProxyReply> {
    let v: ReturnType<typeof validateInfo>
    try {
      v = validateInfo(parseJson(raw, cfg.maxInfoBytes ?? 4096))
    } catch (e) {
      if (e instanceof BadRequest) return json(e.message === 'body too large' ? 413 : 400, { error: e.message })
      throw e
    }
    const cls = v.spec[3]
    const key = cls ? JSON.stringify(v.req) : ''
    if (cls) {
      const hit = cache.get(key)
      if (hit && now - hit.at < ttl[cls]) return { status: 200, body: hit.body, cached: true }
      const pending = inflight.get(key)
      if (pending) return pending
    }
    if (!budget.take(v.spec[2], 'info', now)) return busy(budget.retryAfterMs(v.spec[2], 'info', now))
    const p = forward('/info', v.req).then((r) => {
      if (cls && r.status === 200) {
        if (cache.size > 1000) cache.delete(cache.keys().next().value as string)
        cache.set(key, { at: Date.now(), body: r.body })
      }
      return r
    })
    if (!cls) return p
    inflight.set(key, p)
    try {
      return await p
    } finally {
      inflight.delete(key)
    }
  }

  async function exchange(raw: string): Promise<ProxyReply> {
    let v: ReturnType<typeof validateExchange>
    try {
      v = validateExchange(parseJson(raw, cfg.maxExchangeBytes ?? 32_768), cfg)
    } catch (e) {
      if (e instanceof BadRequest) return json(e.message === 'body too large' ? 413 : 400, { error: e.message })
      throw e
    }
    if (!budget.take(v.weight, 'exchange')) return busy(budget.retryAfterMs(v.weight, 'exchange'))
    return forward('/exchange', v.req)
  }

  return { info, exchange }
}
