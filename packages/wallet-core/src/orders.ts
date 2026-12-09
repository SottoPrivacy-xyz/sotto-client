/**
 * CLIENT-SIDE ORDER ENGINE: limit buys, take-profit / stop-loss / trailing stops (one OCO "exit" order), DCA, TWAP,
 * snipes and withdrawals in waves.
 *
 * Privacy model (the point of doing this on the device):
 *  - trigger levels, schedules and multi-part plans live ONLY here, in the wallet's encrypted store (pass an client
 *    `EncryptedStore`: every value is XChaCha20-Poly1305 encrypted with a key derived from the viewing key);
 *  - our servers never receive a trigger level, a schedule or a plan: when a trigger fires, the device submits ONE
 *    ordinary private swap / withdrawal, exactly like a click, after a random delay (`jitter`). Parts of a TWAP / DCA /
 *    wave are separate, independent submissions at randomised times with randomised sizes;
 *  - price checks quote a fixed reference size (`refAmount`), never the order's size, so the quote service learns at
 *    most "someone watches token X", not the level or the amount.
 *
 * Orders only run while the wallet runs (extension: while the browser is open; site: while the tab is open; client bots:
 * as long as the process runs). Nothing executes them while the device is off: that is the price of no server-held
 * orders.
 *
 * Environment-free: storage, clock, timers, randomness, prices and execution come in as dependencies (fake clock and
 * fake price feed in the tests).
 */
import type { Address } from 'viem'
import { defaultDenominations } from '@sotto/client'

// ------------------------------------------------------------------ types

export type OrderKind = 'limit-buy' | 'exit' | 'dca' | 'twap' | 'snipe' | 'withdraw-waves'
export type OrderStatus = 'active' | 'paused' | 'done' | 'cancelled' | 'failed' | 'expired'

/** a price in `payToken` per 1 whole `token` (decimals applied), e.g. 0.0000021 WHYPE per MEME */
export type Price = number

interface Common {
  /** what the order trades (the meme / token); for withdraw-waves the token withdrawn */
  token: Address
  /** the asset paid / received (WHYPE by default); unused by withdraw-waves */
  payToken?: Address
  /** slippage of each submission in bps (default 300) */
  slippageBps?: number
  /** unix ms after which the order stops (status `expired`) */
  expiresAt?: number
  /** user's label (shown in the list; never leaves the device) */
  label?: string
}

/** buy `amount` of payToken worth of `token` once the price is at or below `maxPrice` */
export interface LimitBuySpec extends Common {
  kind: 'limit-buy'
  amount: bigint
  maxPrice: Price
}

/**
 * sell (all or `fractionBps` / `amount` of the position) when ANY of: price >= takeProfit, price <= stopLoss, or the
 * price fell `trailingBps` below the highest price seen since the order was placed (one-cancels-other)
 */
export interface ExitSpec extends Common {
  kind: 'exit'
  takeProfit?: Price
  stopLoss?: Price
  trailingBps?: number
  /** share of the position sold (default 10,000 = all) */
  fractionBps?: number
  /** or an exact token amount (base units) */
  amount?: bigint
}

/** buy `amount` every `intervalMs`, `count` times; a slot is skipped when the price is above `maxPrice` */
export interface DcaSpec extends Common {
  kind: 'dca'
  amount: bigint
  intervalMs: number
  count: number
  maxPrice?: Price
}

/** buy (spend `total` payToken) or sell (`total` token) in `parts` over `durationMs`, randomised sizes and times */
export interface TwapSpec extends Common {
  kind: 'twap'
  side: 'buy' | 'sell'
  total: bigint
  parts: number
  durationMs: number
  /** buys: skip-and-retry a slot while the price is above it; sells: while below it */
  limitPrice?: Price
}

/** buy `amount` of payToken worth of `token` as soon as it has a route (first liquidity) and the price is acceptable */
export interface SnipeSpec extends Common {
  kind: 'snipe'
  amount: bigint
  /** do not buy above this price (optional) */
  maxPrice?: Price
  /**
   * do not buy while a round trip (buy, then sell back) loses more than this (default 2,000 bps = 20 %): launch
   * windows with anti-snipe surcharges or sniper fees, and heavy launch taxes, show up as a large round-trip loss
   */
  maxLossBps?: number
}

/** withdraw `total` in `parts` over `durationMs`, each part to a fresh one-time address (or the listed ones) */
export interface WithdrawWavesSpec extends Common {
  kind: 'withdraw-waves'
  total: bigint
  parts: number
  durationMs: number
  /** 'fresh' (default): a new one-time address per part; or explicit addresses (cycled) */
  to?: 'fresh' | Address[]
  /** ask the relayer to send gas to each fresh recipient (default true for 'fresh') */
  gasDrop?: boolean
}

export type OrderSpec = LimitBuySpec | ExitSpec | DcaSpec | TwapSpec | SnipeSpec | WithdrawWavesSpec

export interface Fill {
  at: number
  hash: string
  /** amount spent (buys: payToken; sells / withdrawals: token), base units as a decimal string */
  amount: string
  /** why it fired: 'limit', 'take-profit', 'stop-loss', 'trailing', 'slot', 'first-liquidity', 'wave' */
  reason: string
  price?: Price
  /** share sells: the share of the position sold (then `amount` is "0": the client library sells the share it holds) */
  fractionBps?: number
  /** withdrawals: the recipient, and the index of a fresh one-time address (recover its key from the seed with it) */
  to?: Address
  freshIndex?: number
  /** the part was sent but the wallet could not learn its outcome: check it before resuming the order */
  unknown?: boolean
}

/** one stored order (JSON-safe: bigints are decimal strings inside `spec`) */
export interface Order {
  id: string
  spec: OrderSpec
  status: OrderStatus
  createdAt: number
  updatedAt: number
  /** schedule (dca / twap / waves): unix ms of each remaining slot and its amount */
  slots?: { at: number; amount: bigint }[]
  /** trailing stop: highest price seen */
  peak?: Price
  /** last price checked (display) */
  lastPrice?: Price
  lastCheckedAt?: number
  /** a trigger fired; the submission waits until this time (random jitter) */
  fireAt?: number
  fireReason?: string
  fillsDone: number
  fills: Fill[]
  failures: number
  lastError?: string
  /** a remark for the user (e.g. a non-standard wave part) */
  note?: string
  /** do not retry before this time (after a failure) */
  retryAt?: number
  /**
   * a part is being submitted right now (persisted BEFORE the submission: a crash leaves it for reconciliation).
   * `recorded`: the executor tells before every hand-over, so without `handed` nothing of this try has left the wallet.
   * On an order that cancel() / pause() returned it means: a part was already on its way and may still go through
   */
  inFlight?: { at: number; reason: string; amount: string; expect?: string; hash?: string; recorded?: true; handed?: true }
  /**
   * transactions of the part being worked on that a relayer got and that may still land (public fingerprints). A relayer
   * that refused one may have kept it: the next try of the part excludes them all, or finds that one of them landed
   */
  relayed?: RelayedPart[]
  /** consecutive price checks that met the condition (an order arms only after `confirmSamples` of them) */
  samples?: number
  /**
   * the level failed at the order's OWN size this many times in a row: the next order-size quote waits until
   * `sizeRetryAt` (exponential backoff, persisted), so the quote service does not see one full-size quote per check
   */
  sizeMisses?: number
  sizeRetryAt?: number
  /** last measured price impact of the order's size: full-size price / reference price (local estimate, no request) */
  impact?: number
}

export type QuoteSide = 'buy' | 'sell'

/** a full-size quote: what `amountIn` gives now, and its price (payToken per 1 token, decimals applied) */
export interface FeedQuote {
  amountIn: bigint
  amountOut: bigint
  price: Price
}

/**
 * Prices for the engine: `payToken` per 1 `token`; null = no route (yet). `side` 'buy' prices what buying costs,
 * 'sell' what selling gives (taxes and spread included: exit orders watch the sell side). `quote` prices the order's
 * own size right before a fill, so a level is checked at the size that really trades.
 */
export interface PriceFeed {
  price(token: Address, payToken: Address, side?: QuoteSide): Promise<Price | null>
  quote?(token: Address, payToken: Address, side: QuoteSide, amountIn: bigint): Promise<FeedQuote | null>
}

/** a lower bound of a swap's output: at least amountIn * out / per (the order's level, enforced by the proof) */
export interface OutFloor {
  out: bigint
  per: bigint
}

/** one timeline mark of a submission (`submitted`, `relayer-sent` with the hash, `included`...) */
export type ExecMark = { mark: string; hash?: string }

/** the public fingerprints of one transaction handed to a relayer (client SpendFingerprints) */
export interface RelayedPart {
  nullifiers: `0x${string}`[]
  commitments: `0x${string}`[]
  /** a ticket: which of its orders it was */
  order?: `0x${string}`
  /** a withdrawal to a one-time address: where it goes (a retry of the same part keeps it) */
  to?: Address
  freshIndex?: number
}

/** how a part is kept from landing twice (client RelayOptions): earlier tries to exclude, and a record before each submission */
export interface ExactlyOnce {
  conflictWith?: readonly RelayedPart[]
  /** awaited right before each hand-over; when it throws (the order was cancelled), nothing is handed over */
  beforeRelay?: (a: RelayedPart) => Promise<void>
  /** the same for what the wallet sends to prepare the part (merging its own notes) */
  mayRelay?: () => Promise<void>
}

export interface ExecOptions extends ExactlyOnce {
  slippageBps: number
  /** the order's level as a floor of the output (limit / TP / capped DCA / TWAP / snipe) */
  floor?: OutFloor
  /** every mark of the submission: once `submitted` is seen, a failure may still have landed */
  onMark?: (m: ExecMark) => void
}

