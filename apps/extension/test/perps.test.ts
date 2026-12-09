/**
 * Perps (Hyperliquid variant A) background actions against the simulated Hyperliquid / Relay / keeper / chain / vault
 * of test/fakes/perpsBackend.ts. The real client library signs, checks quotes and builds every request; every Hyperliquid request
 * passes the real hl-proxy validation first.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address } from 'viem'
import { accountsFromMnemonic, EncryptedStore, MemoryStore, perpsAccount, perpsTransferKeys, RELAY } from '@sotto/client'
import { PerpsService } from '../src/integrations/perps'
import { perpsActions, orderRequest } from '../src/background/perpsActions'
import { fakeBackend, FAKE_BRIDGE, FAKE_BUILDER } from './fakes/perpsBackend'

const TEST_PHRASE = 'test test test test test test test test test test test junk'
const keys = accountsFromMnemonic(TEST_PHRASE).keys
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MIN = 60_000

function setup(o: { inner?: MemoryStore; backend?: ReturnType<typeof fakeBackend> } = {}) {
  const b = o.backend ?? fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  let off = 0
  const now = () => Date.now() + off
  const inner = o.inner ?? new MemoryStore()
  const svc = new PerpsService({
    keys, store: new EncryptedStore(inner, keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
    deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: b.fetch, now,
    returnDelay: { minMs: MIN, maxMs: 2 * MIN }, scanPace: { weight: 1e9 },
  })
  const ui = perpsActions(async () => svc)
  return { b, svc, ui, inner, advance: (ms: number) => { off += ms } }
}

/** fund `amount` and let the keeper + Relay deliver it */
async function funded(amount = '1000') {
  const s = setup()
  const q: any = await s.ui.perpsFundQuote({ amount })
  await s.ui.perpsFund({ quoteId: q.id })
  s.b.keeper.run()
  await s.svc.tick()
  return s
}

const stageOf = async (s: ReturnType<typeof setup>, id: string) => ((await s.ui.perpsStatus({})) as any).jobs.find((j: any) => j.id === id)

test('funding: costs shown before anything moves; confirm -> vault tx -> keeper forward -> credited -> account set up', async () => {
  const s = setup()
  const st0: any = await s.ui.perpsStatus({})
  assert.equal(st0.available, true)
  assert.equal(st0.active, null)
  assert.deepEqual(st0.funding, { ok: true })
  assert.deepEqual(st0.nominals, ['100', '500', '1000', '5000'])
  assert.equal(st0.accountCap, '5000')

  await assert.rejects(s.ui.perpsFundQuote({ amount: '123' }), /standard amount/)
  const q: any = await s.ui.perpsFundQuote({ amount: '500' })
  assert.equal(q.newAccount, true)
  assert.equal(q.accountIndex, 0)
  assert.equal(q.account, perpsAccount(keys, 0).address, 'the one-time account derived from the private keys')
  assert.deepEqual(
    [q.costs.amount, q.costs.vaultOutflow, q.costs.bridgeFee, q.costs.keeperFee, q.costs.relayFee, q.costs.expectedCredit, q.costs.bridgeFeePct],
    ['500', '500.45', '0.25', '0.2', '0.77', '499.23', '0.05'],
  )
  assert.equal(q.costs.relayerGasWhype, '0.0003')
  assert.equal(s.b.vault.spends.length, 0, 'a quote moves nothing')
  assert.equal(s.b.keeper.jobs.size, 0)

  const job: any = await s.ui.perpsFund({ quoteId: q.id })
  assert.equal(job.stage, 'vault-sent')
  assert.equal(s.b.vault.spends.length, 1)
  assert.equal(s.b.vault.spends[0].amount, 500_450_000n, 'nominal + keeper fee + 0.05 % bridge fee')
  assert.equal(getAddress(s.b.vault.spends[0].adapter), getAddress(FAKE_BRIDGE))
  assert.equal(s.b.keeper.jobs.size, 1, 'keeper job registered')
  await assert.rejects(s.ui.perpsFund({ quoteId: q.id }), /expired/, 'a quote is used once')

  await s.svc.tick()
  assert.equal((await stageOf(s, job.id)).stage, 'vault-sent', 'waits for the keeper')
  s.b.keeper.run() // forward -> Relay credits HyperCore
  await s.svc.tick()
  assert.equal((await stageOf(s, job.id)).stage, 'ready')
  const acct = s.b.hl.acct(q.account)
  assert.equal(acct.abstraction, 'disabled', 'standard account mode')
  assert.equal(acct.builderFee, 25, 'builder fee 0.025 % approved by the account itself')

  const st: any = await s.ui.perpsStatus({ balances: true })
  assert.equal(st.active.index, 0)
  assert.equal(st.active.funded, '500')
  assert.equal(st.active.headroom, '4500')
  assert.ok(Math.abs(st.summary.accountValueUsd - 499.23) < 0.01)
  assert.deepEqual(s.b.refused, [], 'every Hyperliquid request passed the proxy')
})

