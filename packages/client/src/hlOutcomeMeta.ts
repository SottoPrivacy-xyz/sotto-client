/**
 * Hyperliquid HIP-4 OUTCOME markets: ids, prices and the market catalog (docs/PREDICT-HIP4.md). Pure and import-free, so
 * the site can bundle it as it is (apps/web imports `@sotto/client/src/hlOutcomeMeta`); trading lives in hlOutcomes.ts.
 *
 * Facts used here (Hyperliquid docs, checked against the live read-only API on 2026-12-13):
 *  - an outcome has two sides (sideSpecs, usually Yes / No); `encoding = 10 * outcome + side` (side 0 = first sideSpec);
 *    the book / market coin is `#<encoding>`, the token in balances is `+<encoding>`, the order asset id is
 *    100_000_000 + encoding (docs: for-developers/api/asset-ids#outcomes)
 *  - prices are in quote tokens per share, between 0 and 1: a share pays `settleFraction` (Yes) or `1 - settleFraction`
 *    (No) at settlement (docs: HIP-4). OBSERVED, not documented: at most 5 decimals (0.00001 … 0.99999), whole shares
 *  - `outcomeMeta` lists the live outcomes and questions (a question = several outcomes of which exactly one settles Yes);
 *    `outcomeTemplates` holds the validator-approved templates that name deployer markets ("template:binaryPrice" …)
 */

export const OUTCOME_ASSET_OFFSET = 100_000_000

/** observed price grid of outcome books (see the header): 5 decimals inside (0, 1) */
export const OUTCOME_PX = { min: 0.00001, max: 0.99999, decimals: 5 } as const

export type OutcomeSide = 0 | 1

export const outcomeEncoding = (outcome: number, side: OutcomeSide) => 10 * outcome + side
/** the book / market coin of a side: '#687360' */
export const outcomeCoin = (outcome: number, side: OutcomeSide) => `#${outcomeEncoding(outcome, side)}`
/** the token a side is held as (spotClearinghouseState): '+687360' */
export const outcomeToken = (outcome: number, side: OutcomeSide) => `+${outcomeEncoding(outcome, side)}`
/** the `a` of order / cancel actions */
export const outcomeAssetId = (outcome: number, side: OutcomeSide) => OUTCOME_ASSET_OFFSET + outcomeEncoding(outcome, side)

export const isOutcomeCoin = (coin: string) => /^#\d{1,12}$/.test(coin)
export const isOutcomeToken = (coin: string) => /^\+\d{1,12}$/.test(coin)

/** '#687360' or '+687360' -> outcome 68736, side 0; anything else -> null */
export function parseOutcomeCoin(coin: string): { outcome: number; side: OutcomeSide; encoding: number; coin: string; token: string; assetId: number } | null {
  if (!isOutcomeCoin(coin) && !isOutcomeToken(coin)) return null
  const encoding = Number(coin.slice(1))
  if (!Number.isSafeInteger(encoding)) return null
  const side = encoding % 10
  if (side !== 0 && side !== 1) return null // docs: "Only side 0 and side 1 are valid"
  const outcome = (encoding - side) / 10
  return { outcome, side, encoding, coin: `#${encoding}`, token: `+${encoding}`, assetId: OUTCOME_ASSET_OFFSET + encoding }
}

/** the other side of the same outcome: '#687360' <-> '#687361' */
export const otherSideCoin = (coin: string) => {
  const p = parseOutcomeCoin(coin)
  return p ? outcomeCoin(p.outcome, p.side === 0 ? 1 : 0) : null
}

// ------------------------------------------------------------------ prices and sizes

const fixed = (x: number) => String(Number(x.toFixed(OUTCOME_PX.decimals)))