/** what the engine asks the wallet to do (one ordinary private action each) */
export interface OrderExecutor {
  /**
   * every call awaits `beforeRelay` before each hand-over. Only then can cancel() stop a part that is being prepared, and
   * only then is a part that an interrupted wallet left without a hand-over known to be unsent
   */
  readonly recordsHandover?: boolean
  buy(token: Address, payToken: Address, amount: bigint, o: ExecOptions): Promise<{ hash: string }>
  /** sell `amount` (exact, base units) or `fractionBps` of the current position */
  sell(token: Address, payToken: Address, how: { amount?: bigint; fractionBps?: number }, o: ExecOptions): Promise<{ hash: string }>
  withdraw(token: Address, amount: bigint, to: Address | 'fresh', o: { gasDrop: boolean; onMark?: (m: ExecMark) => void } & ExactlyOnce): Promise<{ hash: string; to?: Address; freshIndex?: number }>
  /** private balance of `token` (sells of a share / exit sanity) */
  balance?(token: Address): Promise<bigint>
}

/** encrypted device storage (client KVStore; pass an EncryptedStore) */
export interface OrderStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  /** resolves once everything set so far survives a crash (absent: `set` itself is durable) */
  flush?(): void | Promise<void>
}

export type OrderEvent =
  | { type: 'created' | 'cancelled' | 'paused' | 'resumed' | 'done' | 'expired'; order: Order }
  | { type: 'triggered'; order: Order; reason: string; price?: Price; fireAt: number }
  | { type: 'submitted'; order: Order; hash: string; reason: string }
  | { type: 'failed'; order: Order; error: string; final: boolean }
  /** a part was sent and its outcome is unknown: the order is PAUSED (never retried by itself); check, then resume */
  | { type: 'outcome-unknown'; order: Order; hash?: string; error: string }
  | { type: 'price'; order: Order; price: Price | null }

export interface OrderEngineOptions {
  store: OrderStore
  feed: PriceFeed
  executor: OrderExecutor
  /** default pay token (WHYPE) */
  defaultPayToken: Address
  now?: () => number
  /** uniform [0,1) (crypto randomness by default) */
  random?: () => number
  /**
   * random delay between a price trigger and its submission (default 300 ms - 2.5 s): a submission never follows a
   * price move by a fixed lag. Scheduled parts move by up to `scheduleJitter` of their interval (default 20 %, max 10 min).
   */
  jitterMs?: { min: number; max: number }
  scheduleJitter?: number
  /** size randomisation of TWAP / wave parts, as a share (default 0.15 = ±15 %, the total is kept exact) */
  sizeJitter?: number
  /** failed submissions are retried with a growing pause, at most this many times in a row (default 3) */
  maxFailures?: number
  onEvent?: (e: OrderEvent) => void
  /** storage key (default 'orders.v1') */
  key?: string
  /** check the price of an order at most this often (default 0 = every pass); saves quotes with many orders */
  priceIntervalMs?: number
  /**
   * standard amounts per token (client privacy denominations, e.g. 10 / 50 / 100 / 500 / 1,000 / 5,000 USDC). When a
   * token has them, withdraw-waves parts ARE standard amounts (the crowd an exit hides in is everyone withdrawing that
   * amount); only a remainder that no standard amount fits goes out as one last, non-standard part. Without them the
   * parts are random (±sizeJitter) sizes.
   */
  denominations?: (token: Address) => readonly bigint[] | undefined
  /** consecutive price checks that must meet a condition before an order arms (default 2): one spike never fires it */
  confirmSamples?: number
  /** the trailing-stop peak moves up by at most this much per price check (default 2,000 bps = 20 %) */
  maxPeakJumpBps?: number
  /**
   * at load: an order whose part was in flight when the wallet stopped (crash, closed browser, killed worker) is
   * looked up here (the wallet's own history: a matching swap / withdrawal after `inFlight.at`). Found: recorded as a
   * fill. Not found / no hook: the order is paused with outcome unknown, never re-submitted by itself.
   */
  reconcile?: (x: Order) => Promise<{ hash: string } | null>
  /**
   * cross-context exclusion (several tabs / workers on ONE store): every pass runs inside it, submissions included, so
   * two contexts never fire the same part, and a part that a pass finds in flight was interrupted.
   * The site wallet passes a Web Locks (`navigator.locks`) exclusive lock per wallet, the SDK one per store and account.
   */
  exclusive?: <T>(fn: () => Promise<T>) => Promise<T>
  /**
   * goes with `exclusive`: ANOTHER lock, held only to read, change and write the orders. With it a cancel takes effect
   * during a pass, from any context; without it every change waits until the pass is over
   */
  changes?: <T>(fn: () => Promise<T>) => Promise<T>
}

export const ORDER_DEFAULTS = {
  slippageBps: 300,
  jitterMs: { min: 300, max: 2_500 },
  scheduleJitter: 0.2,
  maxScheduleJitterMs: 10 * 60_000,
  sizeJitter: 0.15,
  maxFailures: 3,
  retryBaseMs: 15_000,
  maxParts: 50,
  minIntervalMs: 60_000,
  confirmSamples: 2,
  sizeBackoffMs: 60_000,
  sizeBackoffOverride: 0.1,
  sizeBackoffMaxMs: 3_600_000,
  snipeMaxLossBps: 2_000,
  maxPeakJumpBps: 2_000,
  /** a price without an answer after this time is given up */
  priceMs: 15_000,
  /** a pass waits this long for a price; the order is looked at again in the next pass */
  passWaitMs: 3_000,
  /** price checks at the same time */
  priceLanes: 4,
  /** a part that is not handed over after this time is given up (and tried again) */
  partMs: 5 * 60_000,
} as const

/** the decision on a failed submission: did it certainly spend nothing? (then a retry is safe) */
export function outcomeUnknown(e: unknown, seen: { submitted: boolean; hash?: string }): boolean {
  // the wallet says it itself: something it handed over may still land. When the relayer refused all of it, the next try
  // may go out, because it excludes what was handed over (ExactlyOnce)
  if ((e as { code?: unknown })?.code === 'OUTCOME_UNKNOWN') return (e as { refused?: unknown }).refused !== true
  if ((e as { hash?: unknown })?.hash && (e as { retryable?: unknown })?.retryable === false) return true
  if (!seen.submitted && !seen.hash) return false
  const msg = String((e as Error)?.message ?? e)
  if (/\breverted\b/i.test(msg)) return false // reverted on chain as a whole: nothing spent
  // a refusal = a 4xx answer of the relayer, or an explicit error in its stream before 'sent' ("relayer: ...").
  // A 5xx (a gateway 502 / 504 in front of the relayer) says nothing about whether it sent: unknown (review round 3 R2)
  const refused = ['NOTES_COOLDOWN', 'EARLIER_NOTES_BUSY', 'ORDER_STILL_VALID'].includes(String((e as { code?: unknown })?.code)) || /^relayer 4\d\d:/.test(msg) || /^relayer: /.test(msg) || /RELAYER_[A-Z_]+/.test(msg)
  return !(refused && !seen.hash)
}

export class OrderError extends Error {
  constructor(readonly code: 'INVALID_ORDER' | 'UNKNOWN_ORDER' | 'ORDER_CLOSED', message: string) {
    super(message)
    this.name = 'OrderError'
  }
}

/** the order or the engine was stopped before this part was handed over */
class CalledOff extends Error {}

// ------------------------------------------------------------------ serialisation

const BIG_FIELDS = ['amount', 'total'] as const

function specToJson(s: OrderSpec): Record<string, unknown> {
  const o: Record<string, unknown> = { ...s }
  for (const f of BIG_FIELDS) if (typeof o[f] === 'bigint') o[f] = (o[f] as bigint).toString()
  return o
}

function specFromJson(o: Record<string, unknown>): OrderSpec {
  const s: Record<string, unknown> = { ...o }
  for (const f of BIG_FIELDS) if (typeof s[f] === 'string') s[f] = BigInt(s[f] as string)
  return s as unknown as OrderSpec
}

function orderToJson(o: Order) {
  return { ...o, spec: specToJson(o.spec), slots: o.slots?.map((x) => ({ at: x.at, amount: x.amount.toString() })) }
}

function orderFromJson(o: any): Order {
  return { ...o, spec: specFromJson(o.spec), slots: o.slots?.map((x: any) => ({ at: x.at, amount: BigInt(x.amount) })) }
}

const cryptoRandom = () => {
  const b = new Uint32Array(1)
  globalThis.crypto.getRandomValues(b)
  return b[0] / 2 ** 32
}

const newId = (r: () => number) => 'ord-' + Array.from({ length: 10 }, () => Math.floor(r() * 36).toString(36)).join('')

// ------------------------------------------------------------------ planning helpers (pure, exported for tests)

/**
 * Split `total` into `parts` positive amounts, each within ±`jitter` of the even share, summing exactly to `total`.
 */
