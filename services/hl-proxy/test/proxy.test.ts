import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, Hex } from 'viem'
import { HyperliquidClient, HlMarkets, HlTrader, signL1Action, signUserSignedAction, orderAction, orderWire, type HlMarket } from '@sotto/client'
import { createHlProxy, validateInfo, validateExchange, WeightBudget } from '../src/proxy'
import { createHlProxyServer } from '../src/server'
import { SaltedRateLimiter } from '../src/rateLimit'

const BUILDER = '0x00000000000000000000000000000000000b1d00'
const acct = privateKeyToAccount(('0x' + '42'.repeat(32)) as Hex)
const USER = acct.address

type Call = { url: string; init: RequestInit }
function upstream(answer: (path: string, body: any) => [number, unknown] = () => [200, { status: 'ok', response: { type: 'default' } }]) {
  const calls: Call[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const [status, body] = answer(url.slice(url.lastIndexOf('/')), JSON.parse(String(init.body)))
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, f }
}

async function signedOrder(o: { builder?: { b: Address; f: number } | null; vault?: Address } = {}) {
  const action = orderAction([orderWire({ assetId: 1, isBuy: true, price: '3200', size: '0.01', reduceOnly: false, type: { limit: { tif: 'Gtc' } } })], 'na', o.builder === undefined ? { b: BUILDER as Address, f: 25 } : o.builder)
  const nonce = 1764500000000
  return { action, nonce, signature: await signL1Action(acct, action, nonce, true, o.vault ?? null), vaultAddress: o.vault ?? null }
}

test('info: whitelisted types and fields only; values typed; nothing echoed back', () => {
  assert.deepEqual(validateInfo({ type: 'clearinghouseState', user: USER, dex: 'xyz' }).req, { type: 'clearinghouseState', user: USER, dex: 'xyz' })
  assert.deepEqual(validateInfo({ type: 'candleSnapshot', req: { coin: 'xyz:TSLA', interval: '15m', startTime: 1 } }).req.type, 'candleSnapshot')
  const bad: unknown[] = [
    { type: 'subAccounts', user: USER }, // not whitelisted
    { type: 'clearinghouseState' }, // missing user
    { type: 'clearinghouseState', user: 'alice.eth' },
    { type: 'clearinghouseState', user: USER, extra: 1 },
    { type: 'l2Book', coin: 'ETH"; drop' },
    { type: 'userFunding', user: USER, startTime: -1 },
    { type: 'orderStatus', user: USER, oid: 1.5 },
    { type: 'candleSnapshot', req: { coin: 'ETH', interval: '15m', startTime: 1, evil: true } },
    JSON.parse('{"type":"meta","__proto__":{"x":1}}'),
    [], null, 'meta',
  ]
  for (const b of bad) assert.throws(() => validateInfo(b), Error, JSON.stringify(b))
  try { validateInfo({ type: 'clearinghouseState', user: USER, ['<script>' + 'x'.repeat(100)]: 1 }) } catch (e) { assert.ok(!(e as Error).message.includes('<script>')) }
})

