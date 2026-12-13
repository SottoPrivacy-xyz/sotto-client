/**
 * HIP-4 outcome (prediction) markets from the one-time Hyperliquid account: the Sotto Connect parsing of a `#…` coin
 * (src/connect.ts parsePerpsOrder), the PerpsService side (src/perps.ts outcome*) against the simulated Hyperliquid of
 * apps/extension/test/fakes/perpsBackend.ts (real SDK signing, every request through the real hl-proxy validation,
 * markets from a trimmed real mainnet capture), and the approval the wallet shows. No real funds, no real Hyperliquid.
 *
 *   cd packages/wallet-core && node --import tsx --test test/outcomes.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { accountsFromMnemonic, EncryptedStore, MemoryStore, perpsAccount, RELAY } from '@sotto/client'

import { PerpsService } from '../src/perps'
import { parsePerpsOrder, SottoConnect, HL_OUTCOME_PUBLIC_NOTE, type ConnectBackend } from '../src/connect'
import { fakeBackend, FAKE_BRIDGE, FAKE_BUILDER } from '../../../apps/extension/test/fakes/perpsBackend'

const keys = accountsFromMnemonic('test test test test test test test test test test test junk').keys
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MIN = 60_000
/** BTC at or above 47,468 on Dec 13, 2026 06:00 UTC (recurring daily of the capture): Yes = #687360 (mid 0.51001) */
const YES = '#687360'
const NO = '#687361'

const bad = (e: { code?: number }) => e.code === -32602

test('Sotto Connect: a # coin is an outcome order: whole shares, leverage 1, no perps terms, limit inside (0, 1)', () => {
  const base = { coin: YES, isBuy: true, sizeUsd: 10.2, leverage: 1, marginMode: 'cross', type: 'market', sizeCoin: '20' }
  const m = parsePerpsOrder(base)
  assert.deepEqual(m.outcome, { coin: YES, side: 'buy', type: 'market', shares: 20 })
  assert.equal(m.spot, true)
  assert.equal(m.sizeUsd, 10.2, 'the value shown in the approval')
  const l = parsePerpsOrder({ ...base, coin: NO, isBuy: false, type: 'limit', limitPx: '0.62', sizeCoin: 7 })
  assert.deepEqual(l.outcome, { coin: NO, side: 'sell', type: 'limit', shares: 7, price: '0.62' })
  for (const x of [
    { leverage: 2 }, { marginMode: 'isolated' }, { reduceOnly: true }, { tp: '0.9' }, { sl: '0.1' },
    { sizeCoin: undefined }, { sizeCoin: '0' }, { sizeCoin: '1.5' }, { sizeCoin: '-3' }, { sizeCoin: '1e3' }, { sizeCoin: '1234567890' },
    { type: 'limit' }, { type: 'limit', limitPx: '1' }, { type: 'limit', limitPx: '1.2' }, { type: 'stop' },
    { coin: '#' }, { coin: '#12a' }, { coin: '#1234567890123' },
  ]) assert.throws(() => parsePerpsOrder({ ...base, ...x }), bad, JSON.stringify(x))
})

