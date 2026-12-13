/**
 * Trading HIP-4 OUTCOME markets from the one-time account (docs/PREDICT-HIP4.md). An outcome order is Hyperliquid's
 * ordinary L1 `order` action (msgpack + phantom agent, signed on the device by the account's key) with the outcome's
 * asset id `100_000_000 + 10 * outcome + side`; cancels are ordinary `cancel` actions. Nothing new is signed, so
 * services/hl-proxy forwards them unchanged (its /info allowlist needs `outcomeMeta`, `outcomeTemplates`,
 * `settledOutcome` and `#` coins; see the proxy).
 *
 * What the account holds: an outcome side is a TOKEN on the spot balance (`+<encoding>`), bought with USDC on the
 * spot balance. A share pays 1 USDC if its side wins (settleFraction for Yes, 1 - settleFraction for No), 0 if it
 * loses; Hyperliquid converts it automatically at settlement. Buying (minting) is free of Hyperliquid fees; selling
 * and settlement pay the account's spot taker rate (scaled up on deployer markets). Our builder code rides on every
 * order (Hyperliquid charges builder fees on outcome buys AND sells, in USDC; docs: HIP-4 deployer actions).
 *
 * Checks before signing (same spirit as hlTrading.ts, security review M-6):
 *  - the coin is a live outcome of the catalog read from Hyperliquid, settled in USDC (the only token we hold)
 *  - the asset id is computed from the coin, never taken from a list (a proxy cannot swap markets under a name)
 *  - market orders: the reference mid must be within OUTCOME_MAX_DEVIATION (absolute, prices are 0..1) of the fresh
 *    mark price; limit prices must lie on the grid inside (0, 1)
 *  - whole shares; buys of at least `minOrderUsd` ($10, Hyperliquid's documented order minimum elsewhere; for outcomes
 *    UNCONFIRMED, so it is kept); sells never above the free balance; buys count towards the account's notional cap
 */
import type { Hex } from 'viem'
import type { HyperliquidClient } from './hyperliquid'
import {
  HlActionError, HlPriceCheckError, orderAction, orderWire, parseStatus,
  type HlMarket, type HlTrader, type OrderStatus, type PlacedOrder,
} from './hlTrading'
import {
  buildOutcomeCatalog, isOutcomePrice, isOutcomeToken, outcomeMarketLimit, outcomeTickPrice, outcomeOf, parseOutcomeCoin,
  type OutcomeCatalog, type OutcomeInfo, type OutcomeSideInfo,
} from './hlOutcomeMeta'

export * from './hlOutcomeMeta'

/** a market order's mid may be at most this far from the fresh mark price (absolute: outcome prices are 0..1) */
export const OUTCOME_MAX_DEVIATION = 0.1

/** `outcomeMeta` + `outcomeTemplates` -> the catalog; templates are optional (titles fall back to the raw spec) */
export async function loadOutcomeCatalog(client: Pick<HyperliquidClient, 'info'>): Promise<OutcomeCatalog> {
  const [meta, templates] = await Promise.all([
    client.info<any>({ type: 'outcomeMeta' }),
    client.info<unknown>({ type: 'outcomeTemplates' }).catch(() => undefined),
  ])
  if (!meta || !Array.isArray(meta.outcomes)) throw new Error('Hyperliquid: no outcome markets in the answer')
  return buildOutcomeCatalog(meta, templates)
}

/**
 * An HlMarket-shaped view of one outcome side, for the account's notional cap (HlTrader.checkCap treats it like spot:
 * a buy adds its value, a sell adds nothing) and for collateral moves. Never put into HlMarkets: perps code must not
 * list or pin it.
 */
export function outcomeCapMarket(info: OutcomeInfo, side: OutcomeSideInfo): HlMarket {
  return {
    kind: 'spot', dex: '', coin: side.coin, name: `${info.fullTitle} · ${side.name}`, assetId: side.assetId, szDecimals: 0, pxDecimals: 5,
    maxLeverage: 1, marginMode: 'cross', isolatedOnly: false, delisted: false, collateral: info.quoteToken, markPx: 0, midPx: null,
    prevDayPx: 0, dayVolumeUsd: 0, openInterestUsd: 0, funding: 0,
  }
}

