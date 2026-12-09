/**
 * Hyperliquid spot from the shared one-time account (wallet-core PerpsService.spotMarkets / spotState / spotOrder,
 * hlSpot.ts) against the simulated Hyperliquid / Relay / keeper / vault of test/fakes/perpsBackend.ts. The real client library
 * signs every action and every Hyperliquid request passes the real hl-proxy validation first. No real funds, no real
 * Hyperliquid.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { accountsFromMnemonic, EncryptedStore, MemoryStore, perpsAccount, RELAY } from '@sotto/client'
import { PerpsService } from '../src/integrations/perps'
import { fakeBackend, FAKE_BRIDGE, FAKE_BUILDER } from './fakes/perpsBackend'

const keys = accountsFromMnemonic('test test test test test test test test test test test junk').keys
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MIN = 60_000

async function funded(amount = '1000') {
  const b = fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  const svc = new PerpsService({
    keys, store: new EncryptedStore(new MemoryStore(), keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
    deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: b.fetch,
    returnDelay: { minMs: MIN, maxMs: 2 * MIN }, scanPace: { weight: 1e9 },
  })
  const q = await svc.fundQuote(amount)
  await svc.fund(q.id)
  b.keeper.run()
  await svc.tick()
  return { b, svc, acct: b.hl.acct(perpsAccount(keys, 0).address) }
}

const actions = (b: ReturnType<typeof fakeBackend>) => b.hl.sent.map((x) => x.action)

test('spot markets: USDC pairs with >= $1M 24h volume, named BASE/USDC (pinned ids)', async () => {
  const { svc } = await funded()
  const liquid = await svc.spotMarkets()
  assert.deepEqual(liquid.map((m) => [m.coin, m.name]), [['@107', 'HYPE/USDC'], ['PURR/USDC', 'PURR/USDC']])
  assert.ok(liquid.every((m) => m.kind === 'spot' && m.dayVolumeUsd >= 1_000_000 && m.markPx > 0))
  assert.ok((await svc.spotMarkets({ all: true })).some((m) => m.coin === '@1'), 'all: the thin pairs too')
  assert.equal(await svc.marketName('@107'), 'HYPE/USDC')
})

test('spot on the perps account: buy pulls USDC from perps, limit sell rests on hold, oversell refused, cancel, sell all', async () => {
  const { b, svc, acct } = await funded()
  let st = await svc.spotState()
  assert.equal(st.account, perpsAccount(keys, 0).address, 'the same one-time account perps uses')
  assert.ok(st.buyingPower > 990 && st.usdc.total === 0, 'the funding sits on the perps balance; a buy can use it')
  assert.deepEqual(st.tokens, [])
  assert.equal(st.publicNote.includes('public on Hyperliquid'), true)

  // market buy of $200 HYPE: usdClassTransfer perps -> spot first, then an IOC order with our builder code
  const mid = b.hl.mid('@107')
  const buy = await svc.spotOrder({ coin: '@107', side: 'buy', type: 'market', size: '200', sizeIn: 'usd' })
  assert.equal((buy.entry as { status: string }).status, 'filled')
  const a = actions(b)
  const move = a.find((x) => x.type === 'usdClassTransfer')
  assert.equal(move.toPerp, false)
  assert.ok(Number(move.amount) >= 200 && Number(move.amount) <= 211, `moved ${move.amount}`)
  const ord = a.filter((x) => x.type === 'order').at(-1)
  assert.equal(ord.orders[0].a, 10107, 'asset id = 10000 + spot index (pinned)')
  assert.equal(ord.orders[0].b, true)
  assert.deepEqual(ord.orders[0].t, { limit: { tif: 'Ioc' } }, 'market = IOC limit')
  assert.ok(Number(ord.orders[0].p) > mid && Number(ord.orders[0].p) <= mid * 1.0501, 'limit at mid + 5 % slippage')
  assert.deepEqual(ord.builder, { b: FAKE_BUILDER.toLowerCase(), f: 25 })
  st = await svc.spotState()
  const hype = st.tokens.find((t) => t.coin === 'HYPE')!
  assert.equal(hype.pair, '@107')
  assert.ok(Math.abs(hype.total * mid - 200) < 1)
  assert.ok(st.usdc.total > 0 && st.usdc.total < 12, 'what the slippage allowance left on spot')

  // limit sell above the market: rests (GTC), its tokens on hold
  const lim = await svc.spotOrder({ coin: '@107', side: 'sell', type: 'limit', price: String(Math.round(mid * 1.5)), size: '1', sizeIn: 'coin' })
  const oid = (lim.entry as { oid: number }).oid
  assert.equal((lim.entry as { status: string }).status, 'resting')
  assert.deepEqual(actions(b).filter((x) => x.type === 'order').at(-1).orders[0].t, { limit: { tif: 'Gtc' } }, 'limit = GTC')
  st = await svc.spotState()
  assert.deepEqual(st.openOrders.map((o) => [o.coin, o.oid, o.side, o.size]), [['@107', oid, 'sell', 1]])
  assert.ok(Math.abs(st.tokens[0].free - (hype.total - 1)) < 1e-9, 'the resting sell holds 1 HYPE')

  // more than the free balance: refused before anything is signed
  const sent = b.hl.sent.length
  await assert.rejects(svc.spotOrder({ coin: '@107', side: 'sell', type: 'market', size: String(hype.total), sizeIn: 'coin' }), /Only .* HYPE can be sold/)
  await assert.rejects(svc.spotOrder({ coin: 'ETH', side: 'buy', type: 'market', size: '50', sizeIn: 'usd' }), /not a spot market/)
  await assert.rejects(svc.spotOrder({ coin: '@107', side: 'buy', type: 'market', size: '50', sizeIn: 'usd', leverage: 3 }), /no leverage/)
  assert.equal(b.hl.sent.length, sent, 'nothing signed')

  await svc.cancel('@107', oid)
  assert.deepEqual((await svc.spotState()).openOrders, [])

  // "Max" typed in USD while the price dipped: sells exactly the free balance (IOC at mid - 5 %)
  b.hl.setMid('@107', mid * 0.995)
  await svc.spotOrder({ coin: '@107', side: 'sell', type: 'market', size: String(hype.total * mid), sizeIn: 'usd' })
  const sell = actions(b).filter((x) => x.type === 'order').at(-1).orders[0]
  assert.equal(sell.b, false)
  assert.equal(Number(sell.s), hype.total)
  assert.equal(acct.spot.get('HYPE'), undefined, 'all HYPE sold')
  st = await svc.spotState()
  assert.ok(st.usdc.total > 205, 'proceeds on the spot balance')
  assert.deepEqual(b.refused, [], 'every Hyperliquid request passed the proxy')
})

test('shared account: a perps order uses free spot USDC when the perps balance is short; ending the session sells spot and returns it all', async () => {
  const { b, svc, acct } = await funded()
  await svc.spotOrder({ coin: 'PURR/USDC', side: 'buy', type: 'market', size: '300', sizeIn: 'usd' })
  await svc.spotOrder({ coin: 'PURR/USDC', side: 'sell', type: 'market', size: '100', sizeIn: 'usd' })
  const spotUsdc = acct.spot.get('USDC')!
  assert.ok(spotUsdc > 100, 'sell proceeds on spot')
  const perps = acct.perp[''].usdc
  assert.ok(perps < 700)
  // $3,600 at 5x needs ~$757 margin: more than the perps balance holds, the rest comes up from spot
  const before = b.hl.sent.length
  await svc.order({ coin: 'ETH', side: 'buy', type: 'market', size: '3600', sizeIn: 'usd', leverage: 5 })
  const up = b.hl.sent.slice(before).map((x) => x.action).find((x) => x.type === 'usdClassTransfer')
  assert.ok(up && up.toPerp === true, 'spot -> perps')
  assert.ok(acct.perp[''].positions.has('ETH'))

  // close all: positions closed, PURR sold, USDC gathered on perps, one return to the pool
  const r = await svc.endSession({ timing: 'now' })
  assert.equal(r.closed, 1)
  assert.equal(r.sold, 1, 'the PURR balance was sold')
  assert.equal(acct.spot.get('PURR'), undefined)
  assert.ok(r.job && Number(r.job.amount) / 1e6 > 990, `returning ${r.job && Number(r.job.amount) / 1e6} USDC`)
  assert.equal((await svc.spotState()).account, null, 'the next funding uses a new one-time account')
})
