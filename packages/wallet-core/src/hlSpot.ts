/**
 * Hyperliquid SPOT from the private balance. Spot shares the perps one-time account (perps.ts, PERPS-A.md): one account
 * per session, funded privately from the pool, returned to it as USDC. Standard account mode keeps the account's spot
 * and perps balances apart; USDC moves between them with `usdClassTransfer` (a spot buy pulls it from the perps
 * balance, a perps order pulls free spot USDC, a return gathers both), so the user sees one USDC balance.
 *
 * Swap into a spot token from the extension's swap screen, in the same stages as perps funding:
 *
 *   1. fund      (only when the trading account lacks USDC) a STANDARD funding (100 / 500 / 1,000 / 5,000 USDC) of the
 *                one-time Hyperliquid account from the private balance: PerpsService.fundQuote / fund (vault -> perps
 *                bridge -> Relay -> HyperCore). Odd sizes are never used: they would make the funding stand out.
 *   2. buy       a market spot order for the USD amount: PerpsService.orderPreview / confirmOrder. The service moves the
 *                USDC it needs from the perps balance to the spot balance first (usdClassTransfer, standard account
 *                mode), so no separate step is needed.
 *
 * The site's spot panel (Swap -> Hyperliquid spot) goes through Sotto Connect instead: sotto_perpsFund, then
 * sotto_perpsOrder on a spot coin (PerpsService.spotOrder: spot-only checks, sells sized in tokens and capped at the
 * free balance), sotto_perpsCancel, sotto_perpsWithdraw ({ all: true } sells every spot token and returns the USDC).
 *
 * The account is public on Hyperliquid (PERPS_PUBLIC_NOTE); what is bought stays on that account until it is sold
 * and returned with "Withdraw to private balance". Pure logic here (test/hlSpot.test.ts); the services run the steps.
 */
import { PERPS_PUBLIC_NOTE, type OrderRequest } from './perps'

export interface HlSpotStatusLike {
  available?: boolean
  funding: { ok: boolean; reason?: string }
  nominals: string[]
  active: { index: number; address: string; headroom: string } | null
  summary?: {
    perps?: { dex: string; withdrawable: number }[]
    spot?: { coin: string; total: number; hold: number }[]
  } | null
}

export type HlSpotStep =
  | { kind: 'fund'; amount: string; newAccount: boolean }
  | { kind: 'buy'; coin: string; usd: number }

export type HlSpotPlan =
  | { ok: true; steps: HlSpotStep[]; freeUsdc: number; publicNote: string }
  | { ok: false; reason: string; freeUsdc: number; publicNote: string }

/** fees between the private balance and the account (bridge 0.05 %, keeper, Relay) + Hyperliquid's new-account fee */
const FUNDING_LOSS = 0.01
const FUNDING_FIXED_USD = 2
/** the market order's slippage allowance the service reserves on the spot balance */
const SPOT_SLIPPAGE = 0.01
/** a sell up to this much above the free balance (a "max" typed in USD at a moving price) sells the whole balance */
export const SPOT_SELL_TOLERANCE = 0.01

/** free USDC on the account: main perps withdrawable + spot USDC not on hold */
export function freeUsdc(st: HlSpotStatusLike): number {
  const main = st.summary?.perps?.find((p) => p.dex === '')?.withdrawable ?? 0
  const usdc = st.summary?.spot?.find((b) => b.coin === 'USDC')
  return Math.max(0, main) + Math.max(0, usdc ? usdc.total - usdc.hold : 0)
}