export function randomSplit(total: bigint, parts: number, jitter: number, random: () => number): bigint[] {
  if (parts < 1) throw new OrderError('INVALID_ORDER', 'parts must be at least 1')
  if (total < BigInt(parts)) throw new OrderError('INVALID_ORDER', 'amount too small for that many parts')
  const even = total / BigInt(parts)
  const SCALE = 1_000_000n
  const out: bigint[] = []
  let sum = 0n
  for (let i = 0; i < parts - 1; i++) {
    const f = BigInt(Math.round((1 + (random() * 2 - 1) * jitter) * Number(SCALE)))
    let a = (even * f) / SCALE
    if (a < 1n) a = 1n
    out.push(a)
    sum += a
  }
  let last = total - sum
  // keep the last part positive and within the band: shift any excess back over the earlier parts
  const lo = (even * BigInt(Math.round((1 - jitter) * 1e6))) / SCALE
  if (last < (lo > 0n ? lo : 1n)) {
    const need = (lo > 0n ? lo : 1n) - last
    for (let i = 0, rest = need; i < out.length && rest > 0n; i++) {
      const can = out[i] - (lo > 0n ? lo : 1n)
      const take = can > rest ? rest : can > 0n ? can : 0n
      out[i] -= take
      rest -= take
      last += take
    }
  }
  out.push(last)
  return out
}

/** slot times: `parts` slots spread over [start, start + duration], each moved by up to ±jitter of the gap */
export function scheduleSlots(start: number, durationMs: number, parts: number, jitter: number, random: () => number, maxJitterMs: number = ORDER_DEFAULTS.maxScheduleJitterMs): number[] {
  if (parts === 1) return [start]
  const gap = durationMs / (parts - 1)
  const j = Math.min(gap * jitter, maxJitterMs)
  return Array.from({ length: parts }, (_, i) => {
    const base = start + gap * i
    const t = i === 0 ? base + random() * j : base + (random() * 2 - 1) * j
    return Math.round(Math.max(start, t))
  }).sort((a, b) => a - b)
}

/**
 * Split `total` into standard amounts (largest first, greedy), then break the largest parts into smaller standard
 * amounts until there are about `want` parts. `remainder` is what no standard amount fits.
 */
export function standardSplit(total: bigint, want: number, denoms: readonly bigint[], maxParts: number = ORDER_DEFAULTS.maxParts): { parts: bigint[]; remainder: bigint } {
  const set = [...new Set(denoms)].filter((d) => d > 0n).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
  const greedy = (x: bigint, from: readonly bigint[]) => {
    const out: bigint[] = []
    let left = x
    for (const d of from) while (left >= d && out.length < maxParts) {
      out.push(d)
      left -= d
    }
    return { out, left }
  }
  const g = greedy(total, set)
  let parts = g.out
  for (;;) {
    if (parts.length >= want) break
    parts.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
    let changed = false
    for (let i = 0; i < parts.length && !changed; i++) {
      const smaller = set.filter((d) => d < parts[i])
      const sub = greedy(parts[i], smaller)
      if (sub.left === 0n && sub.out.length > 1 && parts.length - 1 + sub.out.length <= Math.max(want, parts.length + 1) && parts.length - 1 + sub.out.length <= maxParts) {
        parts = [...parts.slice(0, i), ...sub.out, ...parts.slice(i + 1)]
        changed = true
      }
    }
    if (!changed) break
  }
  return { parts, remainder: g.left }
}

/** the client library's standard amounts for a deployment's WHYPE and USDC (the same sets the wallet's privacy rules use) */
export function denominationsFor(dep: { WHYPE?: unknown; USDC?: unknown } | undefined): (token: Address) => readonly bigint[] | undefined {
  const set = defaultDenominations({ ...(dep?.WHYPE ? { WHYPE: String(dep.WHYPE) } : {}), ...(dep?.USDC ? { USDC: String(dep.USDC) } : {}) })
  return (token) => set[token.toLowerCase()]
}

export function validateSpec(s: OrderSpec, now: number): void {
  const bad = (m: string) => {
    throw new OrderError('INVALID_ORDER', m)
  }
  if (!s || typeof s !== 'object') bad('missing order')
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(s.token))) bad('token must be an address')
  if (s.payToken !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(String(s.payToken))) bad('payToken must be an address')
  if (s.slippageBps !== undefined && !(s.slippageBps >= 1 && s.slippageBps <= 5_000)) bad('slippageBps must be 1 - 5000')
  if (s.expiresAt !== undefined && !(s.expiresAt > now)) bad('expiresAt is in the past')
  const pos = (x: unknown, what: string) => {
    if (typeof x !== 'bigint' || x <= 0n) bad(`${what} must be a positive amount (base units, bigint)`)
  }
  const price = (x: unknown, what: string) => {
    if (typeof x !== 'number' || !(x > 0) || !Number.isFinite(x)) bad(`${what} must be a positive price`)
  }
  const parts = (n: unknown) => {
    if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > ORDER_DEFAULTS.maxParts) bad(`parts must be 1 - ${ORDER_DEFAULTS.maxParts}`)
  }
  switch (s.kind) {
    case 'limit-buy':
      pos(s.amount, 'amount')
      price(s.maxPrice, 'maxPrice')
      break
    case 'exit':
      if (s.takeProfit === undefined && s.stopLoss === undefined && s.trailingBps === undefined) bad('set takeProfit, stopLoss or trailingBps')
      if (s.takeProfit !== undefined) price(s.takeProfit, 'takeProfit')
      if (s.stopLoss !== undefined) price(s.stopLoss, 'stopLoss')
      if (s.takeProfit !== undefined && s.stopLoss !== undefined && !(s.stopLoss < s.takeProfit)) bad('stopLoss must be below takeProfit')
      if (s.trailingBps !== undefined && !(Number.isInteger(s.trailingBps) && s.trailingBps >= 10 && s.trailingBps <= 9_000)) bad('trailingBps must be 10 - 9000')
      if (s.fractionBps !== undefined && !(Number.isInteger(s.fractionBps) && s.fractionBps >= 1 && s.fractionBps <= 10_000)) bad('fractionBps must be 1 - 10000')
      if (s.amount !== undefined) pos(s.amount, 'amount')
      if (s.amount !== undefined && s.fractionBps !== undefined) bad('set amount or fractionBps, not both')
      break
    case 'dca':
      pos(s.amount, 'amount')
      parts(s.count)
      if (!(s.intervalMs >= ORDER_DEFAULTS.minIntervalMs)) bad(`intervalMs must be at least ${ORDER_DEFAULTS.minIntervalMs}`)
      if (s.maxPrice !== undefined) price(s.maxPrice, 'maxPrice')
      break
    case 'twap':
      if (s.side !== 'buy' && s.side !== 'sell') bad("side must be 'buy' or 'sell'")
      pos(s.total, 'total')
      parts(s.parts)
      if (!(s.durationMs >= 0) || (s.parts > 1 && s.durationMs / (s.parts - 1) < ORDER_DEFAULTS.minIntervalMs)) bad('parts must be at least a minute apart')
      if (s.limitPrice !== undefined) price(s.limitPrice, 'limitPrice')
      break
    case 'snipe':
      pos(s.amount, 'amount')
      if (s.maxPrice !== undefined) price(s.maxPrice, 'maxPrice')
      if (s.maxLossBps !== undefined && !(Number.isInteger(s.maxLossBps) && s.maxLossBps >= 0 && s.maxLossBps <= 9_000)) bad('maxLossBps must be 0 - 9000')
      break
    case 'withdraw-waves':
      pos(s.total, 'total')
      parts(s.parts)
      if (!(s.durationMs >= 0) || (s.parts > 1 && s.durationMs / (s.parts - 1) < ORDER_DEFAULTS.minIntervalMs)) bad('parts must be at least a minute apart')
      if (Array.isArray(s.to)) {
        if (!s.to.length) bad('list at least one recipient')
        for (const a of s.to) if (!/^0x[0-9a-fA-F]{40}$/.test(String(a))) bad('recipients must be addresses')
      } else if (s.to !== undefined && s.to !== 'fresh') bad("to must be 'fresh' or a list of addresses")
      break
    default:
      bad(`unknown order kind ${(s as { kind?: string }).kind}`)
  }
}

// ------------------------------------------------------------------ the engine

/** `at`: when (unix ms); `p`: undefined when it took too long */
interface Asked {
  at: number
  done?: true
  p: Promise<Price | null | undefined>
}

const DONE = (order: Order): OrderEvent | undefined => (order.status === 'done' ? { type: 'done', order } : undefined)

/** wait for all of them, then throw the first error: nothing goes on when the pass is over */
async function all(ps: Promise<void>[]): Promise<void> {
  for (const r of await Promise.allSettled(ps)) if (r.status === 'rejected') throw r.reason
}

export class OrderEngine {
  private orders = new Map<string, Order>()
  private loaded?: Promise<void>
  private running = false
  private timer?: ReturnType<typeof setTimeout>
  private stopped = true
  /** stop() was called: a pass in flight submits nothing more */
  private halted = false
  private pass?: Promise<string[]>
  private readonly now: () => number
  private readonly random: () => number
  private readonly key: string

  constructor(private readonly o: OrderEngineOptions) {
    this.now = o.now ?? Date.now
    this.random = o.random ?? cryptoRandom
    this.key = o.key ?? 'orders.v1'
  }

  private emit(e: OrderEvent) {
    try {
      this.o.onEvent?.(e)
    } catch {}
  }

  load(): Promise<void> {
    // with other contexts around only a look: a part in flight may be theirs, and the next pass, in the lock, judges it
    return (this.loaded ??= this.o.exclusive ? this.refresh() : this.parseStore().then((m) => {
      this.orders = m
      return this.judge()
    }))
  }

  /** the stored orders as a new map */
  private async parseStore(): Promise<Map<string, Order>> {
    const raw = await this.o.store.get(this.key)
    const next = new Map<string, Order>()
    for (const x of raw ? (JSON.parse(raw) as unknown[]) : []) {
      const ord = orderFromJson(x)
      next.set(ord.id, ord)
    }
    return next
  }

