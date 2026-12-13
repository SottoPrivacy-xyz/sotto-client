import { getAddress, isAddressEqual, type Address } from 'viem'
import type { Route } from './uniswap'

/**
 * Independent price check of the route a swap / ticket order is about to be proved or signed for
 * (security review 3, M-3).
 *
 * Wallets read every route quote through ONE operator server (the keeper's quote proxy, privacy audit #4), so that
 * server, its RPC key or its upstream could understate every venue's `amountOut`; `minOut` would follow and the swap
 * could be sandwiched. Before calldata is built for a route, its `amountOut` is compared with a lower bound computed
 * from a SECOND, independent source: the wallet's own Elysium RPC (the public Kinetiq RPC by default, or the RPC the
 * user chose), which the keeper does not control.
 *
 * Privacy: the independent reads never carry the user's amount. They quote the pair's on-chain venues at a FIXED
 * ladder of reference amounts (the same for every user and every trade size: 0.025 · 4^k HYPE, 1 · 4^k USDC; other
 * input tokens use the outputs of the WHYPE ladder), so the RPC learns that someone looks at this pair, as with a
 * pool-state read, but nothing about how much or for whom. No recipient, no adapter, no note data. A token without a WHYPE
 * venue (EQNVDA trades only against USDC) takes its ladder from the outputs of the USDC ladder instead.
 *
 * Bound: an AMM venue's exact-input output out(a) is increasing and concave in a, with out(0) = 0. For a between two
 * ladder points a1 < a < a2 the chord is below the curve: out(a) >= out(a1) + (out(a2) - out(a1)) (a - a1) / (a2 - a1);
 * below the first point the chord from the origin; above the last point out(a) >= out(last). The bound is taken per
 * venue (concavity holds per venue, not for their maximum) and the best venue's bound is used: the selected route
 * of an honest quote is the best one, so it is at least that bound. The check refuses when
 *   route.amountOut < bound · (1 − tolerance),  tolerance = max(slippage / 2, 0.5 %)
 * after re-reading the ladder once if the cached one was not fresh, so a price that just moved is not refused.
 * A pair without a venue of its own is bounded through WHYPE (viaWhype), else through USDC (EQNVDA <-> WHYPE: EQNVDA only
 * has a USDC pool); one with no independently quotable venue any way (e.g. KyberSwap-only) is refused by default
 * (`unverified: 'refuse'`).
 */
export class PriceCheckError extends Error {
  readonly code = 'PRICE_CHECK'
  constructor(message: string, readonly detail: { quoted: bigint; bound: bigint; toleranceBps: number; reason: 'diverged' | 'unverified' | 'unavailable' }) {
    super(message)
    this.name = 'PriceCheckError'
  }
}

export const isPriceCheckError = (e: unknown): e is PriceCheckError => (e as { code?: string })?.code === 'PRICE_CHECK'

/** quotes of every independently quotable venue at one amount: venue key -> amountOut (0 / missing = no route) */
export type VenueQuotes = Map<string, bigint>

export interface PriceGuardOptions {
  /** on-chain venues of the pair at `amountIn` (net of the adapter fee, like Route.amountIn), from the independent client */
  quote: (tokenIn: Address, tokenOut: Address, amountIn: bigint) => Promise<VenueQuotes>
  whype: Address
  usdc?: Address
  /** ladder of reference amounts for tokenIn = WHYPE (default 0.025 · 4^k HYPE, k = 0..8) */
  hypeLadder?: bigint[]
  /** ladder for tokenIn = USDC (default 1 · 4^k USDC with 6 decimals, k = 0..8) */
  usdcLadder?: bigint[]
  /** how long a ladder reading is reused (default 30 s); older readings are re-read before a refusal */
  ttlMs?: number
  /** readings younger than this are not re-read on a mismatch (default 2 s) */
  freshMs?: number
  /**
   * a reading older than ttlMs but younger than this still decides a check that it PASSES (stale-while-revalidate):
   * a new reading is started in the background, the click does not wait for it (a cold ladder read takes 7-9 s on
   * the public RPC, measured 2026-12-11). A check the old reading would refuse is always re-read first. Default 60 s:
   * the window in which a price that rose since could let a quote below the new price pass (bounded by that move).
   */
  staleMs?: number
  /** minimum tolerance in bps (default 50) */
  minToleranceBps?: number
  /** a pair without any independently quotable venue: refuse (default) or let it through */
  unverified?: 'refuse' | 'allow'
  now?: () => number
}

type Curve = { venues: Map<string, { a: bigint; out: bigint }[]>; at: number }

const HYPE = 10n ** 18n
const ladder = (unit: bigint, n = 9) => Array.from({ length: n }, (_, k) => unit * 4n ** BigInt(k))

/** lower bound of out(a) for one venue from its points (sorted by a, out > 0), by concavity + monotonicity */
export function concaveLowerBound(points: { a: bigint; out: bigint }[], a: bigint): bigint {
  const ps = points.filter((p) => p.out > 0n && p.a > 0n).sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : 0))
  if (!ps.length || a <= 0n) return 0n
  let lo = { a: 0n, out: 0n }
  for (const p of ps) {
    if (a === p.a) return p.out
    if (a < p.a) return lo.out + ((p.out - lo.out) * (a - lo.a)) / (p.a - lo.a)
    lo = p
  }
  return lo.out // above the last point: increasing
}

