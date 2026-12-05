/** Swap token list grouping (src/tokenCatalog.ts), prices + coin list (src/portfolio.ts), HL spot plan (src/hlSpot.ts). */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { catalogFor, hlPickerTokens, swapSections, type HlRowLike } from '../src/tokenCatalog'
import { buildPortfolio, priceBook } from '../src/portfolio'
import { planHlSpotBuy } from '../src/hlSpot'
import deployment from '../../client/deployments/99901.json'

const D = deployment as Record<string, unknown>
const cat = catalogFor(99901, D)
const MEME = '0x1111111111111111111111111111111111111111'
const memes = [
  { address: MEME, symbol: 'PEPE', name: 'Pepe on Elysium', priceUsd: 0.0001, change24hPct: 50 },
  { address: String(D.WHYPE), symbol: 'WHYPE', name: 'dup', priceUsd: 1, change24hPct: 0 }, // a catalog token: listed once
]
const rows: HlRowLike[] = [
  { coin: 'HYPE', name: 'HYPE', kind: 'perp', category: 'perp', dex: '', collateral: 'USDC', markPx: 40, midPx: 40, changePct: 5, dayVolumeUsd: 1e9 },
  { coin: 'BTC', name: 'BTC', kind: 'perp', category: 'perp', dex: '', collateral: 'USDC', markPx: 90_000, midPx: 90_000, changePct: -2, dayVolumeUsd: 2e9 },
  { coin: 'ETH', name: 'ETH', kind: 'perp', category: 'perp', dex: '', collateral: 'USDC', markPx: 3000, midPx: 3000, changePct: 1, dayVolumeUsd: 1e9 },
  { coin: '@107', name: 'HYPE/USDC', kind: 'spot', category: 'spot', dex: '', collateral: 'USDC', markPx: 40, midPx: 40.1, changePct: 5, dayVolumeUsd: 5e8, base: 'HYPE' },
  { coin: '@142', name: 'UBTC/USDC', kind: 'spot', category: 'spot', dex: '', collateral: 'USDC', markPx: 90_000, midPx: 90_010, changePct: -2, dayVolumeUsd: 9e7, base: 'UBTC' },
  { coin: '@9', name: 'FOO/USDH', kind: 'spot', category: 'spot', dex: '', collateral: 'USDH', markPx: 1, midPx: 1, changePct: 0, dayVolumeUsd: 1e6, base: 'FOO' },
  { coin: 'xyz:TSLA', name: 'xyz:TSLA', kind: 'perp', category: 'hip3', dex: 'xyz', collateral: 'USDC', markPx: 400, midPx: 401, changePct: 3, dayVolumeUsd: 3e8 },
  { coin: 'xyz:NVDA', name: 'xyz:NVDA', kind: 'perp', category: 'hip3', dex: 'xyz', collateral: 'USDC', markPx: 150, midPx: 150, changePct: -1, dayVolumeUsd: 2e8 },
]

test('catalog: HYPE, WHYPE, USDC first, then the majors the vault lists on Elysium', () => {
  assert.deepEqual(cat.slice(0, 3).map((t) => t.symbol), ['HYPE', 'WHYPE', 'USDC'])
  const main = cat.filter((t) => t.group === 'main').map((t) => t.symbol)
  assert.deepEqual(main, ['HYPE', 'WHYPE', 'USDC', 'kHYPE', 'UBTC', 'UETH', 'USDT0', 'USDP'])
  // every Elysium entry is a listed (valuable) token of the deployment or its WHYPE / USDC
  const listed = new Set([...(D.valuableTokens as string[]), D.WHYPE, D.USDC].map((a) => String(a).toLowerCase()))
  for (const t of cat) if (t.address !== 'native') assert.ok(listed.has(t.address.toLowerCase()), `${t.symbol} is in the deployment`)
  assert.deepEqual(catalogFor(31337, { WHYPE: D.WHYPE }).map((t) => t.symbol), ['HYPE', 'WHYPE'], 'other chains: only the deployment tokens')
})