test('funding: per-account cap 5,000 USDC, quotes bound to the plan, tampered quotes refused', async () => {
  const s = await funded('1000')
  await assert.rejects(s.ui.perpsFundQuote({ amount: '5000' }), /4000 USDC more/)
  const q2: any = await s.ui.perpsFundQuote({ amount: '1000' })
  assert.equal(q2.newAccount, false)
  assert.equal(q2.accountIndex, 0)

  // a quote proxy that pays someone else is caught by the client library's check (recomputed Relay orderId)
  s.b.keeper.tamper = (q) => { q.protocol.v2.orderData.output.payments[0].recipient = '0x000000000000000000000000000000000000dead' }
  await assert.rejects(s.ui.perpsFundQuote({ amount: '100' }), /orderId|payout/)
  s.b.keeper.tamper = undefined

  // a failed vault transaction: nothing counted towards the cap, the job is watched and then failed
  s.b.vault.fail = true
  const q3: any = await s.ui.perpsFundQuote({ amount: '100' })
  await assert.rejects(s.ui.perpsFund({ quoteId: q3.id }), /private payment failed/)
  const st: any = await s.ui.perpsStatus({})
  assert.equal(st.active.funded, '1000')
  const j = st.jobs.find((x: any) => x.stage === 'vault-error')
  s.advance(35 * MIN)
  await s.svc.tick()
  assert.equal((await stageOf(s, j.id)).stage, 'failed')
})

test('trading: market list, orders with builder fee + leverage, HIP-3 margin, spot, cap error, cancel, close, fills', async () => {
  const s = await funded('1000')
  const liquid: any[] = (await s.ui.perpsMarkets({})) as any[]
  const all: any[] = (await s.ui.perpsMarkets({ all: true })) as any[]
  assert.ok(liquid.every((m) => m.dayVolumeUsd >= 1_000_000), 'liquid = 24h volume >= $1M')
  assert.ok(all.length > liquid.length)
  assert.deepEqual(new Set(liquid.map((m) => m.category)), new Set(['perp', 'hip3', 'spot']))
  assert.ok(liquid.some((m) => m.coin === 'xyz:TSLA' && m.name === 'TSLA'), 'HIP-3 stocks listed')
  assert.ok(!all.some((m) => m.coin.startsWith('hyna:')), 'non-USDC dexes are not listed')
  const mids: any = await s.ui.perpsMids({ dexes: ['xyz'] })
  assert.ok(Number(mids.ETH) > 0 && Number(mids['xyz:TSLA']) > 0)

  const eth = s.b.hl.mid('ETH')
  const r: any = await s.ui.perpsOrder({ coin: 'ETH', side: 'buy', type: 'market', size: '100', sizeIn: 'usd', leverage: 5, marginMode: 'cross', tp: String(Math.round(eth * 1.2)) })
  assert.equal(r.entry.status, 'filled')
  assert.equal(r.tp.status, 'waiting')
  const sent = s.b.hl.sent.map((x) => x.action)
  assert.deepEqual(sent.find((a) => a.type === 'updateLeverage'), { type: 'updateLeverage', asset: 1, isCross: true, leverage: 5 })
  const ord = sent.filter((a) => a.type === 'order').at(-1)
  assert.deepEqual(ord.builder, { b: FAKE_BUILDER.toLowerCase(), f: 25 }, 'our 0.025 % builder fee on the order')
  assert.equal(ord.grouping, 'normalTpsl')

  let sum: any = await s.ui.perpsSummary()
  const p = sum.perps[0].positions.find((x: any) => x.coin === 'ETH')
  assert.equal(p.side, 'long')
  assert.ok(Math.abs(p.size * eth - 100) < 1)
  assert.equal(p.leverage, 5)
  assert.ok(p.liquidationPx > 0 && p.liquidationPx < eth)
  s.b.hl.setMid('ETH', eth * 1.1)
  sum = await s.ui.perpsSummary()
  assert.ok(sum.unrealizedPnl > 9, 'PnL follows the price')

  await assert.rejects(s.ui.perpsOrder({ coin: 'BTC', side: 'buy', type: 'market', size: '6000', sizeIn: 'usd' }), /Notional cap: .*\$5,000 limit per one-time account/)

  // HIP-3 (stocks): standard mode keeps the xyz dex balance apart -> margin moved there first
  await s.ui.perpsOrder({ coin: 'xyz:TSLA', side: 'buy', type: 'market', size: '200', sizeIn: 'usd', leverage: 2 })
  const mv = s.b.hl.sent.map((x) => x.action).find((a) => a.type === 'sendAsset')
  assert.deepEqual([mv.sourceDex, mv.destinationDex], ['', 'xyz'])
  sum = await s.ui.perpsSummary()
  assert.ok(sum.perps.find((d: any) => d.dex === 'xyz').positions.some((x: any) => x.coin === 'xyz:TSLA'), 'HIP-3 position read back')

  // spot: USDC moved to the spot balance, then bought
  await s.ui.perpsOrder({ coin: 'PURR/USDC', side: 'buy', type: 'market', size: '20', sizeIn: 'usd' })
  assert.ok((s.b.hl.acct(perpsAccount(keys, 0).address).spot.get('PURR') ?? 0) > 200)

  // resting limit order -> listed -> cancelled
  const btc = s.b.hl.mid('BTC')
  const lim: any = await s.ui.perpsOrder({ coin: 'BTC', side: 'buy', type: 'limit', price: String(Math.round(btc * 0.5)), size: '0.0005', sizeIn: 'coin' })
  assert.equal(lim.entry.status, 'resting')
  sum = await s.ui.perpsSummary()
  assert.ok(sum.openOrders.some((o: any) => o.oid === lim.entry.oid))
  await s.ui.perpsCancel({ coin: 'BTC', oid: lim.entry.oid })
  sum = await s.ui.perpsSummary()
  assert.ok(!sum.openOrders.some((o: any) => o.oid === lim.entry.oid))

  await s.ui.perpsClose({ coin: 'ETH' })
  sum = await s.ui.perpsSummary()
  assert.ok(!sum.perps[0].positions.some((x: any) => x.coin === 'ETH'))
  const fills: any[] = (await s.ui.perpsFills()) as any[]
  assert.ok(fills.length >= 4 && fills.some((f) => f.builderFee > 0))
  assert.ok(fills[0].time >= fills.at(-1).time, 'newest first')
  assert.deepEqual(s.b.refused, [])
})