export class PriceGuard {
  private readonly cache = new Map<string, Curve>()
  private readonly inflight = new Map<string, Promise<Curve>>()
  private readonly o: Required<Omit<PriceGuardOptions, 'usdc'>> & { usdc?: Address }

  constructor(o: PriceGuardOptions) {
    this.o = {
      hypeLadder: ladder(HYPE / 40n), // 0.025 HYPE .. 1638 HYPE
      usdcLadder: ladder(10n ** 6n), // 1 .. 65,536 USDC
      ttlMs: 30_000, freshMs: 2_000, staleMs: 60_000, minToleranceBps: 50, unverified: 'refuse', now: Date.now,
      ...o,
    }
  }

  toleranceBps(slippageBps: number): number {
    return Math.max(this.o.minToleranceBps, Math.floor(slippageBps / 2))
  }

  /** the ladder of reference amounts for tokenIn (never derived from the user's amount) */
  private async ladderOf(tokenIn: Address): Promise<bigint[]> {
    if (isAddressEqual(tokenIn, this.o.whype)) return this.o.hypeLadder
    if (this.o.usdc && isAddressEqual(tokenIn, this.o.usdc)) return this.o.usdcLadder
    // another token: what the WHYPE ladder buys of it (best venue per point), rounded to 2 significant digits; a token
    // with no WHYPE venue (EQNVDA: only a USDC pool): what the USDC ladder buys of it
    const pts = await this.bought(this.o.whype, this.o.hypeLadder, tokenIn)
    return pts.length || !this.o.usdc ? pts : this.bought(this.o.usdc, this.o.usdcLadder, tokenIn)
  }

  /** what each point of `ladder` (in `base`) buys of `token`, best venue, rounded to 2 significant digits */
  private async bought(base: Address, ladder: bigint[], token: Address): Promise<bigint[]> {
    const buy = await this.curve(base, token)
    const pts: bigint[] = []
    for (const a of ladder) {
      let best = 0n
      for (const ps of buy.venues.values()) for (const p of ps) if (p.a === a && p.out > best) best = p.out
      if (best > 0n) pts.push(roundSig(best))
    }
    return [...new Set(pts)]
  }

  private async read(tokenIn: Address, tokenOut: Address): Promise<Curve> {
    const amounts = await this.ladderOf(tokenIn)
    const venues = new Map<string, { a: bigint; out: bigint }[]>()
    const quotes = await Promise.all(amounts.map((a) => this.o.quote(tokenIn, tokenOut, a).catch(() => new Map() as VenueQuotes)))
    quotes.forEach((q, i) => {
      for (const [k, out] of q) {
        if (out <= 0n) continue
        const list = venues.get(k) ?? []
        list.push({ a: amounts[i], out })
        venues.set(k, list)
      }
    })
    return { venues, at: this.o.now() }
  }

  /** the pair's ladder reading (cached for ttlMs; one read at a time per pair) */
  curve(tokenIn: Address, tokenOut: Address, maxAgeMs = this.o.ttlMs): Promise<Curve> {
    const key = `${getAddress(tokenIn)}:${getAddress(tokenOut)}`
    const c = this.cache.get(key)
    if (c && this.o.now() - c.at <= maxAgeMs) return Promise.resolve(c)
    const running = this.inflight.get(key)
    if (running) return running
    const p = this.read(tokenIn, tokenOut)
      // a reading without any venue is not kept: it is what a failed RPC read looks like (every quote call caught)
      .then((r) => { if (r.venues.size) this.cache.set(key, r); else this.cache.delete(key); return r })
      .finally(() => this.inflight.delete(key))
    this.inflight.set(key, p)
    return p
  }

  /**
   * warm the pair's reading (a quote is on screen, the quote book / quick trades watch a pair). `background`: the
   * pair is only shown (a list row, a token page, a chosen swap pair): read one such pair at a time, after the reads
   * of quotes and clicks, which never wait behind it; a pair whose reading is younger than ttlMs is not read again.
   */
  prefetch(tokenIn: Address, tokenOut: Address, o: { background?: boolean } = {}): void {
    if (!o.background) {
      void this.curve(tokenIn, tokenOut).catch(() => {})
      return
    }
    const key = `${getAddress(tokenIn)}:${getAddress(tokenOut)}`
    const c = this.cache.get(key)
    if ((c && this.o.now() - c.at <= this.o.ttlMs) || this.inflight.has(key) || this.queued.has(key)) return
    // the newest shown pairs first; an old backlog is dropped (the screen moved on)
    this.queued.set(key, [tokenIn, tokenOut])
    while (this.queued.size > 16) this.queued.delete(this.queued.keys().next().value!)
    void this.drain()
  }

  /** pairs shown, waiting for their background reading */
  private readonly queued = new Map<string, [Address, Address]>()
  private draining = false