  /** reads and changes of this engine, one after the other */
  private tail: Promise<unknown> = Promise.resolve()
  private queued<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn)
    this.tail = run.catch(() => {})
    return run
  }

  private refresh(): Promise<void> {
    return this.queued(async () => void (this.orders = await this.parseStore()))
  }

  /**
   * Read the orders, change them, write them: the only way they are written. Nothing in it waits for a network, so a user's
   * change never waits for a pass. `fn` throws before it changes anything, or not at all
   */
  private change<T>(fn: (m: Map<string, Order>) => T): Promise<T> {
    return this.queued(() => (this.o.changes ?? ((run) => run()))(async () => {
      const m = this.o.exclusive ? await this.parseStore() : this.orders
      const r = fn(m)
      await this.o.store.set(this.key, JSON.stringify([...m.values()].map(orderToJson)))
      this.orders = m
      return r
    }))
  }

  /** a change that the user asked for */
  private async byUser<T>(fn: (m: Map<string, Order>) => T): Promise<T> {
    if (!this.o.exclusive) await this.load()
    return this.o.exclusive && !this.o.changes ? this.o.exclusive(() => this.change(fn)) : this.change(fn)
  }

  /** what a pass found out about an order, together with what the user did to it meanwhile */
  private merged(cur: Order, x: Order): Order {
    const y = structuredClone(x)
    // a cancelled order stays cancelled; a paused one may have come to its end
    if (cur.status !== 'active' && (cur.status !== 'paused' || x.status === 'active')) y.status = cur.status
    if (y.status !== 'active') y.fireAt = undefined
    return y
  }

  /** store the work of a pass on one order, then tell what happened (also when the store fails) */
  private async commit(x: Order, events: ((o: Order) => OrderEvent | undefined)[] = []): Promise<void> {
    let now = x
    try {
      await this.change((m) => {
        const cur = m.get(x.id)
        if (cur) m.set(x.id, (now = this.merged(cur, x)))
      })
    } finally {
      for (const e of events) {
        const ev = e(structuredClone(now))
        if (ev) this.emit(ev)
      }
    }
  }

  /**
   * Parts left in flight by a wallet that stopped (crash, closed tab); only for who runs the pass, then nobody is sending them.
   * One that was certainly not handed over goes back to the start. Any other may have landed: looked up, never sent again
   */
  private async judge(): Promise<void> {
    for (const cur of [...this.orders.values()]) {
      const f = cur.inFlight
      if (!f) continue
      const x = structuredClone(cur)
      if (f.recorded && !f.handed) {
        this.disarm(x)
        await this.commit(x)
        continue
      }
      const found = await this.o.reconcile?.(x).catch(() => null)
      await this.commit(x, found
        ? this.filled(x, { hash: found.hash }, f.reason, BigInt(f.amount), undefined)
        : this.unknownOutcome(x, f.hash, 'the wallet stopped while a part was being sent; its outcome is unknown'))
    }
  }

  /** nothing of the part was sent: its condition is checked again from the start */
  private disarm(x: Order) {
    x.inFlight = undefined
    x.fireAt = undefined
    x.fireReason = undefined
    x.samples = 0
    x.updatedAt = this.now()
  }

  /** reads see what other contexts wrote: with several of them a snapshot of the store */
  private async forRead(): Promise<Map<string, Order>> {
    if (this.o.exclusive) return this.parseStore()
    await this.load()
    return this.orders
  }

  /** an order for the caller. A stopped one says whether a part of it was already on its way */
  private shown(x: Order): Order {
    const y = structuredClone(x)
    if (!y.inFlight || (y.status !== 'cancelled' && y.status !== 'paused')) return y
    if (y.inFlight.recorded && !y.inFlight.handed) delete y.inFlight // called off before it leaves
    else y.note = `A part of this order was already on its way and may still go through. ${y.status === 'paused' ? 'Nothing more is sent until you resume it.' : 'Nothing more is sent.'}`
    return y
  }

  /** ends the waiting of a pass when the engine is stopped */
  private readonly waits = new Set<() => void>()

  /** `p`, or undefined when it takes longer than `ms` or the engine is stopped */
  private soon<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
    return new Promise((ok, no) => {
      const done = () => {
        clearTimeout(t)
        this.waits.delete(end)
      }
      const end = () => {
        done()
        ok(undefined)
      }
      const t = setTimeout(end, this.halted ? 0 : ms)
      this.waits.add(end)
      p.then((v) => (done(), ok(v)), (e) => (done(), no(e)))
    })
  }

  /** prices asked for and not used yet */
  private readonly asked = new Map<string, Asked>()

  /**
   * A price; null: no route; undefined: no answer yet. A slow one holds up the pass once, for a moment: the answer is used by
   * the next pass, and one that comes too late never
   */
  private async askPrice(token: Address, pay: Address, side: QuoteSide): Promise<Price | null | undefined> {
    const k = `${token.toLowerCase()}:${pay.toLowerCase()}:${side}`
    let q = this.asked.get(k)
    if (q?.done && Date.now() - q.at > ORDER_DEFAULTS.priceMs) q = undefined
    const first = !q
    if (!q) {
      const ask = (async () => this.o.feed.price(token, pay, side))().catch(() => null)
      const mine: Asked = { at: Date.now(), p: this.soon(ask, ORDER_DEFAULTS.priceMs) }
      void mine.p.then(() => (mine.done = true))
      this.asked.set(k, (q = mine))
    }
    const p = await this.soon(q.p, first ? ORDER_DEFAULTS.passWaitMs : 0)
    if (q.done) this.asked.delete(k)
    return p
  }

  /** record a submitted part; returns what to tell once it is stored */
  private filled(x: Order, r: { hash: string; to?: Address; freshIndex?: number }, reason: string, amount: bigint, share: number | undefined): ((o: Order) => OrderEvent | undefined)[] {
    const now = this.now()
    x.fills.push({
      at: now, hash: r.hash, amount: amount.toString(), reason, ...(x.lastPrice !== undefined ? { price: x.lastPrice } : {}), ...(share !== undefined ? { fractionBps: share } : {}),
      ...(r.to ? { to: r.to } : {}), ...(r.freshIndex !== undefined ? { freshIndex: r.freshIndex } : {}),
    })
    x.fillsDone++
    x.failures = 0
    x.lastError = undefined
    x.retryAt = undefined
    x.fireAt = undefined
    x.fireReason = undefined
    x.inFlight = undefined
    x.relayed = undefined
    x.samples = 0
    x.sizeMisses = undefined
    x.sizeRetryAt = undefined
    x.updatedAt = now
    if (x.slots) x.slots.shift()
    const last = !x.slots?.length
    if (last) this.finish(x)
    return [(order) => ({ type: 'submitted', order, hash: r.hash, reason }), ...(last ? [DONE] : [])]
  }

  /** a part may have landed: record it as unknown, advance past it and PAUSE the order (the user checks, then resumes) */
  private unknownOutcome(x: Order, hash: string | undefined, error: string): ((o: Order) => OrderEvent)[] {
    const f = x.inFlight
    x.fills.push({ at: this.now(), hash: hash ?? '', amount: f?.amount ?? '0', reason: f?.reason ?? 'unknown', unknown: true })
    if (x.slots?.length) {
      x.slots.shift()
      x.relayed = undefined // the next slot is another part
    }
    x.inFlight = undefined
    x.fireAt = undefined
    x.fireReason = undefined
    x.samples = 0
    x.lastError = error
    x.note = `A part was sent but its outcome is unknown${hash ? ` (${hash})` : ''}. Check your balance and activity; resume only if it did not go through.`
    x.status = x.slots && !x.slots.length ? 'done' : 'paused'
    x.updatedAt = this.now()
    return [(order) => ({ type: 'outcome-unknown', order, ...(hash ? { hash } : {}), error })]
  }

  /** every order, newest first (copies) */
  async list(): Promise<Order[]> {
    const m = await this.forRead()
    return [...m.values()].sort((a, b) => b.createdAt - a.createdAt).map((x) => this.shown(x))
  }

  async get(id: string): Promise<Order | undefined> {
    const m = await this.forRead()
    const x = m.get(id)
    return x && this.shown(x)
  }

  /** active / paused orders */
  async open(): Promise<Order[]> {
    return (await this.list()).filter((x) => x.status === 'active' || x.status === 'paused')
  }

  async create(spec: OrderSpec): Promise<Order> {
    const now = this.now()
    validateSpec(spec, now)
    const s = { ...spec, payToken: spec.payToken ?? (spec.kind === 'withdraw-waves' ? undefined : this.o.defaultPayToken) } as OrderSpec
    const ord: Order = { id: newId(this.random), spec: s, status: 'active', createdAt: now, updatedAt: now, fillsDone: 0, fills: [], failures: 0 }
    const sj = this.o.scheduleJitter ?? ORDER_DEFAULTS.scheduleJitter
    const zj = this.o.sizeJitter ?? ORDER_DEFAULTS.sizeJitter
    if (s.kind === 'dca') {
      const times = Array.from({ length: s.count }, (_, i) => now + i * s.intervalMs + (i === 0 ? 0 : Math.round((this.random() * 2 - 1) * Math.min(s.intervalMs * sj, ORDER_DEFAULTS.maxScheduleJitterMs))))
      ord.slots = times.map((at) => ({ at, amount: s.amount }))
    } else if (s.kind === 'twap') {
      const amounts = randomSplit(s.total, s.parts, zj, this.random)
      ord.slots = scheduleSlots(now, s.durationMs, s.parts, sj, this.random).map((at, i) => ({ at, amount: amounts[i] }))
    } else if (s.kind === 'withdraw-waves') {
      let amounts: bigint[]
      const denoms = this.o.denominations?.(s.token)
      if (denoms?.length) {
        const largest = denoms.reduce((a, b) => (b > a ? b : a), 0n)
        const smallest = denoms.reduce((a, b) => (b < a ? b : a), largest)
        if (s.total > largest * BigInt(ORDER_DEFAULTS.maxParts)) throw new OrderError('INVALID_ORDER', `too large for one wave plan: at most ${ORDER_DEFAULTS.maxParts} parts of the largest standard amount`)
        const st = standardSplit(s.total, s.parts, denoms)
        // the greedy split leaves less than the smallest standard amount unless it ran out of parts: never one huge odd part
        if (st.remainder >= smallest) throw new OrderError('INVALID_ORDER', 'this total does not fit the standard amounts within the parts limit: withdraw less per plan')
        // standard parts in random order; a remainder no standard amount fits goes last, as its own part
        amounts = st.parts.map((a) => ({ a, k: this.random() })).sort((x, y) => x.k - y.k).map((x) => x.a)
        if (st.remainder > 0n) {
          amounts.push(st.remainder)
          ord.note = 'one part is not a standard amount'
        }
        if (!amounts.length) throw new OrderError('INVALID_ORDER', 'amount too small for a withdrawal')
      } else amounts = randomSplit(s.total, s.parts, zj, this.random)
      // standard amounts can give more parts than asked: they still keep at least the minimum gap
      if (amounts.length > 1 && s.durationMs / (amounts.length - 1) < ORDER_DEFAULTS.minIntervalMs) {
        throw new OrderError('INVALID_ORDER', `${amounts.length} parts need a window of at least ${Math.ceil(((amounts.length - 1) * ORDER_DEFAULTS.minIntervalMs) / 60_000)} minutes`)
      }
      ord.slots = scheduleSlots(now, s.durationMs, amounts.length, sj, this.random).map((at, i) => ({ at, amount: amounts[i] }))
    }
    await this.byUser((m) => void m.set(ord.id, structuredClone(ord)))
    this.emit({ type: 'created', order: structuredClone(ord) })
    return ord
  }

  /** the user stops or continues an order */
  private async setStatus(id: string, from: readonly OrderStatus[], to: OrderStatus, type: 'cancelled' | 'paused' | 'resumed'): Promise<Order> {
    const o = await this.byUser((m) => {
      const x = m.get(id)
      if (!x) throw new OrderError('UNKNOWN_ORDER', `no order ${id}`)
      if (!from.includes(x.status)) throw new OrderError('ORDER_CLOSED', `order is ${x.status}`)
      x.status = to
      if (to !== 'active') x.fireAt = undefined
      x.updatedAt = this.now()
      return this.shown(x)
    })
    this.emit({ type, order: structuredClone(o) })
    // a stopped order must not run again after a crash
    if (to !== 'active') await this.o.store.flush?.()
    return o
  }

  /**
   * Takes effect at once, also while a pass runs in this or another context: once it resolves, nothing more of the order is
   * handed over. A part that was handed over before cannot be taken back: then the returned order has `inFlight` and a `note`,
   * and the part appears in its `fills` when its outcome is known
   */
  cancel(id: string): Promise<Order> {
    return this.setStatus(id, ['active', 'paused'], 'cancelled', 'cancelled')
  }

  /** like cancel(), until resume() */
  pause(id: string): Promise<Order> {
    return this.setStatus(id, ['active'], 'paused', 'paused')
  }

  resume(id: string): Promise<Order> {
    return this.setStatus(id, ['paused'], 'active', 'resumed')
  }

  /** forget finished orders (done / cancelled / failed / expired); one whose last part is still on its way stays */
  clearClosed(): Promise<number> {
    return this.byUser((m) => {
      let n = 0
      for (const [id, x] of m) if (x.status !== 'active' && x.status !== 'paused' && !x.inFlight) {
        m.delete(id)
        n++
      }
      return n
    })
  }

  /** the next time anything is due (unix ms; Infinity = only price-watched orders / nothing) */
  nextDue(): number {
    let t = Infinity
    for (const x of this.orders.values()) {
      if (x.status !== 'active') continue
      if (x.fireAt !== undefined) t = Math.min(t, x.fireAt)
      if (x.retryAt !== undefined) t = Math.min(t, x.retryAt)
      const s = x.slots?.[0]
      if (s) t = Math.min(t, s.at)
    }
    return t
  }

  /**
   * One pass: check prices of price-triggered orders (one quote per token pair), arm triggers with a random delay,
   * submit what is due. Serial: a pass never overlaps another. Returns the hashes submitted in this pass.
   */
  tick(): Promise<string[]> {
    if (this.running || this.halted) return Promise.resolve([])
    this.pass = this.runPass()
    return this.pass
  }

  /** resolves when the pass in flight (if any) is over: wait for it before another engine opens the same store */
  async idle(): Promise<void> {
    try {
      await this.pass
    } catch {}
  }

  private async runPass(): Promise<string[]> {
    this.running = true
    try {
      if (!this.o.exclusive) {
        await this.load()
        return await this.passNow()
      }
      return await this.o.exclusive(async () => {
        await this.refresh()
        await this.judge()
        return this.passNow()
      })
    } finally {
      this.running = false
    }
  }

  private async passNow(): Promise<string[]> {
    const sent: string[] = []
    const now = this.now()
    const prices = new Map<string, Promise<Price | null | undefined>>()
    const priceOf = (token: Address, pay: Address, side: QuoteSide) => {
      const k = `${token.toLowerCase()}:${pay.toLowerCase()}:${side}`
      let p = prices.get(k)
      if (!p) prices.set(k, (p = this.askPrice(token, pay, side)))
      return p
    }
    // the pass works on copies: what the user does meanwhile is in the store (merged)
    const work = [...this.orders.values()].filter((x) => x.status === 'active').map((x) => structuredClone(x))
    const fire = async (xs: Order[]) => {
      for (const x of xs) {
        if (this.halted) return
        const t = this.now()
        if (x.status !== 'active' || x.fireAt === undefined || t < x.fireAt || (x.retryAt !== undefined && t < x.retryAt)) continue
        const h = await this.execute(x, x.fireReason ?? 'trigger')
        if (h) sent.push(h)
      }
    }
    const look: Order[] = []
    const armed: Order[] = []
    for (const x of work) {
      if (x.spec.expiresAt !== undefined && now >= x.spec.expiresAt) {
        x.status = 'expired'
        x.updatedAt = now
        await this.commit(x, [(order) => (order.status === 'expired' ? { type: 'expired', order } : undefined)])
      } else if (x.retryAt !== undefined && now < x.retryAt) continue
      else (x.fireAt !== undefined ? armed : look).push(x)
    }
    // armed triggers first: submit those whose random delay has passed
    await fire(armed)
    // a token whose price does not come holds up one lane for a moment, not the others
    const todo = [...look]
    await all(Array.from({ length: ORDER_DEFAULTS.priceLanes }, async () => {
      for (let x = todo.shift(); x && !this.halted; x = todo.shift()) {
        if (await this.check(x, now, priceOf)) await this.commit(x)
        else if (this.orders.has(x.id)) this.orders.set(x.id, this.merged(this.orders.get(x.id)!, x)) // the last price: not worth a write
      }
    }))
    // fire triggers whose delay is already over (zero-delay config / long passes)
    await fire(look)
    return sent
  }

  /** arm the order when its condition holds (for `confirmSamples` checks in a row); true when something changed */
  private async check(x: Order, now: number, priceOf: (t: Address, p: Address, side: QuoteSide) => Promise<Price | null | undefined>): Promise<boolean> {
    const s = x.spec
    const pay = (s.payToken ?? this.o.defaultPayToken) as Address
    const need = Math.max(1, this.o.confirmSamples ?? ORDER_DEFAULTS.confirmSamples)
    const arm = (reason: string, price?: Price) => {
      const j = this.o.jitterMs ?? ORDER_DEFAULTS.jitterMs
      x.fireAt = now + Math.round(j.min + this.random() * Math.max(0, j.max - j.min))
      x.fireReason = reason
      x.updatedAt = now
      this.emit({ type: 'triggered', order: structuredClone(x), reason, price, fireAt: x.fireAt })
      return true
    }
    /** a price condition: armed only after `need` consecutive checks met it (one spike / one bad quote never fires) */
    const met = (ok: boolean, reason: string, price?: Price) => {
      if (!ok) {
        const had = (x.samples ?? 0) > 0
        x.samples = 0
        return had
      }
      x.samples = (x.samples ?? 0) + 1
      return x.samples >= need ? arm(reason, price) : true
    }
    const look = async (side: QuoteSide) => {
      const every = this.o.priceIntervalMs ?? 0
      if (every > 0 && x.lastCheckedAt !== undefined && now - x.lastCheckedAt < every) return undefined
      const p = await priceOf(s.token, pay, side)
      if (p === undefined) return undefined
      x.lastPrice = p ?? undefined
      x.lastCheckedAt = now
      this.emit({ type: 'price', order: structuredClone(x), price: p })
      return p
    }
    switch (s.kind) {
      case 'limit-buy': {
        const p = await look('buy')
        if (p === undefined) return false
        return met(p !== null && this.atSize(x, p, now) <= s.maxPrice && this.sizeGate(x, now, p, { max: s.maxPrice }), 'limit', p ?? undefined)
      }
      case 'snipe': {
        const p = await look('buy')
        if (p === undefined) return false
        // no route yet: keep watching for first liquidity
        if (p === null || (s.maxPrice !== undefined && (this.atSize(x, p, now) > s.maxPrice || !this.sizeGate(x, now, p, { max: s.maxPrice })))) return met(false, '')
        // an anti-snipe window / sniper fee / heavy tax: selling back right away would lose too much -> wait
        const back = await priceOf(s.token, pay, 'sell')
        if (back === undefined) return false
        const loss = back === null ? 1 : 1 - back / p
        return met(loss <= (s.maxLossBps ?? ORDER_DEFAULTS.snipeMaxLossBps) / 10_000, 'first-liquidity', p)
      }
      case 'exit': {
        // an exit SELLS: it watches the sell side (taxes and spread included)
        const p = await look('sell')
        if (p === undefined || p === null) return false
        let changed = false
        if (s.trailingBps !== undefined) {
          if (x.peak === undefined) {
            x.peak = p
            changed = true
          } else if (p > x.peak) {
            // one spike cannot lift the peak far: at most maxPeakJumpBps per check
            const cap = x.peak * (1 + (this.o.maxPeakJumpBps ?? ORDER_DEFAULTS.maxPeakJumpBps) / 10_000)
            x.peak = Math.min(p, cap)
            changed = true
          }
        }
        // the take-profit is judged at the order's own size (local impact estimate) and waits out a backoff after it
        // failed at that size; stop-loss / trailing must sell and are never held back
        const reason =
          s.takeProfit !== undefined && this.atSize(x, p, now) >= s.takeProfit && this.sizeGate(x, now, p, { min: s.takeProfit }) ? 'take-profit'
          : s.stopLoss !== undefined && p <= s.stopLoss ? 'stop-loss'
          : s.trailingBps !== undefined && x.peak !== undefined && p <= x.peak * (1 - s.trailingBps / 10_000) ? 'trailing'
          : undefined
        return met(reason !== undefined, reason ?? '', p) || changed
      }
      case 'dca':
      case 'twap':
      case 'withdraw-waves': {
        const slot = x.slots?.[0]
        if (!slot || now < slot.at) return false
        const limit = s.kind === 'dca' ? s.maxPrice : s.kind === 'twap' ? s.limitPrice : undefined
        if (limit !== undefined) {
          const sell = s.kind === 'twap' && s.side === 'sell'
          const p = await look(sell ? 'sell' : 'buy')
          if (p === undefined) return false
          const ok = p !== null && (sell ? this.atSize(x, p, now) >= limit : this.atSize(x, p, now) <= limit) && this.sizeGate(x, now, p, sell ? { min: limit } : { max: limit })
          if (!ok) {
            if (s.kind === 'dca') {
              // a DCA slot above the cap is skipped, not chased
              x.slots!.shift()
              x.updatedAt = now
              if (!x.slots!.length) {
                this.finish(x)
                this.emit({ type: 'done', order: structuredClone(x) })
              }
              return true
            }
            return false // TWAP: wait for the price to come back while the slot is due
          }
        }
        // scheduled parts fire at their (already randomised) slot time with a short extra jitter
        return arm(s.kind === 'withdraw-waves' ? 'wave' : 'slot')
      }
    }
  }

  private finish(x: Order) {
    x.status = 'done'
    x.fireAt = undefined
    x.updatedAt = this.now()
  }

  /** the reference price corrected by the last measured impact of the order's own size (no request) */
  private atSize(x: Order, p: number, now: number): number {
    // once a backoff after a failure at size is over, the reference price alone may arm it again, so the impact is
    // measured afresh (an old estimate never blocks the order for good)
    if (x.sizeRetryAt !== undefined && now >= x.sizeRetryAt) return p
    return x.impact !== undefined && x.impact > 0 ? p * x.impact : p
  }

  /**
   * no order-size quote before the backoff after a failure at size is over, UNLESS the impact-corrected price now
   * clears the level by at least SIZE_BACKOFF_OVERRIDE (10 %): a real move is never missed because of the backoff
   */
  private sizeGate(x: Order, now: number, p: number, lv: { max?: number; min?: number }): boolean {
    if (x.sizeRetryAt === undefined || now >= x.sizeRetryAt) return true
    const at = this.atSize(x, p, now)
    const m = ORDER_DEFAULTS.sizeBackoffOverride
    if (lv.max !== undefined) return at <= lv.max * (1 - m)
    if (lv.min !== undefined) return at >= lv.min * (1 + m)
    return false
  }

  /** the price level a fill must respect, if any: buys pay at most `max`, sells get at least `min` (payToken per token) */
  private level(x: Order): { side: QuoteSide; max?: Price; min?: Price } | undefined {
    const s = x.spec
    switch (s.kind) {
      case 'limit-buy':
        return { side: 'buy', max: s.maxPrice }
      case 'snipe':
        return s.maxPrice !== undefined ? { side: 'buy', max: s.maxPrice } : undefined
      case 'dca':
        return s.maxPrice !== undefined ? { side: 'buy', max: s.maxPrice } : undefined
      case 'twap':
        return s.limitPrice === undefined ? undefined : s.side === 'buy' ? { side: 'buy', max: s.limitPrice } : { side: 'sell', min: s.limitPrice }
      case 'exit':
        // take-profit sells no lower than its level; stop-loss and trailing stops must sell (slippage only)
        return x.fireReason === 'take-profit' && s.takeProfit !== undefined ? { side: 'sell', min: s.takeProfit } : undefined
      default:
        return undefined
    }
  }

  /**
   * The level at the order's OWN size, right before the fill: a fresh full-size quote must still meet it, and the
   * level becomes the proof's minimum output (floor). Returns null when the level is broken now (the order disarms
   * and keeps watching), undefined when the order has no level.
   */
  private async floorFor(x: Order, amountIn: bigint): Promise<OutFloor | { broken: true; price?: Price } | undefined> {
    const lv = this.level(x)
    if (!lv) return undefined
    const s = x.spec
    const pay = (s.payToken ?? this.o.defaultPayToken) as Address
    if (!this.o.feed.quote) {
      // no full-size quotes: the reference price must still meet the level now
      const p = (await this.soon(this.o.feed.price(s.token, pay, lv.side).catch(() => null), ORDER_DEFAULTS.priceMs)) ?? null
      return p !== null && (lv.max === undefined || p <= lv.max) && (lv.min === undefined || p >= lv.min) ? undefined : { broken: true }
    }
    const q = await this.soon(this.o.feed.quote(s.token, pay, lv.side, amountIn).catch(() => null), ORDER_DEFAULTS.priceMs)
    if (!q || q.amountOut <= 0n || !(q.price > 0)) return { broken: true }
    // the local impact estimate for the next checks: what the order's size costs over the reference size
    if (x.lastPrice !== undefined && x.lastPrice > 0) x.impact = q.price / x.lastPrice
    if ((lv.max !== undefined && q.price > lv.max) || (lv.min !== undefined && q.price < lv.min)) return { broken: true, price: q.price }
    // output at exactly the level: buys get amountOut * price / max tokens, sells amountOut * min / price payToken
    const factor = lv.max !== undefined ? q.price / lv.max : lv.min! / q.price
    const SCALE = 1_000_000_000n
    const out = (q.amountOut * BigInt(Math.floor(factor * 1e9))) / SCALE
    return { out, per: q.amountIn }
  }

  /** submit one part of `x` and store how it ended; returns the hash, or undefined (called off, level broken now, retry later, or outcome unknown) */
  private async execute(x: Order, reason: string): Promise<string | undefined> {
    if ((await this.forRead()).get(x.id)?.status !== 'active') return undefined
    const s = x.spec
    const pay = (s.payToken ?? this.o.defaultPayToken) as Address
    const slippageBps = s.slippageBps ?? ORDER_DEFAULTS.slippageBps
    let amount = 0n
    let share: number | undefined
    const seen: { submitted: boolean; hash?: string } = { submitted: false }
    const onMark = (m: ExecMark) => {
      if (m.mark === 'submitted' || m.mark === 'relayer-sent' || m.mark === 'included' || m.mark === 'confirmed') seen.submitted = true
      if (m.hash) {
        seen.hash = m.hash
        // the transaction's hash is known: kept with the part at once, so a restart reconciles it by its exact hash
        if (x.inFlight && !x.inFlight.hash) {
          x.inFlight.hash = m.hash
          void this.commit(x).catch(() => {})
        }
      }
    }
    const records = !!this.o.executor.recordsHandover
    /** something of this try left the wallet, or is about to */
    let handed = false
    /** why nothing more of it may leave */
    let off: 'stopped' | 'late' | undefined
    /** inside change(): asked before the part begins and right before each hand-over, so a cancel is seen or comes after it */
    const goOn = (m: Map<string, Order>) => {
      const cur = m.get(x.id)
      if (!off && (this.halted || cur?.status !== 'active')) off = 'stopped'
      if (off) throw new CalledOff(off === 'late' ? 'the part was not ready in time' : 'the order was stopped before this part was sent')
      return cur!
    }
    const part = async (): Promise<{ r: { hash: string; to?: Address; freshIndex?: number } } | 'broken'> => {
      // the size that really trades
      switch (s.kind) {
        case 'limit-buy':
        case 'snipe':
          amount = s.amount
          break
        case 'exit':
          if (s.amount !== undefined) amount = s.amount
          else share = s.fractionBps ?? 10_000
          break
        default:
          amount = x.slots![0].amount
      }
      // a level is checked at this size now; a share sell with a level is sold as an exact amount
      let floor: OutFloor | undefined
      if (this.level(x)) {
        if (share !== undefined) {
          const bal = (await this.o.executor.balance?.(s.token)) ?? 0n
          amount = (bal * BigInt(share)) / 10_000n
          if (amount <= 0n) throw new Error('nothing to sell')
          share = undefined
        }
        const f = await this.floorFor(x, amount)
        if (f && 'broken' in f) {
          // the level does not hold at the order's size now: disarm, keep watching, and back off before the next
          // order-size quote (1 min, 2, 4 ... at most 1 h; persisted with the order): the quote service never sees a
          // full-size quote on every check
          if (this.halted) throw new CalledOff((off = 'stopped'))
          this.disarm(x)
          x.sizeMisses = (x.sizeMisses ?? 0) + 1
          x.sizeRetryAt = this.now() + Math.min(ORDER_DEFAULTS.sizeBackoffMs * 2 ** (x.sizeMisses - 1), ORDER_DEFAULTS.sizeBackoffMaxMs)
          return 'broken'
        }
        floor = f
      }
      // a share sell's amount is only known from the position: kept as `expect` so a reconciliation can match it
      let expect: bigint | undefined
      if (share !== undefined) expect = (((await this.o.executor.balance?.(s.token).catch(() => undefined)) ?? 0n) * BigInt(share)) / 10_000n
      // persisted BEFORE the submission: a crash leaves it for reconciliation, never a blind re-send
      await this.change((m) => {
        const cur = goOn(m)
        x.inFlight = { at: this.now(), reason, amount: amount.toString(), ...(expect ? { expect: expect.toString() } : {}), ...(records ? { recorded: true } : {}) }
        m.set(x.id, this.merged(cur, x))
      })
      const once: ExactlyOnce = {
        ...(x.relayed?.length ? { conflictWith: x.relayed } : {}),
        mayRelay: () => this.change((m) => void goOn(m)),
        beforeRelay: async (a) => {
          const was = { handed, relayed: x.relayed, inFlight: x.inFlight }
          handed = true
          try {
            await this.change((m) => {
              const cur = goOn(m)
              x.relayed = [...(x.relayed ?? []), { nullifiers: [...a.nullifiers], commitments: [...a.commitments], ...(a.order ? { order: a.order } : {}), ...(a.to ? { to: a.to } : {}), ...(a.freshIndex !== undefined ? { freshIndex: a.freshIndex } : {}) }]
              x.inFlight = { ...x.inFlight!, handed: true }
              m.set(x.id, this.merged(cur, x))
            })
            // on disk before it leaves: a process killed right after the hand-over must not find "not handed over" at its restart
            await this.o.store.flush?.()
          } catch (e) {
            // not on record, so it is not handed over
            handed = was.handed
            x.relayed = was.relayed
            x.inFlight = was.inFlight
            throw e
          }
        },
      }
      const o: ExecOptions = { slippageBps, onMark, ...once, ...(floor ? { floor } : {}) }
      let r: { hash: string; to?: Address; freshIndex?: number }
      switch (s.kind) {
        case 'limit-buy':
        case 'snipe':
        case 'dca':
          r = await this.o.executor.buy(s.token, pay, amount, o)
          break
        case 'exit':
          r = await this.o.executor.sell(s.token, pay, share !== undefined ? { fractionBps: share } : { amount }, o)
          break
        case 'twap':
          r = s.side === 'buy' ? await this.o.executor.buy(s.token, pay, amount, o) : await this.o.executor.sell(s.token, pay, { amount }, o)
          break
        case 'withdraw-waves': {
          const to = Array.isArray(s.to) ? s.to[x.fillsDone % s.to.length] : 'fresh'
          r = await this.o.executor.withdraw(s.token, amount, to, { gasDrop: s.gasDrop ?? to === 'fresh', onMark, ...once })
          break
        }
      }
      return { r }
    }
    let done: Awaited<ReturnType<typeof part>>
    try {
      const run = part()
      done = records ? await new Promise((ok, no) => {
        // nothing has left yet and nothing will: the pass need not wait for what still runs
        const giveUp = (why: 'stopped' | 'late') => {
          if (handed) return
          off ??= why
          end()
          no(new CalledOff('the part was not ready in time'))
        }
        const halt = () => giveUp('stopped')
        const t = setTimeout(giveUp, ORDER_DEFAULTS.partMs, 'late')
        const end = () => {
          clearTimeout(t)
          this.waits.delete(halt)
        }
        this.waits.add(halt)
        run.then(ok, no).finally(end)
      }) : await run
    } catch (e) {
      if (off === 'stopped' && !handed) {
        this.disarm(x)
        await this.commit(x)
        return undefined
      }
      const unknown = outcomeUnknown(e, seen)
      // after a refusal the reason is what the user needs
      const why = !unknown && (e as { code?: unknown })?.code === 'OUTCOME_UNKNOWN' ? ((e as Error).cause ?? e) : e
      const msg = String((why as Error)?.message ?? why).split('\n')[0].slice(0, 240)
      if (unknown) {
        // it may have landed: never retried by the engine
        await this.commit(x, this.unknownOutcome(x, seen.hash ?? ((e as { hash?: string })?.hash || undefined), msg))
        return undefined
      }
      x.inFlight = undefined
      x.failures++
      x.lastError = msg
      x.updatedAt = this.now()
      const max = this.o.maxFailures ?? ORDER_DEFAULTS.maxFailures
      const final = x.failures >= max
      if (final) {
        x.status = 'failed'
        x.fireAt = undefined
      } else {
        // nothing was spent: retry after a growing pause (re-checked against the price for limit orders)
        x.retryAt = this.now() + ORDER_DEFAULTS.retryBaseMs * 2 ** (x.failures - 1)
        if (s.kind === 'limit-buy' || s.kind === 'snipe' || s.kind === 'dca' || (s.kind === 'twap' && s.limitPrice !== undefined)) {
          x.fireAt = undefined
          x.samples = 0
        } else x.fireAt = x.retryAt
      }
      await this.commit(x, [(order) => ({ type: 'failed', order, error: msg, final: order.status === 'failed' })])
      return undefined
    }
    if (done === 'broken') {
      await this.commit(x)
      return undefined
    }
    await this.commit(x, this.filled(x, done.r, reason, amount, share))
    return done.r.hash
  }

  // ---------------------------------------------------------------- driver

  /**
   * Run passes until stop(): every `intervalMs` (default 5 s) or sooner when a slot / delay is due. Extensions also
   * wake it from chrome.alarms (the worker may be stopped between alarms).
   */
  start(o: { intervalMs?: number; onError?: (e: unknown) => void; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (h: unknown) => void } = {}) {
    if (!this.stopped) return
    this.stopped = false
    this.halted = false
    const interval = o.intervalMs ?? 5_000
    const set = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    const loop = async () => {
      if (this.stopped) return
      try {
        await this.tick()
      } catch (e) {
        o.onError?.(e)
      }
      if (this.stopped) return
      const due = this.nextDue() - this.now()
      this.timer = set(loop, Math.max(200, Math.min(interval, Number.isFinite(due) ? due : interval))) as ReturnType<typeof setTimeout>
    }
    void loop()
  }

  stop() {
    this.stopped = true
    this.halted = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    for (const end of [...this.waits]) end()
  }

  get isRunning() {
    return !this.stopped
  }

  /** console.log / util.inspect show the count only: never the store, the executor or the levels */
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `OrderEngine { orders: ${this.orders.size}, running: ${!this.stopped} }`
  }

  toJSON() {
    return { orders: this.orders.size }
  }
}

