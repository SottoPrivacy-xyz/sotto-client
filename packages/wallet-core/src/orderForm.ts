/**
 * The order form (extension popup, site Orders page) -> an order spec of the client-side order engine (orders.ts).
 * Pure: amounts are typed in whole tokens and become base units with the token's decimals, prices are "pay token per
 * 1 token" (WHYPE per MEME) or a move relative to the current price ("+50%", "-20%"), durations are a number and a
 * unit. Shared by the extension (src/shared/orderForm.ts re-exports it) and the site wallet worker (siteConnect.ts).
 *
 * Every refusal is an OrderFormError with one plain sentence for the form; the engine's own validateSpec runs last.
 */
import { getAddress, isAddress, parseUnits, type Address } from 'viem'
import { ORDER_DEFAULTS, validateSpec, OrderError, type OrderSpec } from './orders'

export type OrderFormKind = 'limit-buy' | 'exit' | 'dca' | 'twap' | 'snipe' | 'withdraw-waves'
export type DurationUnit = 'm' | 'h' | 'd'
export interface DurationField { value: string; unit: DurationUnit }

/** what the popup sends (every value as typed) */
export interface OrderForm {
  kind: OrderFormKind
  token: string
  /** limit-buy / dca / snipe: WHYPE to spend (per buy for dca) */
  amount?: string
  /** twap / withdraw-waves: the whole amount (twap buy: WHYPE; twap sell and waves: the token) */
  total?: string
  /** limit-buy / dca / snipe: do not buy above (price or relative) */
  maxPrice?: string
  /** exit */
  takeProfit?: string
  stopLoss?: string
  /** exit: trailing stop in % below the highest price seen */
  trailingPct?: string
  /** exit: 'pct' (share of the position, default 100 %) or 'amount' (exact token amount) */
  sellBy?: 'pct' | 'amount'
  sellPct?: string
  sellAmount?: string
  /** dca */
  every?: DurationField
  count?: string
  /** twap / waves */
  side?: 'buy' | 'sell'
  parts?: string
  over?: DurationField
  limitPrice?: string
  /** optional: the order stops after this long (blank = never) */
  expiresIn?: DurationField
  /** waves: 'fresh' (default) or a list of addresses (one per line / comma separated) */
  to?: 'fresh' | 'list'
  recipients?: string
  gasDrop?: boolean
  /** max slippage per submission in % (blank = default 3 %) */
  slippagePct?: string
  label?: string
}

export interface FormContext {
  now: number
  /** decimals of `token` (exit amounts, twap sells, waves) */
  tokenDecimals: number
  /** decimals of the pay token (WHYPE: 18) */
  payDecimals: number
  /** the current price, for relative levels ("+50%") */
  refPrice?: number | null
}

export class OrderFormError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OrderFormError'
  }
}

const bad = (m: string): never => {
  throw new OrderFormError(m)
}
const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === ''
/** "1 234,5" / "1,5" -> "1234.5" / "1.5" (a comma is a decimal point only when there is no dot) */
const normal = (v: string) => {
  let s = v.trim().replace(/[\s_]/g, '')
  if (!s.includes('.') && (s.match(/,/g) ?? []).length === 1) s = s.replace(',', '.')
  else s = s.replace(/,/g, '')
  return s
}

/** a positive token amount in base units */
export function parseAmount(v: string | undefined, decimals: number, what: string): bigint {
  if (blank(v)) bad(`Enter ${what}.`)
  const s = normal(String(v))
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) bad(`${cap(what)} must be a number, like 0.5.`)
  const frac = s.split('.')[1] ?? ''
  if (frac.length > decimals) bad(`${cap(what)} has more than ${decimals} decimals.`)
  const x = parseUnits(s.endsWith('.') ? s.slice(0, -1) : s.startsWith('.') ? `0${s}` : s, decimals)
  if (x <= 0n) bad(`${cap(what)} must be more than 0.`)
  return x
}

/**
 * a price: a positive number ("0.0000021", "2.1e-6") or a move from the current price ("+50%", "-20%", "150%" =
 * 1.5 x the current price)
 */
