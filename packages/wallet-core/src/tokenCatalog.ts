/**
 * The wallet's token list (popup Home + Swap): the main coins of Elysium pinned on top, tokenized stocks and the
 * ecosystem tokens the vault lists, memes from the indexer, and Hyperliquid markets (spot tokens, HIP-3 stock perps)
 * tagged as such. Pure data + pure functions (unit-tested, test/tokenCatalog.test.ts); nothing here fetches.
 *
 * Elysium addresses are the ones DeployFresh lists as "valuable tokens" (packages/contracts/script/DeployFresh.s.sol)
 * plus the deployment's WHYPE / USDC; a deployment file without them still gives WHYPE / USDC.
 */
import { getAddress, type Address } from 'viem'

export type TokenGroup = 'main' | 'stock' | 'elysium' | 'meme' | 'hlSpot' | 'hlStock'

export interface CatalogToken {
  /** ERC-20 address on Elysium; 'native' for HYPE */
  address: Address | 'native'
  symbol: string
  name: string
  decimals: number
  group: TokenGroup
  /** how to price it: a Hyperliquid perp coin (HYPE, BTC, ETH), a HIP-3 stock ticker, or $1 */
  price?: { hl?: string; stock?: string; usd?: number }
  /** HYPE: what the private balance holds instead (the vault keeps wrapped HYPE) */
  privateAs?: 'WHYPE'
}

/** a Hyperliquid market shown in the token picker (spot token or HIP-3 stock perp) */
export interface HlPickerToken {
  coin: string
  symbol: string
  name: string
  group: 'hlSpot' | 'hlStock'
  priceUsd: number | null
  change24hPct: number | null
  dayVolumeUsd: number
  dex: string
}

export interface MemeLike {
  address: string
  symbol: string
  name: string
  priceUsd: number | null
  change24hPct: number | null
  volume24hUsd?: number | null
  privateBuy?: boolean
}

export const TAG_TEXT: Record<TokenGroup, string> = {
  main: 'Main',
  stock: 'Tokenized stock',
  elysium: 'Elysium',
  meme: 'Meme',
  hlSpot: 'Hyperliquid spot',
  hlStock: 'Hyperliquid stock perp',
}

const T = (address: string, symbol: string, name: string, decimals: number, group: TokenGroup, price?: CatalogToken['price']): CatalogToken =>
  ({ address: getAddress(address), symbol, name, decimals, group, ...(price ? { price } : {}) })

/** Elysium mainnet (99901): the coins the vault lists with USD limits (DeployFresh "valuable tokens") */
const ELYSIUM_99901: CatalogToken[] = [
  T('0x248888D396A546A69A188f3Deb476964e581E9d0', 'kHYPE', 'Kinetiq Staked HYPE', 18, 'main', { hl: 'HYPE' }),
  T('0xE9C29585EAe4B9a55b02a9605AEa892B40d972E8', 'UBTC', 'Unit Bitcoin', 8, 'main', { hl: 'BTC' }),
  T('0x7A66A75fe41Bc26867C17fe1bc7D1C076EBd4eCd', 'UETH', 'Unit Ethereum', 18, 'main', { hl: 'ETH' }),
  T('0x3BdE42a1dA8F1D95564f2c4a51a0cF73a725674C', 'USDT0', 'USDT0', 6, 'main', { usd: 1 }),
  T('0xadAE7B70EdE8b76D9FCa39C2ca8901D131a07613', 'USDP', 'USD Pangea', 6, 'main', { usd: 1 }),
  T('0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0', 'KNTQ', 'Kinetiq', 18, 'elysium'),
  T('0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327', 'MONTRA', 'Montra', 18, 'elysium'),
  T('0x11265018bF2d5a99fb71EFaE73aD670203C1dF44', 'wNVDAx', 'Wrapped NVIDIA xStock', 18, 'stock', { stock: 'NVDA' }),
  T('0x9039Ebd84eE2a0e198EB265E692390762995872C', 'wQQQx', 'Wrapped Nasdaq xStock', 18, 'stock', { stock: 'QQQ' }),
  T('0x437c847644ff22Cbcf0eA56896aA25504Aad93b4', 'wSPYx', 'Wrapped SP500 xStock', 18, 'stock', { stock: 'SPY' }),
  T('0x5CeFf5C7316067b81B537a9aE011d6882f0A558A', 'EQNVDA', 'EQX Tokenized NVDA', 8, 'stock', { stock: 'NVDA' }),
  T('0x8264c91CedFE6CC078116083d5a3e198c16B1898', 'EQSPCX', 'EQX Tokenized SPCX', 8, 'stock'),
  T('0x7559191F12413d122493Fe43dE6d0B4544C6579F', 'EQTSLA', 'EQX Tokenized TSLA', 8, 'stock', { stock: 'TSLA' }),
]

/**
 * Every known token of a network, main coins first: HYPE (native), WHYPE, USDC from the deployment file, then the
 * network's built-in list (Elysium mainnet only).
 */
export function catalogFor(chainId: number, deployment?: Record<string, unknown> | null): CatalogToken[] {
  const out: CatalogToken[] = [{ address: 'native', symbol: 'HYPE', name: 'Hyperliquid', decimals: 18, group: 'main', price: { hl: 'HYPE' }, privateAs: 'WHYPE' }]
  if (deployment?.WHYPE) out.push(T(String(deployment.WHYPE), 'WHYPE', 'Wrapped HYPE', 18, 'main', { hl: 'HYPE' }))
  if (deployment?.USDC) out.push(T(String(deployment.USDC), 'USDC', 'USD Coin', 6, 'main', { usd: 1 }))
  if (chainId === 99901) out.push(...ELYSIUM_99901)
  return out
}