// ------------------------------------------------------------------ adapters over the private wallet

/** the subset of the private wallet (PrivateWallet / VaultWalletAdapter) the order engine needs */
export interface OrderWallet {
  quote(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { shared?: boolean }): Promise<{ amountOut: bigint; route: string; amountIn: bigint }>
  /** `minOutPer`: the proof's minimum output is at least amountIn * out / per (the order's level) */
  /** `noPreempt`: an order fill is a BACKGROUND spend: it never takes a gas note back from the user's prepared trades */
  swap(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { slippageBps?: number; minOutPer?: OutFloor; onMark?: (m: ExecMark) => void; noPreempt?: boolean } & ExactlyOnce): Promise<{ hash: `0x${string}` }>
  sellFast(token: Address, fractionBps: number, o?: { slippageBps?: number; onMark?: (m: ExecMark) => void; noPreempt?: boolean } & ExactlyOnce): Promise<{ hash: `0x${string}` }>
  /** `to` undefined: the wallet picks its next fresh one-time address itself (and records it) */
  unshieldTimed(token: Address, amount: bigint, to: Address | undefined, gasDrop?: boolean, o?: { onMark?: (m: ExecMark) => void; noPreempt?: boolean } & ExactlyOnce): Promise<{ hash: `0x${string}` }>
  balances(): Promise<{ token: Address; balance: bigint; decimals: number }[]>
  /** a new fresh one-time address WITH its index (the index recovers its key from the seed) */
  freshAddress?(): Promise<{ address: Address; index: number }>
  /** see OrderExecutor.recordsHandover (VaultWalletAdapter does) */
  readonly recordsHandover?: boolean
}