/** fresh mark / mid of an outcome coin from `spotMetaAndAssetCtxs` (outcome contexts carry their `#` coin) */
export async function outcomeContext(client: Pick<HyperliquidClient, 'info'>, coin: string): Promise<{ markPx: number; midPx: number | null; prevDayPx: number | null; dayNtlVlm: number }> {
  const r = await client.info<any[]>({ type: 'spotMetaAndAssetCtxs' })
  const c = ((r?.[1] ?? []) as any[]).find((x) => x?.coin === coin)
  const markPx = Number(c?.markPx)
  if (!(markPx > 0 && markPx < 1)) throw new HlPriceCheckError(`no mark price for ${coin}`)
  const mid = c?.midPx == null ? null : Number(c.midPx)
  return { markPx, midPx: mid !== null && mid > 0 && mid < 1 ? mid : null, prevDayPx: c?.prevDayPx == null ? null : Number(c.prevDayPx), dayNtlVlm: Number(c?.dayNtlVlm ?? 0) || 0 }
}

/** the mid of an outcome coin (allMids carries `#` coins) */
export async function outcomeMid(client: Pick<HyperliquidClient, 'info'>, coin: string): Promise<number> {
  const mids = await client.info<Record<string, string>>({ type: 'allMids' })
  const px = Number(mids?.[coin])
  if (!(px > 0 && px < 1)) throw new Error(`no price for ${coin} right now`)
  return px
}

/** refuse a reference price further than OUTCOME_MAX_DEVIATION from the fresh mark (M-6: data comes through our proxy) */
export async function checkOutcomeReference(client: Pick<HyperliquidClient, 'info'>, coin: string, px: number, maxDeviation = OUTCOME_MAX_DEVIATION) {
  if (!(px > 0 && px < 1)) throw new HlPriceCheckError(`bad reference price ${px}`)
  const ctx = await outcomeContext(client, coin)
  if (Math.abs(px - ctx.markPx) > maxDeviation) {
    throw new HlPriceCheckError(`order refused: ${coin} price ${px} is ${Math.abs(px - ctx.markPx).toFixed(3)} away from the mark price ${ctx.markPx} (limit ${maxDeviation})`)
  }
  return ctx
}

export interface OutcomeOrderInput {
  /** '#<encoding>': the side to buy or sell */
  coin: string
  side: 'buy' | 'sell'
  /** whole shares */
  shares: number | string
  type: 'market' | 'limit'
  /** limit orders: the price per share (0..1) */
  price?: number
  tif?: 'Gtc' | 'Ioc' | 'Alo'
  /** market orders: relative bound, default 5 % */
  slippage?: number
  /** market orders: the checked mid the order is priced from (default: read now) */
  refPx?: number
  /**
   * the price the user approved (a plan's `price`): a market order re-planned after the approval is never priced worse
   * (a buy's limit is at most this, a sell's at least this), so the approval's "at most X per share" holds
   */
  approvedPrice?: string
  cloid?: Hex
}

export interface OutcomeOrderPlan {
  info: OutcomeInfo
  side: OutcomeSideInfo
  isBuy: boolean
  shares: number
  /** wire price */
  price: string
  /** what the order is expected to fill at (mid for market orders, the limit price otherwise) */
  refPx: number
  tif: 'Gtc' | 'Ioc' | 'Alo'
  /** shares * refPx */
  notional: number
}

/** whole shares from a typed number or string; throws below one share */
export function wholeShares(x: number | string): number {
  const n = Number(typeof x === 'string' ? x.trim() : x)
  if (!Number.isFinite(n) || n <= 0) throw new Error(`bad size ${x}`)
  const s = Math.floor(n + 1e-9)
  if (s < 1) throw new Error('The smallest order is 1 share')
  if (!Number.isSafeInteger(s)) throw new Error(`bad size ${x}`)
  return s
}

/**
 * Everything checked before an outcome order is signed, without sending anything. `freeShares` = the side's free
 * balance (sells), `minOrderUsd` applies to buys.
 */