/** Hyperliquid market rows (wallet-core perps MarketRow, the fields used here) */
export interface HlRowLike {
  coin: string
  name: string
  kind: 'perp' | 'spot'
  category: 'perp' | 'hip3' | 'spot'
  dex: string
  collateral: string
  markPx: number
  midPx: number | null
  changePct: number | null
  dayVolumeUsd: number
  base?: string
}

/** HIP-3 coins are `dex:TICKER`; the ticker is what a user searches for */
const ticker = (coin: string) => coin.includes(':') ? coin.split(':').pop()! : coin

/** Hyperliquid rows -> picker entries: USDC-quoted spot tokens and HIP-3 perps (stocks, indices, commodities) */
export function hlPickerTokens(rows: readonly HlRowLike[]): HlPickerToken[] {
  const out: HlPickerToken[] = []
  for (const r of rows) {
    const price = r.midPx ?? (r.markPx || null)
    if (r.category === 'spot' && r.collateral === 'USDC' && r.base) {
      out.push({ coin: r.coin, symbol: r.base, name: r.name, group: 'hlSpot', priceUsd: price, change24hPct: r.changePct, dayVolumeUsd: r.dayVolumeUsd, dex: '' })
    } else if (r.category === 'hip3') {
      out.push({ coin: r.coin, symbol: ticker(r.coin), name: `${ticker(r.coin)} perp · ${r.dex}`, group: 'hlStock', priceUsd: price, change24hPct: r.changePct, dayVolumeUsd: r.dayVolumeUsd, dex: r.dex })
    }
  }
  return out.sort((a, b) => b.dayVolumeUsd - a.dayVolumeUsd)
}

export interface PickerEntry {
  id: string
  symbol: string
  name: string
  group: TokenGroup
  tag: string
  /** Elysium tokens */
  address?: Address | 'native'
  decimals?: number
  /** Hyperliquid markets */
  coin?: string
  priceUsd: number | null
  change24hPct: number | null
  /** private balance of this token (display units), when the caller knows it */
  balance?: string
}

export interface PickerSection {
  group: TokenGroup
  title: string
  entries: PickerEntry[]
}

const SECTION_TITLE: Record<TokenGroup, string> = {
  main: 'Main',
  stock: 'Tokenized stocks on Elysium',
  elysium: 'Elysium tokens',
  meme: 'Trending memes on Elysium',
  hlSpot: 'Hyperliquid spot',
  hlStock: 'Hyperliquid stocks (perps)',
}
const ORDER: TokenGroup[] = ['main', 'stock', 'elysium', 'meme', 'hlSpot', 'hlStock']

/**
 * The Swap screen's token picker: Main pinned first, then Elysium stocks / tokens / memes, then Hyperliquid spot and
 * HIP-3 stock perps (tagged; they go through the perps account). A meme that is also a catalog token appears once.
 * `query` filters by symbol, name or address (case-insensitive; an address matches exactly).
 */
export function swapSections(o: {
  catalog: readonly CatalogToken[]
  memes?: readonly MemeLike[]
  hl?: readonly HlPickerToken[]
  prices?: Record<string, { usd: number | null; change24hPct: number | null }>
  balances?: Record<string, string>
  query?: string
  limitPerSection?: number
}): PickerSection[] {
  const seen = new Set<string>()
  const entries: PickerEntry[] = []
  for (const t of o.catalog) {
    const k = String(t.address).toLowerCase()
    seen.add(k)
    const p = o.prices?.[k]
    entries.push({
      id: k, symbol: t.symbol, name: t.name, group: t.group, tag: TAG_TEXT[t.group], address: t.address, decimals: t.decimals,
      priceUsd: p?.usd ?? null, change24hPct: p?.change24hPct ?? null, ...(o.balances?.[k] ? { balance: o.balances[k] } : {}),
    })
  }
  for (const m of o.memes ?? []) {
    let a: Address
    try {
      a = getAddress(m.address)
    } catch {
      continue
    }
    const k = a.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    entries.push({
      id: k, symbol: m.symbol, name: m.name, group: 'meme', tag: TAG_TEXT.meme, address: a, decimals: 18,
      priceUsd: m.priceUsd, change24hPct: m.change24hPct, ...(o.balances?.[k] ? { balance: o.balances[k] } : {}),
    })
  }
  for (const h of o.hl ?? []) {
    entries.push({ id: `hl:${h.coin}`, symbol: h.symbol, name: h.name, group: h.group, tag: TAG_TEXT[h.group], coin: h.coin, priceUsd: h.priceUsd, change24hPct: h.change24hPct })
  }
  const q = (o.query ?? '').trim().toLowerCase()
  const hit = (e: PickerEntry) => !q || (/^0x[0-9a-f]{40}$/.test(q) ? e.id === q : e.symbol.toLowerCase().includes(q) || e.name.toLowerCase().includes(q) || e.id.includes(q))
  const filtered = entries.filter(hit)
  if (q) {
    // exact symbol matches first inside each section
    filtered.sort((a, b) => Number(b.symbol.toLowerCase() === q) - Number(a.symbol.toLowerCase() === q))
  }
  const limit = o.limitPerSection ?? Infinity
  return ORDER.map((g) => ({ group: g, title: SECTION_TITLE[g], entries: filtered.filter((e) => e.group === g).slice(0, limit) })).filter((s) => s.entries.length)
}