test('return: partial return at a private random time, end session closes everything and the next session gets a new account', async () => {
  const s = await funded('1000')
  const acct = perpsAccount(keys, 0).address
  await assert.rejects(s.ui.perpsReturn({ amount: '100000' }), /can be returned now/)
  const j: any = await s.ui.perpsReturn({ amount: '50', timing: 'private' })
  assert.equal(j.stage, 'scheduled')
  assert.ok(j.notBefore >= Date.now() + MIN - 1000)
  assert.ok(!s.b.hl.sent.some((x) => x.action.type === 'sendAsset'), 'nothing sent before its time')
  s.advance(3 * MIN)
  await s.svc.tick()
  let st = await stageOf(s, j.id)
  assert.ok(['sent', 'arrived'].includes(st.stage), st.stage)
  const send = s.b.hl.sent.map((x) => x.action).find((a) => a.type === 'sendAsset')
  assert.equal(send.amount, '50')
  assert.equal(send.destination, '0x66cf0aace1b4e562593bec10ec7868fba9932224', "Relay's HyperCore depository")
  s.b.keeper.run() // keeper completes the In forwarder: shielded into a one-time note
  await s.svc.tick()
  st = await stageOf(s, j.id)
  assert.equal(st.stage, 'done')

  await s.ui.perpsOrder({ coin: 'ETH', side: 'sell', type: 'market', size: '150', sizeIn: 'usd', leverage: 3 })
  await s.ui.perpsOrder({ coin: 'xyz:TSLA', side: 'buy', type: 'market', size: '100', sizeIn: 'usd', leverage: 2 })
  const end: any = await s.ui.perpsEndSession({ timing: 'now' })
  assert.equal(end.closed, 2)
  assert.ok(end.usdc > 900)
  assert.ok(['sent', 'arrived'].includes(end.job.stage))
  const x = s.b.hl.acct(acct)
  assert.equal(x.perp[''].positions.size + x.perp.xyz.positions.size, 0, 'flat')
  let status: any = await s.ui.perpsStatus({})
  assert.equal(status.active, null, 'session ended')
  assert.deepEqual(status.others.map((o: any) => [o.index, o.state]), [[0, 'closing']])
  s.b.keeper.run()
  await s.svc.tick()
  status = await s.ui.perpsStatus({})
  assert.equal(status.jobs.find((y: any) => y.id === end.job.id).stage, 'done')
  assert.deepEqual(status.others, [], 'account 0 returned')
  const q: any = await s.ui.perpsFundQuote({ amount: '100' })
  assert.equal(q.accountIndex, 1, 'fresh one-time account for the next session')
  assert.equal(q.newAccount, true)
  assert.deepEqual(s.b.refused, [])
})

test('recovery: a funding nobody forwarded is refunded by the seed-derived helper after a gas drop from the vault', async () => {
  const s = setup()
  const q: any = await s.ui.perpsFundQuote({ amount: '100' })
  const job: any = await s.ui.perpsFund({ quoteId: q.id })
  s.advance(32 * MIN) // the keeper is down; the Out forwarder's 20 min window passed
  await s.svc.tick()
  const st = await stageOf(s, job.id)
  assert.equal(st.stage, 'stuck')
  assert.deepEqual(st.actions, ['gasDropVault', 'refund'])
  await assert.rejects(s.ui.perpsJob({ id: job.id, action: 'refund' }), /no gas/)
  await s.ui.perpsJob({ id: job.id, action: 'gasDropVault' })
  const helper = perpsTransferKeys(keys, 0, job.transferIndex).helper.address // random transfer index (privacy audit #1)
  assert.equal(s.b.vault.unshields[0].to, helper)
  await s.ui.perpsJob({ id: job.id, action: 'refund' })
  assert.deepEqual(s.b.chain.calls, [{ from: helper, fn: 'refund' }])
  assert.equal((await stageOf(s, job.id)).stage, 'refunded')
  await s.ui.perpsJob({ id: job.id, action: 'dismiss' })
  assert.equal(await stageOf(s, job.id), undefined)
})

