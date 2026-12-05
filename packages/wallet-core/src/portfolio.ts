/**
 * Home screen numbers: USD prices with 24 h change for the wallet's tokens, and the merged coin list (public +
 * private amount per token, USD value) with the totals. Pure functions (test/portfolio.test.ts).
 *
 * Prices come from what the wallet already reads: Hyperliquid's market list (through our hl-proxy; HYPE / BTC / ETH
 * perps and HIP-3 stock perps), the indexer's meme list, $1 for stablecoins, and the deployment's reference prices
 * (DeployFresh `valuablePriceCents`) as a last resort without a 24 h change.
 */
import { formatUnits, type Address } from 'viem'
import type { CatalogToken, HlRowLike, MemeLike, TokenGroup } from './tokenCatalog'

export interface Price {
  usd: number | null
  change24hPct: number | null
}

export type PriceBook = Record<string, Price>

const key = (a: string) => a.toLowerCase()

/** prices by lower-case token address ('native' for HYPE) */
export function priceBook(o: {
  catalog: readonly CatalogToken[]
  hl?: readonly HlRowLike[]
  memes?: readonly MemeLike[]
  deployment?: Record<string, unknown> | null
}): PriceBook {
  const perp = new Map<string, HlRowLike>()
  const stock = new Map<string, HlRowLike>()
  for (const r of o.hl ?? []) {
    if (r.category === 'perp') perp.set(r.coin, r)
    else if (r.category === 'hip3') {
      const t = r.coin.split(':').pop()!
      const prev = stock.get(t)
      if (!prev || r.dayVolumeUsd > prev.dayVolumeUsd) stock.set(t, r) // the most traded dex quoting this ticker
    }
  }
  const px = (r: HlRowLike): Price => ({ usd: r.midPx ?? (r.markPx || null), change24hPct: r.changePct })
  // deployment reference prices (US cents per whole token), aligned with valuableTokens
  const ref = new Map<string, number>()
  const vt = o.deployment?.valuableTokens
  const vc = o.deployment?.valuablePriceCents
  if (Array.isArray(vt) && Array.isArray(vc)) vt.forEach((a, i) => Number.isFinite(Number(vc[i])) && ref.set(key(String(a)), Number(vc[i]) / 100))
  if (o.deployment?.WHYPE && o.deployment?.hypeUsdCents) ref.set(key(String(o.deployment.WHYPE)), Number(o.deployment.hypeUsdCents) / 100)

  const out: PriceBook = {}
  for (const t of o.catalog) {
    const k = key(String(t.address))
    let p: Price | null = null
    if (t.price?.usd !== undefined) p = { usd: t.price.usd, change24hPct: 0 }
    else if (t.price?.hl && perp.has(t.price.hl)) p = px(perp.get(t.price.hl)!)
    else if (t.price?.stock && stock.has(t.price.stock)) p = px(stock.get(t.price.stock)!)
    if (!p && ref.has(k)) p = { usd: ref.get(k)!, change24hPct: null }
    if (!p && t.address === 'native' && o.deployment?.hypeUsdCents) p = { usd: Number(o.deployment.hypeUsdCents) / 100, change24hPct: null }
    if (p) out[k] = p
  }
  for (const m of o.memes ?? []) {
    const k = key(m.address)
    if (!out[k] && m.priceUsd !== null && m.priceUsd !== undefined) out[k] = { usd: m.priceUsd, change24hPct: m.change24hPct ?? null }
  }
  return out
}

export interface BalanceIn {
  token: Address | 'native'
  symbol: string
  decimals: number
  balance: bigint | null
  name?: string
}

export interface PortfolioRow {
  id: string
  token: Address | 'native'
  symbol: string
  name: string
  decimals: number
  group: TokenGroup | 'other'
  public: bigint
  private: bigint
  priceUsd: number | null
  change24hPct: number | null
  publicUsd: number | null
  privateUsd: number | null
  usd: number | null
}

export interface Portfolio {
  rows: PortfolioRow[]
  totalUsd: number
  publicUsd: number
  privateUsd: number
  /** USD change over 24 h of what is held now (tokens without a 24 h change count as flat) */
  change24hUsd: number
  change24hPct: number | null
  /** tokens held without a price (not in the total) */
  unpriced: number
}

const units = (v: bigint, d: number) => Number(formatUnits(v, d))

/**
 * One row per token held publicly or privately (HYPE and WHYPE stay separate rows: public HYPE is gas, the private
 * balance holds WHYPE). Main coins are always listed (even at zero) so a new wallet is not an empty screen; the rest
 * only when held. Sorted: main coins in catalog order first, then by USD value.
 */
export function buildPortfolio(o: {
  catalog: readonly CatalogToken[]
  publicBalances: readonly BalanceIn[]
  privateBalances?: readonly BalanceIn[]
  prices: PriceBook
  /** main coins shown even at zero balance (default: HYPE, WHYPE, USDC) */
  alwaysShow?: readonly string[]
}): Portfolio {
  const always = new Set((o.alwaysShow ?? ['HYPE', 'WHYPE', 'USDC']).map((s) => s.toUpperCase()))
  const byKey = new Map<string, PortfolioRow>()
  const meta = new Map(o.catalog.map((t, i) => [key(String(t.address)), { t, i }]))
  const row = (b: BalanceIn): PortfolioRow => {
    const k = key(String(b.token))
    let r = byKey.get(k)
    if (!r) {
      const m = meta.get(k)?.t
      const p = o.prices[k]
      r = {
        id: k, token: b.token, symbol: m?.symbol ?? b.symbol, name: m?.name ?? b.name ?? b.symbol, decimals: m?.decimals ?? b.decimals,
        group: m?.group ?? 'other', public: 0n, private: 0n, priceUsd: p?.usd ?? null, change24hPct: p?.change24hPct ?? null,
        publicUsd: null, privateUsd: null, usd: null,
      }
      byKey.set(k, r)
    }
    return r
  }
  for (const b of o.publicBalances) if (b.balance !== null) row(b).public += b.balance
  for (const b of o.privateBalances ?? []) if (b.balance !== null) row(b).private += b.balance
  for (const t of o.catalog) if (always.has(t.symbol.toUpperCase())) row({ token: t.address, symbol: t.symbol, decimals: t.decimals, balance: 0n })

  let total = 0
  let pub = 0
  let priv = 0
  let change = 0
  let unpriced = 0
  const rows = [...byKey.values()].filter((r) => r.public > 0n || r.private > 0n || always.has(r.symbol.toUpperCase()))
  for (const r of rows) {
    if (r.priceUsd === null) {
      if (r.public > 0n || r.private > 0n) unpriced++
      continue
    }
    r.publicUsd = units(r.public, r.decimals) * r.priceUsd
    r.privateUsd = units(r.private, r.decimals) * r.priceUsd
    r.usd = r.publicUsd + r.privateUsd
    total += r.usd
    pub += r.publicUsd
    priv += r.privateUsd
    if (r.change24hPct !== null && r.change24hPct > -100) change += r.usd - r.usd / (1 + r.change24hPct / 100)
  }
  const order = (r: PortfolioRow) => (r.group === 'main' ? meta.get(r.id)?.i ?? 999 : 1000)
  rows.sort((a, b) => order(a) - order(b) || (b.usd ?? -1) - (a.usd ?? -1) || a.symbol.localeCompare(b.symbol))
  const before = total - change
  return {
    rows, totalUsd: total, publicUsd: pub, privateUsd: priv, change24hUsd: change,
    change24hPct: before > 0 ? (change / before) * 100 : null, unpriced,
  }
}
