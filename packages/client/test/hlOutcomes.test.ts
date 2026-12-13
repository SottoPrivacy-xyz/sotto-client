// HIP-4 outcome markets (src/hlOutcomeMeta.ts, src/hlOutcomes.ts; docs/PREDICT-HIP4.md).
// 1. Ids and signing: fixtures-hl-outcomes-sign.json was generated with Hyperliquid's official python SDK (commit in
//    the file, `order_request_to_order_wire` + `sign_l1_action`) for outcome asset ids; our builders must produce the
//    same action bytes and signatures.
// 2. The catalog and reads against trimmed real mainnet answers (fixtures-hl-outcomes.json, read-only POST /info).
// 3. Orders, cancels, balances and close-out against a small simulated Hyperliquid.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { privateKeyToAccount } from 'viem/accounts'
import { recoverTypedDataAddress, toHex, type Address, type Hex } from 'viem'
import {
  actionHash, signL1Action, msgpackEncode, HyperliquidClient, HlMarkets, HlTrader, HlPriceCheckError, NotionalCapError, closeEverything,
  OUTCOME_ASSET_OFFSET, outcomeAssetId, outcomeCoin, outcomeToken, parseOutcomeCoin, otherSideCoin, isOutcomeCoin, isOutcomeToken,
  outcomeTickPrice, isOutcomePrice, outcomeMarketLimit, outcomeShares, parseSpec, parseHlDateTime, fmtUtc, fmtLevel, fillTemplate,
  buildOutcomeCatalog, outcomeLabel, parseSettledOutcome, parseOutcomeTemplates, loadOutcomeCatalog, planOutcomeOrder, placeOutcomeOrder,
  outcomeOrderAction, cancelOutcomeOrder, outcomePositions, wholeShares, OUTCOME_DUST_USD,
} from '../src'

const SIGN = JSON.parse(readFileSync(new URL('./fixtures-hl-outcomes-sign.json', import.meta.url), 'utf8'))
const F = JSON.parse(readFileSync(new URL('./fixtures-hl-outcomes.json', import.meta.url), 'utf8'))
const w = privateKeyToAccount('0x0123456789012345678901234567890123456789012345678901234567890123')
const n = (s: { r: string; s: string; v: number }) => ({ r: BigInt(s.r), s: BigInt(s.s), v: s.v })
const same = (a: unknown, b: unknown, msg?: string) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg)

// ------------------------------------------------------------------ 1. ids and signing

test('ids: encoding = 10 * outcome + side, coin #, token +, asset 100_000_000 + encoding (docs example #10 -> 100000010)', () => {
  assert.equal(OUTCOME_ASSET_OFFSET, 100_000_000)
  assert.equal(outcomeAssetId(1, 0), 100000010)
  assert.equal(outcomeCoin(68736, 0), '#687360')
  assert.equal(outcomeCoin(68736, 1), '#687361')
  assert.equal(outcomeToken(68736, 1), '+687361')
  assert.equal(outcomeAssetId(68736, 0), 100687360)
  assert.deepEqual(parseOutcomeCoin('#687361'), { outcome: 68736, side: 1, encoding: 687361, coin: '#687361', token: '+687361', assetId: 100687361 })
  assert.equal(parseOutcomeCoin('+687360')?.coin, '#687360')
  assert.equal(parseOutcomeCoin('#687362'), null, 'only sides 0 and 1 exist')
  for (const bad of ['BTC', '@107', '#', '#12a', 'xyz:TSLA', '+-1', '#1e5']) assert.equal(parseOutcomeCoin(bad), null, bad)
  assert.equal(otherSideCoin('#687360'), '#687361')
  assert.ok(isOutcomeCoin('#10') && !isOutcomeCoin('+10') && isOutcomeToken('+10'))
})

