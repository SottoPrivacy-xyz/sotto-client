/**
 * Quote book: background quotes so a click does not wait for route quoting (~2 s on mainnet: KyberSwap via our
 * proxy + on-chain quoter reads) or for kyberBuild (another HTTP round trip).
 *
 *   w.quotes.watch([{ tokenIn: WHYPE, tokenOut: MEME, amountIn: 10n ** 17n, adapter: 'ticket' }])
 *   w.quotes.get(WHYPE, MEME, 10n ** 17n, 'ticket')   // { routes, at, exec? } when at most maxAgeMs old, else undefined
 *   w.quotes.unwatch([...])                            // reference counted: one unwatch per watch
 *
 * Every `refreshMs` (default 5 s) each watched entry is re-quoted (at most `concurrency` at once, never two refreshes
 * of the same entry at the same time). Incremental by default: a tick re-quotes only the entry's BEST route (its venue /
 * pool / path, Route.requote: usually one quoter call or one KyberSwap /routes call); every venue is scanned again
 * every `fullEveryMs` (default 30 s), and at once when the best route's re-quote moved by more than half the slippage,
 * fell below the second best route's last quote or failed, or the best route has no cheap re-quote. (One open token
 * panel used to send several hundred quote RPC calls per minute through the quote proxy.) For the best route the book also pre-builds the RouteExecution (router
 * calldata, checked by routeCheck.ts like every execution) with the default slippage and a deadline of now + 120 s
 * (ticket orders) / now + 900 s (swaps); it is rebuilt when a different quote arrives or its deadline is within 60 s.
 * The click path (TicketDesk.buy / sell, SottoVaultWallet.swap) takes routes + prebuilt execution from here when
 * fresh and quotes itself otherwise.
 *
 * Privacy: watching an entry quotes it every few seconds through the same transports as a click quote (KyberSwap via
 * the quote proxy, on-chain reads via the wallet's quoteClient, see quoteRpcUrl): the pair and amount are what a
 * click would reveal to the same servers anyway, just earlier and repeatedly. Watch only what the user is looking at.
 */
import { getAddress, isAddressEqual, type Address } from 'viem'
import type { Route, RouteExecution } from './uniswap'

export type QuoteAdapterKind = 'swap' | 'ticket'

export interface QuoteKey {
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  /** which adapter swaps (and receives the router output): the private swap adapter (default) or the ticket adapter */
  adapter?: QuoteAdapterKind
}

/** a pre-built execution of an entry's best route */
export interface PrebuiltExecution {
  route: Route
  minOut: bigint
  slippageBps: number
  /** unix seconds (the router deadline inside the calldata) */
  deadline: bigint
  exec: RouteExecution
  at: number
}

export interface QuoteBookEntry {
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  adapter: QuoteAdapterKind
  /** best first */
  routes: Route[]
  /** unix ms of the quote */
  at: number
  exec?: PrebuiltExecution
}

export interface QuoteBookOptions {
  /** re-quote every watched entry this often (default 3000 ms) */
  refreshMs?: number
  /** get() returns an entry only up to this age (default 10_000 ms) */
  maxAgeMs?: number
  /** at most this many entries are refreshed at once (default 4) */
  concurrency?: number
  /** slippage of pre-built executions (default 300 bps for swaps and tickets) */
  slippageBps?: Partial<Record<QuoteAdapterKind, number>>
  /** pre-build executions of the best route (default true) */
  prebuild?: boolean
  /** re-quote only the best route between full venue scans (default true; false: every venue on every refresh) */
  incremental?: boolean
  /** a full venue scan of each entry at least this often (default 30_000 ms) */
  fullEveryMs?: number
}

export interface QuoteBookHost {
  routes(tokenIn: Address, tokenOut: Address, amountIn: bigint, adapter: Address): Promise<Route[]>
  execution(route: Route, minOut: bigint, adapter: Address, deadline: bigint, slippageBps: number): Promise<RouteExecution>
  /** the adapter address of a kind (undefined: the deployment has none, the entry is not quoted) */
  adapter(kind: QuoteAdapterKind): Address | undefined
}

