/**
 * The Onchain tab's market data: new launches, tokens close to graduating and graduated ones, a token's page (its
 * market numbers, safety checks, a 1-minute chart) and search. All of it comes from our indexer's public market
 * endpoints (`/v1/market/*`, `/v1/memes/:token`), which answer with CORS: no host permission is needed.
 *
 * What the indexer learns: that someone looked at the lists or at a token, like any visitor of the site. Balances,
 * positions and trades never go there (the popup reads those from the private wallet in this worker).
 *
 * The rows are cleaned here: only the fields the tab shows, numbers as finite numbers, text cut to a sane length, and
 * no third-party URLs (logos load through the indexer's image proxy, `/v1/memes/:token/image`).
 */
import { getAddress, isAddress } from 'viem'

export type Stage = 'new' | 'almost' | 'graduated'

export interface BoardRow {
  address: string
  symbol: string
  name: string
  stage: Stage
  launchpad: string
  /** unix ms */
  createdAt: number | null
  priceUsd: number | null
  marketCapUsd: number | null
  liquidityUsd: number | null
  volume24hUsd: number | null
  holders: number | null
  /** bonding-curve progress 0..100 */
  progressPct: number | null
  top10HoldPct: number | null
  devHoldPct: number | null
  buys24h: number | null
  sells24h: number | null
  /** our own check: private buys work (null: not checked yet) */
  privateBuy: boolean | null
}

export interface Board {
  enabled: boolean
  new: BoardRow[]
  almost: BoardRow[]
  graduated: BoardRow[]
  updatedAt: number | null
  stale: boolean
}

export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }

export interface TokenPage {
  row: BoardRow | null
  symbol: string
  name: string
  decimals: number
  /** true: a private buy and sell of it work; false: they do not (no route, a sell that fails…); null: still checking */
  tradable: boolean | null
  /** why it is not tradable / what to watch out for (our scan and simulation), plain sentences */
  warnings: string[]
  candles: Candle[]
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null)
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '')
const rec = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {})

/** one market row as the tab shows it; null for a row without a valid address */
export function cleanRow(v: unknown, fallback: Stage = 'new'): BoardRow | null {
  const r = rec(v)
  if (typeof r.address !== 'string' || !isAddress(r.address)) return null
  const stage: Stage = r.stage === 'almost' || r.stage === 'graduated' || r.stage === 'new' ? r.stage : fallback
  const pb = rec(r.sotto).privateBuy
  const progress = num(r.progressPct)
  return {
    address: getAddress(r.address),
    symbol: text(r.symbol, 20) || '?',
    name: text(r.name, 60),
    stage,
    launchpad: text(r.launchpad, 24),
    createdAt: num(r.createdAt),
    priceUsd: num(r.priceUsd),
    marketCapUsd: num(r.marketCapUsd),
    liquidityUsd: num(r.liquidityUsd),
    volume24hUsd: num(r.volume24hUsd),
    holders: num(r.holders),
    progressPct: progress === null ? null : Math.max(0, Math.min(100, progress)),
    top10HoldPct: num(r.top10HoldPct),
    devHoldPct: num(r.devHoldPct),
    buys24h: num(r.buys24h),
    sells24h: num(r.sells24h),
    privateBuy: typeof pb === 'boolean' ? pb : null,
  }
}

const rows = (v: unknown, stage: Stage, max = 60) =>
  (Array.isArray(v) ? v : []).slice(0, max).map((x) => cleanRow(x, stage)).filter((x): x is BoardRow => !!x)

export function cleanBoard(v: unknown): Board {
  const j = rec(v)
  return {
    enabled: j.enabled !== false,
    new: rows(j.new, 'new'),
    almost: rows(j.almost, 'almost'),
    graduated: rows(j.graduated, 'graduated'),
    updatedAt: num(j.updatedAt),
    stale: j.stale === true,
  }
}

export function cleanCandles(v: unknown, max = 120): Candle[] {
  const list = Array.isArray(rec(v).candles) ? rec(v).candles : []
  const out: Candle[] = []
  for (const c of list.slice(-max)) {
    const x = rec(c)
    const t = num(x.time), o = num(x.open), hi = num(x.high), lo = num(x.low), cl = num(x.close)
    if (t === null || o === null || hi === null || lo === null || cl === null) continue
    out.push({ time: t, open: o, high: Math.max(hi, o, cl), low: Math.min(lo, o, cl), close: cl, volume: num(x.volume) ?? 0 })
  }
  return out.sort((a, b) => a.time - b.time)
}