test('exchange: trading + money-path actions only, no vault, integers only, builder code and USDC-only rules', async () => {
  const cfg = { requireBuilder: { address: BUILDER, minFee: 25 } }
  const ok = await signedOrder()
  assert.equal(validateExchange(ok, cfg).weight, 1)
  const sig = ok.signature
  const reject = (b: unknown, why: RegExp) => assert.throws(() => validateExchange(b, cfg), why, JSON.stringify(b).slice(0, 120))
  reject(await signedOrder({ builder: null }), /builder code/)
  reject(await signedOrder({ builder: { b: '0x00000000000000000000000000000000000000ff', f: 25 } }), /builder code/)
  reject(await signedOrder({ builder: { b: BUILDER as Address, f: 10 } }), /builder code/)
  reject({ ...ok, vaultAddress: '0x1719884eb866cb12b2287399b15f7db5e7d775ea' }, /vaultAddress/)
  reject({ ...ok, extra: 1 }, /unexpected field/)
  reject({ ...ok, signature: { ...sig, v: 29 } }, /signature/)
  reject({ ...ok, nonce: 1.5 }, /nonce/)
  reject({ action: { type: 'approveAgent', agentAddress: USER, agentName: 'x', nonce: 1 }, nonce: 1, signature: sig }, /not allowed/)
  reject({ action: { type: 'vaultTransfer', vaultAddress: USER, isDeposit: true, usd: 1 }, nonce: 1, signature: sig }, /not allowed/)
  reject({ action: { type: 'updateLeverage', asset: 1, isCross: true, leverage: 2.5 }, nonce: 1, signature: sig }, /non-integer/)
  reject({ action: { type: 'spotSend', destination: USER, token: 'PURR:0xc1fb593aeffbeb02f85e0308e9956a90', amount: '1', time: 1 }, nonce: 1, signature: sig }, /USDC/)
  reject({ action: { type: 'sendAsset', destination: USER, sourceDex: '', destinationDex: 'xyz', token: 'USDH:0x' + '1'.repeat(32), amount: '1', fromSubAccount: '', nonce: 1 }, nonce: 1, signature: sig }, /USDC/)
  reject({ action: { type: 'approveBuilderFee', maxFeeRate: '0.1%', builder: '0x00000000000000000000000000000000000000ff', nonce: 1 }, nonce: 1, signature: sig }, /our builder/)
  validateExchange({ action: { type: 'spotSend', destination: USER, token: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054', amount: '1', time: 1 }, nonce: 1, signature: sig }, cfg)
  validateExchange({ action: { type: 'withdraw3', destination: USER, amount: '20', time: 1 }, nonce: 1, signature: sig }, cfg)
  validateExchange(await signedOrder({ builder: null }), {}) // builder rule off without REQUIRE_BUILDER
  const many = { ...ok, action: { ...ok.action, orders: Array(80).fill(ok.action.orders[0]) } }
  assert.equal(validateExchange(many, { maxOrdersPerAction: 80 }).weight, 3)
})

test('forwarding: only content-type upstream, re-serialized body (duplicate keys cannot smuggle), HL errors passed through', async () => {
  const up = upstream((path) => path === '/exchange' ? [200, { status: 'err', response: 'User or API Wallet 0x… does not exist.' }] : [200, { ok: 1 }])
  const p = createHlProxy({ upstream: 'https://hl.test/', fetch: up.f })
  const order = await signedOrder()
  const r = await p.exchange(JSON.stringify(order))
  assert.equal(r.status, 200)
  assert.equal(JSON.parse(r.body).status, 'err')
  assert.equal(up.calls[0].url, 'https://hl.test/exchange')
  assert.deepEqual(Object.keys(up.calls[0].init.headers as Record<string, string>), ['content-type'])
  assert.deepEqual(JSON.parse(String(up.calls[0].init.body)), order)
  // a duplicated "action" key: JSON.parse keeps the last one, and only that (validated) one is forwarded
  const smuggle = `{"action":{"type":"approveAgent","agentAddress":"${USER}","agentName":"x","nonce":1},${JSON.stringify(order).slice(1)}`
  assert.equal((await p.exchange(smuggle)).status, 200)
  assert.ok(!String(up.calls[1].init.body).includes('approveAgent'))
  assert.equal((await p.exchange('{"action":')).status, 400)
  assert.equal((await p.exchange('x'.repeat(40_000))).status, 413)
})

test('public data is cached briefly and deduplicated; user data never', async () => {
  const up = upstream(() => [200, { n: Math.random() }])
  const p = createHlProxy({ upstream: 'https://hl.test', fetch: up.f, cacheMs: { fast: 1000, meta: 30_000 } })
  const mids = JSON.stringify({ type: 'allMids' })
  const [a, b] = await Promise.all([p.info(mids), p.info(mids)])
  assert.equal(a.body, b.body)
  const c = await p.info(mids)
  assert.equal(c.cached, true)
  assert.equal(up.calls.length, 1)
  const st = JSON.stringify({ type: 'clearinghouseState', user: USER })
  await p.info(st)
  await p.info(st)
  assert.equal(up.calls.length, 3, 'user data is fetched every time')
  await p.info(mids, Date.now() + 5000)
  assert.equal(up.calls.length, 4, 'expired')
})

test('upstream weight budget: info stops before the exchange reserve; exchange still goes through', async () => {
  const b = new WeightBudget(100, 40)
  for (let i = 0; i < 3; i++) assert.ok(b.take(20, 'info', 0))
  assert.ok(!b.take(20, 'info', 1), 'info capped at 60')
  assert.ok(b.take(1, 'exchange', 1))
  assert.ok(b.take(20, 'info', 60_001), 'window slides')
  const up = upstream()
  const p = createHlProxy({ upstream: 'https://hl.test', fetch: up.f, weightPerMinute: 25, exchangeReserve: 4 })
  assert.equal((await p.info(JSON.stringify({ type: 'userFills', user: USER }))).status, 200)
  assert.equal((await p.info(JSON.stringify({ type: 'userFees', user: USER }))).status, 503)
  assert.equal((await p.exchange(JSON.stringify(await signedOrder()))).status, 200)
  assert.equal(up.calls.length, 2)
})

test('upstream failures become 502 / 429 without leaking details', async () => {
  for (const [status, body, expect] of [[500, 'boom', 502], [429, 'slow', 429], [422, 'Failed to deserialize the JSON body', 422]] as const) {
    const r = await createHlProxy({ upstream: 'https://hl.test', fetch: upstream(() => [status, body]).f }).info(JSON.stringify({ type: 'meta' }))
    assert.equal(r.status, expect)
    assert.ok(JSON.parse(r.body).error)
  }
  const down = (async () => { throw new Error('ECONNREFUSED 10.0.0.1') }) as unknown as typeof fetch
  const r = await createHlProxy({ upstream: 'https://hl.test', fetch: down }).info(JSON.stringify({ type: 'meta' }))
  assert.deepEqual([r.status, JSON.parse(r.body)], [502, { error: 'hyperliquid unavailable' }])
})

test('rate limiter: salted hashes only, rotation forgets', () => {
  const l = new SaltedRateLimiter(2, 3_600_000, 0)
  assert.ok(!l.limited('203.0.113.7', 1) && !l.limited('203.0.113.7', 2) && l.limited('203.0.113.7', 3))
  assert.ok(!l.limited('198.51.100.1', 4))
  assert.ok(l.keys().every((k) => !k.includes('203') && k.length === 16))
  l.limited('x', 3_600_001)
  assert.equal(l.keys().length, 1)
})

test('end to end: client HlTrader -> proxy over HTTP -> mocked Hyperliquid; signed order arrives intact, client never forwarded, nothing logged', async () => {
  const seen: any[] = []
  const up = upstream((path, body) => {
    seen.push({ path, body })
    if (path === '/info' && body.type === 'allMids') return [200, { ETH: '3050.25' }]
    // the client library checks the mid against a fresh mark / oracle price and that asset 1 is still ETH (M-6)
    if (path === '/info' && body.type === 'metaAndAssetCtxs') return [200, [{ universe: [{ name: 'BTC' }, { name: 'ETH' }] }, [{}, { markPx: '3050.1', oraclePx: '3049.8', midPx: '3050.25' }]]]
    if (path === '/info' && body.type === 'clearinghouseState') return [200, { assetPositions: [], marginSummary: { accountValue: '100', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '100' }]
    if (path === '/info' && body.type === 'spotClearinghouseState') return [200, { balances: [] }]
    if (path === '/info' && body.type === 'frontendOpenOrders') return [200, []]
    if (path === '/exchange') return [200, { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.01', avgPx: '3050.3', oid: 9 } }] } } }]
    return [400, 'unexpected']
  })
  const { server } = createHlProxyServer({ upstream: 'https://hl.test', fetch: up.f, upstreamWs: null, requireBuilder: { address: BUILDER, minFee: 25 } })
  const logs: string[] = []
  const orig = { log: console.log, error: console.error }
  console.log = console.error = (...x: unknown[]) => { logs.push(x.join(' ')) }
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  try {
    const port = (server.address() as AddressInfo).port
    const eth: HlMarket = { kind: 'perp', dex: '', coin: 'ETH', name: 'ETH', assetId: 1, szDecimals: 4, pxDecimals: 2, maxLeverage: 25, marginMode: 'cross', isolatedOnly: false, delisted: false, collateral: 'USDC', markPx: 3050, midPx: 3050, prevDayPx: 3000, dayVolumeUsd: 1e9, openInterestUsd: 1e9, funding: 0 }
    const client = new HyperliquidClient({ api: `http://127.0.0.1:${port}` })
    const t = new HlTrader({ client, account: acct, markets: new HlMarkets([eth], [{ name: '', index: 0, collateral: 'USDC' }]), builder: { address: BUILDER as Address } })
    const r = await t.marketOpen('ETH', 'buy', 0.01)
    assert.equal(r.entry.status, 'filled')
    const ex = seen.find((s) => s.path === '/exchange').body
    assert.deepEqual(ex.action.builder, { b: BUILDER, f: 25 })
    assert.deepEqual(ex.signature, (await signL1Action(acct, ex.action, ex.nonce, true)))
    const all = JSON.stringify(up.calls.map((c) => c.init))
    assert.ok(!all.includes('127.0.0.1'), 'the client address is not forwarded')
    // a user-signed action through the proxy as well
    const a: any = { type: 'usdClassTransfer', amount: '1', toPerp: true, nonce: 5 }
    const sig = await signUserSignedAction(acct, a, true)
    const res = await fetch(`http://127.0.0.1:${port}/exchange`, { method: 'POST', body: JSON.stringify({ action: a, nonce: 5, signature: sig, vaultAddress: null }) })
    assert.equal(res.status, 200)
    assert.equal((await fetch(`http://127.0.0.1:${port}/exchange`, { method: 'POST', body: JSON.stringify({ action: { type: 'approveAgent' }, nonce: 5, signature: sig }) })).status, 400)
    assert.equal((await fetch(`http://127.0.0.1:${port}/nope`, { method: 'POST', body: '{}' })).status, 404)
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
    assert.equal(logs.length, 0, 'nothing logged')
  } finally {
    Object.assign(console, orig)
    server.close()
  }
})

test('server: behind the proxy the rate limit keys on the LAST X-Forwarded-For hop (a spoofed first hop gets no new bucket)', async () => {
  const up = upstream(() => [200, { ok: true }])
  const { server } = createHlProxyServer({ upstream: 'https://hl.test', fetch: up.f, upstreamWs: null, trustProxy: true, infoPerMinute: 2 })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  try {
    const port = (server.address() as AddressInfo).port
    const info = (xff: string) =>
      fetch(`http://127.0.0.1:${port}/info`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: JSON.stringify({ type: 'allMids' }) })
    assert.notEqual((await info('1.1.1.1, 9.9.9.9')).status, 429)
    assert.notEqual((await info('2.2.2.2, 9.9.9.9')).status, 429)
    assert.equal((await info('3.3.3.3, 9.9.9.9')).status, 429, 'same real client (last hop), whatever the first hop says')
    assert.notEqual((await info('3.3.3.3, 8.8.8.8')).status, 429, 'another real client has its own bucket')
  } finally {
    await new Promise((ok) => server.close(ok))
  }
})

test('refusals say how long to wait: 503 busy and 429 carry Retry-After, exposed to the browser (CORS)', async () => {
  const b = new WeightBudget(100, 40)
  assert.ok(b.take(30, 'info', 0) && b.take(30, 'info', 10_000))
  assert.equal(b.retryAfterMs(20, 'info', 20_000), 40_000, 'the first 30 leave the window at 60 s')
  assert.equal(b.retryAfterMs(40, 'info', 20_000), 50_000, 'both must leave')
  assert.equal(b.retryAfterMs(1, 'exchange', 20_000), 0, 'the exchange reserve is free')
  const l = new SaltedRateLimiter(2, 3_600_000, 0)
  assert.equal(l.retryAfterMs('c', 0), 0)
  l.limited('c', 1_000); l.limited('c', 2_000); l.limited('c', 3_000)
  assert.equal(l.retryAfterMs('c', 3_000), 59_000, 'until one of the three (refused one included) is out of the window')

  const up = upstream(() => [200, { ok: true }])
  const p = createHlProxy({ upstream: 'https://hl.test', fetch: up.f, weightPerMinute: 25, exchangeReserve: 4 })
  assert.equal((await p.info(JSON.stringify({ type: 'userFills', user: USER }))).status, 200)
  const r = await p.info(JSON.stringify({ type: 'userFees', user: USER }))
  assert.deepEqual([r.status, r.retryAfter! >= 1 && r.retryAfter! <= 60], [503, true])

  const { server } = createHlProxyServer({ upstream: 'https://hl.test', fetch: up.f, upstreamWs: null, infoPerMinute: 1 })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  try {
    const port = (server.address() as AddressInfo).port
    const info = () => fetch(`http://127.0.0.1:${port}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'allMids' }) })
    const ok = await info()
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('retry-after'), null)
    assert.match(ok.headers.get('access-control-expose-headers') ?? '', /retry-after/i)
    const limited = await info()
    assert.equal(limited.status, 429)
    assert.deepEqual(await limited.json(), { error: 'slow down' })
    const s = Number(limited.headers.get('retry-after'))
    assert.ok(s >= 1 && s <= 60, `Retry-After ${s}`)
  } finally {
    await new Promise((ok) => server.close(ok))
  }
})

// ------------------------------------------------------------------ HIP-4 outcome markets (docs/PREDICT-HIP4.md)

test('outcomes: outcomeMeta / outcomeTemplates / settledOutcome pass (cached as metadata), # coins pass, + tokens and junk do not', async () => {
  assert.deepEqual(validateInfo({ type: 'outcomeMeta' }).req, { type: 'outcomeMeta' })
  assert.deepEqual(validateInfo({ type: 'outcomeTemplates' }).req, { type: 'outcomeTemplates' })
  assert.deepEqual(validateInfo({ type: 'settledOutcome', outcome: 95 }).req, { type: 'settledOutcome', outcome: 95 })
  assert.equal(validateInfo({ type: 'outcomeMeta' }).spec[3], 'meta')
  assert.deepEqual(validateInfo({ type: 'l2Book', coin: '#687360' }).req, { type: 'l2Book', coin: '#687360' })
  assert.equal(validateInfo({ type: 'candleSnapshot', req: { coin: '#687361', interval: '1h', startTime: 1 } }).req.type, 'candleSnapshot')
  const bad: unknown[] = [
    { type: 'settledOutcome' }, // missing outcome
    { type: 'settledOutcome', outcome: '95' },
    { type: 'settledOutcome', outcome: -1 },
    { type: 'settledOutcome', outcome: 1.5 },
    { type: 'outcomeMeta', user: USER },
    { type: 'outcomeDeployerLimits', venue: 'out' }, // deployer reads are not needed by the wallet
    { type: 'l2Book', coin: '+687360' }, // a balance token is not a book
    { type: 'l2Book', coin: '#' },
    { type: 'l2Book', coin: '#68736a' },
    { type: 'l2Book', coin: '#1234567890123' },
    { type: 'l2Book', coin: 'BTC#1' },
  ]
  for (const b of bad) assert.throws(() => validateInfo(b), Error, JSON.stringify(b))
  // cached like the other metadata reads: two viewers, one upstream call
  const { calls, f } = upstream(() => [200, { outcomes: [], questions: [] }])
  const p = createHlProxy({ fetch: f })
  await p.info(JSON.stringify({ type: 'outcomeMeta' }))
  const r = await p.info(JSON.stringify({ type: 'outcomeMeta' }))
  assert.equal(r.cached, true)
  assert.equal(calls.length, 1)
})

test('outcomes: an outcome order (asset 100_000_000 + 10 * outcome + side) and its cancel pass the exchange rules unchanged; builder code still required', async () => {
  const cfg = { requireBuilder: { address: BUILDER, minFee: 25 } }
  const nonce = 1797120000000
  const order = (builder: { b: Address; f: number } | null) => orderAction([orderWire({ assetId: 100_687_360, isBuy: true, price: '0.47', size: '25', reduceOnly: false, type: { limit: { tif: 'Gtc' } } })], 'na', builder)
  const ok = { action: order({ b: BUILDER as Address, f: 25 }), nonce, signature: await signL1Action(acct, order({ b: BUILDER as Address, f: 25 }), nonce, true), vaultAddress: null }
  assert.deepEqual(validateExchange(ok, cfg).req.action, ok.action)
  const noBuilder = { ...ok, action: order(null), signature: await signL1Action(acct, order(null), nonce, true) }
  assert.throws(() => validateExchange(noBuilder, cfg), /builder code/)
  const cancel = { type: 'cancel', cancels: [{ a: 100_687_360, o: 123456789 }] }
  validateExchange({ action: cancel, nonce, signature: await signL1Action(acct, cancel, nonce, true) }, cfg)
  // split / merge / negate are not used by the wallet and stay refused
  const merge = { type: 'userOutcome', mergeOutcome: { outcome: 68736, amount: null } }
  const mergeSig = await signL1Action(acct, merge, nonce, true)
  assert.throws(() => validateExchange({ action: merge, nonce, signature: mergeSig }, cfg), /not allowed/)
})
