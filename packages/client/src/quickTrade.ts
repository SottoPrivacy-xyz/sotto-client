/**
 * Quick trades (owner decision "option F"): while a token is on screen, the wallet keeps ONE swap proved in advance
 * per direction for the selected quick size, so a quick buy / sell without a ready ticket only relays at the click
 * (~0.7-0.9 s instead of a proof at the click).
 *
 *   w.quick.set(MEME, { buy: 10n ** 17n, sellBps: 10_000 })   // the panel shows MEME, 0.1 WHYPE and "sell 100%" selected
 *   w.quick.renew(MEME)                                        // every few seconds while it stays visible (TTL)
 *   w.quick.stop(MEME)                                         // hidden / closed / locked: cancel, free the notes
 *   await w.buyFast(MEME, 10n ** 17n)                          // ticket -> this prepared swap -> proof at the click
 *
 * At most one prepared swap per direction per token. A prepared swap is made again when the selection changes (at
 * once), when the position it sells changed (at once), when it became invalid (its notes were spent, e.g. the start-up
 * sync showed it: at once), after it was used (a few seconds later, once the trade landed), and in the background
 * (never more often than every `minIntervalMs`, default 20 s, per direction) when it became stale: the quote moved
 * beyond half the slippage either way (QuoteBook quotes, see quoteBook.ts), its root is getting old, its router
 * deadline / expiry is near. One proof at a time for all tokens. A prepared swap lives `preparedTtlMs` (default
 * 10 min; its router deadline is 15 min) unless one of these renews it first.
 *
 * Restarts: a ready prepared swap is also kept on the device (host.persist: the wallet's encrypted store); after a
 * browser / extension restart the first preparation of the same selection takes it back (host.restore) when it is still
 * valid, so the first click after a restart only relays. Until a fresh quote confirmed it (`verified`), it reports
 * 'preparing'.
 *
 * Privacy: nothing new leaves the wallet. A prepared swap is the same swap the click would prove (same rounding of the
 * public amount: sells use the normal sell's rounding, `includeFee` and the rounding-leftover rule; same routes, quotes
 * through the wallet's quote proxy / quote client), only proved earlier; nothing is sent before the click. Its notes
 * are reserved in memory (the quick buy and quick sell of one token may share the WHYPE gas note: only one of them is
 * ever relayed). The ticket privacy rule (minInsertsBeforeProve) is untouched: tickets stay the first choice.
 */
import { getAddress, type Address } from 'viem'
import type { QuoteKey } from './quoteBook'
import type { OpTimeline } from './timeline'
import type { SwapLimit } from './vaultWallet'

export type QuickSide = 'buy' | 'sell'

/** the subset of a prepared swap QuickTrades uses (SottoVaultWallet's Prepared, with submitWith) */
export interface QuickPrepared {
  readonly id: string
  readonly state: string
  readonly amountIn: bigint
  readonly amountOut?: bigint
  readonly minOut?: bigint
  readonly route?: string
  readonly expiresAt: number
  readonly ready: Promise<void>
  stale(): string | undefined
  /** why the click would have to prove again right now (inputs spent, root too old, ...), or undefined */
  check?(): string | undefined
  /** restored after a restart: false until a fresh quote confirmed it (see QuickTradeHost.restore) */
  readonly verified?: boolean
  verify?(): Promise<void>
  cancel(): void
  submitWith(op: OpTimeline, limit?: SwapLimit): Promise<unknown>
}

/** what identifies a side's selection (the persisted prepared swap must match it) */
export interface QuickWant {
  amount?: bigint
  bps?: number
  slippageBps?: number
  posKey?: string
  group: string
}

export interface QuickTradeHost {
  whype: Address
  prepareSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint, o: { slippageBps?: number; includeFee?: boolean; sellAll?: boolean; group: string; requoteOnBetter: false; ttlMs?: number }): QuickPrepared
  /** keep a ready prepared swap on the device (a restart takes it back with restore) */
  persist?(token: Address, side: QuickSide, p: QuickPrepared, want: QuickWant): void
  /** the kept one was used: remove it */
  forget?(token: Address, side: QuickSide): void
  /** the kept prepared swap for exactly `want`, ready (notes reserved), if it is still valid; else undefined */
  restore?(token: Address, side: QuickSide, want: QuickWant): Promise<QuickPrepared | undefined>
  /** the local position of `token` (no network): its balance and a key that changes when its notes change */
  position(token: Address): { balance: bigint; key: string }
  /** whether selling `token` now would only sell an earlier sale's rounding leftover (the click refuses that) */
  leftoverOnly?(token: Address, balance: bigint): Promise<boolean>
  /** background quotes of the prepared swaps (the staleness check reads them) */
  watch?(keys: QuoteKey[]): unknown
  unwatch?(keys: QuoteKey[]): unknown
}