test('recovery: an arrived return the keeper did not complete -> gas drop from the account -> helper completes it', async () => {
  const s = await funded('1000')
  const j: any = await s.ui.perpsReturn({ amount: '100', timing: 'now' })
  await s.svc.tick()
  assert.equal((await stageOf(s, j.id)).stage, 'arrived')
  s.advance(16 * MIN)
  await s.svc.tick()
  const st = await stageOf(s, j.id)
  assert.equal(st.stage, 'stuck')
  assert.ok(st.actions.includes('gasDropAccount') && st.actions.includes('complete'))
  await s.ui.perpsJob({ id: j.id, action: 'gasDropAccount' })
  assert.ok((await s.b.chain.nativeBalance(st.helper)) > 10n ** 15n, 'Relay delivered HYPE to the helper')
  await s.ui.perpsJob({ id: j.id, action: 'complete' })
  assert.deepEqual(s.b.chain.calls.map((c) => c.fn), ['complete'])
  assert.equal((await stageOf(s, j.id)).stage, 'done')
})

test('order confirmation: market name, asset id and price are shown first; confirm signs exactly that', async () => {
  const s = await funded('1000')
  const sent = () => s.b.hl.sent.filter((x) => x.action.type === 'order').length
  const before = sent()
  const eth = s.b.hl.mid('ETH')
  const p: any = await s.ui.perpsOrderPreview({ coin: 'ETH', side: 'buy', type: 'market', size: '100', sizeIn: 'usd', leverage: 5, marginMode: 'cross' })
  assert.deepEqual([p.coin, p.name, p.kind, p.assetId, p.side, p.type, p.price, p.markPx, p.oraclePx], ['ETH', 'ETH', 'perp', 1, 'buy', 'market', eth, eth, eth])
  assert.ok(Math.abs(p.worstPrice - eth * 1.05) < 1e-9, 'mid + 5% slippage')
  assert.ok(Math.abs(p.notional - 100) < 1, String(p.notional))
  assert.deepEqual([p.leverage, p.marginMode], [5, 'cross'])
  assert.equal(sent(), before, 'a preview signs nothing')
  assert.ok(!s.b.hl.sent.some((x) => x.action.type === 'updateLeverage'), 'not even the leverage')
  const r: any = await s.ui.perpsOrderConfirm({ id: p.id })
  assert.equal(r.entry.status, 'filled')
  const ord = s.b.hl.sent.map((x) => x.action).filter((a) => a.type === 'order').at(-1)
  assert.deepEqual([ord.orders[0].a, ord.orders[0].s, ord.orders[0].b], [1, p.size, true], 'the confirmed asset and size')
  await assert.rejects(s.ui.perpsOrderConfirm({ id: p.id }), /expired/, 'a confirmation is used once')
  await assert.rejects(s.ui.perpsOrderConfirm({ id: 'nope' }), /expired/)
  // a confirmation expires
  const late: any = await s.ui.perpsOrderPreview({ coin: 'BTC', side: 'buy', type: 'limit', price: '1000', size: '0.01', sizeIn: 'coin' })
  assert.deepEqual([late.name, late.assetId, late.price, late.markPx > 1000], ['BTC', 0, 1000, true])
  s.advance(31_000)
  await assert.rejects(s.ui.perpsOrderConfirm({ id: late.id }), /expired/)
  // the cap is checked before the confirmation is shown
  await assert.rejects(s.ui.perpsOrderPreview({ coin: 'BTC', side: 'buy', type: 'market', size: '6000', sizeIn: 'usd' }), /Notional cap: .*\$5,000 limit/)
  // spot and HIP-3 names
  const tsla: any = await s.ui.perpsOrderPreview({ coin: 'xyz:TSLA', side: 'sell', type: 'market', size: '50', sizeIn: 'usd' })
  assert.deepEqual([tsla.name, tsla.dex, tsla.assetId], ['TSLA', 'xyz', 110001])
  const hype: any = await s.ui.perpsOrderPreview({ coin: '@107', side: 'buy', type: 'market', size: '20', sizeIn: 'usd' })
  assert.deepEqual([hype.name, hype.kind, hype.assetId, hype.oraclePx], ['HYPE/USDC', 'spot', 10107, null])
  assert.equal(sent(), before + 1)
  assert.deepEqual(s.b.refused, [])
})

