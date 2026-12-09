/**
 * Click-to-inclusion speed helpers shared by Sotto Connect, the site wallet and the extension: the wire shape of an
 * action's timeline (client timeline.ts, made JSON-safe: no bigint, nothing secret) and the quote watches a trade screen
 * keeps alive (TTL-based, so a closed tab or popup never leaves the wallet quoting forever).
 *
 * What leaves the wallet in a mark or a timing: the action id (random), the mark name, wall-clock ms, the transaction
 * hash, the block number, the relayer's own stage timings, how a fast trade ran (`path`) and why an action had to
 * retry (`retryReason`: a relayer refusal text, which carries no user data, or a local reason). Never an amount, a
 * note, a key or an address.
 */
import { getAddress, type Address, type Hex } from 'viem'

/** the relayer's own stage timings (client RelayerTimings) */
export interface WireRelayerTimings {
  checkMs?: number
  simMs?: number
  sendMs?: number
  includeMs?: number
  totalMs?: number
}

/** one timeline point of one action, as it goes to a page / the popup (progress event `sotto_progress`) */
export interface ActionMark {
  /** the action id (`buy-3f9a1c2e`) */
  op: string
  /** click / ticket-selected / quote-ready / exec-ready / proof-ready / signed / submitted / relayer-sent / included / confirmed */
  mark: string
  /** unix ms (the wallet's clock) */
  at: number
  hash?: string
  blockNumber?: number
  timings?: WireRelayerTimings
  /** mark `retry`: why the action took another way */
  reason?: string
}

/** how a fast trade ran: a pre-proved ticket, a swap prepared while the token was on screen, or a proof at the click */
export type TradePath = 'ticket' | 'prepared' | 'fallback'

/** the timeline of a finished action, next to its result */
export interface ActionTiming {
  op?: string
  timeline?: { mark: string; at: number; reason?: string }[]
  relayer?: WireRelayerTimings
  blockNumber?: number
  /** the first reason the action had to retry (a refused ticket order, a refused / invalid prepared proof, a route) */
  retryReason?: string
}

/** a retry reason as it may leave the wallet: one line, at most 240 characters */
export const wireReason = (v: unknown): string | undefined =>
  typeof v === 'string' && v ? v.split('\n')[0].slice(0, 240) : undefined

/** per-call options of the timed actions: receives every mark of THIS action */
export interface ActOptions {
  onMark?: (m: ActionMark) => void
  /** inside this process only (never sent to a page): what this action hands to the relayer, right before each submission */
  onRelay?: (e: { nullifiers: Hex[]; quotedOut?: bigint }) => void
}

const TIMING_KEYS = ['checkMs', 'simMs', 'sendMs', 'includeMs', 'totalMs'] as const

