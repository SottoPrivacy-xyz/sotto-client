/**
 * Stateless swap quote proxy (KyberSwap aggregator, Montra token info). The wallet asks here instead of calling the
 * APIs directly, so KyberSwap / Montra see this server's IP, not the user's, and the wallet sends no `x-client-id`
 * (the server adds KYBER_CLIENT_ID when configured). Only the known request shapes pass (format-checked, unknown query
 * parameters and body fields are dropped); the upstream status and JSON body come back unchanged. The answer is
 * untrusted either way: the client library checks Kyber's router and calldata itself (kyber.ts, routeCheck.ts).
 *
 * GET  /v1/swap/kyber/routes?tokenIn=&tokenOut=&amountIn=&excludeRFQSources=  -> KYBER_API/routes
 * POST /v1/swap/kyber/route/build  { routeSummary, sender, recipient, slippageTolerance, deadline, source }
 *                                                                              -> KYBER_API/route/build
 * GET  /v1/swap/montra/tokens/:address                                         -> MONTRA_API/api/tokens/<address>
 * POST /v1/swap/rpc   read-only Elysium JSON-RPC for quoting (eth_chainId / eth_blockNumber / eth_call / eth_getCode,
 *                     batch <= 20, 64 KB): src/rpcProxy.ts, same privacy rules, its own rate limit
 *
 * PRIVACY: nothing is stored or logged; only fixed headers go upstream (no client IP, forwarded-for, user agent).
 */
import type { ProxyReply } from './quoteProxy'

export interface SwapProxyConfig {
  /** KyberSwap aggregator base for Elysium, e.g. https://aggregator-api.kyberswap.com/elysium/api/v1 */
  kyberApi: string
  /** Montra API base, e.g. https://api.montramarkets.xyz */
  montraApi: string
  /** KYBER_CLIENT_ID: sent as `x-client-id` when set; unset = no header */
  kyberClientId?: string
  timeoutMs?: number
  /** upstream answers above this many bytes are refused (502) */
  maxBytes?: number
  fetch?: typeof fetch
}

const ADDR = /^0x[0-9a-fA-F]{40}$/
const isAddr = (v: unknown): v is string => typeof v === 'string' && ADDR.test(v)
const UNAVAILABLE: ProxyReply = { status: 502, body: { error: 'swap upstream unavailable' } }

/** the query of GET /routes: the four known parameters only, format-checked; everything else is dropped */
export function validateKyberRoutes(q: URLSearchParams): URLSearchParams {
  const tokenIn = q.get('tokenIn'), tokenOut = q.get('tokenOut'), amountIn = q.get('amountIn')
  const rfq = q.get('excludeRFQSources')
  if (!isAddr(tokenIn)) throw new Error('bad tokenIn')
  if (!isAddr(tokenOut)) throw new Error('bad tokenOut')
  if (amountIn === null || !/^[0-9]{1,78}$/.test(amountIn)) throw new Error('bad amountIn')
  if (rfq !== null && rfq !== 'true' && rfq !== 'false') throw new Error('bad excludeRFQSources')
  const out = new URLSearchParams({ tokenIn, tokenOut, amountIn })
  if (rfq !== null) out.set('excludeRFQSources', rfq)
  return out
}

/** the body of POST /route/build: the allowlisted fields only, format-checked; everything else is dropped */
export function validateKyberBuild(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('build request must be an object')
  const b = body as Record<string, unknown>
  const rs = b.routeSummary
  if (!rs || typeof rs !== 'object' || Array.isArray(rs)) throw new Error('bad routeSummary')
  if (!isAddr(b.sender)) throw new Error('bad sender')
  if (!isAddr(b.recipient)) throw new Error('bad recipient')
  const out: Record<string, unknown> = { routeSummary: rs, sender: b.sender, recipient: b.recipient }
  if (b.slippageTolerance !== undefined) {
    if (typeof b.slippageTolerance !== 'number' || !Number.isFinite(b.slippageTolerance) || b.slippageTolerance < 0) {
      throw new Error('bad slippageTolerance')
    }
    out.slippageTolerance = b.slippageTolerance
  }
  if (b.deadline !== undefined) {
    if (!Number.isSafeInteger(b.deadline) || (b.deadline as number) <= 0) throw new Error('bad deadline')
    out.deadline = b.deadline
  }
  if (b.source !== undefined) {
    if (typeof b.source !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(b.source)) throw new Error('bad source')
    out.source = b.source
  }
  return out
}

/** the body as text, refusing (throwing) once it exceeds `max` bytes */
async function readCapped(r: Response, max: number): Promise<string> {
  const len = Number(r.headers.get('content-length') ?? NaN)
  if (Number.isFinite(len) && len > max) throw new Error('too large')
  if (!r.body) return ''
  const reader = r.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new Error('too large')
    }
    parts.push(value)
  }
  return Buffer.concat(parts).toString('utf8')
}

export function createSwapProxy(cfg: SwapProxyConfig) {
  const doFetch = cfg.fetch ?? fetch
  const kyber = cfg.kyberApi.replace(/\/+$/, '')
  const montra = cfg.montraApi.replace(/\/+$/, '')
  const maxBytes = cfg.maxBytes ?? 2_000_000

  async function upstream(url: string, kyberHeaders: boolean, body?: unknown): Promise<ProxyReply> {
    // only these headers go upstream: no client IP, no forwarded-for, no user agent of the wallet
    const headers: Record<string, string> = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (kyberHeaders && cfg.kyberClientId) headers['x-client-id'] = cfg.kyberClientId
    try {
      const r = await doFetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
      })
      const j = JSON.parse(await readCapped(r, maxBytes))
      if (!j || typeof j !== 'object') return UNAVAILABLE
      return { status: r.status, body: j }
    } catch {
      return UNAVAILABLE // timeout, network error, redirect, oversized or non-JSON answer
    }
  }

  /** @param readBody reads the request's JSON body (only called for the POST route) */
  return async function swap(method: string, url: URL, readBody: () => Promise<unknown>): Promise<ProxyReply> {
    const p = url.pathname
    try {
      if (method === 'GET' && p === '/v1/swap/kyber/routes') {
        return await upstream(`${kyber}/routes?${validateKyberRoutes(url.searchParams)}`, true)
      }
      if (method === 'POST' && p === '/v1/swap/kyber/route/build') {
        const raw = await readBody().catch(() => {
          throw new Error('bad request body')
        })
        const body = validateKyberBuild(raw)
        return await upstream(`${kyber}/route/build`, true, body)
      }
      const m = p.match(/^\/v1\/swap\/montra\/tokens\/([^/]+)$/)
      if (method === 'GET' && m) {
        if (!isAddr(m[1])) throw new Error('bad address')
        return await upstream(`${montra}/api/tokens/${m[1].toLowerCase()}`, false)
      }
    } catch (e) {
      return { status: 400, body: { error: (e as Error).message } }
    }
    return { status: 404, body: { error: 'not found' } }
  }
}