/** router deadline of pre-built executions (seconds from the build) */
export const PREBUILT_DEADLINE_SEC: Record<QuoteAdapterKind, number> = { ticket: 120, swap: 900 }
/** rebuild a pre-built execution when its deadline is closer than this */
export const PREBUILT_REBUILD_SEC = 60

interface Slot {
  key: Required<QuoteKey>
  refs: number
  inflight?: Promise<void>
  entry?: QuoteBookEntry
  error?: unknown
  /** unix ms: after a failed quote (e.g. 429 from the quote proxy's per-client limit) the entry rests until then */
  restUntil?: number
  /** unix ms of the entry's last full venue scan */
  fullAt?: number
}

/** a failed re-quote rests its entry this long (the quote proxy limits calls per client; hammering it fails all quotes) */
const FAIL_REST_MS = 15_000

const keyOf = (k: QuoteKey) => `${getAddress(k.tokenIn)}:${getAddress(k.tokenOut)}:${k.amountIn}:${k.adapter ?? 'swap'}`
const minOutOf = (amountOut: bigint, slippageBps: number) => (amountOut * BigInt(10_000 - slippageBps)) / 10_000n
const sameQuote = (a: Route, b: Route) =>
  a.venue === b.venue && a.description === b.description && a.amountOut === b.amountOut && isAddressEqual(a.tokenOut, b.tokenOut)

export class QuoteBook {
  readonly refreshMs: number
  readonly maxAgeMs: number
  readonly fullEveryMs: number
  /** full venue scans / single-route re-quotes / re-quotes that had to fall back to a full scan (benchmarks, debug) */
  readonly stats = { full: 0, requote: 0, requoteFallback: 0 }
  private readonly concurrency: number
  private readonly slots = new Map<string, Slot>()
  private timer?: ReturnType<typeof setInterval>
  private running = 0
  private readonly waiting: (() => void)[] = []

  constructor(private readonly h: QuoteBookHost, private readonly o: QuoteBookOptions = {}) {
    this.refreshMs = o.refreshMs ?? 5_000
    this.maxAgeMs = o.maxAgeMs ?? 10_000
    this.concurrency = Math.max(1, o.concurrency ?? 4)
    this.fullEveryMs = o.fullEveryMs ?? 30_000
  }

  /**
   * The entry's routes with only its best route quoted again, or undefined when a full venue scan is due: no entry
   * yet, incremental off, the last full scan is `fullEveryMs` old, the best route has no requote, or the re-quote
   * failed / moved by more than half the slippage / fell below the second best route.
   */
  private async requoteBest(s: Slot): Promise<Route[] | undefined> {
    const old = s.entry
    const best = old?.routes[0]
    if (this.o.incremental === false || !old || !best?.requote || Date.now() - (s.fullAt ?? 0) >= this.fullEveryMs) return undefined
    this.stats.requote++
    let r: Route | null = null
    try {
      r = await best.requote()
    } catch {}
    const slip = BigInt(this.slippageOf(s.key.adapter))
    const diff = r ? (r.amountOut > best.amountOut ? r.amountOut - best.amountOut : best.amountOut - r.amountOut) : 0n
    const second = old.routes[1]
    // |change| > slippage / 2 of the last quote
    if (!r || r.amountOut <= 0n || diff * 20_000n > best.amountOut * slip || (second && r.amountOut < second.amountOut)) {
      this.stats.requoteFallback++
      return undefined
    }
    return [r, ...old.routes.slice(1)]
  }

  /** slippage of pre-built executions of `kind` */
  slippageOf(kind: QuoteAdapterKind = 'swap'): number {
    return this.o.slippageBps?.[kind] ?? 300
  }

  /**
   * Keep these entries quoted in the background (reference counted). New entries are quoted at once; the returned
   * promise resolves when that first quote (and pre-build) is done (callers may ignore it).
   */
  watch(entries: QuoteKey[]): Promise<void> {
    const fresh: Slot[] = []
    for (const e of entries) {
      const k = keyOf(e)
      let s = this.slots.get(k)
      if (!s) {
        s = { key: { tokenIn: getAddress(e.tokenIn), tokenOut: getAddress(e.tokenOut), amountIn: e.amountIn, adapter: e.adapter ?? 'swap' }, refs: 0 }
        this.slots.set(k, s)
        fresh.push(s)
      }
      s.refs++
    }
    this.startTimer()
    return Promise.all(fresh.map((s) => this.refreshSlot(s))).then(() => {})
  }

