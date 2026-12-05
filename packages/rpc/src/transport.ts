/**
 * Failover JSON-RPC transport for viem (primary + fallbacks), built for hosted RPC keys in the URL.
 *
 * Reads: the first endpoint that is not cooling down serves the request. An endpoint that answers 429, 5xx, 403/408/413,
 * times out or cannot be reached (or returns a JSON-RPC rate-limit / overload error) is skipped for `cooldownMs`
 * (doubling with each consecutive failure up to `maxCooldownMs`) and the request goes to the next one at once. When
 * the cooldown is over the primary is tried again; the first success makes it the active endpoint again. Ordinary
 * JSON-RPC answers (revert, invalid params, nonce too low, ...) are final: they are never retried elsewhere.
 *
 * Sends (eth_sendRawTransaction), the pending nonce (eth_getTransactionCount) and transaction lookups
 * (eth_getTransactionByHash): ALWAYS the primary first, cooldown or not; a fallback only when the primary could not be
 * reached / refused the request (429, 5xx, timeout). The SAME signed bytes are re-sent, so the nonce never changes and
 * the transaction cannot be duplicated: at most it is known twice. A fallback that answers "already known" / "nonce too
 * low" after a primary failure is checked with eth_getTransactionByHash on EVERY endpoint, primary first, a few times
 * (the primary may have taken the bytes before it failed, and a fallback may lag); if the transaction is there, its hash
 * is the result. Any error of a send that failed over / timed out is flagged AMBIGUOUS (`isAmbiguousSend`): the bytes
 * may be in a pool, so a caller must never re-sign the same payload under a new nonce (security review 3, M-6).
 *
 * Reverts ("execution reverted", JSON-RPC code 3, revert data) are answers about the call, never a rate limit: they
 * are final, never retried elsewhere and never mark an endpoint down, whatever their reason text says (review 3, L-6).
 * Rate-limit / overload texts are only honoured on HTTP-level errors and on known provider error codes.
 *
 * Followers (indexer, guardian) read the head and the logs of ONE sync pass from the SAME endpoint: `pinned()` returns
 * a request function bound to one healthy endpoint, with no failover inside the pass (review 3, M-10).
 *
 * eth_getLogs: a numeric block range larger than the endpoint's cap is split into consecutive requests (known caps:
 * config.ts KNOWN_LOGS_CAPS, else RPC_LOGS_MAX_RANGE); a range the endpoint refuses as too large is halved and the
 * smaller cap kept for that endpoint.
 *
 * Errors carry redacted URLs only (redact.ts): the key never reaches a log, an HTTP answer or /health.
 * Errors are viem's own classes (RpcRequestError / HttpRequestError / TimeoutError), so revert data decoding,
 * viem's nonce manager reset and error walking work as with viem's `http` transport.
 */
import { createTransport, HttpRequestError, RpcRequestError, TimeoutError, keccak256, type Hex, type Transport } from 'viem'
import { logsCapOf, type RpcSettings } from './config'
import { redactText, redactUrl, registerSecretsFromUrl, sanitizeError } from './redact'

export type RpcEvent =
  | { kind: 'down'; endpoint: string; label: string; reason: string; forMs: number }
  | { kind: 'up'; endpoint: string; label: string }
  | { kind: 'switch'; from: string; to: string }
  | { kind: 'logs-cap'; endpoint: string; label: string; cap: bigint }

export interface FailoverOptions {
  urls: string[]
  timeoutMs?: number
  cooldownMs?: number
  maxCooldownMs?: number
  /** extra rounds over all endpoints when every one failed with a retryable error */
  retryCount?: number
  retryDelayMs?: number
  logsMaxRange?: bigint
  onEvent?: (e: RpcEvent) => void
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** 'primary', 'fallback1', ... unless given */
  labels?: string[]
}

interface Endpoint {
  url: string
  /** redacted, safe to show */
  shown: string
  label: string
  downUntil: number
  failures: number
  logsCap: bigint
  requests: number
  errors: number
}

export interface RpcStats {
  active: string
  endpoints: { label: string; url: string; down: boolean; downForS: number; failures: number; requests: number; errors: number; logsCap: string }[]
  /** requests sent per JSON-RPC method (each split eth_getLogs part counts), all endpoints */
  methods: Record<string, number>
  total: number
  since: number
}