export function parsePrice(v: string | undefined, what: string, ref?: number | null): number {
  if (blank(v)) bad(`Enter ${what}.`)
  const s = normal(String(v))
  const rel = /^([+-]?)(\d+\.?\d*|\.\d+)%$/.exec(s)
  let p: number
  if (rel) {
    if (!ref || !(ref > 0)) bad(`The current price is not known: enter ${what} as a price, not in %.`)
    const n = Number(rel[2])
    p = rel[1] === '+' ? ref! * (1 + n / 100) : rel[1] === '-' ? ref! * (1 - n / 100) : ref! * (n / 100)
  } else {
    if (!/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) bad(`${cap(what)} must be a number (WHYPE per token) or a change like +50%.`)
    p = Number(s)
  }
  if (!(p > 0) || !Number.isFinite(p)) bad(`${cap(what)} must be more than 0.`)
  return p
}

const UNIT_MS: Record<DurationUnit, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 }

export function parseDuration(f: DurationField | undefined, what: string): number {
  if (!f || blank(f.value)) bad(`Enter ${what}.`)
  const s = normal(String(f!.value))
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) bad(`${cap(what)} must be a number.`)
  const ms = Math.round(Number(s) * (UNIT_MS[f!.unit] ?? bad(`Pick minutes, hours or days for ${what}.`)))
  if (!(ms > 0)) bad(`${cap(what)} must be more than 0.`)
  return ms
}

export function parseCount(v: string | undefined, what: string, max: number = ORDER_DEFAULTS.maxParts): number {
  if (blank(v)) bad(`Enter ${what}.`)
  const s = String(v).trim()
  if (!/^\d+$/.test(s)) bad(`${cap(what)} must be a whole number.`)
  const n = Number(s)
  if (n < 1 || n > max) bad(`${cap(what)} must be 1 to ${max}.`)
  return n
}

function parsePct(v: string, what: string, min: number, max: number): number {
  const s = normal(v).replace(/%$/, '')
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) bad(`${cap(what)} must be a number in %.`)
  const n = Number(s)
  if (!(n >= min && n <= max)) bad(`${cap(what)} must be ${min} to ${max} %.`)
  return n
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const tokenOf = (v: string | undefined, what = 'the token'): Address => {
  const s = String(v ?? '').trim()
  if (!s) bad(`Choose ${what}.`)
  if (!isAddress(s, { strict: false })) bad(`${cap(what)} must be a 0x address.`)
  return getAddress(s)
}