/**
 * Can it be traded privately? The launchpad's own flag when the indexer has its record; otherwise our simulation: a
 * buy that worked, a sell that worked and a scan that found no danger (the same rule as the site's terminal).
 * null while the indexer is still checking.
 */
export function tradability(detail: unknown): { tradable: boolean | null; warnings: string[]; decimals: number | null; symbol: string; name: string } {
  const d = rec(detail)
  const details = d.details ? rec(d.details) : null
  const scan = d.scan ? rec(d.scan) : null
  const sim = d.simulation ? rec(d.simulation) : null
  const warnings: string[] = []
  for (const f of [...(Array.isArray(sim?.findings) ? sim!.findings : []), ...(Array.isArray(scan?.findings) ? scan!.findings : [])]) {
    const m = text(rec(f).message, 160)
    if (m && (rec(f).level === 'danger' || rec(f).level === 'warn') && !warnings.includes(m)) warnings.push(m)
  }
  const decimals = num(scan?.decimals)
  const symbol = text(details?.symbol, 20) || text(scan?.symbol, 20)
  const name = text(details?.name, 60) || text(scan?.name, 60)
  if (d.pending === true && !details) return { tradable: null, warnings, decimals, symbol, name }
  if (details && typeof details.privateBuy === 'boolean') return { tradable: details.privateBuy, warnings, decimals, symbol, name }
  if (!scan && !sim) return { tradable: null, warnings, decimals, symbol, name }
  const ok = !!sim?.buyOk && sim?.canSell === true && !!scan && scan.verdict !== 'danger'
  if (!ok && !warnings.length) warnings.push(sim?.error ? `The test trade failed: ${text(sim.error, 120)}.` : 'Our check found no private route for it.')
  return { tradable: ok, warnings: warnings.slice(0, 4), decimals, symbol, name }
}

// ------------------------------------------------------------------ fetching (cached in the worker)

const TIMEOUT_MS = 8_000
const BOARD_TTL_MS = 4_000
const TOKEN_TTL_MS = 5_000

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } })
  if (!r.ok) throw new Error(`market data unavailable (${r.status})`)
  return r.json()
}

const cache = new Map<string, { at: number; value: Promise<unknown> }>()
function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const c = cache.get(key)
  if (c && Date.now() - c.at < ttl) return c.value as Promise<T>
  const value = load()
  cache.set(key, { at: Date.now(), value })
  value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key) })
  if (cache.size > 200) for (const k of [...cache.keys()].slice(0, 50)) cache.delete(k)
  return value
}

const base = (indexerUrl: string) => indexerUrl.replace(/\/+$/, '')

export function fetchBoard(indexerUrl: string): Promise<Board> {
  return cached(`board:${indexerUrl}`, BOARD_TTL_MS, async () => cleanBoard(await getJson(`${base(indexerUrl)}/v1/market/trenches`)))
}

export function searchTokens(indexerUrl: string, q: string): Promise<BoardRow[]> {
  const query = q.trim().slice(0, 64)
  if (!query) return Promise.resolve([])
  return cached(`search:${indexerUrl}:${query.toLowerCase()}`, 15_000, async () =>
    rows(rec(await getJson(`${base(indexerUrl)}/v1/market/search?q=${encodeURIComponent(query)}`)).items, 'new', 30))
}

export function fetchTokenPage(indexerUrl: string, token: string): Promise<TokenPage> {
  if (!isAddress(token)) return Promise.reject(new Error('not a token address'))
  const a = getAddress(token)
  const b = base(indexerUrl)
  return cached(`token:${indexerUrl}:${a}`, TOKEN_TTL_MS, async () => {
    const [market, detail, kline] = await Promise.all([
      getJson(`${b}/v1/market/token/${a}`).catch(() => null),
      getJson(`${b}/v1/memes/${a}`).catch(() => null),
      getJson(`${b}/v1/market/kline/${a}?resolution=1m&limit=90`).catch(() => null),
    ])
    const row = cleanRow(rec(market).token)
    const t = tradability(detail)
    return {
      row,
      symbol: row?.symbol && row.symbol !== '?' ? row.symbol : t.symbol || '?',
      name: row?.name || t.name,
      decimals: t.decimals ?? 18,
      tradable: detail === null && row?.privateBuy !== null && row?.privateBuy !== undefined ? row.privateBuy : t.tradable,
      warnings: t.warnings,
      candles: cleanCandles(kline),
    }
  })
}
