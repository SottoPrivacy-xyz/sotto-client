/**
 * Pinned Hyperliquid asset ids (security review M-6: the extension reads Hyperliquid through our own proxy,
 * services/hl-proxy; a compromised proxy could answer `metaAndAssetCtxs` with a reordered universe so that "ETH" in the
 * UI signs an order for asset 0 = BTC). Asset ids on Hyperliquid are append-only (a delisted coin keeps its index),
 * so the ids of the markets the product lists can be shipped with the client library and every loaded market list is checked
 * against them. Coins that are not pinned are pinned on first sight per session (`HlTrader`, `loadMarkets({ previous })`).
 *
 * Source: real mainnet `perpDexs` / `metaAndAssetCtxs` / `spotMetaAndAssetCtxs` answers of 2026-11-30
 * (packages/client/test/fixtures-hl-markets.json); HYPE perp = 159. Testnet ids differ and are NOT pinned (empty table):
 * on testnet only the first-sight pinning applies.
 */
import type { HlMarket, HlMarkets } from './hlTrading'

export interface PinnedMarket {
  /** Hyperliquid coin id ('BTC', 'xyz:TSLA', '@107') */
  coin: string
  /** the display name the client library derives for it ('BTC', 'TSLA', 'HYPE/USDC') */
  name: string
  assetId: number
}

const perps = (names: [string, number][]): PinnedMarket[] => names.map(([coin, assetId]) => ({ coin, name: coin, assetId }))

/** mainnet: main-dex perps (index in `meta.universe`), HIP-3 dex "xyz" (index 1 in perpDexs), spot (10000 + pair index) */
const MAINNET: PinnedMarket[] = [
  ...perps([
    ['BTC', 0], ['ETH', 1], ['ATOM', 2], ['DYDX', 4], ['SOL', 5], ['AVAX', 6], ['BNB', 7], ['APE', 8], ['OP', 9], ['LTC', 10],
    ['ARB', 11], ['DOGE', 12], ['INJ', 13], ['SUI', 14], ['kPEPE', 15], ['CRV', 16], ['LDO', 17], ['LINK', 18], ['STX', 19],
    ['CFX', 21], ['GMX', 23], ['SNX', 24], ['XRP', 25], ['BCH', 26], ['APT', 27], ['AAVE', 28], ['COMP', 29], ['WLD', 31],
    ['HYPE', 159],
  ]),
  { coin: 'xyz:XYZ100', name: 'XYZ100', assetId: 110000 },
  { coin: 'xyz:TSLA', name: 'TSLA', assetId: 110001 },
  { coin: 'xyz:NVDA', name: 'NVDA', assetId: 110002 },
  { coin: 'xyz:GOLD', name: 'GOLD', assetId: 110003 },
  { coin: 'PURR/USDC', name: 'PURR/USDC', assetId: 10000 },
  { coin: '@107', name: 'HYPE/USDC', assetId: 10107 },
]

export const HL_PINNED_MARKETS: { readonly mainnet: readonly PinnedMarket[]; readonly testnet: readonly PinnedMarket[] } = {
  mainnet: MAINNET,
  testnet: [],
}

export const pinnedMarkets = (mainnet: boolean): readonly PinnedMarket[] => (mainnet ? HL_PINNED_MARKETS.mainnet : HL_PINNED_MARKETS.testnet)

export class HlMarketPinError extends Error {
  constructor(message: string) {
    super(`market data refused: ${message} (the Hyperliquid proxy may be lying; nothing was signed)`)
    this.name = 'HlMarketPinError'
  }
}

/** the pin of a coin id on this network, if any */
export function pinOf(coin: string, mainnet: boolean): PinnedMarket | undefined {
  return pinnedMarkets(mainnet).find((p) => p.coin === coin)
}

/** throws HlMarketPinError if `m` contradicts the shipped pin of its coin */
export function assertPinnedMarket(m: Pick<HlMarket, 'coin' | 'name' | 'assetId'>, mainnet: boolean): void {
  const p = pinOf(m.coin, mainnet)
  if (!p) return
  if (p.assetId !== m.assetId) throw new HlMarketPinError(`${m.coin} has asset id ${m.assetId}, pinned ${p.assetId}`)
  if (p.name !== m.name) throw new HlMarketPinError(`${m.coin} is shown as "${m.name}", pinned "${p.name}"`)
}

/**
 * Check a freshly loaded market list: every pinned coin that is present has its pinned asset id and display name, a
 * pinned display name resolves to the pinned market, and (with `previous`) no coin changed its asset id since the
 * previous load. A pinned coin missing from the list is not an error (it simply cannot be traded).
 */
export function verifyMarketPins(markets: HlMarkets, o: { mainnet: boolean; previous?: HlMarkets }): void {
  for (const m of markets.list) assertPinnedMarket(m, o.mainnet)
  for (const p of pinnedMarkets(o.mainnet)) {
    const byName = markets.find(p.name)
    if (byName && byName.assetId !== p.assetId) throw new HlMarketPinError(`"${p.name}" resolves to asset id ${byName.assetId}, pinned ${p.assetId}`)
  }
  if (o.previous) {
    for (const m of markets.list) {
      const old = o.previous.find(m.coin)
      if (old && old.coin === m.coin && old.assetId !== m.assetId) throw new HlMarketPinError(`${m.coin} changed asset id ${old.assetId} -> ${m.assetId}`)
    }
  }
}