/** the form as an engine spec (bigints in base units); throws OrderFormError with a sentence for the form */
export function parseOrderForm(f: OrderForm, c: FormContext): OrderSpec {
  if (!f || typeof f !== 'object') bad('Fill in the order.')
  const token = tokenOf(f.token)
  const common: { token: Address; slippageBps?: number; expiresAt?: number; label?: string } = { token }
  if (!blank(f.slippagePct)) common.slippageBps = Math.round(parsePct(String(f.slippagePct), 'max slippage', 0.01, 50) * 100)
  if (f.expiresIn && !blank(f.expiresIn.value)) common.expiresAt = c.now + parseDuration(f.expiresIn, 'the expiry')
  if (!blank(f.label)) common.label = String(f.label).trim().slice(0, 40)
  const pay = (what: string) => parseAmount(f.amount, c.payDecimals, what)
  const optPrice = (v: string | undefined, what: string) => (blank(v) ? undefined : parsePrice(v, what, c.refPrice))
  let spec: OrderSpec
  switch (f.kind) {
    case 'limit-buy':
      spec = { kind: 'limit-buy', ...common, amount: pay('the WHYPE to spend'), maxPrice: parsePrice(f.maxPrice, 'the buy price', c.refPrice) }
      break
    case 'exit': {
      const takeProfit = optPrice(f.takeProfit, 'the take-profit price')
      const stopLoss = optPrice(f.stopLoss, 'the stop-loss price')
      const trailingBps = blank(f.trailingPct) ? undefined : Math.round(parsePct(String(f.trailingPct), 'the trailing stop', 0.1, 90) * 100)
      if (takeProfit === undefined && stopLoss === undefined && trailingBps === undefined) bad('Set a take-profit, a stop-loss or a trailing stop.')
      if (takeProfit !== undefined && stopLoss !== undefined && !(stopLoss < takeProfit)) bad('The stop-loss must be below the take-profit.')
      if (c.refPrice && takeProfit !== undefined && takeProfit <= c.refPrice) bad('The take-profit is at or below the current price: it would sell at once.')
      if (c.refPrice && stopLoss !== undefined && stopLoss >= c.refPrice) bad('The stop-loss is at or above the current price: it would sell at once.')
      const sell = f.sellBy === 'amount'
        ? { amount: parseAmount(f.sellAmount, c.tokenDecimals, 'the amount to sell') }
        : { fractionBps: blank(f.sellPct) ? 10_000 : Math.round(parsePct(String(f.sellPct), 'the share to sell', 0.01, 100) * 100) }
      spec = { kind: 'exit', ...common, ...(takeProfit !== undefined ? { takeProfit } : {}), ...(stopLoss !== undefined ? { stopLoss } : {}), ...(trailingBps !== undefined ? { trailingBps } : {}), ...sell }
      break
    }
    case 'dca': {
      const intervalMs = parseDuration(f.every, 'how often to buy')
      if (intervalMs < ORDER_DEFAULTS.minIntervalMs) bad('Buy at most once a minute.')
      const maxPrice = optPrice(f.maxPrice, 'the max price')
      spec = { kind: 'dca', ...common, amount: pay('the WHYPE per buy'), intervalMs, count: parseCount(f.count, 'the number of buys'), ...(maxPrice !== undefined ? { maxPrice } : {}) }
      break
    }
    case 'twap': {
      const side = f.side === 'sell' ? 'sell' : f.side === 'buy' ? 'buy' : bad('Choose buy or sell.')
      const total = parseAmount(f.total, side === 'buy' ? c.payDecimals : c.tokenDecimals, side === 'buy' ? 'the WHYPE to spend' : 'the amount to sell')
      const parts = parseCount(f.parts, 'the number of parts')
      const durationMs = parts === 1 && (!f.over || blank(f.over.value)) ? 0 : parseDuration(f.over, 'the duration')
      if (parts > 1 && durationMs / (parts - 1) < ORDER_DEFAULTS.minIntervalMs) bad('Parts must be at least a minute apart: use fewer parts or a longer time.')
      const limitPrice = optPrice(f.limitPrice, 'the limit price')
      spec = { kind: 'twap', ...common, side, total, parts, durationMs, ...(limitPrice !== undefined ? { limitPrice } : {}) }
      break
    }
    case 'snipe': {
      const maxPrice = optPrice(f.maxPrice, 'the max price')
      spec = { kind: 'snipe', ...common, amount: pay('the WHYPE to spend'), ...(maxPrice !== undefined ? { maxPrice } : {}) }
      break
    }
    case 'withdraw-waves': {
      const total = parseAmount(f.total, c.tokenDecimals, 'the amount to withdraw')
      const parts = parseCount(f.parts, 'the number of waves')
      const durationMs = parts === 1 && (!f.over || blank(f.over.value)) ? 0 : parseDuration(f.over, 'the duration')
      if (parts > 1 && durationMs / (parts - 1) < ORDER_DEFAULTS.minIntervalMs) bad('Waves must be at least a minute apart: use fewer waves or a longer time.')
      if (total < BigInt(parts)) bad('The amount is too small for that many waves.')
      let to: 'fresh' | Address[] = 'fresh'
      if (f.to === 'list') {
        const list = String(f.recipients ?? '').split(/[\s,;]+/).filter(Boolean)
        if (!list.length) bad('Enter at least one 0x address, or use new one-time addresses.')
        to = list.map((a) => tokenOf(a, 'each recipient'))
      }
      const { slippageBps: _s, ...rest } = common // a withdrawal has no slippage
      spec = { kind: 'withdraw-waves', ...rest, total, parts, durationMs, to, gasDrop: f.gasDrop ?? to === 'fresh' }
      break
    }
    default:
      return bad('Choose a kind of order.')
  }
  try {
    validateSpec(spec, c.now)
  } catch (e) {
    if (e instanceof OrderError) bad(cap(e.message) + '.')
    throw e
  }
  return spec
}