export interface QuickTradeOptions {
  /** never prove one direction again in the background more often than this (default 20 s) */
  minIntervalMs?: number
  /** a token not renewed (set / renew) for this long is stopped (default 15 s, like the quote watches) */
  ttlMs?: number
  /** how often the manager looks at its prepared swaps (default 2 s) */
  tickMs?: number
  /** after a prepared swap was used, the next one waits this long (the trade lands first; default 3 s) */
  afterUseMs?: number
  /** at most this many tokens at once (default 4) */
  maxTokens?: number
  /** life of a prepared quick swap (default 10 min; renewed earlier when stale) */
  preparedTtlMs?: number
}

export interface QuickSelection {
  /** quick-buy size in WHYPE base units (null / undefined: no prepared buy) */
  buy?: bigint | null
  /** quick-sell share in basis points (10000 = 100 %; null / undefined: no prepared sell) */
  sellBps?: number | null
  slippageBps?: number
}

export interface QuickSideStatus {
  /** ready: a click relays it; preparing: being proved; waiting: none right now (nothing to sell, rate limit, error) */
  state: 'ready' | 'preparing' | 'waiting'
  amountIn?: bigint
  amountOut?: bigint
  minOut?: bigint
  route?: string
  expiresAt?: number
  /** the last preparation's error (e.g. no route), or why there is none */
  note?: string
}

export interface QuickStatus {
  token: Address
  buy: QuickSideStatus | null
  sell: QuickSideStatus | null
}

interface Slot {
  side: QuickSide
  /** buy: the WHYPE amount; sell: the share */
  amount?: bigint
  bps?: number
  slippageBps?: number
  p?: QuickPrepared
  /** sells: the position key the prepared one was made for */
  posKey?: string
  /** the QuoteBook key watched for this prepared swap */
  watched?: QuoteKey
  lastStart: number
  /** do not start before (after a use) */
  notBefore: number
  /** prepare without waiting for the rate limit (new selection, used, position changed) */
  urgent: boolean
  note?: string
  /** the kept prepared swap (restart) was looked for */
  restoreTried?: boolean
  /** that look, while it runs (true: taken back) */
  restoring?: Promise<boolean>
}

interface TokenSlots {
  token: Address
  until: number
  buy?: Slot
  sell?: Slot
}

export class QuickTrades {
  private readonly m = new Map<string, TokenSlots>()
  private timer?: ReturnType<typeof setInterval>
  private busy = false
  private readonly minIntervalMs: number
  private readonly ttlMs: number
  private readonly tickMs: number
  private readonly afterUseMs: number
  private readonly maxTokens: number
  private readonly preparedTtlMs: number
  /** prepared swaps taken back from the device after a restart (benchmarks, debug) */
  restoredCount = 0

  constructor(private readonly h: QuickTradeHost, o: QuickTradeOptions = {}, private readonly now: () => number = Date.now) {
    this.minIntervalMs = o.minIntervalMs ?? 20_000
    this.ttlMs = o.ttlMs ?? 15_000
    this.tickMs = o.tickMs ?? 2_000
    this.afterUseMs = o.afterUseMs ?? 3_000
    this.maxTokens = Math.max(1, o.maxTokens ?? 4)
    this.preparedTtlMs = o.preparedTtlMs ?? 10 * 60_000
  }