/** an order price on the outcome grid as a wire string, clamped into (0, 1); `mode` rounds down / up / to nearest */
export function outcomeTickPrice(px: number, mode: 'nearest' | 'down' | 'up' = 'nearest'): string {
  if (!Number.isFinite(px)) throw new Error(`bad price ${px}`)
  const f = 10 ** OUTCOME_PX.decimals
  const units = mode === 'down' ? Math.floor(px * f + 1e-9) : mode === 'up' ? Math.ceil(px * f - 1e-9) : Math.round(px * f)
  return fixed(Math.min(OUTCOME_PX.max, Math.max(OUTCOME_PX.min, units / f)))
}

/** true when `px` is on the grid: a plain decimal strictly between 0 and 1 with at most 5 decimals */
export function isOutcomePrice(px: string | number): boolean {
  const s = typeof px === 'number' ? String(px) : px.trim()
  if (!/^0?\.\d{1,5}$/.test(s)) return false
  const n = Number(s)
  return n >= OUTCOME_PX.min && n <= OUTCOME_PX.max
}

/**
 * The limit price of a MARKET order (Hyperliquid has none: an IOC limit order): `slippage` (default 5 %) worse than the
 * reference price, kept inside the grid. A buy at 0.97 gets 0.99999, not 1.0185.
 */
export function outcomeMarketLimit(refPx: number, isBuy: boolean, slippage = 0.05): string {
  if (!(refPx > 0 && refPx < 1)) throw new Error(`bad reference price ${refPx}`)
  if (!(slippage > 0 && slippage < 1)) throw new Error(`bad slippage ${slippage}`)
  return outcomeTickPrice(refPx * (isBuy ? 1 + slippage : 1 - slippage), isBuy ? 'up' : 'down')
}

/** whole shares a USD amount buys at `px` (rounded down; 0 when it buys none) */
export const outcomeShares = (usd: number, px: number) => (usd > 0 && px > 0 && Number.isFinite(usd / px) ? Math.floor(usd / px + 1e-9) : 0)

// ------------------------------------------------------------------ specs, dates

/** 'class:priceBinary|underlying:BTC|…' -> { class: 'priceBinary', underlying: 'BTC', … } (a value may contain ':') */
export function parseSpec(desc: string | undefined | null): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(desc ?? '').split('|')) {
    const i = part.indexOf(':')
    if (i <= 0) continue
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

/** Hyperliquid's '20261213-0600' (UTC) -> ms; null when it is not one */
export function parseHlDateTime(s: string | undefined | null): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(String(s ?? '').trim())
  if (!m) return null
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
  return Number.isFinite(t) ? t : null
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number) => String(n).padStart(2, '0')

/** 'Dec 13, 2026 06:00 UTC' (deterministic: no locale, always UTC) */
export function fmtUtc(ms: number): string {
  const d = new Date(ms)
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
}

/** '47468' -> '47,468', '59.892' -> '59.892' (no rounding: the market's own number) */
export function fmtLevel(s: string): string {
  const t = String(s).trim()
  if (!/^\d+(\.\d+)?$/.test(t)) return t
  const [int, frac] = t.split('.')
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? `.${frac}` : '')
}

/** a Hyperliquid perp name as people say it: 'xyz:NVDA' -> 'NVDA' */
const perpName = (s: string) => (s.includes(':') ? s.slice(s.indexOf(':') + 1) : s)

// ------------------------------------------------------------------ templates

export interface OutcomeTemplateInfo {
  id: string
  /** name format, e.g. '{perp} above {threshold} at {time}?' */
  name: string
  role: 'standalone' | 'question' | 'questionOutcome'
  /** standalone outcomes: side name formats */
  sideNames?: [string, string]
  /** template metadata (end of its description): 'price', 'sports', 'economics', 'culture', 'technology' */
  category?: string
  keywords: Record<string, string>
  /** the rules text format (its description without the trailing metadata), '' when none */
  rules: string
}