export function planHlSpotBuy(st: HlSpotStatusLike, coin: string, usd: number): HlSpotPlan {
  const free = st.active ? freeUsdc(st) : 0
  const base = { freeUsdc: free, publicNote: PERPS_PUBLIC_NOTE }
  if (st.available === false) return { ok: false, reason: 'Hyperliquid is not available on this network', ...base }
  if (!(usd > 0) || !Number.isFinite(usd)) return { ok: false, reason: 'Enter an amount in USD', ...base }
  if (usd < 10) return { ok: false, reason: 'Hyperliquid takes orders from $10', ...base }
  const need = usd * (1 + SPOT_SLIPPAGE) + 0.01
  const buy: HlSpotStep = { kind: 'buy', coin, usd }
  if (free >= need) return { ok: true, steps: [buy], ...base }
  if (!st.funding.ok) return { ok: false, reason: st.funding.reason ?? 'Funding from the private balance is not available', ...base }
  const headroom = st.active ? Number(st.active.headroom) : Infinity
  const nominal = st.nominals
    .map(Number)
    .sort((a, b) => a - b)
    .find((n) => n <= headroom && free + n * (1 - FUNDING_LOSS) - FUNDING_FIXED_USD >= need)
  if (nominal === undefined) {
    const max = Math.max(...st.nominals.map(Number).filter((n) => n <= headroom), 0)
    return {
      ok: false,
      reason: max
        ? `Too large for one funding: up to about $${Math.floor(free + max * (1 - FUNDING_LOSS) - FUNDING_FIXED_USD).toLocaleString('en-US')} now`
        : 'This trading account is at its funding cap. End the session in Perps to start a new account.',
      ...base,
    }
  }
  return { ok: true, steps: [{ kind: 'fund', amount: String(nominal), newAccount: !st.active }, buy], ...base }
}

// ------------------------------------------------------------------ spot trading (site panel, Sotto Connect)

/**
 * A Hyperliquid spot coin id: `@<pair index>` (most pairs) or `BASE/QUOTE` (canonical pairs such as PURR/USDC). Perp
 * ids never contain `@` or `/` (main dex `BTC`, HIP-3 `xyz:TSLA`).
 */
export const isSpotCoin = (coin: string): boolean => /^@\d{1,6}$/.test(coin) || /^[A-Za-z0-9._-]{1,20}\/[A-Za-z0-9._-]{1,20}$/.test(coin)

export interface HlSpotBalanceRow {
  /** token name as Hyperliquid's spot clearinghouse names it ('USDC', 'HYPE', 'PURR', 'UBTC') */
  coin: string
  total: number
  /** on hold for resting sell orders (or buy orders, for USDC) */
  hold: number
  /** total - hold */
  free: number
  /** at the pair's mid price (USDC = 1) */
  usdValue: number
  /** the coin id of the token's USDC market ('@107'), null when it has none (it cannot be sold here) */
  pair: string | null
}

export interface HlSpotView {
  /** the one-time account (public on Hyperliquid), null before the first funding */
  account: string | null
  /** USDC on the spot balance */
  usdc: { total: number; hold: number; free: number }
  /** USDC free on the main perps balance (moved to spot when a buy needs it) */
  perpsWithdrawable: number
  /** what a buy can spend: free spot USDC + free main perps USDC */
  buyingPower: number
  /** non-USDC tokens, largest value first */
  tokens: HlSpotBalanceRow[]
  /** resting spot orders only */
  openOrders: { coin: string; oid: number; side: 'buy' | 'sell'; limitPx: number; size: number; origSize: number; timestamp: number }[]
  /** USD value of the spot tokens */
  tokensUsd: number
  exposureUsd: number
  notionalCapUsd: number
}

interface SummaryLike {
  address?: string
  perps?: { dex: string; withdrawable: number }[]
  spot?: { coin: string; total: number; hold: number; usdValue: number }[]
  openOrders?: { coin: string; oid: number; side: 'buy' | 'sell'; limitPx: number; size: number; origSize?: number; timestamp: number; isTrigger?: boolean }[]
  exposureUsd?: number
}

/**
 * The spot side of an account summary (HlTrader.summary), for the spot panel. `pairOf(token)` names the token's USDC
 * market (HlMarkets.spotPairOf), `isSpot(coin)` tells spot orders from perps orders (default: the coin id's form).
 */