test('swap sections: Main pinned first, memes, then tagged Hyperliquid spot and HIP-3 stock perps', () => {
  const hl = hlPickerTokens(rows)
  assert.deepEqual(hl.filter((x) => x.group === 'hlSpot').map((x) => x.symbol), ['HYPE', 'UBTC'], 'USDC-quoted spot only')
  assert.deepEqual(hl.filter((x) => x.group === 'hlStock').map((x) => x.symbol), ['TSLA', 'NVDA'])
  const s = swapSections({ catalog: cat, memes, hl })
  assert.deepEqual(s.map((x) => x.group), ['main', 'stock', 'elysium', 'meme', 'hlSpot', 'hlStock'])
  assert.equal(s[0].title, 'Main')
  assert.equal(s.find((x) => x.group === 'meme')!.entries.length, 1, 'a meme that is a catalog token is listed once')
  assert.equal(s.find((x) => x.group === 'hlSpot')!.entries[0].tag, 'Hyperliquid spot')
  assert.equal(s.find((x) => x.group === 'hlStock')!.entries[0].tag, 'Hyperliquid stock perp')
  assert.equal(s.find((x) => x.group === 'hlSpot')!.entries[0].id, 'hl:@107')
})

test('swap search: by symbol, name or exact address, across groups', () => {
  const hl = hlPickerTokens(rows)
  const q = (query: string) => swapSections({ catalog: cat, memes, hl, query }).flatMap((x) => x.entries.map((e) => `${x.group}:${e.symbol}`))
  assert.deepEqual(q('pepe'), ['meme:PEPE'])
  assert.deepEqual(q('Pepe on'), ['meme:PEPE'])
  assert.deepEqual(q(MEME.toUpperCase().replace('0X', '0x')), ['meme:PEPE'])
  assert.deepEqual(q('ubtc'), ['main:UBTC', 'hlSpot:UBTC'], 'the Elysium token and the Hyperliquid spot one, each tagged')
  assert.deepEqual(q('tsla'), ['stock:EQTSLA', 'hlStock:TSLA'])
  assert.deepEqual(q('zzzz'), [])
})

test('prices from Hyperliquid, stables at $1, memes from the indexer, deployment reference as a fallback', () => {
  const p = priceBook({ catalog: cat, hl: rows, memes, deployment: D })
  assert.deepEqual(p.native, { usd: 40, change24hPct: 5 })
  assert.equal(p[String(D.WHYPE).toLowerCase()].usd, 40)
  assert.deepEqual(p[String(D.USDC).toLowerCase()], { usd: 1, change24hPct: 0 })
  assert.equal(p['0xe9c29585eae4b9a55b02a9605aea892b40d972e8'].usd, 90_000) // UBTC <- BTC
  assert.equal(p['0x7559191f12413d122493fe43de6d0b4544c6579f'].usd, 401) // EQTSLA <- xyz:TSLA
  assert.equal(p[MEME].usd, 0.0001)
  assert.equal(p['0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0'].usd, 0.25, 'KNTQ: deployment reference')
  assert.equal(p['0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0'].change24hPct, null)
  const none = priceBook({ catalog: cat, deployment: D })
  assert.equal(none.native.usd, 68.82, 'no Hyperliquid data: HYPE from the deployment')
})