/** `outcomeTemplates` -> by id (unknown shapes are skipped) */
export function parseOutcomeTemplates(raw: unknown): Map<string, OutcomeTemplateInfo> {
  const out = new Map<string, OutcomeTemplateInfo>()
  if (!Array.isArray(raw)) return out
  for (const t of raw as any[]) {
    if (!t || typeof t.id !== 'string' || typeof t.name !== 'string') continue
    const role = t.role === 'question' ? 'question' : t.role?.questionOutcome ? 'questionOutcome' : t.role?.standaloneOutcome ? 'standalone' : null
    if (!role) continue
    const sides = t.role?.standaloneOutcome?.sideNames
    const meta = /metadata=([^\n]*)$/.exec(String(t.description ?? ''))?.[1] ?? ''
    out.set(t.id, {
      id: t.id, name: t.name, role,
      ...(Array.isArray(sides) && sides.length === 2 ? { sideNames: [String(sides[0]), String(sides[1])] as [string, string] } : {}),
      ...(parseSpec(meta).category ? { category: parseSpec(meta).category } : {}),
      keywords: Object.fromEntries(((t.keywords ?? []) as unknown[]).filter((k): k is [string, string] => Array.isArray(k) && typeof k[0] === 'string').map((k) => [k[0], String(k[1])])),
      rules: String(t.description ?? '').replace(/\s*metadata=[^\n]*$/, '').trim(),
    })
  }
  return out
}

/** fill '{key}' placeholders from a spec, formatting by the keyword's type (dateTime, hlPerp, numbers) */
export function fillTemplate(fmt: string, spec: Record<string, string>, keywords: Record<string, string> = {}): string {
  // a template that writes '{dateTime} UTC' would read 'Dec 13, 2026 18:00 UTC UTC': our dates already say UTC
  return fmt.replace(/\{([A-Za-z0-9_]+)\}( UTC\b)?/g, (_m, k: string, utc: string | undefined) => {
    const v = spec[k]
    if (v === undefined) return `{${k}}${utc ?? ''}`
    const type = keywords[k]
    if (type === 'dateTime') {
      const t = parseHlDateTime(v)
      return t === null ? `${v}${utc ?? ''}` : fmtUtc(t)
    }
    return fillValue(v, type) + (utc ?? '')
  })
}

const fillValue = (v: string, type: string | undefined): string => {
  if (type === 'hlPerp') return perpName(v)
  if (type === 'uDecimal' || type === 'uInt') return fmtLevel(v)
  return v.trim()
}

// ------------------------------------------------------------------ catalog

export type OutcomeCategory = 'crypto' | 'markets' | 'economics' | 'sports' | 'culture' | 'tech' | 'other'

export const OUTCOME_CATEGORIES: { id: OutcomeCategory; label: string }[] = [
  { id: 'crypto', label: 'Crypto' },
  { id: 'markets', label: 'Stocks & commodities' },
  { id: 'economics', label: 'Economics' },
  { id: 'sports', label: 'Sports' },
  { id: 'culture', label: 'Culture' },
  { id: 'tech', label: 'Tech' },
  { id: 'other', label: 'Other' },
]

export interface OutcomeSideInfo {
  side: OutcomeSide
  /** 'Yes', 'No', 'Long', 'Over', a team… */
  name: string
  /** book coin '#…' */
  coin: string
  /** balance token '+…' */
  token: string
  assetId: number
}

export interface OutcomeInfo {
  outcome: number
  /** what the outcome asks, readable ('BTC at or above 47,468 on Dec 13, 2026 06:00 UTC?', 'Arsenal', 'No change') */
  title: string
  /**
   * the title with its question in front ('Arsenal v Chelsea: Arsenal', 'BTC price on Dec 13, 2026 06:00 UTC: Below
   * 47,468'): names like 'Other', 'Draw' or a team repeat across questions, so approvals and labels use this one
   */
  fullTitle: string
  /** 'binary': a share pays 1 or 0; 'scalar' (Long/Short, Over/Under from a range): between 0 and 1 by the settled value */
  payout: 'binary' | 'scalar'
  sides: [OutcomeSideInfo, OutcomeSideInfo]
  quoteToken: string
  /** deployer venue ('out', 'fox' …); null = Hyperliquid's own recurring markets */
  venue: string | null
  /** fee multiplier of a deployer market (docs: users pay base × (scale + max(scale, 1))); null for protocol markets */
  deployerFeeScale: number | null
  /** template id ('binaryPrice') or 'recurring' or null (a plainly named market) */
  template: string | null
  /** the question it belongs to, or null (standalone) */
  question: number | null
  /** the question's "Other" outcome */
  fallback: boolean
  category: OutcomeCategory
  /** when the event happens / the price is read (expiry, time, scheduled start…), ms; null when not stated */
  eventAt: number | null
  /** latest settlement the market itself names (resolutionDeadline…), ms; null when not stated */
  deadline: number | null
  /** the raw description (rules text for plainly named markets, key:value spec otherwise) */
  description: string
  /** how it settles, in words (the template's rules filled in, the market's own text, or ours for recurring markets) */
  rules: string
}