  /**
   * The quick selection for `token` (on screen now): prepare a buy of `buy` WHYPE and / or a sell of `sellBps` of the
   * position. A changed selection drops the old prepared swap and prepares the new one at once. Renews the TTL.
   */
  set(token: Address, sel: QuickSelection): QuickStatus {
    const t = getAddress(token)
    if (getAddress(this.h.whype) === t) throw new Error('quick trades are for tokens other than WHYPE')
    if (sel.buy !== undefined && sel.buy !== null && !(sel.buy > 0n)) throw new Error('quick buy size must be positive')
    if (sel.sellBps !== undefined && sel.sellBps !== null && !(Number.isInteger(sel.sellBps) && sel.sellBps >= 1 && sel.sellBps <= 10_000)) throw new Error('quick sell share must be 1..10000 bps')
    let x = this.m.get(t)
    if (!x) {
      if (this.m.size >= this.maxTokens) {
        // the token looked at longest ago goes
        const [oldest] = [...this.m.values()].sort((a, b) => a.until - b.until)
        this.stop(oldest.token)
      }
      x = { token: t, until: 0 }
      this.m.set(t, x)
    }
    x.until = this.now() + this.ttlMs
    x.buy = this.retarget(x.buy, 'buy', sel.buy ?? undefined, undefined, sel.slippageBps)
    x.sell = this.retarget(x.sell, 'sell', undefined, sel.sellBps ?? undefined, sel.slippageBps)
    this.start()
    void this.tick()
    return this.status(t)
  }

  /** keep `token` (all tokens without one) prepared for another TTL (the screen is still visible) */
  renew(token?: Address): number {
    const until = this.now() + this.ttlMs
    for (const x of this.m.values()) if (!token || x.token === getAddress(token)) x.until = until
    return this.m.size
  }

  /** stop `token` (every token without one): cancel its prepared swaps (their notes are free again) */
  stop(token?: Address) {
    for (const x of [...this.m.values()]) {
      if (token && x.token !== getAddress(token)) continue
      this.drop(x.buy)
      this.drop(x.sell)
      this.m.delete(x.token)
    }
    if (!this.m.size) this.halt()
  }

  /** the tokens kept prepared */
  tokens(): Address[] {
    return [...this.m.keys()] as Address[]
  }

  status(token: Address): QuickStatus {
    const x = this.m.get(getAddress(token))
    const side = (s?: Slot): QuickSideStatus | null => {
      if (!s) return null
      const p = s.p
      if (p?.state === 'ready' && !this.sellMoved(x!.token, s) && p.verified !== false) {
        return { state: 'ready', amountIn: p.amountIn, amountOut: p.amountOut, minOut: p.minOut, route: p.route, expiresAt: p.expiresAt }
      }
      if (p?.state === 'preparing' || (p?.state === 'ready' && p.verified === false)) return { state: 'preparing' }
      return { state: 'waiting', ...(s.note ? { note: s.note } : {}) }
    }
    return { token: getAddress(token), buy: side(x?.buy), sell: side(x?.sell) }
  }

  /**
   * The click: the ready prepared swap for exactly this trade, taken out of the manager (it is relayed by the caller),
   * or undefined (none ready, another size / share / slippage, or the position changed since it was prepared).
   */
  take(token: Address, side: QuickSide, want: { amount?: bigint; fractionBps?: number; slippageBps?: number }): QuickPrepared | undefined {
    const x = this.m.get(getAddress(token))
    const s = side === 'buy' ? x?.buy : x?.sell
    if (!x || !s?.p || !this.peek(token, side, want)) return undefined
    if (this.sellMoved(x.token, s)) {
      // made for another position (a buy landed since): never sold through; its notes are freed for the click's own
      // proof and the next look prepares the new position at once
      this.replace(s, undefined)
      s.urgent = true
      return undefined
    }
    const p = s.p
    s.p = undefined
    this.unwatch(s)
    s.urgent = true
    s.notBefore = this.now() + this.afterUseMs
    try {
      this.h.forget?.(x.token, side)
    } catch {}
    return p
  }

  /** the ready prepared swap for exactly this trade; it stays in the manager (a quote shows its minimum) */
  peek(token: Address, side: QuickSide, want: { amount?: bigint; fractionBps?: number; slippageBps?: number }): QuickPrepared | undefined {
    const x = this.m.get(getAddress(token))
    const s = side === 'buy' ? x?.buy : x?.sell
    if (!s?.p || s.p.state !== 'ready') return undefined
    if (side === 'buy' ? want.amount !== s.amount : want.fractionBps !== s.bps) return undefined
    return want.slippageBps !== undefined && want.slippageBps !== (s.slippageBps ?? 300) ? undefined : s.p
  }