test('M-6: a lying hl-proxy (asset ids, prices, account data) is refused before anything is signed', async () => {
  const s = await funded('1000')
  const orders = () => s.b.hl.sent.filter((x) => x.action.type === 'order').length
  const before = orders()
  const eth = s.b.hl.mid('ETH')
  const buy = { coin: 'ETH', side: 'buy', type: 'market', size: '100', sizeIn: 'usd' }
  // mark price 8% above the mid it serves
  s.b.hl.lie = (b, r) => { if (b.type === 'metaAndAssetCtxs' && !b.dex) r[1][1].markPx = String(eth * 1.08); return r }
  await assert.rejects(s.ui.perpsOrderPreview(buy), /ETH price .* away from the mark price/)
  await assert.rejects(s.ui.perpsOrder(buy), /away from the mark price/)
  await assert.rejects(s.ui.perpsClose({ coin: 'ETH' }), /no open ETH position|away from/)
  // the universe reordered: ETH at index 0 (an "ETH" order would be signed for BTC)
  const swap = (r: any) => { [r[0].universe[0], r[0].universe[1]] = [r[0].universe[1], r[0].universe[0]]; [r[1][0], r[1][1]] = [r[1][1], r[1][0]]; return r }
  s.b.hl.lie = (b, r) => (b.type === 'metaAndAssetCtxs' && !b.dex ? swap(r) : r)
  await assert.rejects(s.svc.markets(true), /market data refused: .*pinned/)
  await assert.rejects(s.ui.perpsOrderPreview(buy), /asset id 1 is "BTC" now, not ETH/)
  await assert.rejects(s.ui.perpsOrder({ ...buy, type: 'limit', price: String(eth) }), /asset id 1 is "BTC" now/)
  // account data that would hide exposure from the cap
  s.b.hl.lie = (b, r) => { if (b.type === 'clearinghouseState' && !b.dex) r.marginSummary.totalMarginUsed = '-50'; return r }
  await assert.rejects(s.ui.perpsOrder(buy), /account data refused: .*margin used is negative/)
  await assert.rejects(s.ui.perpsOrderPreview(buy), /account data refused/)
  assert.equal(orders(), before, 'nothing signed')
  s.b.hl.lie = undefined
  assert.equal(((await s.ui.perpsOrder(buy)) as any).entry.status, 'filled', 'honest data: trading as before')
})

test('funding: the new-account fee is allowed for only when funding a NEW account, not on top-ups', async () => {
  const s = setup()
  s.b.keeper.activationFee = 'fresh' // Relay charges Hyperliquid's new-account fee to a fresh recipient
  const q: any = await s.ui.perpsFundQuote({ amount: '100' })
  assert.equal(q.costs.minCredit, '96.6574', 'priced with the fee: below the top-up floor (96.90), above the new-account one (95.60)')
  await s.ui.perpsFund({ quoteId: q.id })
  s.b.keeper.run()
  await s.svc.tick()
  assert.equal(((await s.ui.perpsStatus({})) as any).active.index, 0)
  // top-up of the same (existing) account: Relay charges no fee, the full floor applies
  const top: any = await s.ui.perpsFundQuote({ amount: '100' })
  assert.equal(top.costs.minCredit, '97.8334')
  // a quote that still takes the new-account fee on a top-up is refused
  s.b.keeper.activationFee = 'always'
  await assert.rejects(s.ui.perpsFundQuote({ amount: '100' }), /minimum output too low/)
})

test('L-c: retry keeps the earlier return\'s record until the retry went through; actions follow the stage', async () => {
  const s = await funded('1000')
  const relay = s.b.hl.onRelayDeposit
  s.b.hl.onRelayDeposit = () => {} // Relay takes the USDC but pays nothing out (yet)
  const j: any = await s.ui.perpsReturn({ amount: '100', timing: 'now' })
  assert.equal(j.stage, 'sent')
  // stage checks: only what actionsFor offers
  for (const a of ['retry', 'cancel', 'complete', 'refund', 'rescueIn', 'dismiss', 'sendNow']) {
    await assert.rejects(s.ui.perpsJob({ id: j.id, action: a }), /not possible for this transfer now \(sent\)/, a)
  }
  s.advance(31 * MIN)
  await s.svc.tick()
  let old = await stageOf(s, j.id)
  assert.deepEqual([old.stage, old.reason, old.actions], ['stuck', 'nothing-arrived', ['retry']])
  await assert.rejects(s.ui.perpsJob({ id: j.id, action: 'complete' }), /not possible/)

  s.b.hl.onRelayDeposit = relay
  const nj: any = await s.ui.perpsJob({ id: j.id, action: 'retry' })
  assert.notEqual(nj.id, j.id)
  assert.notEqual(nj.forwarder, old.forwarder, 'a new In forwarder')
  old = await stageOf(s, j.id)
  assert.ok(old, 'the earlier attempt is kept (its In forwarder record)')
  assert.equal(old.supersededBy, nj.id)
  assert.deepEqual(old.actions, [], 'no second retry, no removal while the retry is on its way')
  await assert.rejects(s.ui.perpsJob({ id: j.id, action: 'retry' }), /not possible/)
  await assert.rejects(s.ui.perpsJob({ id: j.id, action: 'dismiss' }), /not possible/)

  // the earlier USDC arrives after all: the kept record still drives it into a note
  s.b.chain.add(s.b.chain.usdc, old.forwarder, BigInt(old.minArrival))
  await s.svc.tick()
  assert.equal((await stageOf(s, j.id)).stage, 'arrived')
  s.b.keeper.run()
  await s.svc.tick()
  assert.equal((await stageOf(s, nj.id)).stage, 'done')
  old = await stageOf(s, j.id)
  assert.equal(old.stage, 'done', 'completed from its own record')
  await s.ui.perpsJob({ id: j.id, action: 'dismiss' })
  assert.equal(await stageOf(s, j.id), undefined)
})