export interface OutcomeEvent {
  /** 'o:<outcome>' (one binary market) or 'q:<question>' (several outcomes, one of which settles Yes) */
  id: string
  kind: 'binary' | 'multi'
  title: string
  category: OutcomeCategory
  eventAt: number | null
  deadline: number | null
  /** named outcomes first, the fallback ("Other") last */
  outcomes: number[]
  venue: string | null
  recurring: boolean
  /** how the question settles, in words ('' for a binary market: its outcome's rules) */
  rules: string
}

export interface OutcomeCatalog {
  events: OutcomeEvent[]
  outcomes: Record<number, OutcomeInfo>
}

const FALLBACK_RULES = 'Settles Yes only if none of the named outcomes does.'
const num = (s: unknown) => (s === undefined || s === null || s === '' ? NaN : Number(s))
const EVENT_KEYS = ['expiry', 'time', 'dateTime', 'scheduledDecision', 'scheduledStart']
const DEADLINE_KEYS = ['resolutionDeadline', 'decisionDeadline', 'deadline', 'listingDeadline']
const firstTime = (spec: Record<string, string>, keys: string[]) => {
  for (const k of keys) {
    const t = parseHlDateTime(spec[k])
    if (t !== null) return t
  }
  return null
}

function categoryOf(spec: Record<string, string>, templateCategory: string | undefined, recurring: boolean): OutcomeCategory {
  if (recurring) return 'crypto'
  switch (templateCategory) {
    case 'price': return spec.perp?.includes(':') ? 'markets' : 'crypto'
    case 'economics': return 'economics'
    case 'sports': return 'sports'
    case 'culture': return 'culture'
    case 'technology': return 'tech'
  }
  return 'other'
}

function sides(outcome: number, names: [string, string]): [OutcomeSideInfo, OutcomeSideInfo] {
  return ([0, 1] as const).map((side) => ({
    side, name: names[side], coin: outcomeCoin(outcome, side), token: outcomeToken(outcome, side), assetId: outcomeAssetId(outcome, side),
  })) as [OutcomeSideInfo, OutcomeSideInfo]
}

/** the recurring priceBucket question's named outcome `index` (docs: buckets < P1, [P1, P2), ≥ P2) */
function bucketTitle(index: number, thresholds: string[]): string {
  const t = thresholds.map(fmtLevel)
  if (index <= 0) return `Below ${t[0]}`
  if (index >= t.length) return `${t[t.length - 1]} or above`
  return `${t[index - 1]} to below ${t[index]}`
}

/**
 * The catalog the page lists: every live outcome named readably, grouped into events (one binary market, or a question
 * with its outcomes), with category and dates. `meta` = `outcomeMeta`, `templates` = `outcomeTemplates` (without them,
 * deployer markets keep their raw spec as the title).
 */