  /** one look at every prepared swap (the timer calls it; tests too). At most one preparation runs at a time. */
  async tick(): Promise<void> {
    const now = this.now()
    for (const x of [...this.m.values()]) if (x.until <= now) this.stop(x.token)
    // taking back a kept prepared swap proves nothing: it never waits behind a preparation that runs (e.g. one for the
    // previous selection after a page reload)
    if (this.h.restore) {
      for (const x of this.m.values()) {
        for (const s of [x.buy, x.sell]) {
          if (s && !s.p && !s.restoreTried && s.notBefore <= now) void this.tryRestore(x, s).catch(() => false)
        }
      }
    }
    if (this.busy) return
    const work = this.next(now)
    if (!work) return
    this.busy = true
    try {
      await this.prepare(work.x, work.s)
    } finally {
      this.busy = false
    }
  }

  /** the slot to prepare now, or undefined */
  private next(now: number): { x: TokenSlots; s: Slot } | undefined {
    let pick: { x: TokenSlots; s: Slot } | undefined
    for (const x of this.m.values()) {
      for (const s of [x.buy, x.sell]) {
        if (!s || s.notBefore > now) continue
        let need = false
        let urgent = s.urgent
        const p = s.p
        if (!p) {
          need = true
          // nothing to sell before, a position now (a buy landed): at once
          if (s.side === 'sell' && s.posKey !== undefined && this.h.position(x.token).key !== s.posKey) urgent = true
        } else if (p.state === 'preparing') continue
        else if (p.state !== 'ready') need = true
        else if (this.sellMoved(x.token, s) || p.check?.()) {
          // the position changed, or it cannot be relayed as it is (e.g. the start-up sync showed its notes spent)
          need = true
          urgent = true
        } else if (p.stale()) need = true
        if (!need) continue
        if (!urgent && now - s.lastStart < this.minIntervalMs) continue
        // urgent ones first, then the one waiting longest
        if (!pick || (urgent && !pick.s.urgent) || (urgent === pick.s.urgent && s.lastStart < pick.s.lastStart)) pick = { x, s }
      }
    }
    return pick
  }

  private async prepare(x: TokenSlots, s: Slot) {
    const old = s.p
    s.urgent = false
    s.lastStart = this.now()
    s.note = undefined
    let amount: bigint
    let posKey: string | undefined
    if (s.side === 'buy') amount = s.amount!
    else {
      const pos = this.h.position(x.token)
      posKey = pos.key
      amount = (pos.balance * BigInt(s.bps!)) / 10_000n
      if (amount <= 0n) {
        this.replace(s, undefined)
        s.posKey = posKey
        s.note = 'nothing to sell'
        return
      }
      if (this.h.leftoverOnly && (await this.h.leftoverOnly(x.token, pos.balance).catch(() => false))) {
        this.replace(s, undefined)
        s.posKey = posKey
        s.note = 'only a rounding leftover'
        return
      }
    }
    if (this.slotOf(x.token, s.side) !== s) return // stopped or retargeted meanwhile
    const [tokenIn, tokenOut] = s.side === 'buy' ? [this.h.whype, x.token] : [x.token, this.h.whype]
    const want: QuickWant = { group: `quick:${x.token}`, ...(s.side === 'buy' ? { amount: s.amount } : { bps: s.bps, posKey }), ...(s.slippageBps !== undefined ? { slippageBps: s.slippageBps } : {}) }
    // after a restart: the prepared swap kept on the device for exactly this selection, when still valid
    if (!s.p && this.h.restore && (await (s.restoring ?? (s.restoreTried ? Promise.resolve(false) : this.tryRestore(x, s, posKey, want))))) return
    let p: QuickPrepared
    try {
      // the same amount handling as buyFast / sellFast's fallback: a buy rounds amountIn like every swap, a sell takes
      // the relayer fee out of the amount when no gas note pays it and is rounded (privacy audit #3)
      p = this.h.prepareSwap(tokenIn, tokenOut, amount, {
        ...(s.slippageBps !== undefined ? { slippageBps: s.slippageBps } : {}),
        ...(s.side === 'sell' ? { includeFee: true, sellAll: s.bps === 10_000 } : {}),
        group: `quick:${x.token}`,
        requoteOnBetter: false,
        ttlMs: this.preparedTtlMs,
      })
    } catch (e) {
      s.note = (e as Error)?.message?.slice(0, 160)
      return
    }
    // the old one stays usable for a click until the new one is ready, but only for the position IT was made for: the
    // slot's position key changes with the proof, not when the new preparation starts (final mainnet run 2026-12-02:
    // after a second buy, "sell all" was relayed through the old proof while the new position was still being proved)
    if (s.p === undefined) s.posKey = posKey
    try {
      await p.ready
    } catch (e) {
      s.note = (e as Error)?.message?.slice(0, 160)
      p.cancel()
      if (this.slotOf(x.token, s.side) === s && s.p === old && old && old.state !== 'ready') this.replace(s, undefined)
      return
    }
    if (this.slotOf(x.token, s.side) !== s || p.state !== 'ready') {
      p.cancel()
      return
    }
    this.replace(s, p)
    s.posKey = posKey
    this.watchFor(s, tokenIn, tokenOut, p)
    try {
      this.h.persist?.(x.token, s.side, p, want)
    } catch {}
  }

