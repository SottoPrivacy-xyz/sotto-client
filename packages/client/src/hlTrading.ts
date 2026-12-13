/**
 * Trading from a funded one-time HyperCore account ("variant A").
 *
 * Every user trades from their OWN one-time Hyperliquid account (a secp256k1 key derived from the Sotto spending key,
 * see hlAccounts.ts), funded privately from the vault by the money path. Hyperliquid margins, liquidates and covers
 * shortfalls itself; Sotto holds no pooled risk. Every action is signed on the device with that account's key (no
 * agent / API wallet), and every request goes to Hyperliquid through our stateless proxy (services/hl-proxy), so
 * Hyperliquid never sees the user's IP.
 *
 *   const hl = new HyperliquidClient({ api: 'https://hl-proxy.example' })        // proxy URL = API base
 *   const markets = await loadMarkets(hl)                                          // main perps + HIP-3 + spot
 *   markets.liquid()                                                               // what the UI lists
 *   const t = new HlTrader({ client: hl, account, markets, builder: { address: BUILDER } })
 *   await t.setup()                                                                // standard mode + builder fee
 *   await t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market', tp: { triggerPx: 4000 } })
 *   await t.summary()                                                              // positions, margin, PnL, orders
 *
 * Our fee is a Hyperliquid builder code: `builder: { b, f }` on every order (f in tenths of a basis point, 25 = 0.025 %),
 * approved once per account with approveBuilderFee. Every order is checked against the per-account notional cap.
 */