test('portfolio: public + private per token, totals and 24 h change', () => {
  const prices = priceBook({ catalog: cat, hl: rows, memes, deployment: D })
  const whype = String(D.WHYPE) as `0x${string}`
  const usdc = String(D.USDC) as `0x${string}`
  const pf = buildPortfolio({
    catalog: cat, prices,
    publicBalances: [
      { token: 'native', symbol: 'HYPE', decimals: 18, balance: 10n ** 18n }, // 1 HYPE = $40
      { token: usdc, symbol: 'USDC', decimals: 6, balance: 50_000_000n }, // $50
    ],
    privateBalances: [
      { token: whype, symbol: 'WHYPE', decimals: 18, balance: 2n * 10n ** 18n }, // $80
      { token: usdc, symbol: 'USDC', decimals: 6, balance: 100_000_000n }, // $100
      { token: MEME, symbol: 'PEPE', decimals: 18, balance: 10n ** 24n }, // 1e6 PEPE = $100
      { token: '0x2222222222222222222222222222222222222222', symbol: 'ODD', decimals: 18, balance: 1n }, // no price
    ],
  })
  assert.deepEqual(pf.rows.map((r) => r.symbol), ['HYPE', 'WHYPE', 'USDC', 'PEPE', 'ODD'])
  const u = pf.rows.find((r) => r.symbol === 'USDC')!
  assert.equal(u.public, 50_000_000n)
  assert.equal(u.private, 100_000_000n)
  assert.equal(u.usd, 150)
  assert.equal(pf.totalUsd, 370)
  assert.equal(pf.publicUsd, 90)
  assert.equal(pf.privateUsd, 280)
  assert.equal(pf.unpriced, 1)
  // 24 h: HYPE +5 % on $120 held, PEPE +50 % on $100, USDC flat
  const expected = 120 - 120 / 1.05 + (100 - 100 / 1.5)
  assert.ok(Math.abs(pf.change24hUsd - expected) < 1e-9)
  assert.ok(pf.change24hPct! > 0)
  const empty = buildPortfolio({ catalog: cat, prices, publicBalances: [] })
  assert.deepEqual(empty.rows.map((r) => r.symbol), ['HYPE', 'WHYPE', 'USDC'], 'a new wallet still lists the main coins')
  assert.equal(empty.totalUsd, 0)
})

const status = (o: Partial<Parameters<typeof planHlSpotBuy>[0]> = {}) => ({
  available: true, funding: { ok: true }, nominals: ['100', '500', '1000', '5000'], active: null, summary: null, ...o,
})

test('HL spot (mocked status): no account -> smallest standard funding, then the buy', () => {
  const p = planHlSpotBuy(status(), '@107', 50)
  assert.ok(p.ok)
  assert.deepEqual(p.ok && p.steps, [{ kind: 'fund', amount: '100', newAccount: true }, { kind: 'buy', coin: '@107', usd: 50 }])
  assert.match(p.publicNote, /public on Hyperliquid/)
  const big = planHlSpotBuy(status(), '@107', 300)
  assert.equal(big.ok && big.steps[0].kind === 'fund' && big.steps[0].amount, '500', 'never an odd size')
})

test('HL spot: enough USDC on the account -> buy only; partial USDC counts', () => {
  const active = { index: 3, address: '0xabc', headroom: '4500' }
  const rich = planHlSpotBuy(status({ active, summary: { perps: [{ dex: '', withdrawable: 70 }], spot: [{ coin: 'USDC', total: 40, hold: 5 }] } }), '@142', 100)
  assert.deepEqual(rich.ok && rich.steps, [{ kind: 'buy', coin: '@142', usd: 100 }])
  assert.equal(rich.freeUsdc, 105)
  const some = planHlSpotBuy(status({ active, summary: { perps: [{ dex: '', withdrawable: 60 }] } }), '@142', 100)
  assert.deepEqual(some.ok && some.steps[0], { kind: 'fund', amount: '100', newAccount: false })
})

test('HL spot: refusals (minimum, cap headroom, funding unavailable)', () => {
  assert.equal(planHlSpotBuy(status(), '@107', 5).ok, false)
  const capped = planHlSpotBuy(status({ active: { index: 1, address: '0x1', headroom: '0' }, summary: { perps: [{ dex: '', withdrawable: 0 }] } }), '@107', 50)
  assert.equal(capped.ok, false)
  assert.match(!capped.ok ? capped.reason : '', /funding cap/)
  const off = planHlSpotBuy(status({ funding: { ok: false, reason: 'Set the bridge keeper URL in Settings' } }), '@107', 50)
  assert.match(!off.ok ? off.reason : '', /keeper/)
  const huge = planHlSpotBuy(status(), '@107', 100_000)
  assert.match(!huge.ok ? huge.reason : '', /Too large/)
})