test('signing: outcome orders and cancels match the official python SDK byte for byte (mainnet and testnet)', async () => {
  assert.equal(w.address, SIGN.address)
  assert.equal(SIGN.l1.length, 6)
  for (const c of SIGN.l1) {
    assert.equal(toHex(msgpackEncode(c.action)).slice(2), c.msgpack, 'msgpack')
    assert.equal(actionHash(c.action, c.nonce), c.hash)
    assert.deepEqual(n(await signL1Action(w, c.action, c.nonce, c.mainnet)), n(c.sig), `${c.action.type} mainnet=${c.mainnet}`)
  }
})

test('signing: our outcome order builder produces the official SDK action for the same order', () => {
  const builder = { b: '0x1234567890123456789012345678901234567890' as Address, f: 25 }
  const yes = { side: { side: 0 as const, name: 'Yes', coin: '#687360', token: '+687360', assetId: outcomeAssetId(68736, 0) }, isBuy: true, price: outcomeTickPrice(0.47), shares: 25, tif: 'Gtc' as const }
  same(outcomeOrderAction(yes, builder), SIGN.l1[0].action)
  const no = { side: { side: 1 as const, name: 'No', coin: '#687361', token: '+687361', assetId: outcomeAssetId(68736, 1) }, isBuy: false, price: outcomeTickPrice(0.51234), shares: 12, tif: 'Ioc' as const }
  same(outcomeOrderAction(no, null), SIGN.l1[2].action)
  // the python SDK's wire of the same requests
  assert.deepEqual(SIGN.wires.map((x: any) => x.wire.a), [100687360, 100687361])
})

test('prices: 5-decimal grid inside (0, 1); market orders are IOC limits 5% away, clamped', () => {
  assert.equal(outcomeTickPrice(0.471234), '0.47123')
  assert.equal(outcomeTickPrice(0.471236, 'down'), '0.47123')
  assert.equal(outcomeTickPrice(0.471231, 'up'), '0.47124')
  assert.equal(outcomeTickPrice(1.2), '0.99999')
  assert.equal(outcomeTickPrice(0), '0.00001')
  assert.equal(outcomeTickPrice(0.5), '0.5')
  assert.ok(isOutcomePrice('0.5') && isOutcomePrice('.47123') && isOutcomePrice(0.00001))
  for (const bad of ['1', '0', '0.123456', '1.5', '-0.2', 'abc', '0.']) assert.ok(!isOutcomePrice(bad), bad)
  assert.equal(outcomeMarketLimit(0.5, true), '0.525')
  assert.equal(outcomeMarketLimit(0.5, false), '0.475')
  assert.equal(outcomeMarketLimit(0.97, true), '0.99999', 'never 1 or more')
  assert.equal(outcomeMarketLimit(0.00002, false), '0.00001', 'never 0')
  assert.equal(outcomeShares(10, 0.47), 21)
  assert.equal(outcomeShares(10, 0), 0)
  assert.equal(wholeShares('21.9'), 21)
  assert.throws(() => wholeShares(0.5), /1 share/)
})

// ------------------------------------------------------------------ 2. catalog and reads (real mainnet answers)

test('spec parsing and dates', () => {
  assert.deepEqual(parseSpec('class:priceBinary|underlying:BTC|expiry:20261213-0600|targetPrice:47468|period:1d'), { class: 'priceBinary', underlying: 'BTC', expiry: '20261213-0600', targetPrice: '47468', period: '1d' })
  assert.equal(parseSpec('feed:https://data.chain.link/x|seconds:60').feed, 'https://data.chain.link/x', 'a value may hold ":"')
  assert.equal(parseHlDateTime('20261213-0600'), Date.UTC(2026, 11, 13, 6, 0))
  assert.equal(parseHlDateTime('2026-12-13'), null)
  assert.equal(fmtUtc(Date.UTC(2026, 11, 13, 6, 0)), 'Dec 13, 2026 06:00 UTC')
  assert.equal(fmtLevel('47468'), '47,468')
  assert.equal(fmtLevel('1453.7'), '1,453.7')
  assert.equal(fillTemplate('{perp} above {threshold} at {time}?', { perp: 'xyz:NVDA', threshold: '151.5', time: '20261212-2000' }, { perp: 'hlPerp', threshold: 'uDecimal', time: 'dateTime' }), 'NVDA above 151.5 at Dec 12, 2026 20:00 UTC?')
})