test('L-c: a retried attempt that never sent anything may be removed at once; a retried stuck one only after the retry is through', async () => {
  const s = await funded('1000')
  s.b.keeper.tamper = () => { throw new Error('relay down') }
  const j: any = await s.ui.perpsReturn({ amount: '50', timing: 'now' })
  assert.equal(j.stage, 'retry')
  assert.ok(!j.submitted, 'the quote failed: nothing handed to Hyperliquid')
  // the retry fails too, and is cancelled: the first attempt is current again
  const r1: any = await s.ui.perpsJob({ id: j.id, action: 'retry' })
  assert.equal(r1.stage, 'retry')
  assert.deepEqual((await stageOf(s, j.id)).actions, ['dismiss'], 'nothing in flight: removable')
  await s.ui.perpsJob({ id: r1.id, action: 'cancel' })
  assert.deepEqual((await stageOf(s, j.id)).actions, ['retry', 'cancel'])
  s.b.keeper.tamper = undefined
  const r2: any = await s.ui.perpsJob({ id: j.id, action: 'retry' })
  assert.ok(['sent', 'arrived'].includes(r2.stage), r2.stage)
  s.b.keeper.run()
  await s.svc.tick()
  assert.equal((await stageOf(s, r2.id)).stage, 'done')
  await s.ui.perpsJob({ id: j.id, action: 'dismiss' })
  assert.equal(await stageOf(s, j.id), undefined)
  const st: any = await s.ui.perpsStatus({})
  assert.equal(st.jobs.filter((x: any) => x.kind === 'return').length, 1)
})

test('state is kept encrypted and survives a restart; the store holds no address in clear', async () => {
  const inner = new MemoryStore()
  const backend = fakeBackend()
  const s = setup({ inner, backend })
  const q: any = await s.ui.perpsFundQuote({ amount: '500' })
  await s.ui.perpsFund({ quoteId: q.id })
  const raw = [...((inner as any).m as Map<string, string>).values()].join(' ').toLowerCase()
  assert.ok(!raw.includes(q.account.slice(2).toLowerCase()), 'no account address at rest')
  const again = setup({ inner, backend })
  const st: any = await again.ui.perpsStatus({})
  assert.equal(st.active.address, q.account)
  assert.equal(st.jobs.length, 1)
})

test('recover: a restored wallet finds its funded one-time accounts from the seed', async () => {
  const s = setup()
  s.b.hl.credit(perpsAccount(keys, 0).address, 250)
  s.b.hl.credit(perpsAccount(keys, 2).address, 10)
  const r: any = await s.ui.perpsRecover({})
  assert.deepEqual(r.added.map((a: any) => [a.index, a.state]), [[0, 'open'], [2, 'open']])
  const st: any = await s.ui.perpsStatus({ balances: true })
  assert.equal(st.active.index, 0)
  assert.equal(st.nextIndex, 3)
  assert.ok(Math.abs(st.summary.accountValueUsd - 250) < 1e-6)
})

test('action arguments are checked before anything is signed', async () => {
  assert.throws(() => orderRequest({ coin: 'ETH', side: 'long', type: 'market', size: '1' }), /buy or sell/)
  assert.throws(() => orderRequest({ coin: '<img src=x>', side: 'buy', type: 'market', size: '1' }), /bad market/)
  assert.throws(() => orderRequest({ coin: 'ETH', side: 'buy', type: 'market', size: '1', leverage: 2.5 }), /whole number/)
  assert.throws(() => orderRequest({ coin: 'ETH', side: 'buy', type: 'limit', size: '1' }), /limit price/)
  assert.throws(() => orderRequest({ coin: 'ETH', side: 'buy', type: 'market', size: '1', slippage: 0.5 }), /slippage/)
  assert.deepEqual(orderRequest({ coin: 'xyz:TSLA', side: 'sell', type: 'limit', size: '10', price: '400', tif: 'Alo', marginMode: 'isolated' }),
    { coin: 'xyz:TSLA', side: 'sell', type: 'limit', size: '10', sizeIn: 'usd', reduceOnly: false, price: '400', tif: 'Alo', marginMode: 'isolated' })
  const off = perpsActions(async () => ({ unavailable: 'Set the Hyperliquid proxy URL in Settings' }))
  assert.deepEqual(await off.perpsStatus({}), { available: false, reason: 'Set the Hyperliquid proxy URL in Settings' })
  await assert.rejects(off.perpsMarkets({}), /proxy URL/)
  const s = setup()
  await assert.rejects(s.ui.perpsJob({ id: 'x', action: 'transfer' }), /unknown action/)
  await assert.rejects(s.ui.perpsOrder({ coin: 'ETH', side: 'buy', type: 'market', size: '20', sizeIn: 'usd' }), /No active one-time account/)
  // funding needs the perps bridge, the keeper and the private balance
  const noVault = new PerpsService({ keys, store: new MemoryStore(), chainId: 99901, hlApi: s.b.hlUrl, builder: null, fetch: s.b.fetch, vaultReason: 'vault offline' })
  assert.deepEqual(noVault.fundingAvailability(), { ok: false, reason: 'Set the bridge keeper URL in Settings' })
})