/**
 * Prices from the wallet's own route quotes at a FIXED reference size (`refAmount`, default 0.1 of the pay token;
 * sells: the token amount that 0.1 of the pay token buys, refreshed every 10 minutes). The order's real size never
 * appears in a price check; `quote` prices the order's own size only right before a fill.
 */
export function walletPriceFeed(w: Pick<OrderWallet, 'quote'>, o: { decimals: (token: Address) => Promise<number> | number; refAmount?: (payToken: Address, decimals: number) => bigint; now?: () => number }): PriceFeed {
  const now = o.now ?? Date.now
  const refTokens = new Map<string, { at: number; amount: bigint }>()
  const human = async (token: Address, pay: Address) => {
    const [dt, dp] = await Promise.all([o.decimals(token), o.decimals(pay)])
    return { dt, dp }
  }
  const quote = async (token: Address, pay: Address, side: QuoteSide, amountIn: bigint): Promise<FeedQuote | null> => {
    const { dt, dp } = await human(token, pay)
    const q = side === 'buy' ? await w.quote(pay, token, amountIn, { shared: true }) : await w.quote(token, pay, amountIn, { shared: true })
    if (!q.amountOut || q.amountOut <= 0n || !q.amountIn) return null
    const price = side === 'buy'
      ? Number(q.amountIn) / 10 ** dp / (Number(q.amountOut) / 10 ** dt)
      : Number(q.amountOut) / 10 ** dp / (Number(q.amountIn) / 10 ** dt)
    return { amountIn: q.amountIn, amountOut: q.amountOut, price }
  }
  return {
    async price(token, payToken, side = 'buy') {
      const { dp } = await human(token, payToken)
      const ref = o.refAmount?.(payToken, dp) ?? 10n ** BigInt(dp) / 10n
      const k = `${token.toLowerCase()}:${payToken.toLowerCase()}`
      let rt = refTokens.get(k)
      if (side === 'buy' || !rt || now() - rt.at > 600_000) {
        const b = await quote(token, payToken, 'buy', ref)
        if (!b) return null
        rt = { at: now(), amount: b.amountOut }
        refTokens.set(k, rt)
        if (side === 'buy') return b.price
      }
      return (await quote(token, payToken, 'sell', rt.amount))?.price ?? null
    },
    quote,
  }
}

