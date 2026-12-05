/**
 * Hyperliquid spot from the one-time account (src/hlSpot.ts) and the Sotto Connect parsing of spot orders
 * (src/connect.ts parsePerpsOrder). Pure: the PerpsService side runs against the simulated Hyperliquid in
 * apps/extension/test/hlSpot.test.ts.
 *
 *   cd packages/wallet-core && node --import tsx --test test/hlSpot.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { checkSpotOrder, isSpotCoin, planHlSpotBuy, spotView, SPOT_SELL_TOLERANCE } from '../src/hlSpot'
import { parsePerpsOrder } from '../src/connect'
import { PERPS_PUBLIC_NOTE, type OrderRequest } from '../src/perps'

const HYPE = { kind: 'spot' as const, name: 'HYPE/USDC', base: 'HYPE' }

test('spot coin ids: @index and BASE/QUOTE are spot; perps (main, HIP-3) are not', () => {
  for (const c of ['@107', '@0', 'PURR/USDC']) assert.equal(isSpotCoin(c), true, c)
  for (const c of ['BTC', 'xyz:TSLA', 'kPEPE', '@', '@1x', '@1234567', 'A/B/C', '/USDC', 'PURR/']) assert.equal(isSpotCoin(c), false, c)
})

test('spotView: USDC on spot + what a buy can pull from perps, tokens by value with their USDC pair, spot orders only', () => {
  const v = spotView(
    {
      perps: [{ dex: '', withdrawable: 120.5 }, { dex: 'xyz', withdrawable: 40 }],
      spot: [
        { coin: 'USDC', total: 80, hold: 30, usdValue: 80 },
        { coin: 'PURR', total: 1000, hold: 0, usdValue: 150 },
        { coin: 'HYPE', total: 10, hold: 4, usdValue: 400 },
        { coin: 'ODD', total: 5, hold: 0, usdValue: 0 },
      ],
      openOrders: [
        { coin: '@107', oid: 1, side: 'sell', limitPx: 45, size: 4, origSize: 4, timestamp: 1 },
        { coin: 'ETH', oid: 2, side: 'buy', limitPx: 2000, size: 0.1, timestamp: 2 },
        { coin: '@107', oid: 3, side: 'buy', limitPx: 30, size: 1, timestamp: 3, isTrigger: true },
      ],
      exposureUsd: 700,
    },
    { account: '0xabc', notionalCapUsd: 5000, pairOf: (t) => ({ HYPE: '@107', PURR: 'PURR/USDC' })[t] },
  )
  assert.deepEqual(v.usdc, { total: 80, hold: 30, free: 50 })
  assert.equal(v.perpsWithdrawable, 120.5, 'main perps only: HIP-3 dex margin is not spot buying power')
  assert.equal(v.buyingPower, 170.5)
  assert.deepEqual(v.tokens.map((t) => [t.coin, t.free, t.pair]), [['HYPE', 6, '@107'], ['PURR', 1000, 'PURR/USDC'], ['ODD', 5, null]])
  assert.equal(v.tokensUsd, 550)
  assert.deepEqual(v.openOrders.map((o) => o.oid), [1], 'perps orders and triggers are not spot orders')
  assert.equal(v.openOrders[0].origSize, 4)
  assert.equal(v.account, '0xabc')
  // nothing read yet: zeros, no throw
  const empty = spotView(null, { account: null, notionalCapUsd: 5000, pairOf: () => undefined })
  assert.deepEqual([empty.buyingPower, empty.tokens.length, empty.openOrders.length], [0, 0, 0])
})

const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: '@107', side: 'buy', type: 'market', size: '50', sizeIn: 'usd', ...o })

test('checkSpotOrder: spot only, no perps terms; buys pass through without leverage / margin mode', () => {
  assert.deepEqual(checkSpotOrder(req({ leverage: 1, marginMode: 'cross' }), HYPE, { freeBase: 0 }), req({}))
  assert.throws(() => checkSpotOrder(req({}), { kind: 'perp', name: 'BTC' }, { freeBase: 0 }), /not a spot market/)
  assert.throws(() => checkSpotOrder(req({ leverage: 3 }), HYPE, { freeBase: 0 }), /no leverage/)
  assert.throws(() => checkSpotOrder(req({ reduceOnly: true }), HYPE, { freeBase: 0 }), /Reduce-only is for perps/)
  assert.throws(() => checkSpotOrder(req({ tp: '50' }), HYPE, { freeBase: 0 }), /perps only/)
})

test('checkSpotOrder: sells are sized in tokens and never above the free balance ("max" at a moved price sells it all)', () => {
  // in tokens
  assert.deepEqual(checkSpotOrder(req({ side: 'sell', size: '2.5', sizeIn: 'coin' }), HYPE, { freeBase: 6 }), req({ side: 'sell', size: '2.5', sizeIn: 'coin' }))
  // in USD at the mid: $90 / $45 = 2 HYPE
  assert.equal(checkSpotOrder(req({ side: 'sell', size: '90' }), HYPE, { freeBase: 6, px: 45 }).size, '2')
  // limit sells convert at the limit price
  assert.equal(checkSpotOrder(req({ side: 'sell', type: 'limit', price: '50', size: '100' }), HYPE, { freeBase: 6, px: 50 }).size, '2')
  // a USD "max" typed at 45 while the mid is now 44.8: slightly more than held -> exactly the free balance
  const max = checkSpotOrder(req({ side: 'sell', size: String(6 * 45) }), HYPE, { freeBase: 6, px: 44.8 })
  assert.deepEqual([max.size, max.sizeIn], ['6', 'coin'])
  assert.ok(6 * 45 / 44.8 / 6 - 1 < SPOT_SELL_TOLERANCE)
  // clearly more than held, nothing held, no price
  assert.throws(() => checkSpotOrder(req({ side: 'sell', size: '7', sizeIn: 'coin' }), HYPE, { freeBase: 6 }), /Only 6 HYPE can be sold/)
  assert.throws(() => checkSpotOrder(req({ side: 'sell', size: '1', sizeIn: 'coin' }), HYPE, { freeBase: 0 }), /No HYPE to sell/)
  assert.throws(() => checkSpotOrder(req({ side: 'sell', size: '10' }), HYPE, { freeBase: 6 }), /No price/)
  assert.throws(() => checkSpotOrder(req({ side: 'sell', size: 'abc', sizeIn: 'coin' }), HYPE, { freeBase: 6 }), /valid size/)
  // no float noise in the signed size
  assert.equal(checkSpotOrder(req({ side: 'sell', size: '0.3' }), HYPE, { freeBase: 6, px: 3 }).size, '0.1')
})

test('Sotto Connect: a spot coin is a spot order (leverage 1, no tp / sl / reduce-only); sizeCoin is spot only', () => {
  const base = { coin: '@107', isBuy: false, sizeUsd: 90, leverage: 1, marginMode: 'cross', type: 'market' }
  const s = parsePerpsOrder({ ...base, sizeCoin: '2' })
  assert.equal(s.spot, true)
  assert.deepEqual(s.req, { coin: '@107', side: 'sell', type: 'market', size: '2', sizeIn: 'coin', reduceOnly: false })
  assert.equal(s.sizeUsd, 90, 'the value shown in the approval')
  const b = parsePerpsOrder({ ...base, coin: 'PURR/USDC', isBuy: true, type: 'limit', limitPx: '0.15' })
  assert.deepEqual(b.req, { coin: 'PURR/USDC', side: 'buy', type: 'limit', size: '90', sizeIn: 'usd', reduceOnly: false, price: '0.15' })
  for (const bad of [{ leverage: 2 }, { reduceOnly: true }, { tp: '60' }, { sl: 30 }, { sizeCoin: '-1' }, { sizeCoin: '1e3' }, { sizeCoin: 'all' }]) {
    assert.throws(() => parsePerpsOrder({ ...base, ...bad }), (e: { code?: number }) => e.code === -32602, JSON.stringify(bad))
  }
  // perps keep their terms and refuse sizeCoin
  const p = parsePerpsOrder({ coin: 'ETH', isBuy: true, sizeUsd: 100, leverage: 5, marginMode: 'isolated', type: 'market' })
  assert.equal(p.spot, false)
  assert.deepEqual([p.req.leverage, p.req.marginMode], [5, 'isolated'])
  assert.throws(() => parsePerpsOrder({ coin: 'ETH', isBuy: true, sizeUsd: 100, leverage: 5, marginMode: 'cross', type: 'market', sizeCoin: '1' }), /sizeCoin is for spot/)
})

test('planHlSpotBuy (extension swap): buys from free USDC, else one standard funding first', () => {
  const st = { funding: { ok: true }, nominals: ['100', '500', '1000', '5000'], active: { index: 0, address: '0x1', headroom: '4000' }, summary: { perps: [{ dex: '', withdrawable: 30 }], spot: [{ coin: 'USDC', total: 25, hold: 5 }] } }
  const now = planHlSpotBuy(st, '@107', 40)
  assert.deepEqual(now, { ok: true, steps: [{ kind: 'buy', coin: '@107', usd: 40 }], freeUsdc: 50, publicNote: PERPS_PUBLIC_NOTE })
  const fund = planHlSpotBuy(st, '@107', 300)
  assert.equal(fund.ok, true)
  assert.deepEqual(fund.ok && fund.steps[0], { kind: 'fund', amount: '500', newAccount: false })
  assert.match((planHlSpotBuy(st, '@107', 5) as { reason: string }).reason, /from \$10/)
})