  private async drain() {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queued.size) {
        // a click's or a quote's reading is running: wait (they need the RPC's budget more)
        if (this.inflight.size) {
          await Promise.allSettled([...this.inflight.values()])
          continue
        }
        const [key, [a, b]] = [...this.queued.entries()].pop()!
        this.queued.delete(key)
        await this.curve(a, b).catch(() => {})
      }
    } finally {
      this.draining = false
    }
  }

  /** the independent lower bound of what `amountIn` (net) of tokenIn should give (0 = no venue) */
  static bound(c: Curve, amountIn: bigint): bigint {
    let best = 0n
    for (const ps of c.venues.values()) {
      const b = concaveLowerBound(ps, amountIn)
      if (b > best) best = b
    }
    return best
  }

  /**
   * The bound through WHYPE for a pair without a venue of its own (USDC -> UBTC, a stock -> USDC, ...): the first leg's
   * bound fed into the second leg's. Each leg's bound is below that leg's best output and the second leg is increasing,
   * so the composition is below what tokenIn -> WHYPE -> tokenOut gives, which the best route gives at least.
   * 0 when either side is WHYPE or a leg has no venue.
   */
  private async viaWhype(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<bigint> {
    return this.via(this.o.whype, tokenIn, tokenOut, amountIn)
  }

  /** viaWhype through another middle token (USDC); 0 when either side is `w` or a leg has no venue */
  private async via(w: Address, tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<bigint> {
    if (isAddressEqual(tokenIn, w) || isAddressEqual(tokenOut, w)) return 0n
    const mid = PriceGuard.bound(await this.curve(tokenIn, w), amountIn)
    if (mid === 0n) return 0n
    return PriceGuard.bound(await this.curve(w, tokenOut), mid)
  }

  /** throws PriceCheckError unless `route.amountOut` is within tolerance of the independent bound */
  async check(route: Route, slippageBps: number): Promise<{ bound: bigint; toleranceBps: number }> {
    const tol = this.toleranceBps(slippageBps)
    const ok = (bound: bigint) => route.amountOut * 10_000n >= bound * BigInt(10_000 - tol)
    let c: Curve
    try {
      const key = `${getAddress(route.tokenIn)}:${getAddress(route.tokenOut)}`
      const held = this.cache.get(key)
      const age = held ? this.o.now() - held.at : Infinity
      if (held && age > this.o.ttlMs && age <= this.o.staleMs) {
        // stale but recent: decide on it when it passes, refresh behind the click (a refusal below re-reads first)
        this.prefetch(route.tokenIn, route.tokenOut)
        c = held
      } else c = await this.curve(route.tokenIn, route.tokenOut)
    } catch {
      throw new PriceCheckError('Price check: the independent on-chain quote is unavailable (your RPC); the trade was not sent', { quoted: route.amountOut, bound: 0n, toleranceBps: tol, reason: 'unavailable' })
    }
    let bound = PriceGuard.bound(c, route.amountIn)
    // a mismatch with an older reading, or no venue yet: read again before refusing (the price may have just moved)
    // no venue at all is read again even when fresh (final mainnet run 2026-12-02: one transient RPC failure of every
    // ladder read refused a HYPE -> USDC swap; the next click went through)
    if (bound === 0n || (!ok(bound) && this.o.now() - c.at > this.o.freshMs)) {
      c = await this.curve(route.tokenIn, route.tokenOut, 0).catch(() => c)
      bound = PriceGuard.bound(c, route.amountIn)
    }
    // no venue of the pair itself: through WHYPE (tokenIn -> WHYPE -> tokenOut), see viaWhype
    if (bound === 0n) bound = await this.viaWhype(route.tokenIn, route.tokenOut, route.amountIn).catch(() => 0n)
    // nor through WHYPE: through USDC (a stock that trades only against USDC, e.g. EQNVDA <-> WHYPE)
    if (bound === 0n && this.o.usdc) bound = await this.via(this.o.usdc, route.tokenIn, route.tokenOut, route.amountIn).catch(() => 0n)
    if (bound === 0n) {
      if (this.o.unverified === 'allow') return { bound, toleranceBps: tol }
      throw new PriceCheckError('Price check: no on-chain venue of this pair could be quoted independently; the trade was not sent', { quoted: route.amountOut, bound, toleranceBps: tol, reason: 'unverified' })
    }
    if (!ok(bound))
      throw new PriceCheckError(
        `Price check: the quote (${route.amountOut}) is more than ${tol / 100}% below the independent on-chain price (at least ${bound}); the trade was not sent`,
        { quoted: route.amountOut, bound, toleranceBps: tol, reason: 'diverged' },
      )
    return { bound, toleranceBps: tol }
  }
}

/** x rounded down to 2 significant decimal digits (ladder points that do not echo exact on-chain amounts) */
export function roundSig(x: bigint, digits = 2): bigint {
  const s = x.toString()
  if (s.length <= digits) return x
  const p = 10n ** BigInt(s.length - digits)
  return (x / p) * p
}