export function buildOutcomeCatalog(meta: any, templatesRaw?: unknown): OutcomeCatalog {
  const templates = parseOutcomeTemplates(templatesRaw)
  const outcomes: Record<number, OutcomeInfo> = {}
  const rawOutcomes = new Map<number, any>()
  for (const o of (meta?.outcomes ?? []) as any[]) if (Number.isSafeInteger(o?.outcome) && o.outcome >= 0) rawOutcomes.set(o.outcome, o)
  const questionOf = new Map<number, any>()
  for (const q of (meta?.questions ?? []) as any[]) {
    for (const n of [q?.fallbackOutcome, ...(q?.namedOutcomes ?? [])]) if (Number.isSafeInteger(n)) questionOf.set(n, q)
  }

  const questionTitle = (q: any): { title: string; category: OutcomeCategory; eventAt: number | null; deadline: number | null; recurring: boolean; rules: string } => {
    const spec = parseSpec(q.description)
    if (q.name === 'Recurring') {
      const at = parseHlDateTime(spec.expiry)
      const rules = `Exactly one price range settles Yes: the one the ${spec.underlying ?? 'underlying'} mark price on Hyperliquid falls in${at === null ? '' : ` at ${fmtUtc(at)}`}. The others settle No.`
      return { title: `${spec.underlying ?? 'Price'} price${at === null ? '' : ` on ${fmtUtc(at)}`}`, category: 'crypto', eventAt: at, deadline: null, recurring: true, rules }
    }
    const tid = String(q.name).startsWith('template:') ? String(q.name).slice(9) : null
    const t = tid ? templates.get(tid) : undefined
    const title = t ? fillTemplate(t.name, spec, t.keywords) : tid ? `${tid}: ${q.description ?? ''}` : String(q.name)
    const rules = t?.rules ? fillTemplate(t.rules, spec, t.keywords) : tid ? '' : String(q.description ?? '')
    return { title, category: categoryOf(spec, t?.category, false), eventAt: firstTime(spec, EVENT_KEYS), deadline: firstTime(spec, DEADLINE_KEYS), recurring: false, rules }
  }

  for (const [n, o] of rawOutcomes) {
    const spec = parseSpec(o.description)
    const name = String(o.name ?? '')
    const q = questionOf.get(n)
    const qInfo = q ? questionTitle(q) : null
    const sideRaw = ((o.sideSpecs ?? []) as any[]).map((s) => String(s?.name ?? ''))
    let title = name
    let template: string | null = null
    let sideNames: [string, string] = [sideRaw[0] || 'Yes', sideRaw[1] || 'No']
    let category: OutcomeCategory = 'other'
    let eventAt = firstTime(spec, EVENT_KEYS)
    let deadline = firstTime(spec, DEADLINE_KEYS)
    let rules = String(o.description ?? '')
    const fallback = q ? q.fallbackOutcome === n : false
    if (name === 'Recurring' && spec.class === 'priceBinary') {
      template = 'recurring'
      title = `${spec.underlying} at or above ${fmtLevel(spec.targetPrice ?? '?')}${eventAt === null ? '' : ` on ${fmtUtc(eventAt)}`}?`
      rules = `Settles Yes if the ${spec.underlying} mark price on Hyperliquid${eventAt === null ? '' : ` at ${fmtUtc(eventAt)}`} is at or above ${fmtLevel(spec.targetPrice ?? '?')}, otherwise No.`
      category = 'crypto'
    } else if (name === 'Recurring Named Outcome' || name === 'Recurring Fallback') {
      template = 'recurring'
      const qs = q ? parseSpec(q.description) : {}
      const th = String(qs.priceThresholds ?? '').split(',').filter(Boolean)
      title = name === 'Recurring Fallback' ? 'Other' : bucketTitle(Number(spec.index), th)
      rules = name === 'Recurring Fallback' ? FALLBACK_RULES : ''
      category = 'crypto'
    } else if (name === 'template fallback' || (fallback && name.startsWith('template'))) {
      template = 'fallback'
      title = 'Other'
      rules = FALLBACK_RULES
    } else if (name.startsWith('template:')) {
      template = name.slice(9)
      const t = templates.get(template)
      if (t) {
        title = fillTemplate(t.name, spec, t.keywords)
        rules = t.rules ? fillTemplate(t.rules, spec, t.keywords) : ''
        if (t.sideNames) sideNames = [fillTemplate(t.sideNames[0], spec, t.keywords), fillTemplate(t.sideNames[1], spec, t.keywords)]
        category = categoryOf(spec, t.category, false)
      } else {
        title = `${template}: ${o.description ?? ''}`
        rules = ''
      }
    }
    // side names a template did not resolve ('template:Yes' without the template); '{shortNameA}' is filled from the
    // outcome's own spec (sports sides name the teams there), so a missing template list never leaves a placeholder
    sideNames = sideNames.map((s) => (s.startsWith('template:') ? s.slice(9) : s)).map((s) => (s.includes('{') ? fillTemplate(s, spec) : s)) as [string, string]
    if (qInfo) {
      category = qInfo.category
      eventAt = eventAt ?? qInfo.eventAt
      deadline = deadline ?? qInfo.deadline
    }
    const fee = num(o.deployerFeeScale)
    outcomes[n] = {
      outcome: n, title, fullTitle: qInfo && !title.startsWith(qInfo.title) ? `${qInfo.title}: ${title}` : title,
      payout: template !== null && /scalar/i.test(template) ? 'scalar' : 'binary',
      sides: sides(n, sideNames), quoteToken: String(o.quoteToken ?? ''), venue: typeof o.venue === 'string' ? o.venue : null,
      deployerFeeScale: Number.isFinite(fee) ? fee : null, template, question: q ? Number(q.question) : null, fallback, category, eventAt, deadline,
      description: String(o.description ?? ''),
      rules,
    }
  }

  const events: OutcomeEvent[] = []
  for (const q of (meta?.questions ?? []) as any[]) {
    const ids = [...((q?.namedOutcomes ?? []) as number[]), q?.fallbackOutcome].filter((n): n is number => Number.isSafeInteger(n) && n in outcomes)
    if (!ids.length) continue
    const info = questionTitle(q)
    events.push({ id: `q:${q.question}`, kind: 'multi', title: info.title, category: info.category, eventAt: info.eventAt, deadline: info.deadline, outcomes: ids, venue: outcomes[ids[0]].venue, recurring: info.recurring, rules: info.rules })
  }
  for (const o of Object.values(outcomes)) {
    if (o.question !== null) continue
    events.push({ id: `o:${o.outcome}`, kind: 'binary', title: o.title, category: o.category, eventAt: o.eventAt, deadline: o.deadline, outcomes: [o.outcome], venue: o.venue, recurring: o.template === 'recurring', rules: '' })
  }
  return { events, outcomes }
}