test('catalog from the real outcomeMeta + outcomeTemplates: titles, sides, categories, events', () => {
  const cat = buildOutcomeCatalog(F.outcomeMeta, F.outcomeTemplates)
  // recurring daily binary (Hyperliquid's own, no venue): Yes iff the interpolated mark is >= target (contract specs)
  const rec = F.outcomeMeta.outcomes.find((o: any) => o.name === 'Recurring' && o.description.includes('underlying:BTC'))
  const btc = cat.outcomes[rec.outcome]
  assert.match(btc.title, /^BTC at or above [\d,]+ on [A-Z][a-z]{2} \d{1,2}, 2026 06:00 UTC\?$/)
  assert.deepEqual(btc.sides.map((s) => [s.name, s.coin, s.token, s.assetId]), [['Yes', `#${rec.outcome * 10}`, `+${rec.outcome * 10}`, 100_000_000 + rec.outcome * 10], ['No', `#${rec.outcome * 10 + 1}`, `+${rec.outcome * 10 + 1}`, 100_000_000 + rec.outcome * 10 + 1]])
  assert.equal(btc.venue, null)
  assert.equal(btc.category, 'crypto')
  assert.equal(btc.template, 'recurring')
  assert.equal(btc.quoteToken, 'USDC')
  assert.ok(btc.eventAt && btc.eventAt > Date.UTC(2026, 11, 1))
  // the recurring BTC bucket question: < P1, [P1, P2), >= P2 + Other
  const qb = F.outcomeMeta.questions.find((q: any) => q.name === 'Recurring')
  const ev = cat.events.find((e) => e.id === `q:${qb.question}`)!
  assert.equal(ev.kind, 'multi')
  assert.match(ev.title, /^BTC price on /)
  const [p1, p2] = qb.description.match(/priceThresholds:([\d.]+),([\d.]+)/).slice(1).map(fmtLevel)
  assert.deepEqual(ev.outcomes.map((o) => cat.outcomes[o].title), [`Below ${p1}`, `${p1} to below ${p2}`, `${p2} or above`, 'Other'])
  assert.ok(cat.outcomes[ev.outcomes[3]].fallback)
  // the FOMC question (deployer "out", economics)
  const fed = cat.events.find((e) => e.title.includes('Federal Open Market Committee'))!
  assert.equal(fed.category, 'economics')
  assert.equal(fed.title, 'Federal Open Market Committee January 2027 rate decision')
  assert.deepEqual(fed.outcomes.map((o) => cat.outcomes[o].title).sort(), ['Decrease', 'Increase', 'No change', 'Other'])
  assert.equal(fed.eventAt, Date.UTC(2027, 0, 27, 19, 0))
  assert.equal(fed.venue, 'out')
  // a sports match question
  const match = cat.events.find((e) => e.category === 'sports' && e.kind === 'multi')!
  assert.match(match.title, / v /)
  assert.ok(cat.outcomes[match.outcomes[0]].sides[0].name === 'Yes')
  // standalone deployer markets: template titles and side names
  const bp = Object.values(cat.outcomes).find((o) => o.template === 'binaryPrice' && o.description.startsWith('perp:BTC'))!
  assert.match(bp.title, /^BTC above [\d,.]+ at .* UTC\?$/)
  assert.deepEqual(bp.sides.map((s) => s.name), ['Yes', 'No'], '"template:Yes" resolves through the template')
  assert.equal(bp.category, 'crypto')
  const stock = Object.values(cat.outcomes).find((o) => o.template === 'binaryPrice' && o.description.startsWith('perp:xyz:'))!
  assert.equal(stock.category, 'markets')
  assert.ok(!stock.title.includes('xyz:'))
  const scalar = Object.values(cat.outcomes).find((o) => o.template === 'scalarPrice')!
  assert.deepEqual(scalar.sides.map((s) => s.name), ['Long', 'Short'])
  const duel = Object.values(cat.outcomes).find((o) => o.template === 'sportsContestWinner')!
  assert.ok(!duel.sides[0].name.includes('{'), `side names filled: ${duel.sides.map((s) => s.name)}`)
  assert.equal(outcomeLabel(cat, btc.sides[1].coin), `${btc.title} · No`)
  // the rules in words: ours for recurring markets, the template's filled in (no '{…}' left, 'UTC' once), else the market's text
  assert.match(btc.rules, /^Settles Yes if the BTC mark price on Hyperliquid at .* 06:00 UTC is at or above [\d,]+, otherwise No\.$/)
  assert.match(ev.rules, /^Exactly one price range settles Yes/)
  assert.match(bp.rules, /^The market resolves to Yes if the BTC price is above [\d,.]+ at /)
  assert.match(fed.rules, /No change, Decrease, or Increase/)
  for (const r of [bp.rules, duel.rules, scalar.rules, fed.rules, match.rules]) {
    assert.ok(r.length > 40 && !/\{[A-Za-z]+\}/.test(r) && !/UTC UTC/.test(r) && !/metadata=/.test(r), r.slice(0, 120))
  }
  assert.equal(cat.outcomes[ev.outcomes[3]].rules, 'Settles Yes only if none of the named outcomes does.')
  // every live outcome is in exactly one event
  const inEvents = cat.events.flatMap((e) => e.outcomes)
  assert.equal(new Set(inEvents).size, inEvents.length)
  assert.equal(inEvents.length, Object.keys(cat.outcomes).length)
})