export async function planOutcomeOrder(
  client: Pick<HyperliquidClient, 'info'>,
  cat: OutcomeCatalog,
  i: OutcomeOrderInput,
  o: { freeShares?: number; minOrderUsd?: number; slippage?: number } = {},
): Promise<OutcomeOrderPlan> {
  const p = parseOutcomeCoin(i.coin)
  if (!p || !i.coin.startsWith('#')) throw new Error(`${i.coin} is not an outcome market`)
  const x = outcomeOf(cat, i.coin)
  if (!x) throw new Error(`${i.coin} is not a live outcome market (settled or unknown)`)
  // a name Hyperliquid's template list did not fill ('{shortNameB}'): the approval could not say what is bought
  if ([x.info.fullTitle, x.side.name].some((t) => /[{}]/.test(t))) throw new Error('The names of this market did not load from Hyperliquid. Nothing was placed: try again in a minute')
  if (x.info.quoteToken !== 'USDC') throw new Error(`${x.info.title} settles in ${x.info.quoteToken || 'an unknown token'}: only USDC markets can be traded from Sotto`)
  const isBuy = i.side === 'buy'
  const shares = wholeShares(i.shares)
  let price: string
  let refPx: number
  let tif: 'Gtc' | 'Ioc' | 'Alo'
  if (i.type === 'market') {
    refPx = i.refPx ?? (await outcomeMid(client, i.coin))
    await checkOutcomeReference(client, i.coin, refPx)
    price = outcomeMarketLimit(refPx, isBuy, i.slippage ?? o.slippage ?? 0.05)
    if (i.approvedPrice !== undefined) {
      const a = Number(i.approvedPrice)
      if (!isOutcomePrice(i.approvedPrice)) throw new Error(`bad approved price ${i.approvedPrice}`)
      // the IOC fills only at or better than its limit: capping it at the approved price keeps the approval true
      if (isBuy ? Number(price) > a : Number(price) < a) price = outcomeTickPrice(a)
    }
    tif = 'Ioc'
  } else {
    if (i.price === undefined || !(i.price > 0 && i.price < 1)) throw new Error('A limit price is between 0 and 1 USDC per share')
    price = outcomeTickPrice(i.price)
    refPx = Number(price)
    tif = i.tif ?? 'Gtc'
  }
  const notional = shares * refPx
  const min = o.minOrderUsd ?? 10
  if (isBuy && notional < min) throw new Error(`order value $${notional.toFixed(2)} is below the $${min} minimum`)
  if (!isBuy && o.freeShares !== undefined && shares > o.freeShares + 1e-9) {
    throw new Error(o.freeShares > 0 ? `Only ${Math.floor(o.freeShares)} ${x.side.name} shares are free to sell` : `No ${x.side.name} shares of this market on the account`)
  }
  return { info: x.info, side: x.side, isBuy, shares, price, refPx, tif, notional }
}

const statusesOf = (r: any): OrderStatus[] => {
  const s = r?.data?.statuses
  if (!Array.isArray(s)) throw new HlActionError(`unexpected response ${JSON.stringify(r)}`, r)
  return s.map(parseStatus)
}

/** the signed `order` action of a plan (pure; the builder code of the trader rides on it) */
export function outcomeOrderAction(plan: Pick<OutcomeOrderPlan, 'side' | 'isBuy' | 'price' | 'shares' | 'tif'>, builder: { b: `0x${string}`; f: number } | null, cloid?: Hex) {
  return orderAction([orderWire({ assetId: plan.side.assetId, isBuy: plan.isBuy, price: plan.price, size: String(plan.shares), reduceOnly: false, type: { limit: { tif: plan.tif } }, cloid })], 'na', builder)
}

/**
 * Plan (above), check the notional cap for buys, sign and send. The caller moves the USDC a buy needs to the spot
 * balance first (wallet-core does it with usdClassTransfer). Throws HlActionError when Hyperliquid rejects it.
 */
export async function placeOutcomeOrder(t: HlTrader, cat: OutcomeCatalog, i: OutcomeOrderInput, o: { freeShares?: number; plan?: OutcomeOrderPlan } = {}): Promise<PlacedOrder & { plan: OutcomeOrderPlan }> {
  let freeShares = o.freeShares
  if (i.side === 'sell' && freeShares === undefined) freeShares = await freeOutcomeShares(t, i.coin)
  const plan = o.plan ?? (await planOutcomeOrder(t.client, cat, i, { freeShares, minOrderUsd: t.minOrderUsd, slippage: t.slippage }))
  if (plan.isBuy) await t.checkCap(outcomeCapMarket(plan.info, plan.side), true, plan.shares, plan.refPx)
  const action = outcomeOrderAction(plan, t.builder, i.cloid)
  const { response, nonce } = await t.sendL1(action)
  const st = statusesOf(response)
  if (st[0]?.status === 'error') throw new HlActionError(`order rejected: ${st[0].error}`, response)
  return { entry: st[0], action, nonce, plan }
}