async function funded() {
  const b = fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  const svc = new PerpsService({
    keys, store: new EncryptedStore(new MemoryStore(), keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
    deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: b.fetch,
    returnDelay: { minMs: MIN, maxMs: 2 * MIN }, scanPace: { weight: 1e9 },
  })
  const q = await svc.fundQuote('100')
  await svc.fund(q.id)
  b.keeper.run()
  await svc.tick()
  return { b, svc, acct: b.hl.acct(perpsAccount(keys, 0).address) }
}

const actions = (b: ReturnType<typeof fakeBackend>) => b.hl.sent.map((x) => x.action)

test('PerpsService outcomes: catalog, preview, market buy (USDC moved perps -> spot), positions, limit sell rests, cancel', async () => {
  const { b, svc } = await funded()
  const cat = await svc.outcomeCatalog()
  const ev = cat.events.find((e) => e.outcomes.includes(68736))!
  assert.equal(ev.title, 'BTC at or above 47,468 on Dec 13, 2026 06:00 UTC?')
  assert.equal(await svc.outcomeName(YES), 'BTC at or above 47,468 on Dec 13, 2026 06:00 UTC? · Yes')
  assert.equal(await svc.outcomeCatalog(), cat, 'read at most once a minute')

  // nothing is signed by a preview; refused before signing: under $10, an unknown market
  const sent = b.hl.sent.length
  const plan = await svc.outcomePreview({ coin: YES, side: 'buy', type: 'market', shares: 40 })
  assert.deepEqual([plan.side.name, plan.isBuy, plan.shares, plan.tif], ['Yes', true, 40, 'Ioc'])
  assert.ok(Number(plan.price) > 0.51001 && Number(plan.price) <= 0.51001 * 1.0501, `limit ${plan.price} = mid + 5 %`)
  await assert.rejects(svc.outcomePreview({ coin: YES, side: 'buy', type: 'market', shares: 5 }), /minimum|at least/i)
  await assert.rejects(svc.outcomePreview({ coin: '#999999990', side: 'buy', type: 'market', shares: 40 }), /not a live|unknown|not found/i)
  await assert.rejects(svc.outcomePreview({ coin: NO, side: 'sell', type: 'market', shares: 1 }), /shares|hold/i)
  assert.equal(b.hl.sent.length, sent)

  const buy = await svc.outcomeOrder({ coin: YES, side: 'buy', type: 'market', shares: 40 })
  assert.equal((buy.entry as { status: string }).status, 'filled')
  assert.equal(buy.name, 'BTC at or above 47,468 on Dec 13, 2026 06:00 UTC? · Yes')
  const a = actions(b)
  const move = a.filter((x) => x.type === 'usdClassTransfer').at(-1)
  assert.equal(move.toPerp, false, 'perps -> spot first')
  assert.ok(Number(move.amount) >= 40 * 0.51 && Number(move.amount) <= 40 * 0.54 + 1, `moved ${move.amount}`)
  const ord = a.filter((x) => x.type === 'order').at(-1)
  assert.equal(ord.orders[0].a, 100_687_360, 'asset id = 100,000,000 + 10 * outcome + side')
  assert.deepEqual([ord.orders[0].b, ord.orders[0].s, ord.orders[0].r], [true, '40', false])
  assert.deepEqual(ord.orders[0].t, { limit: { tif: 'Ioc' } })
  assert.deepEqual(ord.builder, { b: FAKE_BUILDER.toLowerCase(), f: 25 }, 'our builder code, as on every order')

  let pos = await svc.outcomePositions()
  assert.equal(pos.length, 1)
  assert.deepEqual([pos[0].coin, pos[0].shares, pos[0].sideName], [YES, 40, 'Yes'])
  assert.ok(Math.abs(pos[0].avgPx! - 0.51001) < 1e-6, 'average price from entryNtl')
  assert.equal(pos[0].payoutIfWin, 40)

  // a limit sell above the market rests (GTC) and holds its shares; selling more than the free shares is refused
  const lim = await svc.outcomeOrder({ coin: YES, side: 'sell', type: 'limit', price: '0.8', shares: 25 })
  assert.equal((lim.entry as { status: string }).status, 'resting')
  assert.deepEqual(actions(b).filter((x) => x.type === 'order').at(-1).orders[0].t, { limit: { tif: 'Gtc' } })
  await assert.rejects(svc.outcomePreview({ coin: YES, side: 'sell', type: 'market', shares: 20 }), /15/)
  const oid = (lim.entry as { oid: number }).oid
  await svc.outcomeCancel(YES, oid)
  const c = actions(b).at(-1)
  assert.deepEqual(c, { type: 'cancel', cancels: [{ a: 100_687_360, o: oid }] }, 'the asset id comes from the coin')
  pos = await svc.outcomePositions()
  assert.deepEqual([pos[0].shares, pos[0].hold], [40, 0])

  // sell all at market: the shares are gone, USDC is back on spot
  const sell = await svc.outcomeOrder({ coin: YES, side: 'sell', type: 'market', shares: 40 })
  assert.equal((sell.entry as { status: string }).status, 'filled')
  assert.deepEqual(await svc.outcomePositions(), [])
  assert.deepEqual(b.refused, [], 'hl-proxy let every request through')
})

function connectWith(perps: unknown) {
  const approvals: { kind: string; payload: any }[] = []
  const backend = {
    unlocked: () => true,
    async ensureUnlocked() {},
    grants: () => data,
    saveGrants: async () => {},
    async approve(_o: string, kind: string, payload: any) {
      approvals.push({ kind, payload })
      return kind === 'sottoConnect' ? { balancesShared: false } : true
    },
    publicAddress: () => '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    async grantAccount() {},
    async revokeAccounts() {},
    network: async () => ({ chainId: 99901, name: 'Elysium', whype: WHYPE, usdc: RELAY.usdc[99901] }),
    wallet: () => { throw new Error('no private wallet in this test') },
    perps: () => perps,
    tokenInfo: async () => ({ symbol: 'USDC', decimals: 6 }),
    provisionTickets: () => {},
    run: (fn: () => Promise<unknown>) => fn(),
    emit: () => {},
  } as unknown as ConnectBackend
  const data = {}
  const c = new SottoConnect(backend, { officialDomains: ['sottoprivacy.xyz'], dev: true })
  const req = (method: string, params?: unknown) => c.handle('https://sottoprivacy.xyz', { method, params })
  return { approvals, req }
}

test('Sotto Connect outcome order: capability, approval names the market as the wallet read it, cancel, older wallets refuse', async () => {
  const { b, svc } = await funded()
  const { approvals, req } = connectWith(svc)
  await req('sotto_connect', {})
  const st: any = await req('sotto_getState')
  assert.ok(st.capabilities.includes('hlOutcomes'))

  const r: any = await req('sotto_perpsOrder', { coin: YES, isBuy: true, sizeUsd: 999, leverage: 1, marginMode: 'cross', type: 'market', sizeCoin: '30' })
  assert.equal(r.status, 'filled')
  const ap = approvals.at(-1)!
  assert.equal(ap.payload.title, 'Hyperliquid outcome order')
  const rows = Object.fromEntries(ap.payload.rows)
  assert.equal(rows.Market, 'BTC at or above 47,468 on Dec 13, 2026 06:00 UTC?', 'from the wallet catalog, not the page')
  assert.equal(rows.Side, 'Buy Yes')
  assert.match(rows.Shares, /^30 \(≈ \$1[56]\.\d\d\)$/, 'the planned cost, not the page\'s sizeUsd')
  assert.match(rows['Pays if it wins'], /^30 USDC/)
  assert.equal(rows['Market no.'], '68736', 'the market number, so markets with the same name are told apart')
  assert.equal(rows['Listed by'], 'Hyperliquid', 'a recurring market of Hyperliquid itself (deployer markets name their lister)')
  assert.ok(ap.payload.note.includes(HL_OUTCOME_PUBLIC_NOTE))
  // what was sent is never priced above the approval's "at most X¢" (the wallet passes the approved price on)
  const atMost = Number(/at most ([\d.]+)¢/.exec(rows.Type)![1]) / 100
  const sentOrder = [...b.hl.sent].reverse().find((x: any) => x.action?.type === 'order')!.action.orders[0]
  assert.ok(Number(sentOrder.p) <= atMost + 1e-12, `sent ${sentOrder.p} <= approved ${atMost}`)

  const lim: any = await req('sotto_perpsOrder', { coin: YES, isBuy: false, sizeUsd: 24, leverage: 1, type: 'limit', limitPx: '0.8', sizeCoin: '30' })
  assert.equal(lim.status, 'resting')
  assert.match(Object.fromEntries(approvals.at(-1)!.payload.rows).Type, /Limit at 80¢ per share/)
  assert.equal(await req('sotto_perpsCancel', { coin: YES, oid: lim.oid }), true)
  const cancel = approvals.at(-1)!.payload
  assert.equal(cancel.title, 'Cancel outcome order')
  assert.equal(Object.fromEntries(cancel.rows).Market, 'BTC at or above 47,468 on Dec 13, 2026 06:00 UTC? · Yes')

  // a wallet without outcome support: no capability, a # coin is refused before anything is asked or signed
  const old = Object.assign(Object.create(Object.getPrototypeOf(svc)), svc, { outcomeOrder: undefined, outcomePreview: undefined })
  const o = connectWith(old)
  await o.req('sotto_connect', {})
  assert.ok(!((await o.req('sotto_getState')) as any).capabilities.includes('hlOutcomes'))
  const n = o.approvals.length
  await assert.rejects(o.req('sotto_perpsOrder', { coin: YES, isBuy: true, sizeUsd: 20, leverage: 1, type: 'market', sizeCoin: '30' }), /not available/)
  assert.equal(o.approvals.length, n)
})
