import { test } from 'node:test'
import assert from 'node:assert/strict'
import { memeList, memeDetails, memeRisk, POOL_MANAGER } from '../src'

const TOKEN = '0x5ebd8efb0ff0387702365ec0baccda20621f54eb'
const CREATOR = '0x9361624d180b7e83688e7ac66f553e40afdebe27'
const SUPPLY = 10n ** 27n
const e18 = 10n ** 18n
const montraItem = {
  address: '0x170681e8a5c9a1b73ace19f2a977fc22616feb23', name: 'LiquidV', symbol: 'LIQUIDV', imageUrl: 'https://x/img', creator: CREATOR,
  quote: { symbol: 'HYPE', native: true, usd: 62.2 }, supply: SUPPLY.toString(), priceUsd: 0.0000028, marketCapUsd: 2876.16,
  volume24hUsd: 120.668, volume1hUsd: 120.668, change24hPct: null, holders: 1, swaps: 1, launchedAt: 1795940943000,
  lastTradeAt: 1795940943000, totalFeePips: 30000, liquiditySealed: false, trend: 14.73, traders1h: 1,
  graduation: { stage: 'new', progressBps: 148 }, lpLine: { progressBps: 41 },
}
const at = (s: number, from: string, to: string, value: bigint, block = 100) => ({ timeStamp: String(1000 + s), blockNumber: String(block + s), from, to, value: value.toString() })
const W = (i: number) => '0x' + i.toString(16).padStart(40, '0')

const mock = (async (url: string) => {
  const u = new URL(url)
  if (u.pathname === '/api/tokens') return Response.json({ tokens: [montraItem], total: 1, page: 1, pages: 1 })
  if (u.pathname.startsWith('/api/tokens/')) return Response.json({ ...montraItem, burned: '0', launchBlock: 100, stats: { buys: 10, sells: 3 } })
  const action = u.searchParams.get('action')
  if (action === 'tokenholderlist') {
    return Response.json({ status: '1', message: 'OK', result: [
      { TokenHolderAddress: POOL_MANAGER, TokenHolderQuantity: (500_000_000n * e18).toString() },
      { TokenHolderAddress: W(1), TokenHolderQuantity: (160_000_000n * e18).toString() }, // sniper, still holds 16%
      { TokenHolderAddress: W(2), TokenHolderQuantity: (90_000_000n * e18).toString() },
      { TokenHolderAddress: CREATOR, TokenHolderQuantity: (80_000_000n * e18).toString() },
      { TokenHolderAddress: '0x000000000000000000000000000000000000dEaD', TokenHolderQuantity: (50_000_000n * e18).toString() },
      { TokenHolderAddress: W(3), TokenHolderQuantity: (60_000_000n * e18).toString() },
    ] })
  }
  if (action === 'txlist') {
    const a = u.searchParams.get('address')!.toLowerCase()
    const F = '0x00000000000000000000000000000000000000ff'
    const aliasOf = (x: string) => '0x' + ((BigInt(x) + 0x1111000000000000000000000000000000001111n) % (1n << 160n)).toString(16).padStart(40, '0')
    const funder: Record<string, string> = { [W(1)]: F, [W(2)]: F, [W(3)]: W(1), [CREATOR]: aliasOf(CREATOR) }
    const f = funder[a]
    return Response.json(f
      ? { status: '1', message: 'OK', result: [{ from: a, to: W(9), value: '5', timeStamp: '1', isError: '0' }, { from: f, to: a, value: '1000', timeStamp: '2', isError: '0' }] }
      : { status: '0', message: 'No transactions found', result: [] })
  }
  if (action === 'tokentx') {
    return Response.json({ status: '1', message: 'OK', result: [
      at(0, '0x0000000000000000000000000000000000000000', '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec', SUPPLY),
      at(0, '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec', POOL_MANAGER, SUPPLY),
      at(0, POOL_MANAGER, W(1), 160_000_000n * e18), // same block as the launch
      at(2, POOL_MANAGER, W(4), 70_000_000n * e18), // sold since: not in the holder list
      at(5, W(4), POOL_MANAGER, 70_000_000n * e18), // a sell, not a buy
      at(30, POOL_MANAGER, W(2), 10_000_000n * e18),
      at(400, POOL_MANAGER, W(3), 60_000_000n * e18), // outside the window
    ] })
  }
  return new Response('?', { status: 404 })
}) as unknown as typeof fetch

test('lists are normalized', async () => {
  const l = await memeList('new', 1, { fetch: mock })
  const t = l.tokens[0]
  assert.equal(t.symbol, 'LIQUIDV'); assert.equal(t.privateBuy, true); assert.equal(t.feePct, 3)
  assert.equal(t.progressPct, 1.48); assert.equal(t.stage, 'new'); assert.equal(t.change24hPct, null)
  const d = await memeDetails(TOKEN, { fetch: mock })
  assert.equal(d!.supply, SUPPLY); assert.equal(d!.buys, 10)
})

test('holder distribution, early buyers and flags', async () => {
  const r = await memeRisk(TOKEN, SUPPLY, { creator: CREATOR, windowSeconds: 60, fetch: mock, balanceOf: async () => 0n })
  assert.equal(r.topHolders[0].label, 'liquidity')
  assert.equal(r.topHolders.find((h) => h.address.toLowerCase() === CREATOR)!.label, 'creator')
  assert.equal(r.topHolders.find((h) => h.label === 'burn')!.pct, 5)
  assert.equal(r.top10WalletsPct, 39) // 16 + 9 + 8 (creator) + 6; liquidity and burn excluded
  assert.equal(r.creatorPct, 8)
  // bought 16 + 7 + 1; still held min(balance, bought): 16 + 0 (sold) + 1 (holds 9, bought 1 early)
  assert.deepEqual(r.earlyBuyers, { count: 3, boughtPct: 24, stillHeldPct: 17, windowSeconds: 60 })
  assert.deepEqual(r.flags.map((f) => f.code).sort(), ['BUNDLED', 'CONCENTRATED', 'CREATOR_HOLDS'])
})

test('bubble-map links: common funder, holder-funded wallet, self-bridged creator', async () => {
  const r = await memeRisk(TOKEN, SUPPLY, { creator: CREATOR, fetch: mock, balanceOf: async () => 0n, links: true, nonceOf: async () => 3 })
  const byAddr = Object.fromEntries(r.links!.links.map((l) => [l.address.toLowerCase(), l]))
  assert.equal(byAddr[CREATOR].kind, 'self-bridged')
  assert.equal(byAddr[W(3)].funder!.toLowerCase(), W(1))
  const cF = r.links!.clusters.find((c) => c.funder.toLowerCase() === '0x00000000000000000000000000000000000000ff')!
  assert.deepEqual(cF.members.map((m) => m.toLowerCase()).sort(), [W(1), W(2)].sort())
  assert.equal(cF.pct, 25) // 16 + 9
  const c1 = r.links!.clusters.find((c) => c.funder.toLowerCase() === W(1))!
  assert.equal(c1.pct, 22) // the funder itself (16) + the wallet it funded (6)
  assert.ok(r.flags.some((f) => f.code === 'CLUSTER'))
  // a busy funder (exchange-like) is not a common owner
  const r2 = await memeRisk(TOKEN, SUPPLY, { creator: CREATOR, fetch: mock, balanceOf: async () => 0n, links: true, nonceOf: async (a) => (a.toLowerCase().endsWith('ff') ? 9999 : 3) })
  assert.ok(!r2.links!.clusters.some((c) => c.funder.toLowerCase().endsWith('ff')))
})