/** a revert (or another answer about the call itself): never a rate limit, whatever its reason text says (L-6) */
export function isRevert(e: unknown): boolean {
  const err = e as any
  if (!(err instanceof RpcRequestError)) return false
  if (err.code === 3) return true
  const data = (err as any).data
  if (typeof data === 'string' && /^0x[0-9a-fA-F]{8}/.test(data)) return true
  if (data && typeof data === 'object' && typeof data.data === 'string' && /^0x[0-9a-fA-F]{8}/.test(data.data)) return true
  return /revert/i.test(rpcMessage(err))
}

/** provider error codes whose message may say "rate limit / overloaded / try again" (the text is checked for these only) */
const PROVIDER_CODES = new Set([-32000, -32001, -32002, -32004, -32005, -32007, -32011, -32016, -32603, -1, 429])

/** a failure that says nothing about the request itself: try another endpoint */
export function isRetryable(e: unknown): boolean {
  const err = e as any
  if (err instanceof TimeoutError) return true
  const status: number | undefined = err?.status
  if (err instanceof HttpRequestError || (status && !(err instanceof RpcRequestError))) {
    if (!status) return true // network failure: connection refused, DNS, reset
    return [403, 408, 413, 425, 429, 500, 502, 503, 504].includes(status) || status >= 500
  }
  if (err instanceof RpcRequestError) {
    // a revert is the contract's answer: final on any endpoint (an attacker's revert reason must not take one down)
    if (isRevert(err)) return false
    if (status && (status === 429 || status >= 500)) return true
    const code = err.code
    if (code === 429 || code === -32005 || code === -32007 || code === -32603 || code === -1) return !isRangeError(err)
    return PROVIDER_CODES.has(code) && RATE_TEXT.test(rpcMessage(err))
  }
  return false
}
const RATE_TEXT = /rate.?limit|too many requests|compute units|capacity|request limit|throttl|temporarily unavailable|try again later|header not found|service unavailable|timed? ?out|upstream/i
const RANGE_TEXT = /block range|range (is )?too (large|wide|big)|exceed(s|ed)? .*range|more than \d+ (results|logs)|too many (results|logs)|response size|query returned more than|log response size exceeded|max(imum)? .*range/i
const ALREADY_TEXT = /already known|known transaction|already imported|nonce too low|replacement transaction underpriced|transaction already exists/i

const rpcMessage = (e: any) => String(e?.details ?? e?.cause?.message ?? e?.message ?? '')
export function isRangeError(e: unknown): boolean {
  return e instanceof RpcRequestError && RANGE_TEXT.test(rpcMessage(e))
}

/**
 * The send that raised `e` may have been accepted by a node (it timed out or failed over to another endpoint): the
 * outcome is unknown and the same payload must NOT be signed again under another nonce. Walks viem's cause chain.
 */
export function isAmbiguousSend(e: unknown): boolean {
  const seen = new Set<unknown>()
  for (let c: any = e; c && typeof c === 'object' && !seen.has(c); c = c.cause) {
    seen.add(c)
    if (c.ambiguousSend === true) return true
  }
  return false
}
const flagAmbiguous = (e: unknown) => {
  if (e && typeof e === 'object') {
    try { (e as any).ambiguousSend = true } catch {}
  }
  return e
}

/** a request function bound to one endpoint for a whole sync pass (no failover inside it) */
export interface PinnedRequest {
  /** 'primary', 'fallback1', ... (no URL) */
  label: string
  request: (args: { method: string; params?: unknown }) => Promise<unknown>
}

let nextId = 1

