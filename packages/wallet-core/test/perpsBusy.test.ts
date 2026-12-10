/**
 * Live 2026-12-10, perps page of the site wallet: hl-proxy answered 429 "slow down" / 503 "proxy busy", the page showed
 * $0 / "No open positions" and orders stopped silently after the setup steps. Here, against the simulated Hyperliquid
 * behind the real hl-proxy validation (apps/extension/test/fakes/perpsBackend.ts):
 *  - an open page's refresh reads the balances every time, open orders / fills only now and then (weight 20 each);
 *  - a failed read shows the last account read, marked stale, never an empty one;
 *  - a read refused inside an order is retried, and when it stays refused the order says so plainly: nothing placed.
 *
 *   cd packages/wallet-core && node --import tsx --test test/perpsBusy.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { accountsFromMnemonic, EncryptedStore, MemoryStore, RELAY, setInfoBusyBackoff } from '@sotto/client'

import { PerpsService } from '../src/perps'
import { fakeBackend, FAKE_BRIDGE, FAKE_BUILDER } from '../../../apps/extension/test/fakes/perpsBackend'

const keys = accountsFromMnemonic('test test test test test test test test test test test junk').keys
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MIN = 60_000

async function funded() {
  const b = fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  let off = 0
  /** info types asked, in order */
  const asked: string[] = []
  /** while > 0: that many more /info requests are refused as hl-proxy would (503 "proxy busy") */
  let refuse = 0
  const f = (async (input: any, init: any = {}) => {
    const url = String(input)
    if (url === `${b.hlUrl}/info`) {
      asked.push(JSON.parse(String(init.body)).type)
      if (refuse > 0) {
        refuse--
        return new Response('{"error":"proxy busy, retry shortly"}', { status: 503, headers: { 'content-type': 'application/json' } })
      }
    }
    return b.fetch(input, init)
  }) as typeof fetch
  const svc = new PerpsService({
    keys, store: new EncryptedStore(new MemoryStore(), keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
    deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: f, now: () => Date.now() + off,
    returnDelay: { minMs: MIN, maxMs: 2 * MIN }, scanPace: { weight: 1e9 },
  })
  const q = await svc.fundQuote('1000')
  await svc.fund(q.id)
  b.keeper.run()
  await svc.tick()
  return {
    b, svc, asked,
    advance: (ms: number) => { off += ms },
    refuse: (n: number) => { refuse = n },
    /** what one refresh of an open page asks for (sotto_perpsState: status + fills) */
    refresh: async () => {
      asked.length = 0
      const st: any = await svc.status({ balances: true })
      const fills = await svc.fills()
      return { st, fills, asked: [...asked] }
    },
  }
}

test('an open page re-reads balances on every refresh, open orders / fills only after 30 / 60 s, an action, or a moved position', async () => {
  setInfoBusyBackoff([1, 1, 1])
  const s = await funded()
  await s.svc.order({ coin: 'ETH', side: 'buy', type: 'market', size: '100', sizeIn: 'usd', leverage: 5 })

  const first = await s.refresh()
  assert.ok(first.asked.includes('frontendOpenOrders') && first.asked.includes('userFills'), 'after an action everything is read')
  assert.equal(first.st.summary.perps[0].positions.length, 1)
  assert.equal(first.fills.length, 1)

  const again = await s.refresh()
  assert.deepEqual([...new Set(again.asked)].sort(), ['clearinghouseState', 'spotClearinghouseState'], 'only the weight-2 balances')
  assert.deepEqual(again.st.summary.openOrders, first.st.summary.openOrders)
  assert.deepEqual(again.fills, first.fills)

  s.advance(31_000)
  const later = await s.refresh()
  assert.ok(later.asked.includes('frontendOpenOrders'), 'open orders after 30 s')
  assert.ok(!later.asked.includes('userFills'), 'fills not yet')
  s.advance(30_000)
  assert.ok((await s.refresh()).asked.includes('userFills'), 'fills after 60 s')

  // a resting order fills elsewhere (another tab, a trigger): the position moves, so orders and fills are read again at once
  assert.deepEqual([...new Set((await s.refresh()).asked)].sort(), ['clearinghouseState', 'spotClearinghouseState'])
  const eth = s.b.hl.acct(first.st.active.address).perp[''].positions.get('ETH')!
  eth.szi = eth.szi / 2
  const moved = await s.refresh()
  assert.ok(moved.asked.includes('frontendOpenOrders') && moved.asked.includes('userFills'), 'position moved -> orders and fills read again')
  assert.equal(moved.st.summary.perps[0].positions[0].szi, eth.szi)
  setInfoBusyBackoff([1_000, 2_000, 4_000, 8_000, 10_000])
})