  /** look once for the prepared swap kept on the device for this slot's selection; true when it was taken back */
  private tryRestore(x: TokenSlots, s: Slot, posKey?: string, want?: QuickWant): Promise<boolean> {
    if (s.restoreTried) return s.restoring ?? Promise.resolve(false)
    s.restoreTried = true
    const run = (async () => {
      if (s.side === 'sell' && posKey === undefined) posKey = this.h.position(x.token).key
      want ??= { group: `quick:${x.token}`, ...(s.side === 'buy' ? { amount: s.amount } : { bps: s.bps, posKey }), ...(s.slippageBps !== undefined ? { slippageBps: s.slippageBps } : {}) }
      const r = await this.h.restore!(x.token, s.side, want).catch(() => undefined)
      if (!r) return false
      if (this.slotOf(x.token, s.side) !== s || s.p) {
        r.cancel()
        return false
      }
      this.restoredCount++
      s.posKey = posKey
      const [tokenIn, tokenOut] = s.side === 'buy' ? [this.h.whype, x.token] : [x.token, this.h.whype]
      this.replace(s, r)
      this.watchFor(s, tokenIn, tokenOut, r)
      void r.verify?.().catch(() => {})
      return true
    })()
    s.restoring = run
    void run.finally(() => {
      if (s.restoring === run) s.restoring = undefined
    }).catch(() => {})
    return run
  }

  /** background quotes for this exact swap: its staleness check compares against them */
  private watchFor(s: Slot, tokenIn: Address, tokenOut: Address, p: QuickPrepared) {
    const key: QuoteKey = { tokenIn, tokenOut, amountIn: p.amountIn, adapter: 'swap' }
    s.watched = key
    try {
      void Promise.resolve(this.h.watch?.([key])).catch(() => {})
    } catch {}
  }

  private slotOf(token: Address, side: QuickSide): Slot | undefined {
    const x = this.m.get(token)
    return side === 'buy' ? x?.buy : x?.sell
  }

  /** the position a prepared sell was made for changed (a buy landed, a part was sold elsewhere) */
  private sellMoved(token: Address, s: Slot): boolean {
    if (s.side !== 'sell' || s.posKey === undefined) return false
    return this.h.position(token).key !== s.posKey
  }

  /** the selection of one side: unchanged keeps the slot, changed drops its prepared swap and prepares at once */
  private retarget(s: Slot | undefined, side: QuickSide, amount: bigint | undefined, bps: number | undefined, slippageBps: number | undefined): Slot | undefined {
    const want = side === 'buy' ? amount : bps
    if (want === undefined) {
      this.drop(s)
      return undefined
    }
    if (s && s.amount === amount && s.bps === bps && s.slippageBps === slippageBps) return s
    this.drop(s)
    return { side, amount, bps, slippageBps, lastStart: 0, notBefore: 0, urgent: true }
  }

  private replace(s: Slot, p: QuickPrepared | undefined) {
    const old = s.p
    if (old && old !== p) old.cancel()
    this.unwatch(s)
    s.p = p
  }

  private drop(s: Slot | undefined) {
    if (!s) return
    s.p?.cancel()
    s.p = undefined
    this.unwatch(s)
  }

  private unwatch(s: Slot) {
    if (!s.watched) return
    const k = s.watched
    s.watched = undefined
    try {
      this.h.unwatch?.([k])
    } catch {}
  }

  private start() {
    if (this.timer || !this.m.size || this.tickMs <= 0) return
    this.timer = setInterval(() => void this.tick().catch(() => {}), this.tickMs)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private halt() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
}