test('mainnet 2026-12-01: a return interrupted while "sending" (wallet closed) becomes a retry instead of hanging forever', async () => {
  const s = await funded('1000')
  const j: any = await s.ui.perpsReturn({ amount: '100', timing: 'private' })
  assert.equal(j.stage, 'scheduled')
  // the service worker stopped in the middle of sendReturn: the stored job says 'sending'
  const store = new EncryptedStore(s.inner, keys)
  const st = JSON.parse((await store.get('perps.v1.99901'))!)
  Object.assign(st.jobs.find((x: any) => x.id === j.id), { stage: 'sending', updatedAt: Date.now() })
  await store.set('perps.v1.99901', JSON.stringify(st))
  // the next worker (same store) picks it up
  const early = new PerpsService({ ...(s.svc as any).d, now: () => Date.now() })
  await early.tick()
  assert.equal(((await perpsActions(async () => early).perpsStatus({})) as any).jobs.find((x: any) => x.id === j.id).stage, 'sending', 'not before it is stale')
  const svc2 = new PerpsService({ ...(s.svc as any).d, now: () => Date.now() + 3 * MIN })
  const ui2 = perpsActions(async () => svc2)
  const at = async (id: string) => ((await ui2.perpsStatus({})) as any).jobs.find((x: any) => x.id === id)
  await svc2.tick()
  const r = await at(j.id)
  assert.equal(r.stage, 'retry')
  assert.equal(r.submitted, true, 'its In forwarder stays watched in case the send went out')
  assert.deepEqual(r.actions, ['retry', 'cancel'])
  const nj: any = await ui2.perpsJob({ id: j.id, action: 'retry' })
  assert.ok(['sent', 'arrived'].includes(nj.stage), nj.stage)
  s.b.keeper.run()
  await svc2.tick()
  assert.equal((await at(nj.id)).stage, 'done')
})

test('mainnet 2026-12-01: market loads are shared by concurrent callers and back off after a failure (no 429 storm)', async () => {
  const { setInfoBusyBackoff } = await import('@sotto/client')
  setInfoBusyBackoff([1])
  const b = fakeBackend()
  let loads = 0
  let refuse = false
  const f = (async (url: any, init?: any) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (String(url).includes('/info') && body.type === 'perpDexs') {
      loads++
      if (refuse) return new Response('{"error":"slow down"}', { status: 429 })
    }
    return b.fetch(url, init)
  }) as typeof fetch
  let off = 0
  const mk = () => new PerpsService({
    keys, store: new MemoryStore(), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
    deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: f, now: () => Date.now() + off,
  })
  const svc = mk()
  await Promise.all([svc.markets(), svc.markets(), svc.markets(), svc.markets(), svc.markets()])
  assert.equal(loads, 1, 'five concurrent callers, one load')
  // a failing load is not retried at once; the last good list is served meanwhile
  refuse = true
  off += 6 * MIN
  const m = await svc.markets()
  assert.ok(m.list.length > 0, 'stale list served after a failed reload')
  const after = loads
  await svc.markets(); await svc.markets()
  assert.equal(loads, after, 'no reload within the back-off window')
  // no list at all: fails fast instead of reloading on every call
  const cold = mk()
  await assert.rejects(cold.markets())
  const n = loads
  await assert.rejects(cold.markets())
  assert.equal(loads, n)
  refuse = false
  off += 16_000
  assert.ok((await cold.markets()).list.length > 0, 'retried after the back-off')
  setInfoBusyBackoff([1_000, 2_000, 4_000, 8_000, 10_000])
})

// ------------------------------------------------------------------ privacy audit 2026-12-01 (#1, #4)

test('privacy #1: a second install of the same seed never funds an account the first one used; transfer keys are random', async () => {
  const a = setup()
  const qa: any = await a.ui.perpsFundQuote({ amount: '100' })
  const ja: any = await a.ui.perpsFund({ quoteId: qa.id })
  a.b.keeper.run()
  await a.svc.tick()
  assert.equal(qa.accountIndex, 0)
  // the same seed, a fresh store, the same (public) Hyperliquid
  const b = setup({ backend: a.b })
  const qb: any = await b.ui.perpsFundQuote({ amount: '100' })
  assert.equal(qb.newAccount, true)
  assert.equal(qb.accountIndex, 1, 'account #0 has a Hyperliquid ledger: skipped')
  assert.notEqual(qb.account, qa.account)
  const jb: any = await b.ui.perpsFund({ quoteId: qb.id })
  assert.notEqual(jb.forwarder, ja.forwarder)
  assert.notEqual(jb.helper, ja.helper)
  assert.notEqual(jb.fallback, ja.fallback)
  assert.notEqual(jb.sinkData, ja.sinkData)
  // transfer indexes are random, not 0, 1, 2 ...
  assert.ok(ja.transferIndex !== 0 || jb.transferIndex !== 0)
  assert.equal(perpsTransferKeys(keys, ja.accountIndex, ja.transferIndex).helper.address, ja.helper)
})