const onceOf = (x: ExactlyOnce): ExactlyOnce => ({ ...(x.conflictWith ? { conflictWith: x.conflictWith } : {}), ...(x.beforeRelay ? { beforeRelay: x.beforeRelay } : {}), ...(x.mayRelay ? { mayRelay: x.mayRelay } : {}) })

/**
 * The executor over the private wallet. Every call passes `onMark` through (the engine never retries a part that
 * reached the relayer) and the order's level as the proof's minimum output. `fresh` withdrawals go to a new one-time
 * address whose INDEX is returned (it recovers the key from the seed); pass `freshAddress` to choose it yourself.
 */
export function walletExecutor(w: OrderWallet, o: { freshAddress?: () => Promise<{ address: Address; index?: number } | Address> } = {}): OrderExecutor {
  return {
    recordsHandover: !!w.recordsHandover,
    // every fill is a background spend (noPreempt): it never cancels the user's own prepared trades for a gas note
    buy: async (token, pay, amount, x) => ({ hash: (await w.swap(pay, token, amount, { slippageBps: x.slippageBps, noPreempt: true, ...onceOf(x), ...(x.floor ? { minOutPer: x.floor } : {}), ...(x.onMark ? { onMark: x.onMark } : {}) })).hash }),
    async sell(token, pay, how, x) {
      if (how.amount !== undefined) return { hash: (await w.swap(token, pay, how.amount, { slippageBps: x.slippageBps, noPreempt: true, ...onceOf(x), ...(x.floor ? { minOutPer: x.floor } : {}), ...(x.onMark ? { onMark: x.onMark } : {}) })).hash }
      return { hash: (await w.sellFast(token, how.fractionBps ?? 10_000, { slippageBps: x.slippageBps, noPreempt: true, ...onceOf(x), ...(x.onMark ? { onMark: x.onMark } : {}) })).hash }
    },
    async withdraw(token, amount, to, x) {
      let dest: Address | undefined
      let freshIndex: number | undefined
      const earlier = x.conflictWith?.find((r) => r.to)
      if (to === 'fresh' && earlier) {
        // an earlier try of this part may still land: the same address, so the fill names the right one either way
        dest = earlier.to
        freshIndex = earlier.freshIndex
      } else if (to === 'fresh') {
        const f = o.freshAddress ? await o.freshAddress() : w.freshAddress ? await w.freshAddress() : undefined
        if (typeof f === 'string') dest = f
        else if (f) {
          dest = f.address
          freshIndex = f.index
        }
      } else dest = to
      const note = x.beforeRelay
      const beforeRelay = note && ((a: RelayedPart) => note({ ...a, ...(to === 'fresh' && dest ? { to: dest } : {}), ...(freshIndex !== undefined ? { freshIndex } : {}) }))
      const r = await w.unshieldTimed(token, amount, dest, x.gasDrop, { noPreempt: true, ...onceOf({ ...x, beforeRelay }), ...(x.onMark ? { onMark: x.onMark } : {}) })
      return { hash: r.hash, ...(dest ? { to: dest } : {}), ...(freshIndex !== undefined ? { freshIndex } : {}) }
    },
    async balance(token) {
      return (await w.balances()).find((b) => b.token.toLowerCase() === token.toLowerCase())?.balance ?? 0n
    },
  }
}