/** cancel a resting outcome order (asset id from the coin) */
export async function cancelOutcomeOrder(t: HlTrader, coin: string, oid: number): Promise<OrderStatus[]> {
  const p = parseOutcomeCoin(coin)
  if (!p || !coin.startsWith('#')) throw new Error(`${coin} is not an outcome market`)
  return statusesOf((await t.sendL1({ type: 'cancel', cancels: [{ a: p.assetId, o: oid }] })).response)
}

/** free shares of one side on the account ('#…' coin) */
export async function freeOutcomeShares(t: HlTrader, coin: string): Promise<number> {
  const p = parseOutcomeCoin(coin)
  if (!p) return 0
  const b = ((await t.spotState()).balances ?? []).find((x) => x.coin === p.token)
  return b ? Math.max(0, Number(b.total) - Number(b.hold)) : 0
}

// ------------------------------------------------------------------ positions

export interface OutcomePosition {
  /** book coin '#…' (orders, fills) */
  coin: string
  /** token '+…' (balances) */
  token: string
  outcome: number
  side: 0 | 1
  /** from the catalog (question-qualified, OutcomeInfo.fullTitle); null when the outcome is not live any more */
  title: string | null
  /** 'scalar': a share pays between 0 and 1 by the settled value, so payoutIfWin is the most it can pay */
  payout: 'binary' | 'scalar' | null
  sideName: string | null
  shares: number
  /** on hold for resting sell orders */
  hold: number
  /** USDC paid for the shares held (Hyperliquid's entryNtl), when known */
  cost: number | null
  avgPx: number | null
  /** at the mid */
  value: number
  /** if this side wins: shares × 1 USDC (scalar: the most it can pay) */
  payoutIfWin: number
}

/**
 * The account's outcome positions from its spot balances (`+…` tokens) and the mids (`#…`). Pure, for the wallet and
 * the site alike.
 */
export function outcomePositions(
  balances: { coin: string; total: number | string; hold?: number | string; entryNtl?: number | string | null }[],
  cat: Pick<OutcomeCatalog, 'outcomes'> | null,
  mids: Record<string, string | number> = {},
): OutcomePosition[] {
  const out: OutcomePosition[] = []
  for (const b of balances) {
    if (!isOutcomeToken(b.coin)) continue
    const shares = Number(b.total)
    if (!(shares > 0)) continue
    const p = parseOutcomeCoin(b.coin)!
    const x = cat ? outcomeOf(cat, p.coin) : null
    const mid = Number(mids[p.coin])
    const cost = b.entryNtl === undefined || b.entryNtl === null || b.entryNtl === '' ? null : Number(b.entryNtl)
    out.push({
      coin: p.coin, token: p.token, outcome: p.outcome, side: p.side, title: x?.info.fullTitle ?? null, payout: x?.info.payout ?? null, sideName: x?.side.name ?? null,
      shares, hold: Number(b.hold ?? 0) || 0, cost: cost !== null && Number.isFinite(cost) ? cost : null,
      avgPx: cost !== null && Number.isFinite(cost) && shares > 0 ? cost / shares : null,
      value: mid > 0 && mid < 1 ? shares * mid : 0, payoutIfWin: shares,
    })
  }
  return out.sort((a, b) => b.value - a.value)
}

/**
 * Sell an outcome balance at market (IOC at mid - slippage), for closing a session. Asset id from the token; the mid is
 * checked against the mark like every market order. Throws when there is no price.
 */
export async function sellOutcomeAtMarket(t: HlTrader, token: string, shares: number, o: { slippage?: number } = {}): Promise<PlacedOrder> {
  const p = parseOutcomeCoin(token)
  if (!p) throw new Error(`${token} is not an outcome token`)
  const n = Math.floor(shares + 1e-9)
  if (n < 1) throw new Error('less than one share')
  const mid = await outcomeMid(t.client, p.coin)
  await checkOutcomeReference(t.client, p.coin, mid)
  const action = orderAction([orderWire({ assetId: p.assetId, isBuy: false, price: outcomeMarketLimit(mid, false, o.slippage ?? t.slippage), size: String(n), reduceOnly: false, type: { limit: { tif: 'Ioc' } } })], 'na', t.builder)
  const { response, nonce } = await t.sendL1(action)
  const st = statusesOf(response)
  if (st[0]?.status === 'error') throw new HlActionError(`order rejected: ${st[0].error}`, response)
  return { entry: st[0], action, nonce }
}