test('funding tells the vault which account it is for: only another funding of the same account is a repeat', async () => {
  const a = setup()
  const pay = a.b.vault.spendToAdapter
  const asked: { adapter: string; amount: bigint; repeatOf?: string }[] = []
  a.b.vault.spendToAdapter = async (token, amount, adapter, data, ...o: { repeatOf?: string }[]) => {
    asked.push({ adapter: adapter.toLowerCase(), amount, repeatOf: o[0]?.repeatOf })
    return pay(token, amount, adapter, data)
  }
  const fund = async (s: ReturnType<typeof setup>) => {
    const q: any = await s.ui.perpsFundQuote({ amount: '100' })
    await s.ui.perpsFund({ quoteId: q.id })
    s.b.keeper.run()
    await s.svc.tick()
    return q.account as string
  }
  const one = await fund(a)
  const again = await fund(a)
  const other = await fund(setup({ backend: a.b }))
  assert.equal(again, one)
  assert.notEqual(other, one)
  assert.equal(new Set(asked.map((x) => `${x.adapter}:${x.amount}`)).size, 1, 'the bridge and the amount do not tell them apart')
  assert.deepEqual(asked.map((x) => x.repeatOf), [one, one, other])
})

test('funding: "may still go through" and "the earlier one went through" are not reported as a failed payment', async () => {
  for (const code of ['OUTCOME_UNKNOWN', 'EARLIER_LANDED', 'MADE_ELSEWHERE', 'RECORD_DAMAGED']) {
    const s = setup()
    const asked: any[] = []
    s.b.vault.spendToAdapter = async (...a: any[]) => {
      asked.push(a[4])
      throw Object.assign(new Error('from the vault'), { code })
    }
    const q: any = await s.ui.perpsFundQuote({ amount: '100' })
    await assert.rejects(s.svc.fund(q.id, { since: 5 }), (e: any) => e.code === code && e.message === (code === 'RECORD_DAMAGED' ? 'The private payment failed: from the vault' : 'from the vault'))
    // asked once, with the moment of the user's call: the vault stops it when another tab paid since
    assert.deepEqual(asked.map((x) => x.since), [5])
  }
})

test('privacy #4: transfers are tracked from the keeper status, with no RPC read of the forwarders from this device', async () => {
  const s = setup()
  const reads: string[] = []
  const c = s.b.chain as any
  for (const fn of ['erc20Balance', 'isForwarded', 'nativeBalance']) {
    const orig = c[fn]
    c[fn] = (...x: any[]) => { reads.push(fn); return orig(...x) }
  }
  const q: any = await s.ui.perpsFundQuote({ amount: '500' })
  const job: any = await s.ui.perpsFund({ quoteId: q.id })
  for (let i = 0; i < 3; i++) await s.svc.tick()
  s.b.keeper.run()
  await s.svc.tick()
  assert.equal((await stageOf(s, job.id)).stage, 'ready')
  const r: any = await s.ui.perpsReturn({ amount: '100', timing: 'now' })
  for (let i = 0; i < 3; i++) await s.svc.tick()
  s.b.keeper.run()
  await s.svc.tick()
  assert.equal((await stageOf(s, r.id)).stage, 'done')
  assert.deepEqual(reads, [], 'no forwarder / helper reads on the public RPC')

  // an older keeper without the observation fields: the chain is read, at most once per 10 minutes per transfer
  s.b.keeper.legacyStatus = true
  const r2: any = await s.ui.perpsReturn({ amount: '100', timing: 'now' })
  for (let i = 0; i < 5; i++) await s.svc.tick()
  assert.equal(reads.length, 1)
  s.advance(11 * MIN)
  await s.svc.tick()
  assert.equal(reads.length, 2)
  void r2
})

test('privacy #6: only the standard funding sizes; a test value such as 12.5 USDC is refused outside tests', async () => {
  const b = fakeBackend()
  const base = { keys, store: new MemoryStore(), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER, fetch: b.fetch }
  assert.throws(() => new PerpsService({ ...base, funding: { nominals: [12_500_000n] } }), /standard funding sizes/)
  assert.doesNotThrow(() => new PerpsService({ ...base, funding: { nominals: [100_000_000n, 500_000_000n] } }))
  assert.doesNotThrow(() => new PerpsService({ ...base, funding: { nominals: [12_500_000n] }, allowTestNominals: true }))
})