/** relayer timings: finite numbers only */
export function wireTimings(t: unknown): WireRelayerTimings | undefined {
  if (!t || typeof t !== 'object') return undefined
  const out: WireRelayerTimings = {}
  for (const k of TIMING_KEYS) {
    const v = Number((t as Record<string, unknown>)[k])
    if ((t as Record<string, unknown>)[k] !== undefined && Number.isFinite(v)) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

const blockNum = (v: unknown): number | undefined => {
  if (v === undefined || v === null) return undefined
  const n = Number(v)
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

/** an client timed result (`{ timeline, relayer?, blockNumber? }`) -> the wire timing */
export function wireTiming(r: { timeline?: { mark: string; at: number }[]; relayer?: unknown; blockNumber?: unknown; retryReason?: unknown } | undefined, op?: string): ActionTiming {
  if (!r) return op ? { op } : {}
  const relayer = wireTimings(r.relayer)
  const blockNumber = blockNum(r.blockNumber)
  const retryReason = wireReason(r.retryReason)
  return {
    ...(op ? { op } : {}),
    ...(Array.isArray(r.timeline) ? { timeline: r.timeline.map((e) => ({ mark: String(e.mark), at: Number(e.at), ...(wireReason((e as { reason?: unknown }).reason) ? { reason: wireReason((e as { reason?: unknown }).reason) } : {}) })) } : {}),
    ...(relayer ? { relayer } : {}),
    ...(blockNumber !== undefined ? { blockNumber } : {}),
    ...(retryReason ? { retryReason } : {}),
  }
}

/** an client progress `{ stage: 'mark' }` event -> the wire mark (hash: the one the action's relayer-sent carried) */
export function wireMark(p: { op: string; mark: string; at: number; hash?: string; blockNumber?: unknown; timings?: unknown; reason?: unknown }, hash?: string): ActionMark {
  const timings = wireTimings(p.timings)
  const blockNumber = blockNum(p.blockNumber)
  const h = p.hash ?? hash
  const reason = wireReason(p.reason)
  return {
    op: String(p.op), mark: String(p.mark), at: Number(p.at),
    ...(h ? { hash: String(h) } : {}),
    ...(blockNumber !== undefined ? { blockNumber } : {}),
    ...(timings ? { timings } : {}),
    ...(reason ? { reason } : {}),
  }
}

/** a caller's label for its own action (it comes back in every `sotto_progress` event of that action) */
export function parseTag(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !/^[A-Za-z0-9_.:-]{1,40}$/.test(v)) throw Object.assign(new Error('tag must be 1-40 characters of A-Z a-z 0-9 _ . : -'), { code: -32602 })
  return v
}

// ------------------------------------------------------------------ quote watches

/** a watch lives this long unless renewed (sotto_watchQuotes / sotto_warm, the popup's warm tick) */
export const WATCH_TTL_MS = 15_000
export const MAX_WATCHED_TOKENS = 8

export interface Watcher {
  watchToken(token: Address): void
  unwatchToken(token: Address): void
}

/**
 * Who watches which token's quotes (owner = a site origin, or 'popup'). The wallet is asked to watch a token once,
 * while any owner still watches it, and to stop when the last watch ends or expires.
 */
export class QuoteWatches {
  private readonly m = new Map<string, { chainId: number; token: Address; owners: Map<string, number>; w: () => Watcher | null }>()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = WATCH_TTL_MS) {}

  /** watch (or renew) `tokens` for `owner`; `wallet` gives the wallet of that chain (null: unavailable) */
  watch(owner: string, chainId: number, tokens: Address[], wallet: () => Watcher | null): number {
    this.sweep()
    for (const t of tokens) {
      const token = getAddress(t)
      const k = `${chainId}:${token}`
      let x = this.m.get(k)
      if (!x?.owners.has(owner) && this.of(owner).length >= MAX_WATCHED_TOKENS) {
        throw Object.assign(new Error(`At most ${MAX_WATCHED_TOKENS} watched tokens: unwatch one first`), { code: 5001 })
      }
      if (!x) {
        const w = wallet()
        if (!w) continue
        w.watchToken(token)
        x = { chainId, token, owners: new Map(), w: () => wallet() }
        this.m.set(k, x)
      }
      x.owners.set(owner, this.now() + this.ttlMs)
    }
    this.schedule()
    return this.of(owner).length
  }

  /** renew every watch of `owner` (the trade screen is still open) */
  renew(owner: string): number {
    this.sweep()
    for (const x of this.m.values()) if (x.owners.has(owner)) x.owners.set(owner, this.now() + this.ttlMs)
    return this.of(owner).length
  }

  /** stop `owner`'s watches of `tokens` (all of them without `tokens`) */
  unwatch(owner: string, tokens?: Address[]) {
    const only = tokens?.map((t) => getAddress(t))
    for (const x of this.m.values()) if (!only || only.includes(x.token)) x.owners.delete(owner)
    this.sweep()
  }

  of(owner: string): Address[] {
    return [...this.m.values()].filter((x) => x.owners.has(owner)).map((x) => x.token)
  }

  /** drop expired watches; tokens nobody watches any more are unwatched in the wallet */
  sweep() {
    const t = this.now()
    for (const [k, x] of this.m) {
      for (const [o, until] of x.owners) if (until <= t) x.owners.delete(o)
      if (x.owners.size) continue
      this.m.delete(k)
      try {
        x.w()?.unwatchToken(x.token)
      } catch {}
    }
  }

  /** forget everything without calling the wallets (they were dropped: lock, wallet switch) */
  clear() {
    this.m.clear()
    clearTimeout(this.timer)
    this.timer = undefined
  }

  get size() {
    return this.m.size
  }

  private schedule() {
    if (this.timer || !this.m.size) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.sweep()
      this.schedule()
    }, Math.min(5_000, this.ttlMs))
    ;(this.timer as { unref?: () => void })?.unref?.()
  }
}