export function createFailover(o: FailoverOptions) {
  if (!o.urls.length) throw new Error('no RPC URL')
  const doFetch = o.fetch ?? fetch
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const timeoutMs = o.timeoutMs ?? 10_000
  const cooldownMs = o.cooldownMs ?? 30_000
  const maxCooldownMs = o.maxCooldownMs ?? 300_000
  const retryCount = o.retryCount ?? 3
  const retryDelayMs = o.retryDelayMs ?? 400
  const maxRange = o.logsMaxRange ?? 10_000n
  const emit = o.onEvent ?? (() => {})
  const endpoints: Endpoint[] = o.urls.map((url, i) => {
    registerSecretsFromUrl(url)
    return {
      url, shown: redactUrl(url), label: o.labels?.[i] ?? (i === 0 ? 'primary' : `fallback${i}`),
      downUntil: 0, failures: 0, logsCap: logsCapOf(url, maxRange), requests: 0, errors: 0,
    }
  })
  const methods: Record<string, number> = {}
  let total = 0
  const since = now()
  let active = endpoints[0]

  /** one JSON-RPC call to one endpoint; errors are viem's classes with the redacted URL */
  async function call(ep: Endpoint, method: string, params: unknown): Promise<unknown> {
    const body = { jsonrpc: '2.0', id: nextId++, method, params: params ?? [] }
    ep.requests++
    total++
    methods[method] = (methods[method] ?? 0) + 1
    let res: Response
    try {
      res = await doFetch(ep.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e) {
      ep.errors++
      const name = (e as any)?.name
      if (name === 'TimeoutError' || name === 'AbortError') throw new TimeoutError({ body, url: ep.shown })
      throw new HttpRequestError({ body, url: ep.shown, details: redactText(String((e as any)?.cause?.code ?? (e as any)?.message ?? e)) })
    }
    let text = ''
    try {
      text = await res.text()
    } catch (e) {
      ep.errors++
      throw new HttpRequestError({ body, url: ep.shown, status: res.status, details: 'response body could not be read' })
    }
    let json: any
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {}
    if (json && typeof json === 'object' && !Array.isArray(json) && json.error && typeof json.error === 'object') {
      ep.errors++
      const err = json.error
      throw new RpcRequestError({
        body, url: ep.shown, status: res.ok ? undefined : res.status,
        error: { code: Number(err.code ?? -1), message: redactText(String(err.message ?? 'error')), data: err.data },
      })
    }
    if (!res.ok || !json || typeof json !== 'object' || !('result' in json)) {
      ep.errors++
      throw new HttpRequestError({ body, url: ep.shown, status: res.status, details: redactText(text.slice(0, 200) || res.statusText || 'no result') })
    }
    return json.result
  }

  /** eth_getLogs split to the endpoint's range cap; a refused range halves the cap (kept for this endpoint) */
  async function getLogs(ep: Endpoint, params: any): Promise<unknown> {
    const f = Array.isArray(params) ? params[0] : undefined
    const isNum = (x: unknown) => typeof x === 'string' && /^0x[0-9a-f]+$/i.test(x)
    if (!f || f.blockHash || !isNum(f.fromBlock) || !isNum(f.toBlock)) return call(ep, 'eth_getLogs', params)
    const from = BigInt(f.fromBlock)
    const to = BigInt(f.toBlock)
    if (to < from) return call(ep, 'eth_getLogs', params)
    const out: unknown[] = []
    let a = from
    while (a <= to) {
      const b = a + ep.logsCap - 1n < to ? a + ep.logsCap - 1n : to
      try {
        const part = (await call(ep, 'eth_getLogs', [{ ...f, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}` }])) as unknown[]
        if (Array.isArray(part)) out.push(...part)
        a = b + 1n
      } catch (e) {
        if (!isRangeError(e) || b === a) throw e
        const cap = (b - a + 1n) / 2n || 1n
        ep.logsCap = cap
        emit({ kind: 'logs-cap', endpoint: ep.shown, label: ep.label, cap })
      }
    }
    return out
  }

  function markDown(ep: Endpoint, e: unknown) {
    ep.failures++
    const forMs = Math.min(maxCooldownMs, cooldownMs * 2 ** Math.min(ep.failures - 1, 16))
    const wasUp = ep.downUntil <= now()
    ep.downUntil = now() + forMs
    if (wasUp) emit({ kind: 'down', endpoint: ep.shown, label: ep.label, reason: reason(e), forMs })
  }
  function markUp(ep: Endpoint) {
    if (ep.failures > 0) emit({ kind: 'up', endpoint: ep.shown, label: ep.label })
    ep.failures = 0
    ep.downUntil = 0
    if (active !== ep) {
      emit({ kind: 'switch', from: active.label, to: ep.label })
      active = ep
    }
  }

  /** endpoints to try, in order */
  function order(method: string): Endpoint[] {
    // primary first, always: a send, its nonce and the lookup of a sent transaction (a lagging fallback must not decide)
    if (method === 'eth_sendRawTransaction' || method === 'eth_getTransactionCount' || method === 'eth_getTransactionByHash') return endpoints
    const t = now()
    const up = endpoints.filter((e) => e.downUntil <= t)
    const down = endpoints.filter((e) => e.downUntil > t).sort((x, y) => x.downUntil - y.downUntil)
    return [...up, ...down]
  }

  /** the transaction `hash` on any endpoint, primary first, `tries` rounds (a fallback may lag behind the primary) */
  async function findTx(hash: Hex, tries = 3): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      if (i > 0) await sleep(150 * 2 ** (i - 1))
      for (const ep of endpoints) {
        const tx = await call(ep, 'eth_getTransactionByHash', [hash]).catch(() => null)
        if (tx) return true
      }
    }
    return false
  }

  async function sendRaw(ep: Endpoint, params: any, afterFailure: boolean): Promise<unknown> {
    try {
      return await call(ep, 'eth_sendRawTransaction', params)
    } catch (e) {
      // the same signed bytes reached a node before (the primary may have taken them before it failed)
      if (afterFailure && e instanceof RpcRequestError && ALREADY_TEXT.test(rpcMessage(e))) {
        const hash = keccak256(params[0] as Hex)
        if (await findTx(hash)) return hash
      }
      throw e
    }
  }

  async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    let last: unknown
    const isSend = method === 'eth_sendRawTransaction'
    for (let round = 0; round <= retryCount; round++) {
      if (round > 0) await sleep(retryDelayMs * 2 ** (round - 1))
      let failedBefore = false
      for (const ep of order(method)) {
        try {
          const r = method === 'eth_getLogs' ? await getLogs(ep, params)
            : isSend ? await sendRaw(ep, params, failedBefore || round > 0)
            : await call(ep, method, params)
          markUp(ep)
          return r
        } catch (e) {
          sanitizeError(e)
          if (!isRetryable(e)) {
            // a real answer of a healthy endpoint (revert, bad params, nonce too low ...): final
            markUp(ep)
            // ... but after an earlier attempt that may have been accepted, the outcome of the send is unknown
            if (isSend && (failedBefore || round > 0)) flagAmbiguous(e)
            throw e
          }
          last = e
          failedBefore = true
          markDown(ep, e)
        }
      }
    }
    // every attempt of a send failed in a way that says nothing (timeouts, 5xx): any of them may have been accepted
    if (isSend) flagAmbiguous(last)
    throw last
  }

  /**
   * ONE endpoint for a whole sync pass (head + logs of the pass from the same node): the first endpoint that is not
   * cooling down. No failover inside the pass: a failure marks the endpoint down (when retryable) and is thrown, so the
   * caller aborts the pass without moving its cursor; the next pass pins another endpoint (security review 3, M-10).
   */
  function pinned(): PinnedRequest {
    const ep = order('eth_blockNumber')[0]
    return {
      label: ep.label,
      request: async ({ method, params }) => {
        try {
          const r = method === 'eth_getLogs' ? await getLogs(ep, params) : await call(ep, method, params)
          markUp(ep)
          return r
        } catch (e) {
          sanitizeError(e)
          if (isRetryable(e)) markDown(ep, e)
          throw e
        }
      },
    }
  }

  function stats(): RpcStats {
    const t = now()
    return {
      active: active.label,
      endpoints: endpoints.map((e) => ({
        label: e.label, url: e.shown, down: e.downUntil > t, downForS: Math.max(0, Math.ceil((e.downUntil - t) / 1000)),
        failures: e.failures, requests: e.requests, errors: e.errors, logsCap: e.logsCap.toString(),
      })),
      methods: { ...methods },
      total,
      since,
    }
  }

  const transport: Transport = () =>
    createTransport({ key: 'failover', name: 'Failover JSON-RPC', request: request as any, retryCount: 0, timeout: timeoutMs, type: 'http' })

  return { transport, request, pinned, stats, endpoints: () => endpoints.map((e) => ({ label: e.label, url: e.shown })) }
}

export type Failover = ReturnType<typeof createFailover>

function reason(e: unknown): string {
  const err = e as any
  if (err instanceof TimeoutError) return 'timeout'
  if (err?.status) return `HTTP ${err.status}`
  if (err instanceof RpcRequestError) return `RPC ${err.code}: ${rpcMessage(err).slice(0, 80)}`
  return redactText(String(err?.details ?? err?.shortMessage ?? err?.message ?? err)).split('\n')[0].slice(0, 80)
}

/** failover transport from settings (config.ts) with a log line on every switch (redacted) */
export function failoverFromSettings(s: RpcSettings, log: (line: string) => void = (l) => console.error(l), name = 'rpc', extra: Partial<FailoverOptions> = {}) {
  return createFailover({
    urls: s.urls, timeoutMs: s.timeoutMs, cooldownMs: s.cooldownMs, maxCooldownMs: s.maxCooldownMs,
    retryCount: s.retryCount, retryDelayMs: s.retryDelayMs, logsMaxRange: s.logsMaxRange,
    onEvent: (e) => log(describeEvent(name, e)),
    ...extra,
  })
}

export function describeEvent(name: string, e: RpcEvent): string {
  switch (e.kind) {
    case 'down': return `[${name}] ${e.label} ${e.endpoint} failing (${e.reason}): skipped for ${Math.round(e.forMs / 1000)} s`
    case 'up': return `[${name}] ${e.label} ${e.endpoint} answers again`
    case 'switch': return `[${name}] now using ${e.to} (was ${e.from})`
    case 'logs-cap': return `[${name}] ${e.label} ${e.endpoint} refused an eth_getLogs range: now at most ${e.cap} blocks per request`
  }
}

/** what a public /health may show: which endpoint serves (labels only, no URL, no counters) */
export function rpcHealth(f: Failover): { active: string; down: string[] } {
  const s = f.stats()
  return { active: s.active, down: s.endpoints.filter((e) => e.down).map((e) => e.label) }
}

/**
 * One log line every `everyS` seconds with the requests of that period per method (RPC_STATS_EVERY_S, default
 * 3600, 0 = off): the operator sees the service's RPC usage in its logs. No URLs.
 */
export function startStatsLog(f: Failover, name: string, everyS: number, log: (line: string) => void = (l) => console.log(l), extra?: () => string) {
  if (!(everyS > 0)) return () => {}
  let prev = f.stats()
  const t = setInterval(() => {
    const s = f.stats()
    const per: string[] = []
    for (const [m, n] of Object.entries(s.methods)) {
      const d = n - (prev.methods[m] ?? 0)
      if (d > 0) per.push(`${m} ${d}`)
    }
    const total = s.total - prev.total
    log(`[${name}] rpc last ${everyS} s: ${total} requests${per.length ? ` (${per.sort().join(', ')})` : ''}; active ${s.active}${s.endpoints.some((e) => e.down) ? `, down: ${s.endpoints.filter((e) => e.down).map((e) => e.label).join(', ')}` : ''}${extra ? `; ${extra()}` : ''}`)
    prev = s
  }, everyS * 1000)
  ;(t as any).unref?.()
  return () => clearInterval(t)
}

/** RPC_STATS_EVERY_S from the environment (default 3600) */
export const statsEveryS = (env: Record<string, string | undefined>) => {
  const v = Number(env.RPC_STATS_EVERY_S ?? 3600)
  return Number.isFinite(v) && v >= 0 ? v : 3600
}

/** for startStatsLog: the WebSocket's traffic since the last line (Alchemy bills subscriptions per byte) */
export function wsStatsDelta(stats: () => { ws: string; messages: number; bytes: number }) {
  let prev = { messages: 0, bytes: 0 }
  return () => {
    const s = stats()
    const line = `ws ${s.ws}: ${s.messages - prev.messages} messages, ${s.bytes - prev.bytes} bytes`
    prev = { messages: s.messages, bytes: s.bytes }
    return line
  }
}