test('catalog without templates still lists everything (raw spec as the title)', () => {
  const cat = buildOutcomeCatalog(F.outcomeMeta)
  assert.equal(Object.keys(cat.outcomes).length, F.outcomeMeta.outcomes.length)
  const bp = Object.values(cat.outcomes).find((o) => o.template === 'binaryPrice')!
  assert.match(bp.title, /^binaryPrice: perp:/)
  assert.deepEqual(bp.sides.map((s) => s.name), ['Yes', 'No'])
  assert.equal(parseOutcomeTemplates({}).size, 0)
})

test('settledOutcome: what a share paid (real answers, incl. a question outcome and null while live)', () => {
  assert.deepEqual(parseSettledOutcome(F.settledOutcome['95']), { outcome: 95, name: 'Recurring', description: 'class:priceBinary|underlying:BTC|expiry:20260526-0600|targetPrice:77363|period:1d', settleFraction: 0, details: 'price:76876.9', question: null })
  assert.equal(parseSettledOutcome(F.settledOutcome['68700'])?.settleFraction, 1)
  assert.equal(parseSettledOutcome(F.settledOutcome['102'])?.question, 'May CPI year-over-year')
  assert.equal(parseSettledOutcome(F.settledOutcome['68736']), null)
  assert.equal(parseSettledOutcome({ spec: { outcome: 1 }, settleFraction: '1.5' }), null)
})

test('the real book of an outcome is quoted in (0, 1) on the 5-decimal grid', () => {
  const [bids, asks] = F.l2Book.levels
  for (const l of [...bids, ...asks]) assert.ok(isOutcomePrice(l.px), l.px)
  assert.ok(Number(bids[0].px) < Number(asks[0].px))
  // whole shares (szDecimals 0, observed)
  for (const l of [...bids, ...asks]) assert.equal(Number(l.sz) % 1, 0)
})

// ------------------------------------------------------------------ 3. trading against a small simulated Hyperliquid

const BUILDER = '0x00000000000000000000000000000000000b1d00' as Address
const BTC = F.outcomeMeta.outcomes.find((o: any) => o.name === 'Recurring' && o.description.includes('underlying:BTC')).outcome as number
const YES = `#${BTC * 10}`
const NO = `#${BTC * 10 + 1}`

class Sim {
  mids: Record<string, string> = { BTC: '97000', [YES]: '0.4', [NO]: '0.6' }
  marks: Record<string, string> = {}
  usdcPerp = 0
  spot = new Map<string, { total: number; hold: number; entry: number }>()
  orders: { coin: string; oid: number; side: 'B' | 'A'; limitPx: string; sz: string }[] = []
  sent: any[] = []
  oid = 500
  /** shares an IOC order leaves unfilled (no bids) */
  noFill = false
  quote = 'USDC'
  constructor(readonly signer: Address) {}