  /** leased watches of shared() (key -> until); a timer drops the expired ones */
  private readonly leases = new Map<string, { key: QuoteKey; until: number }>()
  private leaseTimer?: ReturnType<typeof setInterval>

  /**
   * A quote for display (a panel's live quote, a price): the book's entry for `key`, shared by every caller of the same
   * key (several panels / tabs / sites on one pair, and the quick trade's own watch of the same swap), so they cost one
   * background quote stream instead of one full quote each. The key stays watched for `leaseMs` (default 20 s) after the
   * last call. Waits for the first quote of a new key; undefined when there is none (no route, the entry rests after a
   * failure). Entries up to `maxAgeMs` (default the book's) are served as they are.
   */
  async shared(key: QuoteKey, o: { leaseMs?: number; maxAgeMs?: number } = {}): Promise<QuoteBookEntry | undefined> {
    const k = keyOf(key)
    const until = Date.now() + (o.leaseMs ?? 20_000)
    const l = this.leases.get(k)
    let first: Promise<void> | undefined
    if (l) l.until = Math.max(l.until, until)
    else {
      this.leases.set(k, { key, until })
      first = this.watch([key])
      this.startLeaseTimer()
    }
    const get = (age: number) => this.get(key.tokenIn, key.tokenOut, key.amountIn, key.adapter ?? 'swap', age)
    const fresh = get(o.maxAgeMs ?? this.maxAgeMs)
    if (fresh) return fresh
    const s = this.slots.get(k)
    await (first ?? (s ? this.refreshSlot(s) : undefined))
    // a resting entry (failed quote) is served a little longer rather than quoted again at once
    return get(o.maxAgeMs ?? this.maxAgeMs) ?? get(3 * this.maxAgeMs)
  }

  private startLeaseTimer() {
    if (this.leaseTimer) return
    this.leaseTimer = setInterval(() => {
      const now = Date.now()
      for (const [k, l] of this.leases) {
        if (l.until > now) continue
        this.leases.delete(k)
        this.unwatch([l.key])
      }
      if (!this.leases.size) {
        clearInterval(this.leaseTimer)
        this.leaseTimer = undefined
      }
    }, 1_000)
    ;(this.leaseTimer as { unref?: () => void }).unref?.()
  }

  /** stop watching (one call per watch); without arguments everything is dropped */
  unwatch(entries?: QuoteKey[]) {
    if (!entries) {
      this.slots.clear()
      this.leases.clear()
    }
    else {
      for (const e of entries) {
        const k = keyOf(e)
        const s = this.slots.get(k)
        if (s && --s.refs <= 0) this.slots.delete(k)
      }
    }
    if (!this.slots.size) this.stop()
  }

  /** the watched entries (for a UI / debugging) */
  watched(): Required<QuoteKey>[] {
    return [...this.slots.values()].map((s) => ({ ...s.key }))
  }

  /** the entry if it was quoted at most `maxAgeMs` ago (default: the book's), else undefined */
  get(tokenIn: Address, tokenOut: Address, amountIn: bigint, adapter: QuoteAdapterKind = 'swap', maxAgeMs = this.maxAgeMs): QuoteBookEntry | undefined {
    const e = this.slots.get(keyOf({ tokenIn, tokenOut, amountIn, adapter }))?.entry
    if (!e || Date.now() - e.at > maxAgeMs || !e.routes.length) return undefined
    return e
  }

  /**
   * The pre-built execution of `route` from a fresh entry, if it was built for exactly this route, `minOut` and
   * slippage and its deadline leaves at least `minLeftSec` (default 30 s); else undefined (build it now).
   */
  prebuilt(entry: QuoteBookEntry | undefined, route: Route, minOut: bigint, slippageBps: number, minLeftSec = 30): PrebuiltExecution | undefined {
    const x = entry?.exec
    if (!x || x.route !== route || x.minOut !== minOut || x.slippageBps !== slippageBps) return undefined
    if (Number(x.deadline) - Math.floor(Date.now() / 1000) < minLeftSec) return undefined
    return x
  }