/** a part in flight is matched in the history only this soon after it started (default 5 min) */
export const RECONCILE_WINDOW_MS = 5 * 60_000

/**
 * Reconciliation for orders that were in flight when the wallet stopped: the wallet's own history (client
 * `localHistory()`): a swap / withdrawal of the order's token and direction, started at most `windowMs` after the part
 * (and not before it), for the part's OWN amount (exits and withdrawals are rounded down under the privacy policy,
 * a sell may lose its relayer fee: 90-100 % of it), not already counted as a fill. Anything else (a manual trade an
 * hour later, another amount) is not this part: the order stays paused with outcome unknown.
 */
export function historyReconciler(
  history: () => Promise<{ time: number; type: string; token: Address; tokenOut?: Address; amount?: string; hash: string }[]>,
  o: { windowMs?: number } = {},
): (x: Order) => Promise<{ hash: string } | null> {
  const windowMs = o.windowMs ?? RECONCILE_WINDOW_MS
  return async (x) => {
    const f = x.inFlight
    if (!f) return null
    // the part's transaction hash was seen: only that exact transaction is this part (round 3)
    if (f.hash) {
      const used0 = new Set(x.fills.map((y) => y.hash))
      const exact = (await history()).find((e) => e.hash.toLowerCase() === f.hash!.toLowerCase() && !used0.has(e.hash))
      return exact ? { hash: exact.hash } : null
    }
    const want = BigInt(f.expect ?? f.amount)
    if (want <= 0n) return null // a share of an unknown position: cannot be matched safely
    const s = x.spec
    const pay = (s.payToken ?? '').toLowerCase()
    const t = s.token.toLowerCase()
    const used = new Set(x.fills.map((y) => y.hash))
    const sameAmount = (a?: string) => {
      if (a === undefined || !/^\d+$/.test(a)) return false
      const v = BigInt(a)
      return v <= want && v * 10n >= want * 9n
    }
    const h = (await history()).find((e) => {
      if (e.time < f.at - 5_000 || e.time > f.at + windowMs || used.has(e.hash) || !sameAmount(e.amount)) return false
      if (s.kind === 'withdraw-waves') return e.type === 'withdraw' && e.token.toLowerCase() === t
      if (e.type !== 'swap') return false
      const sells = s.kind === 'exit' || (s.kind === 'twap' && s.side === 'sell')
      return sells ? e.token.toLowerCase() === t && (!pay || e.tokenOut?.toLowerCase() === pay) : e.tokenOut?.toLowerCase() === t && (!pay || e.token.toLowerCase() === pay)
    })
    return h ? { hash: h.hash } : null
  }
}

/** one short line for a list row ("TP 0.0021 · SL 0.0012 · trail 15 %") */
export function describeOrder(x: Pick<Order, 'spec' | 'slots' | 'fillsDone'>, fmt: { amount: (token: Address, v: bigint) => string; price: (p: number) => string } = { amount: (_t, v) => v.toString(), price: (p) => String(p) }): string {
  const s = x.spec
  switch (s.kind) {
    case 'limit-buy':
      return `Buy ${fmt.amount(s.payToken!, s.amount)} at ≤ ${fmt.price(s.maxPrice)}`
    case 'exit':
      return [
        s.takeProfit !== undefined ? `TP ${fmt.price(s.takeProfit)}` : '',
        s.stopLoss !== undefined ? `SL ${fmt.price(s.stopLoss)}` : '',
        s.trailingBps !== undefined ? `trail ${s.trailingBps / 100} %` : '',
      ].filter(Boolean).join(' · ') + (s.amount !== undefined ? ` · sell ${fmt.amount(s.token, s.amount)}` : ` · sell ${(s.fractionBps ?? 10_000) / 100} %`)
    case 'dca':
      return `DCA ${fmt.amount(s.payToken!, s.amount)} × ${s.count} · ${x.fillsDone}/${s.count} done`
    case 'twap':
      return `TWAP ${s.side} ${fmt.amount(s.side === 'buy' ? s.payToken! : s.token, s.total)} in ${s.parts} parts · ${x.fillsDone}/${s.parts} done`
    case 'snipe':
      return `Snipe ${fmt.amount(s.payToken!, s.amount)} on first liquidity${s.maxPrice !== undefined ? ` at ≤ ${fmt.price(s.maxPrice)}` : ''}`
    case 'withdraw-waves':
      return `Withdraw ${fmt.amount(s.token, s.total)} in ${s.parts} waves · ${x.fillsDone}/${s.parts} done`
  }
}

/** what the UI must say next to orders (they run on this device only) */
export const ORDERS_RUN_NOTE =
  'Orders run on this device only: their levels and schedules never leave it. They execute only while this wallet is running (browser open / tab open).'