/** the outcome a coin / token belongs to, and which side, from a catalog */
export function outcomeOf(cat: Pick<OutcomeCatalog, 'outcomes'>, coin: string): { info: OutcomeInfo; side: OutcomeSideInfo } | null {
  const p = parseOutcomeCoin(coin)
  const info = p ? cat.outcomes[p.outcome] : undefined
  return p && info ? { info, side: info.sides[p.side] } : null
}

/** 'BTC at or above 47,468 …? · Yes', 'Arsenal v Chelsea: Arsenal · No' — for approvals, fills and positions */
export function outcomeLabel(cat: Pick<OutcomeCatalog, 'outcomes'>, coin: string): string | null {
  const x = outcomeOf(cat, coin)
  return x ? `${x.info.fullTitle} · ${x.side.name}` : null
}

/** `settledOutcome` -> what it paid per share of each side (null while live or unknown) */
export function parseSettledOutcome(raw: any): { outcome: number; name: string; description: string; settleFraction: number; details: string; question: string | null } | null {
  const f = num(raw?.settleFraction)
  if (!raw?.spec || !Number.isFinite(f) || f < 0 || f > 1) return null
  return {
    outcome: Number(raw.spec.outcome), name: String(raw.spec.name ?? ''), description: String(raw.spec.description ?? ''), settleFraction: f,
    details: String(raw.details ?? ''), question: typeof raw.question?.name === 'string' ? raw.question.name : null,
  }
}