export function spotView(
  summary: SummaryLike | null | undefined,
  o: { account: string | null; notionalCapUsd: number; pairOf: (token: string) => string | undefined; isSpot?: (coin: string) => boolean },
): HlSpotView {
  const isSpot = o.isSpot ?? isSpotCoin
  const spot = summary?.spot ?? []
  const u = spot.find((b) => b.coin === 'USDC')
  const usdc = { total: u?.total ?? 0, hold: u?.hold ?? 0, free: Math.max(0, (u?.total ?? 0) - (u?.hold ?? 0)) }
  const perpsWithdrawable = Math.max(0, summary?.perps?.find((p) => p.dex === '')?.withdrawable ?? 0)
  const tokens = spot
    .filter((b) => b.coin !== 'USDC' && b.total > 0)
    .map((b) => ({ coin: b.coin, total: b.total, hold: b.hold, free: Math.max(0, b.total - b.hold), usdValue: b.usdValue, pair: o.pairOf(b.coin) ?? null }))
    .sort((a, b) => b.usdValue - a.usdValue)
  return {
    account: o.account,
    usdc,
    perpsWithdrawable,
    buyingPower: usdc.free + perpsWithdrawable,
    tokens,
    openOrders: (summary?.openOrders ?? [])
      .filter((x) => !x.isTrigger && isSpot(x.coin))
      .map((x) => ({ coin: x.coin, oid: x.oid, side: x.side, limitPx: x.limitPx, size: x.size, origSize: x.origSize ?? x.size, timestamp: x.timestamp })),
    tokensUsd: tokens.reduce((a, t) => a + t.usdValue, 0),
    exposureUsd: summary?.exposureUsd ?? 0,
    notionalCapUsd: o.notionalCapUsd,
  }
}

/**
 * Check a spot order request before anything is signed: spot only, no leverage / TP / SL / reduce-only (perps terms),
 * and a sell no larger than the free token balance. A sell up to SPOT_SELL_TOLERANCE above it ("max" in USD at a price
 * that moved) sells exactly the free balance. Returns the request to place: sells are always sized in tokens.
 * `px` = the price a USD-sized sell is converted at (the limit price, or the current mid).
 */
export function checkSpotOrder(
  r: OrderRequest,
  m: { kind: 'perp' | 'spot'; name: string; base?: string },
  o: { freeBase: number; px?: number },
): OrderRequest {
  if (m.kind !== 'spot') throw new Error(`${m.name} is not a spot market`)
  if (r.reduceOnly) throw new Error('Reduce-only is for perps; a spot sell simply sells tokens you hold')
  if (r.tp || r.sl) throw new Error('Take profit / stop loss are for perps only')
  if (r.leverage !== undefined && r.leverage !== 1) throw new Error('Spot has no leverage')
  const { leverage: _l, marginMode: _m, ...rest } = r
  if (r.side === 'buy') return rest
  const token = m.base ?? m.name.split('/')[0]
  const free = o.freeBase
  if (!(free > 0)) throw new Error(`No ${token} to sell on this account`)
  const typed = Number(String(r.size).trim().replace(/,/g, ''))
  if (!(typed > 0) || !Number.isFinite(typed)) throw new Error('Enter a valid size')
  let size: number
  if (r.sizeIn === 'coin') size = typed
  else {
    if (!(o.px !== undefined && o.px > 0 && Number.isFinite(o.px))) throw new Error(`No price for ${m.name}`)
    size = typed / o.px
  }
  if (size > free * (1 + 1e-9)) {
    if (size > free * (1 + SPOT_SELL_TOLERANCE)) throw new Error(`Only ${trim(free)} ${token} can be sold (the rest is on hold or not on this account)`)
    size = free
  }
  return { ...rest, size: trim(size), sizeIn: 'coin' }
}

/** a decimal string without exponent or float noise (10 significant decimals are below every lot size) */
const trim = (n: number) => n.toFixed(10).replace(/\.?0+$/, '')