import type { Address, Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { HyperliquidClient, signL1Action, signUserSignedAction, floatToWire, nextNonce, type HlUserSignedType, type Tif } from './hyperliquid'
import { HlMarketPinError, assertPinnedMarket, verifyMarketPins } from './hlAssetPins'
import { parseOutcomeCoin } from './hlOutcomeMeta'

export * from './hlAssetPins'

// ------------------------------------------------------------------ constants

export const HL_TRADING = {
  /** our fee: 0.025 % of notional = 2.5 bp = 25 tenths of a basis point (owner decision) */
  builderFeeTenthsBps: 25,
  /** Hyperliquid's caps on builder fees (docs: builder codes): 0.1 % on perps, 1 % on spot, in tenths of a bp */
  builderFeeCapTenthsBps: { perp: 100, spot: 1000 },
  /** per-account notional cap at launch (owner decision); orders that would exceed it are refused */
  notionalCapUsd: 5000,
  /** default slippage bound of market orders and market triggers (the official SDK uses 5 %) */
  slippage: 0.05,
  /**
   * market orders are refused when the mid they are priced from is further than this from the market's markPx or
   * oraclePx (read fresh from metaAndAssetCtxs): a proxy that lies about one of them is caught by the other (M-6)
   */
  maxPriceDeviation: 0.05,
  /** Hyperliquid's minimum order value (orders below are rejected by the exchange) */
  minOrderUsd: 10,
  /** default "liquid" thresholds (OWNER DECISION pending) */
  liquidity: { perpMinDayVolumeUsd: 1_000_000, perpMinOpenInterestUsd: 250_000, spotMinDayVolumeUsd: 250_000 },
  /** collateral the UI trades with: USDC only (only USDC leaves Hyperliquid, owner decision) */
  collateral: ['USDC'],
  maxPxDecimals: { perp: 6, spot: 8 },
  spotAssetOffset: 10_000,
  hip3AssetOffset: 100_000,
  hip3DexStride: 10_000,
} as const

/** "0.025%" for 25 tenths of a bp (the maxFeeRate string of approveBuilderFee) */
export const builderFeeRate = (tenthsBps: number) => `${floatToWire(tenthsBps / 1000)}%`
/** "0.025%" -> 25 */
export const parseBuilderFeeRate = (rate: string) => Math.round(Number(rate.replace('%', '')) * 1000)

export interface BuilderConfig {
  /** the builder address that receives the fee (OWNER DECISION: must hold >= 100 USDC perps value, standard mode) */
  address: Address
  /** fee in tenths of a basis point, default 25 (0.025 %) */
  feeTenthsBps?: number
}

// ------------------------------------------------------------------ markets

export type MarketKind = 'perp' | 'spot'
/** 'cross' = cross or isolated allowed; 'noCross' and 'strictIsolated' = isolated only (strict: margin cannot be removed) */
export type MarginMode = 'cross' | 'noCross' | 'strictIsolated'

export interface HlMarket {
  kind: MarketKind
  /** perp dex: '' = Hyperliquid's own (validator-operated) perps, 'xyz' etc. = HIP-3 builder-deployed dex; '' for spot */
  dex: string
  /** Hyperliquid's coin id (info requests, WebSocket, fills): 'BTC', 'xyz:TSLA', 'PURR/USDC', '@107' */
  coin: string
  /** display name: 'BTC', 'TSLA', 'HYPE/USDC' */
  name: string
  /** the `a` / `asset` of exchange actions */
  assetId: number
  szDecimals: number
  /** max price decimals = (6 perps | 8 spot) - szDecimals */
  pxDecimals: number
  /** 1 for spot */
  maxLeverage: number
  marginMode: MarginMode
  isolatedOnly: boolean
  delisted: boolean
  /** perps: the dex's collateral token; spot: the quote token */
  collateral: string
  /** spot only */
  base?: string
  baseTokenId?: Hex
  quoteTokenId?: Hex
  markPx: number
  midPx: number | null
  prevDayPx: number
  dayVolumeUsd: number
  /** perps: open interest in USD at the mark price; spot: 0 */
  openInterestUsd: number
  /** perps: current hourly funding rate; spot: 0 */
  funding: number
  /** HIP-3 growth mode (reduced fees) */
  growthMode?: boolean
}

export interface HlDex {
  /** '' = main */
  name: string
  /** position in perpDexs (0 = main) */
  index: number
  collateral: string
  collateralTokenId?: Hex
}

export const spotAssetId = (spotIndex: number) => HL_TRADING.spotAssetOffset + spotIndex
/** asset id of a perp: main dex = index in meta; HIP-3 dex i = 100000 + i * 10000 + index in that dex's meta */
export const perpAssetId = (dexIndex: number, indexInMeta: number) =>
  dexIndex === 0 ? indexInMeta : HL_TRADING.hip3AssetOffset + dexIndex * HL_TRADING.hip3DexStride + indexInMeta

interface SpotToken { name: string; szDecimals: number; index: number; tokenId: Hex; isCanonical?: boolean }
const num = (x: unknown) => (x === null || x === undefined || x === '' ? 0 : Number(x))

/** Parse one perp dex's `metaAndAssetCtxs` answer (perp ctxs are aligned with the universe) */
export function parsePerpMarkets(meta: any, ctxs: any[], dex: HlDex): HlMarket[] {
  return (meta.universe as any[]).map((u, i) => {
    const c = ctxs?.[i] ?? {}
    const mark = num(c.markPx)
    const mode: MarginMode = u.marginMode === 'strictIsolated' ? 'strictIsolated' : u.marginMode === 'noCross' || u.onlyIsolated ? 'noCross' : 'cross'
    return {
      kind: 'perp', dex: dex.name, coin: u.name, name: dex.name ? String(u.name).slice(dex.name.length + 1) : u.name,
      assetId: perpAssetId(dex.index, i), szDecimals: u.szDecimals, pxDecimals: HL_TRADING.maxPxDecimals.perp - u.szDecimals,
      maxLeverage: u.maxLeverage, marginMode: mode, isolatedOnly: mode !== 'cross', delisted: !!u.isDelisted,
      collateral: dex.collateral, markPx: mark, midPx: c.midPx == null ? null : Number(c.midPx), prevDayPx: num(c.prevDayPx),
      dayVolumeUsd: num(c.dayNtlVlm), openInterestUsd: num(c.openInterest) * mark, funding: num(c.funding),
      ...(u.growthMode ? { growthMode: u.growthMode === 'enabled' } : {}),
    } satisfies HlMarket
  })
}

/** Parse `spotMetaAndAssetCtxs` (spot ctxs carry their `coin`; they are joined by it) */
export function parseSpotMarkets(spotMeta: any, ctxs: any[]): HlMarket[] {
  const tokens = new Map<number, SpotToken>((spotMeta.tokens as SpotToken[]).map((t) => [t.index, t]))
  const ctx = new Map<string, any>((ctxs ?? []).map((c) => [c.coin, c]))
  const out: HlMarket[] = []
  for (const u of spotMeta.universe as any[]) {
    const base = tokens.get(u.tokens[0]), quote = tokens.get(u.tokens[1])
    if (!base || !quote) continue
    const c = ctx.get(u.name) ?? {}
    out.push({
      kind: 'spot', dex: '', coin: u.name, name: `${base.name}/${quote.name}`, assetId: spotAssetId(u.index),
      szDecimals: base.szDecimals, pxDecimals: HL_TRADING.maxPxDecimals.spot - base.szDecimals, maxLeverage: 1,
      marginMode: 'cross', isolatedOnly: false, delisted: false, collateral: quote.name, base: base.name,
      baseTokenId: base.tokenId, quoteTokenId: quote.tokenId, markPx: num(c.markPx), midPx: c.midPx == null ? null : Number(c.midPx),
      prevDayPx: num(c.prevDayPx), dayVolumeUsd: num(c.dayNtlVlm), openInterestUsd: 0, funding: 0,
    })
  }
  return out
}

export interface LiquidityFilter {
  perpMinDayVolumeUsd?: number
  perpMinOpenInterestUsd?: number
  spotMinDayVolumeUsd?: number
  kinds?: MarketKind[]
  /** perp dexes to include ('' = main); default all */
  dexes?: string[]
  /** accepted collateral / quote tokens, default ['USDC'] */
  collateral?: string[]
}

/** Markets worth listing: not delisted, USDC collateral/quote, 24h volume (and perps: open interest) above thresholds */
export function filterLiquid(markets: HlMarket[], f: LiquidityFilter = {}): HlMarket[] {
  const L = HL_TRADING.liquidity
  const coll = f.collateral ?? [...HL_TRADING.collateral]
  return markets.filter((m) => {
    if (m.delisted || !coll.includes(m.collateral)) return false
    if (f.kinds && !f.kinds.includes(m.kind)) return false
    if (m.kind === 'spot') return m.dayVolumeUsd >= (f.spotMinDayVolumeUsd ?? L.spotMinDayVolumeUsd)
    if (f.dexes && !f.dexes.includes(m.dex)) return false
    return m.dayVolumeUsd >= (f.perpMinDayVolumeUsd ?? L.perpMinDayVolumeUsd) && m.openInterestUsd >= (f.perpMinOpenInterestUsd ?? L.perpMinOpenInterestUsd)
  })
}

export class HlMarkets {
  private byCoin = new Map<string, HlMarket>()
  private byName = new Map<string, HlMarket>()
  private byAsset = new Map<number, HlMarket>()
  readonly loadedAt = Date.now()

  constructor(readonly list: HlMarket[], readonly dexes: HlDex[], readonly spotTokens: SpotToken[] = []) {
    for (const m of list) {
      this.byCoin.set(m.coin, m)
      this.byAsset.set(m.assetId, m)
      // display names: the main dex and canonical names win over later duplicates
      const key = m.kind === 'perp' && m.dex ? `${m.dex}:${m.name}` : m.name
      if (!this.byName.has(key)) this.byName.set(key, m)
    }
  }

  /** by coin id ('BTC', 'xyz:TSLA', '@107') or display name ('HYPE/USDC'); throws if unknown */
  get(coinOrName: string): HlMarket {
    const m = this.find(coinOrName)
    if (!m) throw new Error(`unknown Hyperliquid market ${coinOrName}`)
    return m
  }
  find(coinOrName: string): HlMarket | undefined {
    return this.byCoin.get(coinOrName) ?? this.byName.get(coinOrName)
  }
  asset(assetId: number): HlMarket | undefined {
    return this.byAsset.get(assetId)
  }
  dex(name: string): HlDex | undefined {
    return this.dexes.find((d) => d.name === name)
  }
  /** spot token by name (e.g. 'USDC') */
  token(name: string): SpotToken | undefined {
    return this.spotTokens.find((t) => t.name === name && t.isCanonical !== false) ?? this.spotTokens.find((t) => t.name === name)
  }
  /** the USDC spot pair of a base token (to sell spot balances back to USDC) */
  spotPairOf(base: string, quote = 'USDC'): HlMarket | undefined {
    return this.list.find((m) => m.kind === 'spot' && m.base === base && m.collateral === quote)
  }
  liquid(f?: LiquidityFilter): HlMarket[] {
    return filterLiquid(this.list, f)
  }
}

export interface LoadMarketsOptions {
  /** HIP-3 dexes to load: 'all' (default) or names; the main dex and spot are always loaded */
  dexes?: 'all' | string[]
  /** include HIP-3 dexes whose collateral is not USDC (default false: only USDC leaves Hyperliquid) */
  nonUsdcDexes?: boolean
  /**
   * the previous load: a coin whose asset id changed since then is refused (asset ids are append-only on Hyperliquid).
   * The shipped pins (hlAssetPins.ts, per network) are always checked.
   */
  previous?: HlMarkets
}

/** All markets: main perps + HIP-3 dexes + spot, with 24h volume / open interest for the liquidity filter */
export async function loadMarkets(client: HyperliquidClient, o: LoadMarketsOptions = {}): Promise<HlMarkets> {
  const [perpDexs, spot] = await Promise.all([client.info<any[]>({ type: 'perpDexs' }), client.info<any[]>({ type: 'spotMetaAndAssetCtxs' })])
  const tokens = (spot[0].tokens as SpotToken[]).map(({ name, szDecimals, index, tokenId, isCanonical }) => ({ name, szDecimals, index, tokenId, isCanonical }))
  const tokenByIndex = new Map(tokens.map((t) => [t.index, t]))
  const wanted = perpDexs
    .map((d, index) => ({ name: d?.name ?? '', index }))
    .filter((d) => d.index === 0 || o.dexes === undefined || o.dexes === 'all' || o.dexes.includes(d.name))
  const metas = await Promise.all(wanted.map((d) => client.info<any[]>(d.index === 0 ? { type: 'metaAndAssetCtxs' } : { type: 'metaAndAssetCtxs', dex: d.name })))
  const dexes: HlDex[] = []
  const list: HlMarket[] = []
  wanted.forEach((d, i) => {
    const [meta, ctxs] = metas[i]
    const t = tokenByIndex.get(meta.collateralToken ?? 0)
    const dex: HlDex = { name: d.name, index: d.index, collateral: t?.name ?? `token#${meta.collateralToken}`, collateralTokenId: t?.tokenId }
    if (d.index !== 0 && dex.collateral !== 'USDC' && !o.nonUsdcDexes) return
    dexes.push(dex)
    list.push(...parsePerpMarkets(meta, ctxs, dex))
  })
  list.push(...parseSpotMarkets(spot[0], spot[1]))
  const markets = new HlMarkets(list, dexes, tokens)
  verifyMarketPins(markets, { mainnet: client.mainnet, previous: o.previous }) // throws HlMarketPinError (M-6)
  return markets
}

// ------------------------------------------------------------------ price / size rules (docs: tick and lot size)

/**
 * A valid order price: at most 5 significant figures and at most pxDecimals decimals; integers are always valid.
 * Rounds to nearest; throws if the price would round to 0.
 */
export function tickPrice(px: number, m: Pick<HlMarket, 'pxDecimals'>): string {
  if (!(px > 0) || !Number.isFinite(px)) throw new Error(`bad price ${px}`)
  let p: number
  if (px >= 100_000) p = Math.round(px)
  else p = Number(Number(px.toPrecision(5)).toFixed(Math.max(0, m.pxDecimals)))
  if (!(p > 0)) throw new Error(`price ${px} is below this market's tick`)
  return floatToWire(p)
}

/** true if `px` (wire string or number) follows the tick rules of `m` */
export function isValidPrice(px: string | number, m: Pick<HlMarket, 'pxDecimals'>): boolean {
  const s = typeof px === 'number' ? floatToWire(px) : px
  if (!/^\d+(\.\d+)?$/.test(s) || !(Number(s) > 0)) return false
  const [int, frac = ''] = s.split('.')
  if (!frac) return true // integers always allowed
  if (frac.length > m.pxDecimals) return false
  const digits = (int.replace(/^0+/, '') + frac).replace(/^0+/, '')
  return digits.length <= 5
}

/** Size in base units rounded to the market's szDecimals; 'down' (default) never exceeds the requested size */
export function lotSize(sz: number | string, szDecimals: number, mode: 'down' | 'nearest' = 'down'): string {
  const n = Number(sz)
  if (!(n > 0) || !Number.isFinite(n)) throw new Error(`bad size ${sz}`)
  const f = 10 ** szDecimals
  const units = mode === 'down' ? Math.floor(n * f + 1e-9) : Math.round(n * f)
  if (units <= 0) throw new Error(`size ${sz} is below this market's lot (${1 / f})`)
  return floatToWire(Number((units / f).toFixed(szDecimals)))
}

/** USD amount string for transfers: floored to 6 decimals (USDC on perps), trailing zeros removed */
export function usdAmount(x: number | string): string {
  const n = Math.floor(Number(x) * 1e6 + 1e-6) / 1e6
  if (!(n > 0)) throw new Error(`bad amount ${x}`)
  return floatToWire(Number(n.toFixed(6)))
}

// ------------------------------------------------------------------ actions (pure; key order = the official SDK's)

export type OrderTypeWire = { limit: { tif: Tif } } | { trigger: { isMarket: boolean; triggerPx: string; tpsl: 'tp' | 'sl' } }
export interface OrderWire { a: number; b: boolean; p: string; s: string; r: boolean; t: OrderTypeWire; c?: Hex }
export type Grouping = 'na' | 'normalTpsl' | 'positionTpsl'

export function orderWire(o: { assetId: number; isBuy: boolean; price: string; size: string; reduceOnly: boolean; type: OrderTypeWire; cloid?: Hex }): OrderWire {
  const t: OrderTypeWire = 'limit' in o.type
    ? { limit: { tif: o.type.limit.tif } }
    : { trigger: { isMarket: o.type.trigger.isMarket, triggerPx: o.type.trigger.triggerPx, tpsl: o.type.trigger.tpsl } }
  const w: OrderWire = { a: o.assetId, b: o.isBuy, p: o.price, s: o.size, r: o.reduceOnly, t }
  if (o.cloid) w.c = checkCloid(o.cloid)
  return w
}

export function orderAction(orders: OrderWire[], grouping: Grouping = 'na', builder?: { b: Address; f: number } | null) {
  const action: { type: 'order'; orders: OrderWire[]; grouping: Grouping; builder?: { b: Address; f: number } } = { type: 'order', orders, grouping }
  if (builder) action.builder = { b: builder.b.toLowerCase() as Address, f: builder.f }
  return action
}

const checkCloid = (c: Hex) => {
  if (!/^0x[0-9a-fA-F]{32}$/.test(c)) throw new Error('cloid must be 16 bytes hex (0x + 32 hex chars)')
  return c.toLowerCase() as Hex
}

/** random client order id (16 bytes) */
export function newCloid(): Hex {
  const b = crypto.getRandomValues(new Uint8Array(16))
  return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}` as Hex
}

// ------------------------------------------------------------------ results / reads

export type OrderStatus =
  | { status: 'resting'; oid: number; cloid?: Hex }
  | { status: 'filled'; oid: number; totalSz: string; avgPx: string; cloid?: Hex }
  | { status: 'error'; error: string }
  | { status: 'waiting'; detail: string } // 'waitingForFill' / 'waitingForTrigger' of TP/SL children

export function parseStatus(st: any): OrderStatus {
  if (st && typeof st === 'object') {
    if (st.resting) return { status: 'resting', oid: st.resting.oid, ...(st.resting.cloid ? { cloid: st.resting.cloid } : {}) }
    if (st.filled) return { status: 'filled', oid: st.filled.oid, totalSz: st.filled.totalSz, avgPx: st.filled.avgPx, ...(st.filled.cloid ? { cloid: st.filled.cloid } : {}) }
    if ('error' in st) return { status: 'error', error: String(st.error) }
  }
  if (typeof st === 'string') return { status: 'waiting', detail: st }
  return { status: 'error', error: `unexpected status ${JSON.stringify(st)}` }
}

export class HlActionError extends Error {
  constructor(message: string, readonly response?: unknown) {
    super(message)
    this.name = 'HlActionError'
  }
}

/** a market order's reference price is too far from Hyperliquid's mark / oracle price (or they could not be read) */
export class HlPriceCheckError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HlPriceCheckError'
  }
}

/** the account data the notional cap is checked against is not plausible (negative, not finite, inconsistent) */
export class HlSummaryError extends Error {
  constructor(message: string) {
    super(`account data refused: ${message}`)
    this.name = 'HlSummaryError'
  }
}

export class NotionalCapError extends Error {
  constructor(readonly capUsd: number, readonly currentUsd: number, readonly addedUsd: number) {
    super(`order refused: account notional would be $${(currentUsd + addedUsd).toFixed(2)}, above the $${capUsd} cap per account`)
    this.name = 'NotionalCapError'
  }
}

export interface HlPosition {
  coin: string
  dex: string
  name: string
  side: 'long' | 'short'
  /** absolute size in base units */
  size: number
  /** signed size (negative = short) */
  szi: number
  entryPx: number
  positionValue: number
  unrealizedPnl: number
  returnOnEquity: number
  liquidationPx: number | null
  leverage: number
  leverageType: 'cross' | 'isolated'
  marginUsed: number
  /** funding received (+) / paid (-) since the position opened */
  fundingSinceOpen: number
  maxLeverage: number
}

export interface HlPerpBalance {
  dex: string
  accountValue: number
  marginUsed: number
  withdrawable: number
  notional: number
  maintenanceMargin: number
  positions: HlPosition[]
}

/**
 * One spot balance. HIP-4 outcome shares are spot balances too: coin `+<encoding>` (hlOutcomeMeta.ts), valued at the
 * mid of their `#<encoding>` book; `entryNtl` = what was paid for what is held (Hyperliquid's, when it sends it).
 */
export interface HlSpotBalance { coin: string; tokenIndex: number; total: number; hold: number; usdValue: number; entryNtl?: number }

export interface HlOpenOrder {
  coin: string
  dex: string
  oid: number
  cloid?: Hex
  side: 'buy' | 'sell'
  limitPx: number
  size: number
  origSize: number
  reduceOnly: boolean
  orderType: string
  tif: string | null
  isTrigger: boolean
  triggerPx: number | null
  triggerCondition: string | null
  isPositionTpsl: boolean
  timestamp: number
}

export interface HlAccountSummary {
  address: Address
  perps: HlPerpBalance[]
  spot: HlSpotBalance[]
  openOrders: HlOpenOrder[]
  /** perps account value of all dexes + USD value of spot balances */
  accountValueUsd: number
  /** sum of |position value| over all perp dexes */
  perpNotionalUsd: number
  /** USD value of non-USDC spot balances */
  spotExposureUsd: number
  /** perpNotionalUsd + spotExposureUsd + notional of open orders that could add exposure: what the cap applies to */
  exposureUsd: number
  unrealizedPnl: number
}

const dexOfCoin = (coin: string) => (coin.includes(':') ? coin.slice(0, coin.indexOf(':')) : '')

/**
 * Plausibility of the account data the notional cap is computed from (M-6: it comes through our proxy). Throws
 * HlSummaryError when a number is not finite, an amount that cannot be negative is, the fields contradict each other
 * (|szi| vs size, side vs sign, dex notional vs its positions, hold > total, withdrawable > account value, exposure
 * below positions + spot) or a position / spot balance is valued at a price off by more than 2x from the market's
 * mark price (when `markets` knows it). Values within normal rounding pass.
 */
export function assertSaneSummary(s: HlAccountSummary, markets?: HlMarkets): void {
  const bad = (what: string): never => { throw new HlSummaryError(what) }
  const fin = (x: unknown, what: string) => { if (typeof x !== 'number' || !Number.isFinite(x)) bad(`${what} is not a finite number`) }
  const nonNeg = (x: unknown, what: string) => { fin(x, what); if ((x as number) < 0) bad(`${what} is negative`) }
  const near = (a: number, b: number, rel = 0.02, abs = 1) => Math.abs(a - b) <= abs + rel * Math.max(Math.abs(a), Math.abs(b))
  /** value / size must be within 2x of the market's mark price */
  const priced = (coin: string, size: number, value: number, mark: number | undefined, what: string) => {
    if (!(mark && mark > 0) || !(size > 0)) return
    const px = value / size
    if (!(px >= mark / 2 && px <= mark * 2)) bad(`${what} ${coin} is valued at ${px} per unit, the market's mark is ${mark}`)
  }
  if (!s || !Array.isArray(s.perps) || !Array.isArray(s.spot) || !Array.isArray(s.openOrders)) bad('missing balances')
  fin(s.accountValueUsd, 'account value')
  fin(s.unrealizedPnl, 'unrealized PnL')
  nonNeg(s.perpNotionalUsd, 'perp notional')
  nonNeg(s.spotExposureUsd, 'spot exposure')
  nonNeg(s.exposureUsd, 'exposure')
  if (s.exposureUsd + 1e-6 < s.perpNotionalUsd + s.spotExposureUsd) bad('exposure is below positions + spot holdings')
  let positionsValue = 0
  for (const d of s.perps) {
    const dx = `dex "${d.dex}"`
    fin(d.accountValue, `${dx} account value`)
    nonNeg(d.marginUsed, `${dx} margin used`)
    nonNeg(d.withdrawable, `${dx} withdrawable`)
    nonNeg(d.notional, `${dx} notional`)
    nonNeg(d.maintenanceMargin, `${dx} maintenance margin`)
    if (d.withdrawable > Math.max(0, d.accountValue) + 0.01) bad(`${dx} withdrawable exceeds its account value`)
    let sum = 0
    for (const p of d.positions ?? []) {
      fin(p.szi, `${p.coin} size`)
      nonNeg(p.size, `${p.coin} size`)
      fin(p.positionValue, `${p.coin} position value`)
      if (!(p.size > 0) || Math.abs(Math.abs(p.szi) - p.size) > 1e-9 * Math.max(1, p.size)) bad(`${p.coin} size does not match its signed size`)
      if ((p.szi > 0 ? 'long' : 'short') !== p.side) bad(`${p.coin} side does not match its signed size`)
      priced(p.coin, p.size, Math.abs(p.positionValue), markets?.find(p.coin)?.markPx, 'position')
      sum += Math.abs(p.positionValue)
    }
    // totalNtlPos covers every position of the dex; 0 with positions = the field was not sent (not checked)
    if (d.notional > 0 && !near(d.notional, sum)) bad(`${dx} notional ${d.notional} does not match its positions (${sum})`)
    positionsValue += sum
  }
  if (!near(s.perpNotionalUsd, positionsValue, 1e-6, 1e-6)) bad('perp notional does not match the positions')
  for (const b of s.spot) {
    nonNeg(b.total, `spot ${b.coin}`)
    nonNeg(b.hold, `spot ${b.coin} on hold`)
    nonNeg(b.usdValue, `spot ${b.coin} value`)
    if (b.hold > b.total + 1e-9) bad(`spot ${b.coin}: more on hold than held`)
    if (b.coin !== 'USDC') priced(b.coin, b.total, b.usdValue, markets?.spotPairOf(b.coin)?.markPx, 'spot balance')
  }
  for (const o of s.openOrders) {
    nonNeg(o.size, `open order ${o.oid} size`)
    nonNeg(o.limitPx, `open order ${o.oid} price`)
  }
}

// ------------------------------------------------------------------ the trader

export interface TriggerInput {
  triggerPx: number
  /** limit price once triggered; omitted = market trigger (slippage bound from triggerPx) */
  limitPx?: number
}

export interface OrderInput {
  /** coin id or display name */
  coin: string
  side: 'buy' | 'sell'
  /** base units (rounded down to the lot) */
  size: number | string
  /** default: 'limit' when `price` is given, else 'market' */
  type?: 'market' | 'limit'
  price?: number
  /** limit orders: Gtc (default), Alo (post-only), Ioc */
  tif?: Tif
  reduceOnly?: boolean
  /** market orders: max distance from the mid, default 5 % */
  slippage?: number
  cloid?: Hex
  /** perps: take profit / stop loss children (reduce-only, opposite side, same size; grouping normalTpsl) */
  tp?: TriggerInput
  sl?: TriggerInput
  /** reference price for market orders (default: current mid) */
  refPx?: number
}

export interface PlacedOrder {
  entry: OrderStatus
  tp?: OrderStatus
  sl?: OrderStatus
  /** the signed action (for the activity log; contains no secret) */
  action: unknown
  nonce: number
}

export interface HlTraderOptions {
  client: HyperliquidClient
  /** the one-time account (signs everything locally; never an agent key) */
  account: PrivateKeyAccount
  markets: HlMarkets
  /** our builder code, or null for no fee (tests, owner choice). Required so a missing fee is never silent. */
  builder: BuilderConfig | null
  /** per-account notional cap in USD, default 5000; Infinity disables */
  notionalCapUsd?: number
  slippage?: number
  minOrderUsd?: number
  /** largest distance of a market order's reference price from markPx / oraclePx, default 5 %; Infinity disables */
  maxPriceDeviation?: number
  /** HIP-3 dexes this account has used (persisted with its record, see hlAccounts.ts); reads query only these + main */
  dexes?: string[]
}

export class HlTrader {
  readonly client: HyperliquidClient
  readonly account: PrivateKeyAccount
  readonly markets: HlMarkets
  readonly builder: { b: Address; f: number } | null
  readonly notionalCapUsd: number
  readonly slippage: number
  readonly minOrderUsd: number
  readonly maxPriceDeviation: number
  /** HIP-3 dexes in use (grows when the account trades or funds one) */
  readonly dexes: Set<string>
  /** coin -> asset id as first seen by this trader: a later market list may not move a coin (M-6) */
  private readonly seenAssets = new Map<string, number>()

  constructor(o: HlTraderOptions) {
    this.client = o.client
    this.account = o.account
    this.markets = o.markets
    if (o.builder) {
      const f = o.builder.feeTenthsBps ?? HL_TRADING.builderFeeTenthsBps
      if (!Number.isInteger(f) || f < 0 || f > HL_TRADING.builderFeeCapTenthsBps.perp) throw new Error(`builder fee ${f} out of range (0-${HL_TRADING.builderFeeCapTenthsBps.perp} tenths of a bp)`)
      this.builder = { b: o.builder.address.toLowerCase() as Address, f }
    } else this.builder = null
    this.notionalCapUsd = o.notionalCapUsd ?? HL_TRADING.notionalCapUsd
    this.slippage = o.slippage ?? HL_TRADING.slippage
    this.minOrderUsd = o.minOrderUsd ?? HL_TRADING.minOrderUsd
    this.maxPriceDeviation = o.maxPriceDeviation ?? HL_TRADING.maxPriceDeviation
    this.dexes = new Set((o.dexes ?? []).filter(Boolean))
  }

  get address(): Address {
    return this.account.address
  }
  private get mainnet() {
    return this.client.mainnet
  }

  // ---------------------------------------------------------------- signing + sending

  /** sign an L1 action with the account key and send it; returns Hyperliquid's `response` (throws on status err) */
  async sendL1(action: unknown, o: { expiresAfter?: number } = {}): Promise<{ response: any; nonce: number }> {
    const nonce = nextNonce()
    const sig = await signL1Action(this.account, action, nonce, this.mainnet, null, o.expiresAfter)
    const j = await this.client.exchangeRaw(action, sig, nonce, null, o.expiresAfter)
    if (j?.status !== 'ok') throw new HlActionError(`hyperliquid: ${typeof j?.response === 'string' ? j.response : JSON.stringify(j?.response ?? j)}`, j)
    return { response: j.response, nonce }
  }

  /** sign a user-signed action (EIP-712 HyperliquidTransaction:*) with the account key and send it */
  async sendUserSigned(action: Record<string, unknown> & { type: HlUserSignedType }): Promise<any> {
    const nonce = (action.nonce ?? action.time) as number
    const sig = await signUserSignedAction(this.account, action, this.mainnet)
    const j = await this.client.exchangeRaw(action, sig, nonce)
    if (j?.status !== 'ok') throw new HlActionError(`hyperliquid: ${typeof j?.response === 'string' ? j.response : JSON.stringify(j?.response ?? j)}`, j)
    return j.response
  }

  private statuses(r: any): OrderStatus[] {
    const s = r?.data?.statuses
    if (!Array.isArray(s)) throw new HlActionError(`unexpected response ${JSON.stringify(r)}`, r)
    return s.map(parseStatus)
  }

  // ---------------------------------------------------------------- account setup (once, after the account is funded)

  /** current account abstraction mode ('disabled' = standard: separate spot / perp / per-dex balances) */
  abstraction = () => this.client.info<string>({ type: 'userAbstraction', user: this.address })
  /** the max builder fee this account approved for our builder, tenths of a bp (0 = none) */
  approvedBuilderFee = () => (this.builder ? this.client.info<number>({ type: 'maxBuilderFee', user: this.address, builder: this.builder.b }) : Promise.resolve(0))

  async setAbstraction(abstraction: 'disabled' | 'unifiedAccount' | 'portfolioMargin' = 'disabled') {
    return this.sendUserSigned({ type: 'userSetAbstraction', user: this.address.toLowerCase(), abstraction, nonce: nextNonce() })
  }

  async approveBuilderFee(tenthsBps = this.builder?.f ?? HL_TRADING.builderFeeTenthsBps) {
    if (!this.builder) throw new Error('no builder configured')
    return this.sendUserSigned({ type: 'approveBuilderFee', maxFeeRate: builderFeeRate(tenthsBps), builder: this.builder.b, nonce: nextNonce() })
  }

  /**
   * Make a freshly funded account ready: standard account mode (owner decision: separate perp / spot balances) and
   * the builder fee approval. Idempotent; each step is skipped when already done. Hyperliquid refuses actions from an
   * address that has never received funds, so call this after the money path funded the account.
   */
  async setup(o: { standardMode?: boolean } = {}): Promise<{ abstraction: string; builderFeeTenthsBps: number; actions: string[] }> {
    const actions: string[] = []
    let abstraction = await this.abstraction()
    if ((o.standardMode ?? true) && abstraction !== 'disabled') {
      await this.setAbstraction('disabled')
      actions.push('userSetAbstraction')
      abstraction = 'disabled'
    }
    let fee = await this.approvedBuilderFee()
    if (this.builder && fee < this.builder.f) {
      await this.approveBuilderFee()
      actions.push('approveBuilderFee')
      fee = this.builder.f
    }
    return { abstraction, builderFeeTenthsBps: fee, actions }
  }

  // ---------------------------------------------------------------- market identity (M-6)

  /**
   * The market an action is signed for: by coin id or display name, checked against the shipped pins of this network
   * and against the asset id this trader first saw for the coin. Throws HlMarketPinError on any mismatch.
   */
  market(coinOrName: string): HlMarket {
    return this.verified(this.markets.get(coinOrName))
  }

  private verified(m: HlMarket): HlMarket {
    assertPinnedMarket(m, this.mainnet)
    const seen = this.seenAssets.get(m.coin)
    if (seen !== undefined && seen !== m.assetId) throw new HlMarketPinError(`${m.coin} changed asset id ${seen} -> ${m.assetId}`)
    this.seenAssets.set(m.coin, m.assetId)
    return m
  }

  // ---------------------------------------------------------------- prices

  /** mid price of a market (allMids of its dex; spot coins are in the main dex's allMids) */
  async mid(coinOrName: string): Promise<number> {
    const m = this.markets.get(coinOrName)
    const mids = await this.client.info<Record<string, string>>(m.dex ? { type: 'allMids', dex: m.dex } : { type: 'allMids' })
    const px = Number(mids[m.coin])
    if (!(px > 0) || !Number.isFinite(px)) throw new Error(`no mid price for ${m.coin}`)
    return px
  }

  /**
   * Fresh markPx / oraclePx of one market from metaAndAssetCtxs of its dex (spot: spotMetaAndAssetCtxs, no oracle).
   * Also re-reads the universe: the asset id must still name this coin, else HlMarketPinError.
   */
  async assetContext(coinOrName: string): Promise<{ coin: string; markPx: number; oraclePx: number | null; midPx: number | null }> {
    const m = this.market(coinOrName)
    let c: any
    if (m.kind === 'perp') {
      const d = this.markets.dex(m.dex)
      if (!d) throw new HlMarketPinError(`unknown dex "${m.dex}" of ${m.coin}`)
      const idx = m.assetId - perpAssetId(d.index, 0)
      const r = await this.client.info<any[]>(m.dex ? { type: 'metaAndAssetCtxs', dex: m.dex } : { type: 'metaAndAssetCtxs' })
      const name = r?.[0]?.universe?.[idx]?.name
      if (name !== m.coin) throw new HlMarketPinError(`asset id ${m.assetId} is ${JSON.stringify(name ?? null)} now, not ${m.coin}`)
      c = r?.[1]?.[idx]
    } else {
      const r = await this.client.info<any[]>({ type: 'spotMetaAndAssetCtxs' })
      const u = (r?.[0]?.universe as any[] | undefined)?.find((x) => x?.index === m.assetId - HL_TRADING.spotAssetOffset)
      if (u?.name !== m.coin) throw new HlMarketPinError(`asset id ${m.assetId} is ${JSON.stringify(u?.name ?? null)} now, not ${m.coin}`)
      c = (r?.[1] as any[] | undefined)?.find((x) => x?.coin === m.coin)
    }
    const markPx = Number(c?.markPx)
    if (!(markPx > 0) || !Number.isFinite(markPx)) throw new HlPriceCheckError(`no mark price for ${m.coin}`)
    const oraclePx = c?.oraclePx == null ? null : Number(c.oraclePx)
    if (m.kind === 'perp' && !(oraclePx !== null && oraclePx > 0 && Number.isFinite(oraclePx))) throw new HlPriceCheckError(`no oracle price for ${m.coin}`)
    return { coin: m.coin, markPx, oraclePx, midPx: c?.midPx == null ? null : Number(c.midPx) }
  }

  /**
   * Refuse (HlPriceCheckError) a reference price further than `maxPriceDeviation` (5 %) from the market's fresh
   * markPx or oraclePx. Returns the context it checked against.
   */
  async checkReferencePrice(coinOrName: string, px: number) {
    if (!(px > 0) || !Number.isFinite(px)) throw new HlPriceCheckError(`bad reference price ${px}`)
    const ctx = await this.assetContext(coinOrName)
    if (!Number.isFinite(this.maxPriceDeviation)) return ctx
    for (const [what, ref] of [['mark', ctx.markPx], ['oracle', ctx.oraclePx]] as const) {
      if (ref === null) continue
      const dev = Math.abs(px / ref - 1)
      if (dev > this.maxPriceDeviation) {
        throw new HlPriceCheckError(`order refused: ${ctx.coin} price ${px} is ${(dev * 100).toFixed(1)}% away from the ${what} price ${ref} (limit ${(this.maxPriceDeviation * 100).toFixed(0)}%)`)
      }
    }
    return ctx
  }

  /** mid price checked against mark / oracle price (what market orders are priced from) */
  async checkedMid(coinOrName: string): Promise<number> {
    const px = await this.mid(coinOrName)
    await this.checkReferencePrice(coinOrName, px)
    return px
  }

  // ---------------------------------------------------------------- orders

  /**
   * Place an order. Market = IOC limit at refPx ± slippage; limit = Gtc / Alo / Ioc at `price`; optional TP / SL
   * children (perps). Sizes are rounded down to the lot, prices to the tick. Refused before signing when below the
   * $10 minimum or when it would take the account over the notional cap (reduce-only orders are never capped), when
   * the market's asset id contradicts its pin, and (market orders) when refPx is more than 5 % from markPx / oraclePx.
   * Throws HlActionError when the entry order is rejected; TP / SL statuses are returned as they are.
   */
  async order(i: OrderInput, o: { summary?: HlAccountSummary; expiresAfter?: number } = {}): Promise<PlacedOrder> {
    const m = this.market(i.coin)
    if (m.delisted) throw new Error(`${m.coin} is delisted`)
    const isBuy = i.side === 'buy'
    const reduceOnly = !!i.reduceOnly
    const type = i.type ?? (i.price === undefined ? 'market' : 'limit')
    if ((i.tp || i.sl) && m.kind !== 'perp') throw new Error('TP/SL orders are for perps only')
    const size = lotSize(i.size, m.szDecimals)
    let price: string
    let refPx: number // the price the order is expected to fill at (mid for market orders)
    let tif: Tif
    if (type === 'market') {
      refPx = i.refPx ?? (await this.mid(m.coin))
      // the mid (or the caller's reference) prices the order: it must agree with mark and oracle price (M-6)
      await this.checkReferencePrice(m.coin, refPx)
      const slip = i.slippage ?? this.slippage
      if (!(slip > 0 && slip < 1)) throw new Error(`bad slippage ${slip}`)
      price = tickPrice(refPx * (isBuy ? 1 + slip : 1 - slip), m)
      tif = 'Ioc'
    } else {
      if (i.price === undefined) throw new Error('limit order needs a price')
      price = tickPrice(i.price, m)
      refPx = Number(price)
      tif = i.tif ?? 'Gtc'
    }
    const notional = Number(size) * refPx
    if (!reduceOnly && notional < this.minOrderUsd) throw new Error(`order value $${notional.toFixed(2)} is below Hyperliquid's $${this.minOrderUsd} minimum`)
    if (!reduceOnly) await this.checkCap(m, isBuy, Number(size), refPx, o.summary)

    const wires: OrderWire[] = [orderWire({ assetId: m.assetId, isBuy, price, size, reduceOnly, type: { limit: { tif } }, cloid: i.cloid })]
    for (const kind of ['tp', 'sl'] as const) {
      const t = i[kind]
      if (!t) continue
      wires.push(this.triggerWire(m, !isBuy, size, t, kind))
    }
    if (m.dex) this.dexes.add(m.dex)
    const action = orderAction(wires, wires.length > 1 ? 'normalTpsl' : 'na', this.builder)
    const { response, nonce } = await this.sendL1(action, o)
    const st = this.statuses(response)
    if (st[0]?.status === 'error') throw new HlActionError(`order rejected: ${st[0].error}`, response)
    const placed: PlacedOrder = { entry: st[0], action, nonce }
    let k = 1
    if (i.tp) placed.tp = st[k++]
    if (i.sl) placed.sl = st[k++]
    return placed
  }

  private triggerWire(m: HlMarket, isBuy: boolean, size: string, t: TriggerInput, tpsl: 'tp' | 'sl'): OrderWire {
    const isMarket = t.limitPx === undefined
    // market triggers still carry a limit price: the slippage bound around the trigger price
    const limit = isMarket ? t.triggerPx * (isBuy ? 1 + this.slippage : 1 - this.slippage) : t.limitPx!
    return orderWire({
      assetId: m.assetId, isBuy, price: tickPrice(limit, m), size, reduceOnly: true,
      type: { trigger: { isMarket, triggerPx: tickPrice(t.triggerPx, m), tpsl } },
    })
  }

  marketOpen(coin: string, side: 'buy' | 'sell', size: number | string, o: { slippage?: number; tp?: TriggerInput; sl?: TriggerInput; cloid?: Hex } = {}) {
    return this.order({ coin, side, size, type: 'market', ...o })
  }

  limitOrder(coin: string, side: 'buy' | 'sell', size: number | string, price: number, o: { tif?: Tif; reduceOnly?: boolean; tp?: TriggerInput; sl?: TriggerInput; cloid?: Hex } = {}) {
    return this.order({ coin, side, size, price, type: 'limit', ...o })
  }

  /** Close a perp position (all of it, or `size`) with a reduce-only market order */
  async closePosition(coin: string, o: { size?: number; slippage?: number } = {}): Promise<PlacedOrder> {
    const m = this.market(coin)
    const p = (await this.perpBalance(m.dex)).positions.find((x) => x.coin === m.coin)
    if (!p) throw new Error(`no open ${m.coin} position`)
    return this.order({ coin: m.coin, side: p.szi > 0 ? 'sell' : 'buy', size: o.size ?? p.size, type: 'market', reduceOnly: true, slippage: o.slippage })
  }

  /** TP / SL on the whole current position (grouping positionTpsl: they follow the position size) */
  async setPositionTpsl(coin: string, t: { tp?: TriggerInput; sl?: TriggerInput }): Promise<OrderStatus[]> {
    const m = this.market(coin)
    if (m.kind !== 'perp') throw new Error('TP/SL orders are for perps only')
    const p = (await this.perpBalance(m.dex)).positions.find((x) => x.coin === m.coin)
    if (!p) throw new Error(`no open ${m.coin} position`)
    const size = lotSize(p.size, m.szDecimals, 'nearest')
    const wires = (['tp', 'sl'] as const).filter((k) => t[k]).map((k) => this.triggerWire(m, p.szi < 0, size, t[k]!, k))
    if (!wires.length) throw new Error('give tp and/or sl')
    const { response } = await this.sendL1(orderAction(wires, 'positionTpsl', this.builder))
    return this.statuses(response)
  }

  async cancel(coin: string, oid: number) {
    return this.statuses((await this.sendL1({ type: 'cancel', cancels: [{ a: this.assetOfOrder(coin), o: oid }] })).response)
  }

  /** the asset id of an open order's coin: a listed (pinned) market, or a HIP-4 outcome `#…` (id computed from the coin) */
  private assetOfOrder(coin: string): number {
    const o = coin.startsWith('#') ? parseOutcomeCoin(coin) : null
    return o ? o.assetId : this.market(coin).assetId
  }

  async cancelByCloid(coin: string, cloid: Hex) {
    const m = this.market(coin)
    return this.statuses((await this.sendL1({ type: 'cancelByCloid', cancels: [{ asset: m.assetId, cloid: checkCloid(cloid) }] })).response)
  }

  /** cancel every open order (incl. triggers) on all used dexes, or only of `coin`; null when there was none */
  async cancelAll(coin?: string): Promise<OrderStatus[] | null> {
    const want = coin ? this.markets.get(coin).coin : undefined
    const open = (await this.openOrders()).filter((o) => !want || o.coin === want)
    const cancels = open.flatMap((o) => {
      // outcome orders (`#…`) are not in the market list: their asset id is a function of the coin
      const outcome = o.coin.startsWith('#') ? parseOutcomeCoin(o.coin) : null
      if (outcome) return [{ a: outcome.assetId, o: o.oid }]
      const m = this.markets.find(o.coin)
      return m ? [{ a: this.verified(m).assetId, o: o.oid }] : []
    })
    if (!cancels.length) return null
    return this.statuses((await this.sendL1({ type: 'cancel', cancels })).response)
  }

  /** Replace a resting order (by oid or cloid) with a new limit order (batchModify, as the official SDK) */
  async modify(oidOrCloid: number | Hex, i: { coin: string; side: 'buy' | 'sell'; size: number | string; price: number; tif?: Tif; reduceOnly?: boolean; cloid?: Hex }) {
    const m = this.market(i.coin)
    const size = lotSize(i.size, m.szDecimals)
    const price = tickPrice(i.price, m)
    if (!i.reduceOnly) await this.checkCap(m, i.side === 'buy', Number(size), Number(price), undefined, typeof oidOrCloid === 'number' ? oidOrCloid : undefined)
    const order = orderWire({ assetId: m.assetId, isBuy: i.side === 'buy', price, size, reduceOnly: !!i.reduceOnly, type: { limit: { tif: i.tif ?? 'Gtc' } }, cloid: i.cloid })
    const oid = typeof oidOrCloid === 'number' ? oidOrCloid : checkCloid(oidOrCloid)
    return this.statuses((await this.sendL1({ type: 'batchModify', modifies: [{ oid, order }] })).response)
  }

  /** leverage + margin mode of one perp (integer 1..maxLeverage; isolated-only markets refuse cross) */
  async setLeverage(coin: string, leverage: number, mode: 'cross' | 'isolated' = 'cross') {
    const m = this.market(coin)
    if (m.kind !== 'perp') throw new Error('leverage is for perps only')
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > m.maxLeverage) throw new Error(`${m.coin} leverage must be an integer 1-${m.maxLeverage}`)
    if (mode === 'cross' && m.isolatedOnly) throw new Error(`${m.coin} is isolated-only`)
    if (m.dex) this.dexes.add(m.dex)
    return (await this.sendL1({ type: 'updateLeverage', asset: m.assetId, isCross: mode === 'cross', leverage })).response
  }

  /** add (+) or remove (-) USD margin of an isolated position */
  async updateIsolatedMargin(coin: string, usd: number) {
    const m = this.market(coin)
    const ntli = Math.round(usd * 1e6)
    if (!Number.isSafeInteger(ntli) || ntli === 0) throw new Error(`bad margin amount ${usd}`)
    return (await this.sendL1({ type: 'updateIsolatedMargin', asset: m.assetId, isBuy: true, ntli })).response
  }

  /** dead man's switch: cancel all orders at `atMs` (>= now + 5 s; max 10 triggers a day); null removes it */
  async scheduleCancel(atMs: number | null) {
    return (await this.sendL1(atMs === null ? { type: 'scheduleCancel' } : { type: 'scheduleCancel', time: atMs })).response
  }

  // ---------------------------------------------------------------- collateral moves inside the account (standard mode)

  /** USDC between the spot and the main perp balance */
  async usdClassTransfer(usd: number | string, toPerp: boolean) {
    return this.sendUserSigned({ type: 'usdClassTransfer', amount: usdAmount(usd), toPerp, nonce: nextNonce() })
  }

  /**
   * Move collateral between perp dexes of this account ('' = main, 'xyz' = HIP-3, 'spot'). In standard mode each HIP-3
   * dex has its own balance, so fund it before trading there. Token = the dex's collateral (USDC by default).
   */
  async moveCollateral(fromDex: string, toDex: string, usd: number | string) {
    const dexName = fromDex || toDex
    const d = dexName && dexName !== 'spot' ? this.markets.dex(dexName) : undefined
    const collateral = d?.collateral ?? 'USDC'
    const tok = this.markets.token(collateral)
    if (!tok) throw new Error(`unknown token ${collateral}`)
    if (toDex && toDex !== 'spot') this.dexes.add(toDex)
    return this.sendUserSigned({
      type: 'sendAsset', destination: this.address.toLowerCase(), sourceDex: fromDex, destinationDex: toDex,
      token: `${tok.name}:${tok.tokenId}`, amount: usdAmount(usd), fromSubAccount: '', nonce: nextNonce(),
    })
  }

  // ---------------------------------------------------------------- reads

  /** raw clearinghouseState of one perp dex */
  perpState = (dex = '') => this.client.info<any>(dex ? { type: 'clearinghouseState', user: this.address, dex } : { type: 'clearinghouseState', user: this.address })
  spotState = () => this.client.info<{ balances: { coin: string; token: number; total: string; hold: string; entryNtl?: string }[] }>({ type: 'spotClearinghouseState', user: this.address })

  async perpBalance(dex = ''): Promise<HlPerpBalance> {
    const s = await this.perpState(dex)
    const ms = s.marginSummary ?? {}
    const positions = ((s.assetPositions ?? []) as any[]).map(({ position: p }) => {
      const szi = Number(p.szi)
      const m = this.markets.find(p.coin)
      return {
        coin: p.coin, dex: dexOfCoin(p.coin), name: m?.name ?? p.coin, side: szi >= 0 ? 'long' : 'short', size: Math.abs(szi), szi,
        entryPx: num(p.entryPx), positionValue: num(p.positionValue), unrealizedPnl: num(p.unrealizedPnl), returnOnEquity: num(p.returnOnEquity),
        liquidationPx: p.liquidationPx == null ? null : Number(p.liquidationPx), leverage: num(p.leverage?.value), leverageType: p.leverage?.type ?? 'cross',
        marginUsed: num(p.marginUsed), fundingSinceOpen: -num(p.cumFunding?.sinceOpen), maxLeverage: num(p.maxLeverage ?? m?.maxLeverage),
      } satisfies HlPosition
    })
    return {
      dex, accountValue: num(ms.accountValue), marginUsed: num(ms.totalMarginUsed), withdrawable: num(s.withdrawable),
      notional: num(ms.totalNtlPos), maintenanceMargin: num(s.crossMaintenanceMarginUsed), positions,
    }
  }

  async spotBalances(mids?: Record<string, string>): Promise<HlSpotBalance[]> {
    const s = await this.spotState()
    const bal = (s.balances ?? []).filter((b) => Number(b.total) !== 0)
    if (bal.some((b) => b.coin !== 'USDC') && !mids) mids = await this.client.info<Record<string, string>>({ type: 'allMids' })
    return bal.map((b) => {
      const total = Number(b.total)
      const outcome = parseOutcomeCoin(b.coin)
      const pair = b.coin === 'USDC' || outcome ? undefined : this.markets.spotPairOf(b.coin)
      // an outcome share is worth its side's mid (0..1); the book is `#…`, the balance `+…`
      const px = b.coin === 'USDC' ? 1 : outcome ? Number(mids?.[outcome.coin] ?? 0) : pair ? Number(mids?.[pair.coin] ?? pair.midPx ?? pair.markPx) : 0
      const entry = b.entryNtl === undefined ? NaN : Number(b.entryNtl)
      return { coin: b.coin, tokenIndex: b.token, total, hold: Number(b.hold), usdValue: total * (Number.isFinite(px) && px > 0 ? px : 0), ...(Number.isFinite(entry) ? { entryNtl: entry } : {}) }
    })
  }

  /** all open orders incl. triggers on the main dex and the used HIP-3 dexes */
  async openOrders(): Promise<HlOpenOrder[]> {
    const dexes = ['', ...this.dexes]
    const lists = await Promise.all(dexes.map((dex) => this.client.info<any[]>(dex ? { type: 'frontendOpenOrders', user: this.address, dex } : { type: 'frontendOpenOrders', user: this.address })))
    const seen = new Set<number>()
    const out: HlOpenOrder[] = []
    for (const o of lists.flat()) {
      if (seen.has(o.oid)) continue
      seen.add(o.oid)
      out.push({
        coin: o.coin, dex: dexOfCoin(o.coin), oid: o.oid, ...(o.cloid ? { cloid: o.cloid } : {}), side: o.side === 'B' ? 'buy' : 'sell',
        limitPx: num(o.limitPx), size: num(o.sz), origSize: num(o.origSz ?? o.sz), reduceOnly: !!o.reduceOnly, orderType: o.orderType ?? 'Limit',
        tif: o.tif ?? null, isTrigger: !!o.isTrigger, triggerPx: o.isTrigger ? num(o.triggerPx) : null, triggerCondition: o.triggerCondition ?? null,
        isPositionTpsl: !!o.isPositionTpsl, timestamp: num(o.timestamp),
      })
    }
    return out
  }

  /**
   * Everything the trading screen shows, in one call. `openOrders`: a list the caller read a moment ago (a screen that
   * refreshes often re-reads them less often: weight 20 per dex against 2 for the balances). Cap checks never pass one.
   */
  async summary(o: { openOrders?: HlOpenOrder[] } = {}): Promise<HlAccountSummary> {
    const dexes = ['', ...this.dexes]
    const [perps, spot, openOrders] = await Promise.all([Promise.all(dexes.map((d) => this.perpBalance(d))), this.spotBalances(), o.openOrders ?? this.openOrders()])
    const perpNotionalUsd = perps.reduce((a, p) => a + p.positions.reduce((b, x) => b + Math.abs(x.positionValue), 0), 0)
    const spotExposureUsd = spot.filter((b) => b.coin !== 'USDC').reduce((a, b) => a + b.usdValue, 0)
    const pending = openOrders.filter((o) => !o.reduceOnly && !o.isTrigger && (this.markets.find(o.coin)?.kind === 'perp' || o.side === 'buy'))
      .reduce((a, o) => a + o.size * o.limitPx, 0)
    return {
      address: this.address, perps, spot, openOrders,
      accountValueUsd: perps.reduce((a, p) => a + p.accountValue, 0) + spot.reduce((a, b) => a + b.usdValue, 0),
      perpNotionalUsd, spotExposureUsd, exposureUsd: perpNotionalUsd + spotExposureUsd + pending,
      unrealizedPnl: perps.reduce((a, p) => a + p.positions.reduce((b, x) => b + x.unrealizedPnl, 0), 0),
    }
  }

  async positions(): Promise<HlPosition[]> {
    return (await Promise.all(['', ...this.dexes].map((d) => this.perpBalance(d)))).flatMap((p) => p.positions)
  }

  /** fills of this account (newest first; Hyperliquid returns at most 2000) */
  fills = (sinceMs?: number) =>
    this.client.info<any[]>(sinceMs === undefined ? { type: 'userFills', user: this.address } : { type: 'userFillsByTime', user: this.address, startTime: sinceMs })
  /** funding payments since `sinceMs` */
  funding = (sinceMs: number, endMs?: number) => this.client.info<any[]>(endMs === undefined ? { type: 'userFunding', user: this.address, startTime: sinceMs } : { type: 'userFunding', user: this.address, startTime: sinceMs, endTime: endMs })
  orderStatus = (oidOrCloid: number | Hex) => this.client.info<any>({ type: 'orderStatus', user: this.address, oid: oidOrCloid })

  /** distance from the mark to the liquidation price per position; `warn` when closer than `warnPct` % */
  async liquidationRisk(warnPct = 10) {
    const ps = await this.positions()
    const mids: Record<string, number> = {}
    for (const p of ps) if (!(p.coin in mids)) mids[p.coin] = await this.mid(p.coin).catch(() => p.entryPx)
    return ps.map((p) => {
      const mark = mids[p.coin]
      const distancePct = p.liquidationPx === null ? null : (Math.abs(mark - p.liquidationPx) / mark) * 100
      return { coin: p.coin, side: p.side, mark, liquidationPx: p.liquidationPx, distancePct, warn: distancePct !== null && distancePct < warnPct }
    })
  }

  // ---------------------------------------------------------------- notional cap

  /**
   * Exposure after a new order: current |positions| + spot holdings + open orders that add exposure + the part of the
   * new order that adds exposure (an order against an existing position only adds what exceeds it). Throws
   * NotionalCapError above the cap. `replacingOid` = the order a modify replaces (not counted twice). The account
   * data is checked for plausibility first (assertSaneSummary): absurd data is refused, never trusted to pass the cap.
   */
  async checkCap(m: HlMarket, isBuy: boolean, size: number, px: number, summary?: HlAccountSummary, replacingOid?: number): Promise<number> {
    if (!Number.isFinite(this.notionalCapUsd)) return 0
    if (!(size > 0) || !Number.isFinite(size) || !(px > 0) || !Number.isFinite(px)) throw new Error(`bad order size ${size} / price ${px}`)
    const s = summary ?? (await this.summary())
    assertSaneSummary(s, this.markets)
    let current = s.exposureUsd
    if (replacingOid !== undefined) {
      const old = s.openOrders.find((o) => o.oid === replacingOid && !o.reduceOnly && !o.isTrigger)
      if (old) current -= old.size * old.limitPx
    }
    let added = 0
    if (m.kind === 'spot') added = isBuy ? size * px : 0
    else {
      const pos = s.perps.flatMap((p) => p.positions).find((p) => p.coin === m.coin)
      const opposite = pos && (pos.szi > 0) !== isBuy ? pos.size : 0
      added = Math.max(0, size - opposite) * px
    }
    if (current + added > this.notionalCapUsd + 1e-9) throw new NotionalCapError(this.notionalCapUsd, current, added)
    return current + added
  }
}