  info = (b: any): unknown => {
    switch (b.type) {
      case 'outcomeMeta': return { ...F.outcomeMeta, outcomes: F.outcomeMeta.outcomes.map((o: any) => (o.outcome === BTC ? { ...o, quoteToken: this.quote } : o)) }
      case 'outcomeTemplates': return F.outcomeTemplates
      case 'allMids': return this.mids
      case 'spotMetaAndAssetCtxs': return [{ universe: [], tokens: [] }, Object.keys(this.mids).filter((c) => c.startsWith('#')).map((coin) => ({ coin, markPx: this.marks[coin] ?? this.mids[coin], midPx: this.mids[coin], prevDayPx: '0.5', dayNtlVlm: '1000' }))]
      case 'clearinghouseState': return { assetPositions: [], marginSummary: { accountValue: String(this.usdcPerp), totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: String(this.usdcPerp), crossMaintenanceMarginUsed: '0' }
      case 'spotClearinghouseState': return { balances: [...this.spot].map(([coin, x]) => ({ coin, ...(coin === 'USDC' ? { token: 0 } : {}), total: String(x.total), hold: String(x.hold), entryNtl: String(x.entry) })) }
      case 'frontendOpenOrders': return b.dex ? [] : this.orders.map((o) => ({ ...o, origSz: o.sz, orderType: 'Limit', tif: 'Gtc', isTrigger: false, triggerPx: '0', triggerCondition: 'N/A', isPositionTpsl: false, timestamp: 1, reduceOnly: false }))
    }
    throw new Error(`sim: info ${b.type}`)
  }

  exchange = async (body: any): Promise<unknown> => {
    this.sent.push(body)
    const { action: a, nonce, signature } = body
    const sig = (signature.r + signature.s.slice(2) + signature.v.toString(16)) as Hex
    const signer = await recoverTypedDataAddress({ domain: { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' }, types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] }, primaryType: 'Agent', message: { source: 'a', connectionId: actionHash(a, nonce) }, signature: sig })
    assert.equal(signer, this.signer, `${a.type} must be signed by the one-time account`)
    const ok = (data: unknown) => ({ status: 'ok', response: { type: a.type, data } })
    if (a.type === 'cancel') return ok({ statuses: a.cancels.map((c: any) => { const i = this.orders.findIndex((o) => o.oid === c.o); if (i < 0) return { error: 'never placed' }; this.orders.splice(i, 1); return 'success' }) })
    if (a.type === 'order') {
      if (!a.builder || a.builder.b !== BUILDER) return ok({ statuses: a.orders.map(() => ({ error: 'Builder fee has not been approved.' })) })
      return ok({ statuses: a.orders.map((o: any) => this.fill(o)) })
    }
    throw new Error(`sim: action ${a.type}`)
  }

  fill(o: any) {
    const p = parseOutcomeCoin(`#${o.a - OUTCOME_ASSET_OFFSET}`)!
    const sz = Number(o.s)
    if (o.t.limit.tif !== 'Ioc') { this.orders.push({ coin: p.coin, oid: ++this.oid, side: o.b ? 'B' : 'A', limitPx: o.p, sz: o.s }); return { resting: { oid: this.oid } } }
    if (this.noFill) return { error: 'Order could not immediately match against any resting orders.' }
    const px = Number(this.mids[p.coin])
    const usdc = this.spot.get('USDC') ?? { total: 0, hold: 0, entry: 0 }
    const tok = this.spot.get(p.token) ?? { total: 0, hold: 0, entry: 0 }
    if (o.b) {
      if (usdc.total < sz * px) return { error: 'Insufficient spot balance' }
      usdc.total -= sz * px; tok.total += sz; tok.entry += sz * px
    } else {
      if (tok.total < sz) return { error: 'Insufficient spot balance' }
      usdc.total += sz * px; tok.entry *= (tok.total - sz) / tok.total; tok.total -= sz
    }
    this.spot.set('USDC', usdc)
    if (tok.total > 0) this.spot.set(p.token, tok)
    else this.spot.delete(p.token)
    return { filled: { totalSz: o.s, avgPx: String(px), oid: ++this.oid } }
  }
}

function setup(o: { cap?: number } = {}) {
  const account = privateKeyToAccount(('0x' + '42'.repeat(32)) as Hex)
  const sim = new Sim(account.address)
  const f = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    const r = url.endsWith('/info') ? sim.info(body) : await sim.exchange(body)
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const client = new HyperliquidClient({ api: 'https://proxy.test', fetch: f })
  const markets = new HlMarkets([], [{ name: '', index: 0, collateral: 'USDC' }], [])
  const t = new HlTrader({ client, account, markets, builder: { address: BUILDER }, notionalCapUsd: o.cap })
  return { sim, t, client }
}

test('loadOutcomeCatalog reads outcomeMeta + outcomeTemplates through the client', async () => {
  const { client, sim } = setup()
  const cat = await loadOutcomeCatalog(client)
  assert.ok(cat.outcomes[BTC])
  assert.equal(cat.outcomes[BTC].quoteToken, sim.quote)
})

test('buy at market: IOC limit at mid + 5%, outcome asset id, builder code, signed by the account; shares land on spot', async () => {
  const { sim, t, client } = setup()
  sim.spot.set('USDC', { total: 100, hold: 0, entry: 0 })
  const cat = await loadOutcomeCatalog(client)
  const r = await placeOutcomeOrder(t, cat, { coin: YES, side: 'buy', shares: 50, type: 'market' })
  assert.equal(r.entry.status, 'filled')
  const order = sim.sent.at(-1).action
  same(order, { type: 'order', orders: [{ a: 100_000_000 + BTC * 10, b: true, p: '0.42', s: '50', r: false, t: { limit: { tif: 'Ioc' } } }], grouping: 'na', builder: { b: BUILDER, f: 25 } })
  assert.equal(sim.spot.get(`+${BTC * 10}`)?.total, 50)
  assert.equal(r.plan.notional, 20)
  // balances: the shares are valued at their side's mid, with what was paid
  const bal = await t.spotBalances()
  const yes = bal.find((b) => b.coin === `+${BTC * 10}`)!
  assert.equal(yes.usdValue, 20)
  assert.equal(yes.entryNtl, 20)
  const pos = outcomePositions(bal, cat, sim.mids)
  assert.equal(pos.length, 1)
  assert.deepEqual([pos[0].coin, pos[0].sideName, pos[0].shares, pos[0].avgPx, pos[0].value, pos[0].payoutIfWin], [YES, 'Yes', 50, 0.4, 20, 50])
  assert.equal(pos[0].title, cat.outcomes[BTC].title)
})

test('checks before signing: min $10 for buys, free balance for sells, mark price, USDC markets only, unknown / settled coins, cap', async () => {
  const { sim, t, client } = setup({ cap: 100 })
  sim.spot.set('USDC', { total: 1000, hold: 0, entry: 0 })
  const cat = await loadOutcomeCatalog(client)
  await assert.rejects(planOutcomeOrder(client, cat, { coin: YES, side: 'buy', shares: 10, type: 'market' }), /below the \$10 minimum/)
  await assert.rejects(placeOutcomeOrder(t, cat, { coin: NO, side: 'sell', shares: 5, type: 'market' }), /No No shares/)
  await assert.rejects(planOutcomeOrder(client, cat, { coin: '#99999990', side: 'buy', shares: 100, type: 'market' }), /not a live outcome/)
  await assert.rejects(planOutcomeOrder(client, cat, { coin: 'BTC', side: 'buy', shares: 100, type: 'market' }), /not an outcome market/)
  await assert.rejects(planOutcomeOrder(client, cat, { coin: YES, side: 'buy', shares: 100, type: 'limit', price: 1 }), /between 0 and 1/)
  // a proxy that lies about the mid is caught by the mark
  sim.marks[YES] = '0.7'
  await assert.rejects(planOutcomeOrder(client, cat, { coin: YES, side: 'buy', shares: 100, type: 'market' }), HlPriceCheckError)
  delete sim.marks[YES]
  // the account's notional cap counts outcome buys
  await assert.rejects(placeOutcomeOrder(t, cat, { coin: YES, side: 'buy', shares: 300, type: 'market' }), NotionalCapError)
  // a market that settles in another token is refused
  sim.quote = 'USDH'
  const usdh = await loadOutcomeCatalog(client)
  await assert.rejects(planOutcomeOrder(client, usdh, { coin: YES, side: 'buy', shares: 100, type: 'market' }), /settles in USDH/)
  assert.equal(sim.sent.length, 0, 'nothing was signed or sent')
})

test('limit order rests; cancel (single and cancelAll) finds outcome orders by their computed asset id', async () => {
  const { sim, t, client } = setup()
  sim.spot.set('USDC', { total: 100, hold: 0, entry: 0 })
  const cat = await loadOutcomeCatalog(client)
  const r = await placeOutcomeOrder(t, cat, { coin: NO, side: 'buy', shares: 40, type: 'limit', price: 0.30001 })
  assert.equal(r.entry.status, 'resting')
  same(sim.sent.at(-1).action.orders[0], { a: 100_000_000 + BTC * 10 + 1, b: true, p: '0.30001', s: '40', r: false, t: { limit: { tif: 'Gtc' } } })
  const oid = (r.entry as any).oid
  const st = await cancelOutcomeOrder(t, NO, oid)
  assert.deepEqual(st, [{ status: 'waiting', detail: 'success' }])
  same(sim.sent.at(-1).action, { type: 'cancel', cancels: [{ a: 100_000_000 + BTC * 10 + 1, o: oid }] })
  await placeOutcomeOrder(t, cat, { coin: YES, side: 'buy', shares: 30, type: 'limit', price: 0.35 })
  await t.cancel(YES, sim.orders[0].oid) // HlTrader.cancel knows outcome coins too
  await placeOutcomeOrder(t, cat, { coin: YES, side: 'buy', shares: 30, type: 'limit', price: 0.35 })
  const all = await t.cancelAll()
  assert.equal(all?.length, 1)
  assert.equal(sim.orders.length, 0)
})

test('close-out: closeEverything sells outcome shares at market; unsold ones keep the account from being "flat"; dust is left', async () => {
  const { sim, t, client } = setup()
  sim.spot.set('USDC', { total: 100, hold: 0, entry: 0 })
  const cat = await loadOutcomeCatalog(client)
  await placeOutcomeOrder(t, cat, { coin: YES, side: 'buy', shares: 50, type: 'market' })
  const r = await closeEverything(t, { consolidateTo: 'spot' })
  assert.equal(r.sold.length, 1)
  same(sim.sent.find((b) => b.action.type === 'order' && b.action.orders[0].b === false).action.orders[0], { a: 100_000_000 + BTC * 10, b: false, p: '0.38', s: '50', r: false, t: { limit: { tif: 'Ioc' } } })
  assert.equal(r.flat, true)
  assert.ok(!sim.spot.has(`+${BTC * 10}`))

  // no bids: the shares stay, and the account is not done
  await placeOutcomeOrder(t, cat, { coin: YES, side: 'buy', shares: 50, type: 'market' })
  sim.noFill = true
  const r2 = await closeEverything(t, { consolidateTo: 'spot' })
  assert.equal(r2.flat, false)
  assert.match(r2.leftovers.map((l) => l.reason).join(), /outcome shares not sold/)

  // no bids and worth less than OUTCOME_DUST_USD: offered first, then left behind; the account can be returned
  sim.mids[YES] = '0.01'
  const sells = () => sim.sent.filter((b) => b.action.type === 'order' && b.action.orders[0].b === false).length
  const before = sells()
  const r3 = await closeEverything(t, { consolidateTo: 'spot' })
  assert.equal(OUTCOME_DUST_USD, 1)
  assert.equal(sells(), before + 1, 'a sale was tried even though the shares are worth under $1')
  assert.equal(r3.flat, true)
  assert.match(r3.leftovers.map((l) => l.reason).join(), /no one would buy, worth less than \$1/)

  // a long shot worth under $1 that CAN be sold is sold, not abandoned (it would pay 1 USDC a share if it won)
  sim.noFill = false
  const r4 = await closeEverything(t, { consolidateTo: 'spot' })
  assert.equal(r4.flat, true)
  assert.ok(!sim.spot.has(`+${BTC * 10}`), 'the 50 shares at 1 cent were sold')
  assert.equal(r4.leftovers.length, 0)
})

test('review fixes: question names in labels, sports sides without templates, scalar payout kind, approved price is a cap', async () => {
  const cat = buildOutcomeCatalog(F.outcomeMeta, F.outcomeTemplates)
  // names that repeat across questions ('Other', 'Draw', a team) are told apart by the question in front
  for (const o of Object.values(cat.outcomes)) {
    if (o.question === null) assert.equal(o.fullTitle, o.title)
    else assert.ok(o.fullTitle.endsWith(`: ${o.title}`) || o.fullTitle === o.title, o.fullTitle)
  }
  const others = Object.values(cat.outcomes).filter((o) => o.fallback)
  assert.ok(others.length >= 2, 'the fixture has several "Other" outcomes')
  assert.ok(others.every((o) => o.title === 'Other') && new Set(others.map((o) => o.fullTitle)).size === others.length, 'each "Other" is named with its question')
  const other = others[0]
  assert.equal(outcomeLabel(cat, other.sides[0].coin), `${other.fullTitle} · ${other.sides[0].name}`)
  // the sports sides come from the outcome's own spec when the template list did not load
  const bare = buildOutcomeCatalog(F.outcomeMeta)
  const duel = Object.values(bare.outcomes).find((o) => o.template === 'sportsContestWinner')!
  assert.ok(duel.sides.every((s) => !/[{}]/.test(s.name)), `filled without templates: ${duel.sides.map((s) => s.name)}`)
  assert.deepEqual(duel.sides.map((s) => s.name), cat.outcomes[duel.outcome].sides.map((s) => s.name))
  // scalar (range) markets are marked: a share pays between 0 and 1
  const scalar = Object.values(cat.outcomes).find((o) => o.template === 'scalarPrice')!
  assert.equal(scalar.payout, 'scalar')
  assert.equal(cat.outcomes[BTC].payout, 'binary')
  // a side name that could not be filled is refused before anything is signed
  const broken = structuredClone(cat)
  broken.outcomes[BTC].sides[0].name = '{shortNameA}'
  const { sim, t, client } = setup()
  await assert.rejects(planOutcomeOrder(client, broken, { coin: YES, side: 'buy', shares: 50, type: 'market' }), /names of this market did not load/)
  // the price moved after the approval: the re-planned market order is capped at the approved price
  sim.spot.set('USDC', { total: 100, hold: 0, entry: 0 })
  const live = await loadOutcomeCatalog(client)
  const approved = await planOutcomeOrder(client, live, { coin: YES, side: 'buy', shares: 50, type: 'market' })
  assert.equal(approved.price, '0.42')
  sim.mids[YES] = '0.45'
  const later = await planOutcomeOrder(client, live, { coin: YES, side: 'buy', shares: 50, type: 'market', approvedPrice: approved.price })
  assert.equal(later.price, '0.42', 'never above what was approved')
  const sell = await planOutcomeOrder(client, live, { coin: YES, side: 'sell', shares: 5, type: 'market', approvedPrice: '0.43' }, { freeShares: 10 })
  assert.equal(sell.price, '0.43', 'a sell is never below what was approved (mid 0.45 - 5% = 0.4275, raised to 0.43)')
  await assert.rejects(planOutcomeOrder(client, live, { coin: YES, side: 'buy', shares: 50, type: 'market', approvedPrice: '1.5' }), /bad approved price/)
  assert.equal(sim.sent.length, 0)
})