  /** one refresh round of every watched entry now (the timer calls this; tests too) */
  async refresh(): Promise<void> {
    await Promise.all([...this.slots.values()].map((s) => this.refreshSlot(s)))
  }

  /** stop the timer (entries stay; watch() starts it again) */
  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  private startTimer() {
    if (this.timer || !this.slots.size || this.refreshMs <= 0) return
    this.timer = setInterval(() => void this.refresh(), this.refreshMs)
    ;(this.timer as { unref?: () => void }).unref?.() // never keeps a node process alive
  }

  private async slot<T>(f: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrency) await new Promise<void>((r) => this.waiting.push(r))
    else this.running++
    try {
      return await f()
    } finally {
      // the slot passes straight to the next waiter (no window for a newcomer to slip in above the limit)
      const next = this.waiting.shift()
      if (next) next()
      else this.running--
    }
  }

  /** re-quote one entry (never two refreshes of the same entry at once) */
  private refreshSlot(s: Slot): Promise<void> {
    if (s.inflight) return s.inflight
    if ((s.restUntil ?? 0) > Date.now()) return Promise.resolve()
    const p = this.slot(async () => {
      const adapter = this.h.adapter(s.key.adapter)
      if (!adapter) return
      const live = () => this.slots.get(keyOf(s.key)) === s
      let routes: Route[]
      let quick: Route[] | undefined
      try {
        quick = await this.requoteBest(s)
        if (quick) routes = quick
        else {
          this.stats.full++
          routes = await this.h.routes(s.key.tokenIn, s.key.tokenOut, s.key.amountIn, adapter)
          s.fullAt = Date.now()
        }
      } catch (e) {
        s.error = e
        s.restUntil = Date.now() + FAIL_REST_MS
        return
      }
      if (!routes.length) s.restUntil = Date.now() + FAIL_REST_MS // no route (or every venue refused): back off too
      if (!live()) return
      const at = Date.now()
      const old = s.entry
      const entry: QuoteBookEntry = { ...s.key, routes, at }
      const best = routes[0]
      // keep the old pre-built execution when the best quote did not change and its deadline is still far
      if (best && old?.exec && sameQuote(old.exec.route, best) && Number(old.exec.deadline) - Math.floor(at / 1000) > PREBUILT_REBUILD_SEC) {
        routes[0] = old.exec.route
        entry.exec = old.exec
      }
      const publish = () => {
        s.entry = entry
        s.error = undefined
      }
      if (!best || entry.exec || this.o.prebuild === false) return publish()
      // private-swap entries are pre-built on full scans only: a re-quoted best route moves a little on every tick and
      // a new KyberSwap build each time would cost as much as the quotes saved (only the proof-at-click path uses it;
      // ticket entries, the instant click path, are pre-built for every new quote as before)
      if (quick && s.key.adapter === 'swap' && old?.exec) return publish()
      const slip = this.slippageOf(s.key.adapter)
      const minOut = minOutOf(best.amountOut, slip)
      if (minOut <= 0n) return publish()
      const deadline = BigInt(Math.floor(Date.now() / 1000) + PREBUILT_DEADLINE_SEC[s.key.adapter])
      // the new quote is published together with its calldata: until that is built (an HTTP round trip for KyberSwap)
      // the previous complete entry keeps serving clicks, so a click never lands on a quote without calldata
      // (seen on mainnet: a ticket sell paid ~0.9 s for the build at the click)
      try {
        const exec = await this.h.execution(best, minOut, adapter, deadline, slip)
        if (!live()) return
        entry.exec = { route: best, minOut, slippageBps: slip, deadline, exec, at: Date.now() }
        publish()
      } catch (e) {
        if (!live()) return
        publish()
        s.error = e
      }
    }).finally(() => {
      s.inflight = undefined
    })
    s.inflight = p
    return p
  }
}

/** URL of the keeper's read-only quote RPC proxy (services/bridge-keeper POST /v1/swap/rpc) under `base` */
export const quoteRpcUrl = (base: string) => `${base.replace(/\/+$/, '')}/v1/swap/rpc`