test('a failed read keeps the last account shown (stale, with its time), never zeros; it clears on the next good read', async () => {
  setInfoBusyBackoff([1, 1, 1])
  const s = await funded()
  await s.svc.order({ coin: 'ETH', side: 'buy', type: 'market', size: '100', sizeIn: 'usd', leverage: 5 })
  const good = (await s.refresh()).st
  assert.ok(good.summary.accountValueUsd > 900)
  assert.equal(good.summaryStale, undefined)
  const at = good.summaryAt
  assert.ok(at > 0)

  s.refuse(1_000)
  s.advance(5_000)
  const { st, fills } = await s.refresh()
  assert.equal(st.summaryStale, true)
  assert.equal(st.summaryAt, at, 'the time of the data shown')
  assert.match(st.summaryError, /Hyperliquid is busy/)
  assert.equal(st.summary.accountValueUsd, good.summary.accountValueUsd, 'not $0')
  assert.equal(st.summary.perps[0].positions.length, 1, 'the open position is still shown')
  assert.equal(fills.length, 1, 'fills: the last list')

  s.refuse(0)
  s.advance(5_000)
  const back = (await s.refresh()).st
  assert.equal(back.summaryStale, undefined)
  assert.equal(back.summaryError, undefined)
  assert.ok(back.summaryAt > at)
})

test('orders: a refused read is retried; when it stays refused the order fails plainly, nothing placed, and a later click works', async () => {
  setInfoBusyBackoff([1, 1, 1])
  const s = await funded()
  const orders = () => s.b.hl.sent.filter((x) => x.action.type === 'order').length

  // refused twice, then answered: the order goes through
  s.refuse(2)
  const r: any = await s.svc.order({ coin: 'ETH', side: 'buy', type: 'market', size: '50', sizeIn: 'usd', leverage: 2 })
  assert.equal(r.entry.status, 'filled')
  assert.equal(orders(), 1)

  // refused for good: a clear error, no order sent
  s.refuse(1_000)
  await assert.rejects(
    s.svc.order({ coin: 'ETH', side: 'buy', type: 'market', size: '50', sizeIn: 'usd', leverage: 2 }),
    (e: Error) => /^Hyperliquid is busy right now, so nothing was placed\. Try again in a few seconds\.$/.test(e.message) && (e as any).code === 'HL_BUSY',
  )
  assert.equal(orders(), 1, 'nothing placed')
  await assert.rejects(s.svc.closePosition('ETH'), /nothing was closed/)
  await assert.rejects(s.svc.orderPreview({ coin: 'ETH', side: 'buy', type: 'market', size: '50', sizeIn: 'usd' }), /nothing was placed/)

  s.refuse(0)
  s.advance(1_000)
  const ok: any = await s.svc.order({ coin: 'ETH', side: 'buy', type: 'market', size: '50', sizeIn: 'usd', leverage: 2 })
  assert.equal(ok.entry.status, 'filled')
  assert.equal(orders(), 2)
  // other errors are not dressed up as "busy"
  await assert.rejects(s.svc.order({ coin: 'ETH', side: 'buy', type: 'market', size: '1', sizeIn: 'usd' }), (e: Error) => !/busy/.test(e.message))
  setInfoBusyBackoff([1_000, 2_000, 4_000, 8_000, 10_000])
})
