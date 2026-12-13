/**
 * The Onchain tab's market data (src/background/onchain.ts): rows are cleaned (valid address, finite numbers, short
 * text, no third-party URLs), the private-trade check follows the site's rule, and candles are kept consistent.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanBoard, cleanCandles, cleanRow, tradability } from '../src/background/onchain'

const A = '0xa79779af4c196e0a7be56262a79d66aefc4a65df'

test('a row keeps only what the tab shows, with a checksummed address and no outside URLs', () => {
  const r = cleanRow({
    address: A, symbol: 'CORE\u0000', name: 'x'.repeat(200), stage: 'graduated', launchpad: 'eleos', logo: 'https://elsewhere.example/a.webp',
    socials: { website: 'https://x.example' }, creator: '0x023a23d8d1f2ade1C652786f5CBa2adcaE0EFEcB',
    createdAt: 1796949692000, priceUsd: '0.0000045', marketCapUsd: 4501.87, liquidityUsd: Infinity, volume24hUsd: 29918.82, holders: 4,
    progressPct: 130, top10HoldPct: 0, devHoldPct: 0, buys24h: 191, sells24h: 224, sotto: { privateBuy: true, scan: null },
  })!
  assert.equal(r.address, '0xa79779af4c196E0A7bE56262a79D66AEFC4A65df')
  assert.equal(r.symbol, 'CORE')
  assert.equal(r.name.length, 60)
  assert.equal(r.priceUsd, 0.0000045)
  assert.equal(r.liquidityUsd, null)
  assert.equal(r.progressPct, 100)
  assert.equal(r.privateBuy, true)
  assert.ok(!JSON.stringify(r).includes('http'), 'no URLs in a row')
  assert.ok(!('creator' in r) && !('logo' in r))
})

test('rows without a valid address are dropped; a missing stage comes from its list', () => {
  const b = cleanBoard({ enabled: true, new: [{ address: 'nope' }, { address: A }], almost: 'x', graduated: [{ address: A, stage: 'weird' }], stale: true })
  assert.equal(b.new.length, 1)
  assert.equal(b.new[0].stage, 'new')
  assert.deepEqual(b.almost, [])
  assert.equal(b.graduated[0].stage, 'graduated')
  assert.equal(b.stale, true)
  assert.equal(cleanBoard({ enabled: false }).enabled, false)
  assert.equal(cleanBoard(null).new.length, 0)
})

test('tradable: the launchpad flag first, else a buy and a sell that worked and no danger in the scan', () => {
  assert.equal(tradability({ details: { privateBuy: true, symbol: 'M' } }).tradable, true)
  assert.equal(tradability({ details: { privateBuy: false } }).tradable, false)
  assert.equal(tradability({ pending: true }).tradable, null)
  assert.equal(tradability(null).tradable, null)
  const ok = tradability({ scan: { verdict: 'safe', decimals: 9, symbol: 'X' }, simulation: { buyOk: true, canSell: true, findings: [] } })
  assert.equal(ok.tradable, true)
  assert.equal(ok.decimals, 9)
  const honeypot = tradability({
    scan: { verdict: 'safe', decimals: 18 },
    simulation: { buyOk: true, canSell: false, error: 'no route to sell', findings: [{ level: 'danger', code: 'HONEYPOT', message: 'Bought in simulation but could not sell (no sell route)' }] },
  })
  assert.equal(honeypot.tradable, false)
  assert.deepEqual(honeypot.warnings, ['Bought in simulation but could not sell (no sell route)'])
  assert.equal(tradability({ scan: { verdict: 'danger' }, simulation: { buyOk: true, canSell: true } }).tradable, false)
  assert.match(tradability({ scan: { verdict: 'safe' }, simulation: { buyOk: false, error: 'reverted' } }).warnings[0], /reverted/)
})

test('candles: invalid ones dropped, high/low cover open and close, sorted by time', () => {
  const c = cleanCandles({ candles: [
    { time: 120, open: 2, high: 1, low: 3, close: 2.5, volume: 1 },
    { time: 60, open: 1, high: 1.2, low: 0.9, close: 1.1 },
    { time: 180, open: 'x', high: 1, low: 1, close: 1 },
  ] })
  assert.deepEqual(c.map((x) => x.time), [60, 120])
  assert.equal(c[1].high, 2.5)
  assert.equal(c[1].low, 2)
  assert.equal(c[0].volume, 0)
  assert.deepEqual(cleanCandles(undefined), [])
})
