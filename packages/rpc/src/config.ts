/**
 * RPC settings from the environment.
 *
 * Elysium (every service):
 *   RPC_URL               primary HTTP endpoint (e.g. Alchemy https://elysium-mainnet.g.alchemy.com/v2/<KEY>)
 *   RPC_WS_URL            optional WebSocket endpoint (wss://elysium-mainnet.g.alchemy.com/v2/<KEY>): push wake-ups
 *   RPC_FALLBACK_URLS     comma list tried in order when the primary fails (429 / 5xx / timeout / unreachable).
 *                         Empty or unset = the public Kinetiq RPC; `none` = no fallback.
 *   <SERVICE>_RPC_URL, <SERVICE>_RPC_WS_URL, <SERVICE>_RPC_FALLBACK_URLS
 *                         per-service overrides (RELAYER_, INDEXER_, GUARDIAN_, KEEPER_), e.g. one Alchemy app per service
 * HyperEVM (bridge keeper, guardian balances):
 *   RPC_HYPEREVM, RPC_HYPEREVM_FALLBACK_URLS (default the public Hyperliquid EVM RPC), <SERVICE>_RPC_HYPEREVM
 * Tuning (all optional):
 *   RPC_TIMEOUT_MS=10000      one request to one endpoint
 *   RPC_COOLDOWN_MS=30000     a failing endpoint is skipped this long (doubling on repeated failures, at most
 *                             RPC_MAX_COOLDOWN_MS=300000), then tried again: the primary is always preferred once it works
 *   RPC_RETRY_COUNT=3, RPC_RETRY_DELAY_MS=400   rounds over all endpoints when every one of them failed
 *   RPC_LOGS_MAX_RANGE=10000  largest eth_getLogs block range per request (the public Kinetiq RPC is capped at 1900
 *                             whatever this says; a refused range is halved automatically)
 *   RPC_WS_SUBSCRIBE=logs     what the WebSocket subscribes to: `logs` (only our contracts' events: cheapest),
 *                             `heads` (every block: ~10 per second on Elysium, billed per byte), `off`
 * Empty values count as unset (docker compose passes `${X:-}` as an empty string).
 */

export const PUBLIC_ELYSIUM_RPC = 'https://rpc.elysium.kinetiq.xyz'
export const PUBLIC_HYPEREVM_RPC = 'https://rpc.hyperliquid.xyz/evm'
/** known per-host eth_getLogs range caps (blocks per request) */
export const KNOWN_LOGS_CAPS: Record<string, bigint> = { 'rpc.elysium.kinetiq.xyz': 1900n }

export type Env = Record<string, string | undefined>
export type WsSubscribe = 'logs' | 'heads' | 'off'

export interface RpcSettings {
  /** primary first, then the fallbacks (deduplicated) */
  urls: string[]
  wsUrl?: string
  wsSubscribe: WsSubscribe
  timeoutMs: number
  cooldownMs: number
  maxCooldownMs: number
  retryCount: number
  retryDelayMs: number
  logsMaxRange: bigint
}

const get = (env: Env, k: string) => {
  const v = env[k]?.trim()
  return v ? v : undefined
}
const int = (v: string | undefined, d: number, min: number, max: number, name: string) => {
  if (v === undefined || v.trim() === '') return d
  const x = Number(v)
  if (!Number.isInteger(x) || x < min || x > max) throw new Error(`${name} must be an integer in [${min}, ${max}] (got ${v})`)
  return x
}

export function checkHttpUrl(url: string, name: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error(`${name} is not a URL`) // never echo the value: it may hold a key
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${name} must be an http(s) URL`)
  return url
}
export function checkWsUrl(url: string, name: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error(`${name} is not a URL`)
  }
  if (u.protocol !== 'wss:' && u.protocol !== 'ws:') throw new Error(`${name} must be a ws(s) URL`)
  return url
}

function list(v: string | undefined): string[] | undefined {
  if (v === undefined) return undefined
  if (v.toLowerCase() === 'none') return []
  return v.split(',').map((s) => s.trim()).filter(Boolean)
}

/**
 * @param service  per-service override prefix, e.g. 'RELAYER' reads RELAYER_RPC_URL before RPC_URL
 * @param chain    'elysium' (RPC_URL ...) or 'hyperevm' (RPC_HYPEREVM ...)
 * @param legacy   older variable names for the primary, read after the per-service one (e.g. RPC_ELYSIUM)
 */
export function rpcSettings(env: Env, o: { service?: string; chain?: 'elysium' | 'hyperevm'; legacy?: string[] } = {}): RpcSettings {
  const svc = o.service ? `${o.service.toUpperCase()}_` : ''
  const hyper = o.chain === 'hyperevm'
  const P = hyper ? 'RPC_HYPEREVM' : 'RPC_URL'
  const W = hyper ? 'RPC_HYPEREVM_WS_URL' : 'RPC_WS_URL'
  const F = hyper ? 'RPC_HYPEREVM_FALLBACK_URLS' : 'RPC_FALLBACK_URLS'
  const pick = (k: string, extra: string[] = []) => {
    for (const name of [svc ? `${svc}${k}` : undefined, ...extra, k]) if (name && get(env, name)) return { name, v: get(env, name)! }
    return undefined
  }
  const dflt = hyper ? PUBLIC_HYPEREVM_RPC : PUBLIC_ELYSIUM_RPC
  const p = pick(P, o.legacy ?? [])
  const primary = p ? checkHttpUrl(p.v, p.name) : dflt
  const f = pick(F)
  const fallbacks = (list(f?.v) ?? [dflt]).map((u, i) => checkHttpUrl(u, `${f?.name ?? F}[${i}]`))
  const urls = [...new Set([primary, ...fallbacks])]
  const w = pick(W)
  const wsSubscribe = (get(env, `${svc}RPC_WS_SUBSCRIBE`) ?? get(env, 'RPC_WS_SUBSCRIBE') ?? 'logs').toLowerCase()
  if (!['logs', 'heads', 'off'].includes(wsSubscribe)) throw new Error('RPC_WS_SUBSCRIBE must be logs, heads or off')
  return {
    urls,
    wsUrl: w ? checkWsUrl(w.v, w.name) : undefined,
    wsSubscribe: wsSubscribe as WsSubscribe,
    timeoutMs: int(get(env, 'RPC_TIMEOUT_MS'), 10_000, 500, 120_000, 'RPC_TIMEOUT_MS'),
    cooldownMs: int(get(env, 'RPC_COOLDOWN_MS'), 30_000, 0, 3_600_000, 'RPC_COOLDOWN_MS'),
    maxCooldownMs: int(get(env, 'RPC_MAX_COOLDOWN_MS'), 300_000, 0, 86_400_000, 'RPC_MAX_COOLDOWN_MS'),
    retryCount: int(get(env, 'RPC_RETRY_COUNT'), 3, 0, 10, 'RPC_RETRY_COUNT'),
    retryDelayMs: int(get(env, 'RPC_RETRY_DELAY_MS'), 400, 0, 5_000, 'RPC_RETRY_DELAY_MS'),
    logsMaxRange: BigInt(int(get(env, 'RPC_LOGS_MAX_RANGE'), 10_000, 1, 1_000_000, 'RPC_LOGS_MAX_RANGE')),
  }
}

/** eth_getLogs range cap of one endpoint: the known cap of its host, else the configured maximum */
export function logsCapOf(url: string, max: bigint): bigint {
  try {
    const cap = KNOWN_LOGS_CAPS[new URL(url).host]
    if (cap !== undefined) return cap < max ? cap : max
  } catch {}
  return max
}
