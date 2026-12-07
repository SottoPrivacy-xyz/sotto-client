/**
 * Sotto Connect (src/background/connect.ts): origin gate, connect + balance-sharing permission, trading sessions
 * (kinds, USD spend cap, expiry, origin, lock), param validation and error codes. The wallet and perps service are
 * fakes that record what was called: the point is what the router lets through, not the trades themselves (those
 * are the popup's own code paths, tested in perps.test.ts and the e2e tests).
 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import {
  SottoConnect, connectOriginAllowed, connectError, parsePerpsOrder, QUOTE_TTL_MS, TICKET_SIZES, SOTTO_BACKGROUND_METHODS,
  type ConnectBackend, type ConnectGrants, type ConnectWallet, type ConnectPerps,
} from '../src/background/connect'
import { ERR } from '../src/shared/errors'
import { BRAND } from '../src/brand'
import { ELYSIUM, BUILTIN_NETWORKS, MAINNET_BUILDER } from '../src/shared/networks'
import mainnet from '../../../packages/client/deployments/99901.json'

const SITE = 'https://sottoprivacy.xyz'
const DEV = 'http://localhost:5173'
const EVIL = 'https://evil.example'
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const USDC = '0xb88339CB7199b77E23DB6E890353E22632Ba630f' as Address
const MEME = '0x1111111111111111111111111111111111111111' as Address
const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const E18 = 10n ** 18n
const HYPE_USD = 40 // fake Hyperliquid mid

interface Fake extends ConnectBackend {
  t: number
  locked: boolean
  data: ConnectGrants
  approvals: { origin: string; kind: string; payload: any }[]
  answer: (kind: string, payload: any) => any
  events: { origin: string; event: string; data: any }[]
  calls: string[]
  granted: Record<string, string[]>
  failNext?: Error
  rate: bigint // meme per WHYPE (quote)
  provisioned: number
}

function fakeWallet(f: Fake): ConnectWallet {
  return {
    ticketsAvailable: true,
    async balances() {
      f.calls.push('balances')
      return [
        { token: WHYPE, symbol: 'WHYPE', decimals: 18, balance: 3n * E18 },
        { token: USDC, symbol: 'USDC', decimals: 6, balance: 250n * 10n ** 6n },
        { token: MEME, symbol: 'MEME', decimals: 18, balance: 1000n * E18 },
      ]
    },
    async quote(tin, tout, amountIn) {
      f.calls.push(`quote ${tin.slice(0, 6)}>${tout.slice(0, 6)}`)
      if (tin === WHYPE && tout === MEME) return { amountOut: (amountIn * f.rate * 997n) / 1000n, route: 'test pool' }
      if (tin === MEME && tout === WHYPE) return { amountOut: (amountIn * 997n) / 1000n / f.rate, route: 'test pool' }
      return { amountOut: 0n, route: '' }
    },
    async fee() { return 10n ** 15n },
    async prepareExternalDeposit(token, amount, from) {
      f.calls.push(`prepareDeposit ${amount} from ${from ?? '-'}`)
      return { method: 'shield' as const, vault: '0x1529da6884eF79aA8C585D91170c289931371aFc' as Address, notes: [{ amount, notePubkey: 7n, blinding: 9n, encryptedOutput: '0xabcd' as const }] }
    },
    async exitPreview(token, amount, kind) {
      f.calls.push(`exitPreview ${kind}`)
      const rounded = (amount / 10n ** 16n) * 10n ** 16n // to 0.01 of the token
      return { amount: rounded, requested: amount, rounded: rounded !== amount, leftover: amount - rounded, warnings: rounded !== amount ? [{ code: 'ROUNDED_EXIT', level: 'info', message: 'Rounded' }] : [] }
    },
    async swap(tin, tout, amountIn, o) {
      f.calls.push(`swap ${amountIn} slip ${o?.slippageBps}`)
      if (f.failNext) { const e = f.failNext; f.failNext = undefined; throw e }
      return { hash: '0xswap', viaTicket: false }
    },
    async buyFast(token, amount) {
      f.calls.push(`buy ${amount}`)
      if (f.failNext) { const e = f.failNext; f.failNext = undefined; throw e }
      return { hash: '0xbuy', viaTicket: true }
    },
    async sellFast(token, bps) {
      f.calls.push(`sell ${bps}`)
      return { hash: '0xsell', viaTicket: false }
    },
    async tickets() {
      return [
        { kind: 'buy', tokenIn: WHYPE, amount: E18 / 10n, health: 'ok' },
        { kind: 'buy', tokenIn: WHYPE, amount: E18 / 10n, health: 'stale' },
        { kind: 'buy', tokenIn: WHYPE, amount: E18 / 2n, health: 'refresh' },
      ]
    },
    async warmTickets() { f.calls.push('warm') },
  }
}

function fakePerps(f: Fake): ConnectPerps {
  return {
    fundingAvailability: () => ({ ok: true }),
    async status() {
      return {
        notionalCapUsd: 5000, funding: { ok: true }, jobs: [],
        active: { index: 0, address: '0x00000000000000000000000000000000000000a1' },
        summary: { accountValueUsd: 1000, exposureUsd: 0, openOrders: [], perps: [{ dex: '', withdrawable: 900, positions: [{ coin: 'ETH' }] }] },
      }
    },
    async fills() { return [] },
    async mids() { return { HYPE: String(HYPE_USD), ETH: '2000' } },
    async fundQuote(a) {
      if (!['100', '500', '1000', '5000'].includes(a)) throw new Error('Choose a standard amount: 100 / 500 / 1000 / 5000 USDC')
      return { id: 'fq1', newAccount: true, expiresAt: f.t + 60_000, costs: { amount: a, vaultOutflow: String(Number(a) + 0.25), bridgeFee: '0.05', bridgeFeePct: '0.05', keeperFee: '0.2', relayFee: '0.1', expectedCredit: a, minCredit: a } }
    },
    async fund(id) { f.calls.push(`fund ${id}`); return { id: 'job1', stage: 'vault-sent' } },
    async order(r) {
      f.calls.push(`order ${r.coin} ${r.side} ${r.size} ${r.sizeIn} lev ${r.leverage} ${r.marginMode}${r.reduceOnly ? ' ro' : ''}`)
      if (Number(r.size) > 5000) throw new Error('Notional cap: this order would take the account to $6000.00 of exposure, above the $5,000 limit per one-time account.')
      return { entry: { status: 'filled', oid: 7, totalSz: '0.05', avgPx: '2000' }, coin: r.coin, name: r.coin }
    },
    async cancel(coin, oid) {
      f.calls.push(`cancel ${coin} ${oid}`)
      return oid === 99 ? [{ status: 'error', error: 'Order was never placed, already canceled, or filled.' }] : [{ status: 'waiting', detail: 'success' }]
    },
    async spotOrder(r) {
      f.calls.push(`spot ${r.coin} ${r.side} ${r.size} ${r.sizeIn} lev ${r.leverage} ${r.marginMode}`)
      return { entry: { status: r.type === 'limit' ? 'resting' : 'filled', oid: 9, totalSz: '2', avgPx: '45' }, coin: r.coin, name: 'HYPE/USDC' }
    },
    async marketName(coin) { return ({ '@107': 'HYPE/USDC', 'PURR/USDC': 'PURR/USDC' } as Record<string, string>)[coin] },
    async closePosition(coin, size) { f.calls.push(`close ${coin} ${size}`); return { entry: { status: 'filled', oid: 8, totalSz: '0.05', avgPx: '2001' } } },
    async returnFunds(o) { f.calls.push(`return ${o.amount} ${o.timing}`); return { id: 'job2', stage: 'scheduled' } },
    async endSession(o) { f.calls.push(`end ${o.timing}`); return { job: { id: 'job3', stage: 'scheduled' } } },
  }
}

function fake(): Fake {
  const f: Fake = {
    t: 1_000_000, locked: false, data: {}, approvals: [], events: [], calls: [], granted: {}, rate: 1000n, provisioned: 0,
    answer: (kind) => (kind === 'sottoConnect' ? { balancesShared: false } : true),
    unlocked: () => !f.locked,
    async ensureUnlocked(origin) {
      if (!f.locked) return
      f.approvals.push({ origin, kind: 'unlock', payload: {} })
      f.locked = false
    },
    grants: () => (f.locked ? null : f.data),
    saveGrants: async () => {},
    async approve(origin, kind, payload) {
      f.approvals.push({ origin, kind, payload })
      const r = f.answer(kind, payload)
      if (r instanceof Error) throw r
      return r
    },
    publicAddress: () => ME,
    async grantAccount(origin, a) { f.granted[origin] = [a] },
    async revokeAccounts(origin) { delete f.granted[origin] },
    network: async () => ({ chainId: 31337, name: 'Local', whype: WHYPE, usdc: USDC }),
    wallet: () => fakeWallet(f),
    perps: () => fakePerps(f),
    tokenInfo: async (_c, t) => (t === WHYPE ? { symbol: 'WHYPE', decimals: 18 } : t === USDC ? { symbol: 'USDC', decimals: 6 } : { symbol: 'MEME', decimals: 18 }),
    provisionTickets: () => { f.provisioned++ },
    run: (fn) => fn(),
    emit: (origin, event, data) => { f.events.push({ origin, event, data }) },
    now: () => f.t,
  }
  return f
}

const rejected = () => Object.assign(new Error('User rejected the request'), { code: ERR.userRejected })
let b: Fake
let c: SottoConnect
beforeEach(() => {
  b = fake()
  c = new SottoConnect(b, { officialDomains: ['sottoprivacy.xyz', 'www.sottoprivacy.xyz'], dev: true })
})
const req = (origin: string, method: string, params?: unknown) => c.handle(origin, { method, params })
const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return (e as any).code
  }
  return 'resolved'
}
const connected = async (origin = SITE, share = true) => {
  b.answer = (kind) => (kind === 'sottoConnect' ? { balancesShared: share } : true)
  await req(origin, 'sotto_connect', { wantBalances: share })
  b.approvals.length = 0
}
const session = async (p: Record<string, unknown> = {}, origin = SITE) => req(origin, 'sotto_startSession', { maxSpendUsd: 100, ttlSec: 3600, kinds: ['ticket', 'swap', 'perps'], ...p })

// ------------------------------------------------------------------ origin gate

test('origin gate: official https hosts only; localhost / 127.0.0.1 only in dev builds', async () => {
  const off = { officialDomains: ['sottoprivacy.xyz', 'www.sottoprivacy.xyz'], dev: false }
  const dev = { ...off, dev: true }
  assert.equal(connectOriginAllowed('https://sottoprivacy.xyz', off), true)
  assert.equal(connectOriginAllowed('https://www.sottoprivacy.xyz', off), true)
  for (const bad of ['http://sottoprivacy.xyz', 'https://sottoprivacy.xyz:8443', 'https://app.sottoprivacy.xyz', 'https://sottoprivacy.xyz.evil.example', 'https://evilsottoprivacy.xyz',
    'https://sottoprivacy.xyz/', 'http://localhost:5173', 'http://127.0.0.1:3000', 'https://localhost', 'null', '', 'chrome-extension://abc']) {
    assert.equal(connectOriginAllowed(bad, off), false, `production: ${bad}`)
  }
  assert.equal(connectOriginAllowed('http://localhost:5173', dev), true)
  assert.equal(connectOriginAllowed('http://127.0.0.1:3000', dev), true)
  assert.equal(connectOriginAllowed('http://localhost', dev), true)
  for (const bad of ['http://localhost.evil.example', 'http://192.168.1.2:3000', 'http://[::1]:3000', 'https://evil.example']) {
    assert.equal(connectOriginAllowed(bad, dev), false, `dev: ${bad}`)
  }
  // the store build has no official domain yet: nothing at all reaches sotto_*
  assert.equal(connectOriginAllowed('https://sottoprivacy.xyz', { officialDomains: [], dev: false }), false)
})

test("release gate = the owner's domain (sottoprivacy.xyz + www) only; sotto.trade is not ours", () => {
  assert.deepEqual([...BRAND.officialDomains].sort(), ['sottoprivacy.xyz', 'www.sottoprivacy.xyz'])
  const release = { officialDomains: BRAND.officialDomains, dev: false }
  assert.equal(connectOriginAllowed('https://sottoprivacy.xyz', release), true)
  assert.equal(connectOriginAllowed('https://www.sottoprivacy.xyz', release), true)
  for (const bad of ['http://sottoprivacy.xyz', 'https://app.sottoprivacy.xyz', 'https://sottoprivacy.xyz:8443', 'https://sottoprivacy.xyz.evil.example',
    'https://sotto.trade', 'https://www.sotto.trade', 'http://localhost:3300', 'http://127.0.0.1:3300']) {
    assert.equal(connectOriginAllowed(bad, release), false, `release: ${bad}`)
  }
})

test('Elysium = the mainnet deployment (99901.json), with our builder; no service URL baked into a normal build', () => {
  const d = ELYSIUM.private?.deployment as Record<string, unknown>
  assert.equal(ELYSIUM.chainId, 99901)
  assert.equal(d.vault, mainnet.vault)
  assert.equal(d.hub, mainnet.hub)
  assert.equal(d.perpsBridge, mainnet.perpsBridge)
  assert.equal(d.canary, undefined)
  assert.deepEqual(ELYSIUM.tokens.map((t) => t.address), [mainnet.WHYPE, mainnet.USDC])
  assert.equal(ELYSIUM.perps?.builder, MAINNET_BUILDER)
  // tests run without the build's defines: no `build:live` URLs, so our public HTTPS services; no local network
  assert.equal(ELYSIUM.private?.relayerUrl, 'https://relayer.sottoprivacy.xyz')
  assert.equal(ELYSIUM.private?.indexerUrl, 'https://indexer.sottoprivacy.xyz')
  assert.equal(ELYSIUM.perps?.hlProxyUrl, 'https://hl.sottoprivacy.xyz')
  assert.equal(ELYSIUM.perps?.keeperUrl, 'https://bridge.sottoprivacy.xyz')
  assert.ok(!BUILTIN_NETWORKS.some((n) => n.chainId === 31337))
})

test('other origins get 4100 for every sotto_* method (even unknown ones), before anything runs', async () => {
  for (const m of ['sotto_connect', 'sotto_getState', 'sotto_getBalances', 'sotto_swap', 'sotto_ticket', 'sotto_endSession', 'sotto_whatever']) {
    assert.equal(await code(req(EVIL, m, {})), ERR.unauthorized, m)
  }
  assert.equal(b.approvals.length, 0)
  assert.equal(b.calls.length, 0)
  // a production gate refuses localhost
  const prod = new SottoConnect(b, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  assert.equal(await code(prod.handle(DEV, { method: 'sotto_getState' })), ERR.unauthorized)
  // allowed origin, unknown method: 4200
  assert.equal(await code(req(SITE, 'sotto_whatever')), ERR.unsupportedMethod)
})

// ------------------------------------------------------------------ connect + balance sharing

test('connect: one window, "show private balance" defaults off; balances need it; reconnect asks again', async () => {
  const r: any = await req(SITE, 'sotto_connect', { wantBalances: true })
  assert.equal(b.approvals.length, 1)
  assert.equal(b.approvals[0].kind, 'sottoConnect')
  assert.equal(b.approvals[0].payload.wantBalances, true)
  assert.equal(b.approvals[0].payload.publicAddress, ME)
  assert.deepEqual({ ...r, capabilities: undefined }, { version: '1', publicAddress: ME, balancesShared: false, capabilities: undefined })
  assert.deepEqual(r.capabilities, ['swap', 'tickets', 'perps', 'perpsFunding', 'hlSpot'])
  assert.deepEqual(b.granted[SITE], [ME], 'the shown public account is granted for eth_accounts too')
  assert.equal(await code(req(SITE, 'sotto_getBalances')), ERR.unauthorized, 'not shared')
  assert.equal(await code(req(SITE, 'sotto_perpsState')), ERR.unauthorized, 'perps account is private too')
  assert.equal(b.calls.includes('balances'), false)

  // connecting again without asking for balances: no window
  await req(SITE, 'sotto_connect', { wantBalances: false })
  assert.equal(b.approvals.length, 1)
  // asking for balances again: a window (reconnect), the user ticks the box this time
  b.answer = () => ({ balancesShared: true })
  const r2: any = await req(SITE, 'sotto_connect', { wantBalances: true })
  assert.equal(b.approvals.length, 2)
  assert.equal(b.approvals[1].payload.reconnect, true)
  assert.equal(r2.balancesShared, true)
  assert.ok(r2.capabilities.includes('balances'))

  const bal: any = await req(SITE, 'sotto_getBalances')
  assert.deepEqual(bal.map((x: any) => [x.symbol, x.amount, x.usd]), [
    ['WHYPE', (3n * E18).toString(), 3 * HYPE_USD], ['USDC', '250000000', 250], ['MEME', (1000n * E18).toString(), undefined],
  ])
  const ps: any = await req(SITE, 'sotto_perpsState')
  assert.equal(ps.accountValue, 1000)
  assert.equal(ps.withdrawable, 900)
  assert.deepEqual(ps.positions, [{ coin: 'ETH' }])

  // revoked from the Sites tab
  await c.setBalancesShared(SITE, false)
  assert.equal(await code(req(SITE, 'sotto_getBalances')), ERR.unauthorized)
  assert.deepEqual(await req(SITE, 'sotto_getState'), { locked: false, connected: true, balancesShared: false, session: null, version: '1', capabilities: ['swap', 'tickets', 'perps', 'perpsFunding', 'hlSpot'] })
})

test('connect: rejection is 4001 and stores nothing; locked wallet: unlock first; 4900 for calls while locked', async () => {
  b.answer = () => rejected()
  assert.equal(await code(req(SITE, 'sotto_connect', {})), ERR.userRejected)
  assert.deepEqual(b.data, {})
  assert.equal(await code(req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: '1' })), ERR.unauthorized, 'not connected')

  b.locked = true
  assert.deepEqual(await req(SITE, 'sotto_getState'), { locked: true, connected: false, balancesShared: false, session: null })
  assert.equal(await code(req(SITE, 'sotto_getBalances')), ERR.disconnected)
  assert.equal(await code(req(SITE, 'sotto_startSession', { maxSpendUsd: 1, ttlSec: 60, kinds: ['swap'] })), ERR.disconnected)
  b.answer = () => ({ balancesShared: true })
  await req(SITE, 'sotto_connect', { wantBalances: true })
  assert.deepEqual(b.approvals.slice(-2).map((x) => x.kind), ['unlock', 'sottoConnect'])

  // disconnect from the site: grant + eth_accounts gone, session ended
  await session()
  assert.equal(await req(SITE, 'sotto_disconnect'), true)
  assert.deepEqual(b.data, {})
  assert.equal(b.granted[SITE], undefined)
  assert.deepEqual(b.events.at(-1), { origin: SITE, event: 'sotto_sessionChanged', data: null })
})

test('connect: wantBalances must be boolean (-32602)', async () => {
  assert.equal(await code(req(SITE, 'sotto_connect', { wantBalances: 'yes' })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_connect', [{}, {}])), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_connect', 'x')), ERR.invalidParams)
})

// ------------------------------------------------------------------ sessions

test('sessions: validated, approved in a window, max 8 h, one per origin, visible in getState', async () => {
  await connected()
  for (const bad of [
    { ttlSec: 28_801 }, { ttlSec: 30 }, { ttlSec: 1.5 }, { maxSpendUsd: 0 }, { maxSpendUsd: -5 }, { maxSpendUsd: 'lots' }, { maxSpendUsd: 1e9 },
    { kinds: [] }, { kinds: ['ticket', 'withdraw'] }, { kinds: 'ticket' },
  ]) assert.equal(await code(session(bad)), ERR.invalidParams, JSON.stringify(bad))
  assert.equal(b.approvals.length, 0)

  b.answer = () => rejected()
  assert.equal(await code(session()), ERR.userRejected)
  assert.equal((await req(SITE, 'sotto_getState') as any).session, null)

  b.answer = () => true
  const s: any = await session({ kinds: ['perps', 'ticket', 'ticket'], maxSpendUsd: '250.5', ttlSec: 28_800 })
  assert.deepEqual(b.approvals.at(-1)!.payload, { chainId: 31337, network: 'Local', kinds: ['ticket', 'perps'], maxSpendUsd: 250.5, ttlSec: 28_800 })
  assert.deepEqual({ ...s, id: 'x' }, { id: 'x', origin: SITE, kinds: ['ticket', 'perps'], maxSpendUsd: 250.5, spentUsd: 0, expiresAt: b.t + 28_800_000 })
  assert.deepEqual((await req(SITE, 'sotto_getState') as any).session, s)
  assert.deepEqual(b.events.at(-1), { origin: SITE, event: 'sotto_sessionChanged', data: s })
  assert.equal(await req(SITE, 'sotto_endSession'), true)
  assert.equal((await req(SITE, 'sotto_getState') as any).session, null)
})

test('tickets: session only, kind enforced, USD cap at quote time, no window per click', async () => {
  await connected()
  const buy = (amountIn: string) => req(SITE, 'sotto_ticket', { side: 'buy', token: MEME, amountIn })
  assert.equal(await code(buy(String(E18 / 10n))), ERR.unauthorized, 'no session')
  assert.equal(await code(req(SITE, 'sotto_prepareTickets', { token: MEME, sizes: [TICKET_SIZES[0]] })), ERR.unauthorized)
  await session({ kinds: ['swap'] })
  assert.equal(await code(buy(String(E18 / 10n))), ERR.limitExceeded, 'kind not allowed')
  b.approvals.length = 0

  await session({ kinds: ['ticket'], maxSpendUsd: 30 }) // HYPE at $40: 0.5 WHYPE = $20
  b.approvals.length = 0
  const r: any = await buy(String(E18 / 2n))
  assert.equal(r.hash, '0xbuy')
  assert.equal(r.status, 'included')
  assert.equal(r.viaTicket, true)
  assert.equal(typeof r.ms, 'number')
  assert.equal(b.approvals.length, 0, 'no window inside the session')
  assert.equal((await req(SITE, 'sotto_getState') as any).session.spentUsd, 20)
  // $20 more would exceed $30: refused before the wallet is called
  const before = b.calls.filter((x) => x.startsWith('buy')).length
  assert.equal(await code(buy(String(E18 / 2n))), ERR.limitExceeded)
  assert.equal(b.calls.filter((x) => x.startsWith('buy')).length, before)
  // a failed trade gives its reservation back
  b.failNext = new Error('relayer 400: simulation reverted')
  assert.notEqual(await code(buy(String(E18 / 10n))), 'resolved')
  assert.equal((await req(SITE, 'sotto_getState') as any).session.spentUsd, 20)
  await buy(String(E18 / 10n)) // $4
  assert.equal((await req(SITE, 'sotto_getState') as any).session.spentUsd, 24)
  // sells do not spend
  const s1: any = await req(SITE, 'sotto_ticket', { side: 'sell', token: MEME, sellAll: true })
  assert.equal(s1.hash, '0xsell')
  await req(SITE, 'sotto_ticket', { side: 'sell', token: MEME, fractionBps: 5_000 })
  await req(SITE, 'sotto_ticket', { side: 'sell', token: MEME, amountIn: String(250n * E18) })
  assert.deepEqual(b.calls.filter((x) => x.startsWith('sell')), ['sell 10000', 'sell 5000', 'sell 2500'])
  assert.equal((await req(SITE, 'sotto_getState') as any).session.spentUsd, 24)
  // spend changes are announced
  assert.ok(b.events.some((e) => e.event === 'sotto_sessionChanged' && e.data?.spentUsd === 24))
  assert.ok(b.events.some((e) => e.event === 'sotto_balancesChanged' && e.origin === SITE))

  // params
  for (const bad of [
    { side: 'hold', token: MEME, amountIn: '1' }, { side: 'buy', token: 'meme', amountIn: '1' }, { side: 'buy', token: MEME, amountIn: '0.1' },
    { side: 'buy', token: MEME, amountIn: '-1' }, { side: 'buy', token: MEME, amountIn: 100 }, { side: 'buy', token: WHYPE, amountIn: '1' },
    { side: 'buy', token: MEME, sellAll: true }, { side: 'sell', token: MEME, sellAll: true, amountIn: '1' }, { side: 'sell', token: MEME, fractionBps: 0 },
    { side: 'sell', token: MEME, fractionBps: 10_001 }, { side: 'sell', token: MEME, amountIn: String(2000n * E18) },
  ]) assert.equal(await code(req(SITE, 'sotto_ticket', bad)), ERR.invalidParams, JSON.stringify(bad))
})

test('sessions end at expiry, on lock, on idle, from the Sites tab, and are per origin', async () => {
  await connected()
  await connected(DEV)
  await session()
  await session({}, DEV)
  const buy = (o = SITE) => req(o, 'sotto_ticket', { side: 'buy', token: MEME, amountIn: String(E18 / 10n) })
  await buy()
  // ending one origin's session leaves the other one alone
  c.sessions.end(DEV)
  assert.equal(await code(buy(DEV)), ERR.unauthorized)
  await buy()
  // expiry
  b.t += 3600_000
  assert.equal(await code(buy()), ERR.unauthorized)
  assert.equal((await req(SITE, 'sotto_getState') as any).session, null)
  // lock
  await session()
  c.onLock([SITE, EVIL])
  assert.equal(c.sessions.get(SITE), null)
  assert.ok(b.events.some((e) => e.origin === SITE && e.event === 'sotto_locked'))
  assert.ok(!b.events.some((e) => e.origin === EVIL), 'other sites hear nothing')
  // idle
  await session()
  c.onIdle()
  assert.equal(c.sessions.get(SITE), null)
  // revoke from the extension
  await session()
  await c.revoke(SITE)
  assert.equal(c.sessions.get(SITE), null)
  assert.equal(await code(req(SITE, 'sotto_getBalances')), ERR.unauthorized)
})

test('prepareTickets: standard sizes only, counts usable tickets, asks the background prover, warms the click path', async () => {
  await connected()
  await session({ kinds: ['ticket'] })
  for (const bad of [{ token: MEME, sizes: ['123'] }, { token: MEME, sizes: [] }, { token: MEME, sizes: '1' }, { token: 'x', sizes: [TICKET_SIZES[0]] }]) {
    assert.equal(await code(req(SITE, 'sotto_prepareTickets', bad)), ERR.invalidParams, JSON.stringify(bad))
  }
  const r: any = await req(SITE, 'sotto_prepareTickets', { token: MEME, sizes: [TICKET_SIZES[0], TICKET_SIZES[1]] })
  assert.deepEqual(r, { ready: 2, available: true }, 'stale tickets are not counted')
  assert.equal(b.provisioned, 0, 'every requested size has a usable ticket: no proof competes with the click')
  const r2: any = await req(SITE, 'sotto_prepareTickets', { token: MEME, sizes: [TICKET_SIZES[0], TICKET_SIZES[2]] })
  assert.equal(r2.ready, 1)
  assert.equal(b.provisioned, 1, 'the 1 WHYPE size is missing: the background prover is asked')
  assert.ok(b.calls.includes('warm'))
})

// ------------------------------------------------------------------ swaps

test('swap: quote -> approval window with the re-quoted numbers; single use; expiry and price moves are 5002', async () => {
  await connected()
  const q: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18), slippageBps: 100 })
  assert.equal(q.amountOut, String(997n * E18))
  assert.equal(q.minOut, String((997n * E18 * 9900n) / 10000n))
  assert.equal(q.feeAmount, String((E18 * 30n) / 10000n))
  assert.equal(q.gasFee, String(10n ** 15n))
  assert.equal(q.usd, 40)
  assert.equal(q.expiresAt, b.t + QUOTE_TTL_MS)
  const r: any = await req(SITE, 'sotto_swap', { quoteId: q.quoteId })
  assert.equal(r.hash, '0xswap')
  assert.equal(b.approvals.length, 1)
  assert.equal(b.approvals[0].kind, 'sottoAction')
  assert.equal(b.approvals[0].payload.action, 'swap')
  assert.deepEqual(b.approvals[0].payload.rows[0], ['You pay', '1 WHYPE'])
  assert.ok(b.calls.includes(`swap ${E18} slip 100`), 'slippage passed to the wallet')
  assert.equal(await code(req(SITE, 'sotto_swap', { quoteId: q.quoteId })), ERR.quoteExpired, 'single use')

  const q2: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18) })
  b.t += QUOTE_TTL_MS + 1
  assert.equal(await code(req(SITE, 'sotto_swap', { quoteId: q2.quoteId })), ERR.quoteExpired)

  const q3: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18), slippageBps: 50 })
  b.rate = 990n // price moved 1 % against the user, slippage 0.5 %
  assert.equal(await code(req(SITE, 'sotto_swap', { quoteId: q3.quoteId })), ERR.quoteExpired)
  b.rate = 1000n

  // the price moves while the window is open (15 s or longer): the "at least" shown must still hold after approval.
  // (A quicker confirm is not re-quoted: the on-chain minimum and the relayer's simulation hold the line.)
  const q5: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18), slippageBps: 50 })
  const swaps = b.calls.filter((x) => x.startsWith('swap')).length
  b.answer = () => { b.rate = 990n; b.t += 15_000; return true }
  assert.equal(await code(req(SITE, 'sotto_swap', { quoteId: q5.quoteId })), ERR.quoteExpired)
  assert.equal(b.calls.filter((x) => x.startsWith('swap')).length, swaps)
  b.rate = 1000n
  b.answer = () => true

  // a quick confirm (< 15 s) is not re-quoted after the click: no extra quote on the click path (the router order's
  // on-chain minimum still holds; a price past it fails at the relayer's simulation, before anything is sent)
  const q6: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18), slippageBps: 50 })
  const quotes = b.calls.filter((x) => x.startsWith('quote')).length
  b.answer = () => { b.t += 2_000; return true }
  await req(SITE, 'sotto_swap', { quoteId: q6.quoteId })
  // one quote for the window's rows, none after the confirm
  assert.equal(b.calls.filter((x) => x.startsWith('quote')).length, quotes + 1)
  b.answer = () => true

  // another origin cannot use this site's quote
  await connected(DEV)
  const q4: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18) })
  assert.equal(await code(req(DEV, 'sotto_swap', { quoteId: q4.quoteId })), ERR.quoteExpired)

  // rejected window: nothing traded
  const n = b.calls.filter((x) => x.startsWith('swap')).length
  b.answer = () => rejected()
  assert.equal(await code(req(SITE, 'sotto_swap', { quoteId: q4.quoteId })), ERR.userRejected)
  assert.equal(b.calls.filter((x) => x.startsWith('swap')).length, n)
})

test('swap: inside a session with "swap" no window, USD cap applies; params validated', async () => {
  await connected()
  await session({ kinds: ['swap'], maxSpendUsd: 50 })
  b.approvals.length = 0
  await req(SITE, 'sotto_swap', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18), slippageBps: 300 }) // $40
  assert.equal(b.approvals.length, 0)
  assert.equal(await code(req(SITE, 'sotto_swap', { tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18) })), ERR.limitExceeded)
  for (const bad of [
    { tokenIn: WHYPE, tokenOut: WHYPE, amountIn: '1' }, { tokenIn: WHYPE, tokenOut: MEME, amountIn: '1e18' }, { tokenIn: WHYPE, tokenOut: MEME, amountIn: '0' },
    { tokenIn: WHYPE, tokenOut: MEME, amountIn: '1', slippageBps: 5000 }, { tokenIn: WHYPE, tokenOut: MEME, amountIn: '1', slippageBps: 0 },
    { tokenIn: '0x12', tokenOut: MEME, amountIn: '1' }, { quoteId: 5 },
  ]) assert.equal(await code(req(SITE, 'sotto_swap', bad)), ERR.invalidParams, JSON.stringify(bad))
  // no route: 5003
  assert.equal(await code(req(SITE, 'sotto_quote', { tokenIn: USDC, tokenOut: MEME, amountIn: '1000' })), ERR.serviceUnavailable)
})

// ------------------------------------------------------------------ perps

test('perps: window without a session; session(perps) caps margin; $5k cap is 5001; withdraw always asks', async () => {
  await connected()
  const order = { coin: 'ETH', isBuy: true, sizeUsd: 100, leverage: 5, marginMode: 'cross', type: 'market' }
  const r: any = await req(SITE, 'sotto_perpsOrder', order)
  assert.deepEqual(r, { status: 'filled', oid: 7, filled: '0.05', avgPx: '2000' })
  assert.equal(b.approvals.at(-1)!.payload.action, 'perpsOrder')
  assert.ok(b.calls.includes('order ETH buy 100 usd lev 5 cross'))

  await session({ kinds: ['perps'], maxSpendUsd: 50 })
  b.approvals.length = 0
  await req(SITE, 'sotto_perpsOrder', order) // $20 margin
  await req(SITE, 'sotto_perpsOrder', { ...order, isBuy: false, reduceOnly: true, sizeUsd: 10_000 / 4 }) // reduce-only: no margin
  assert.equal((await req(SITE, 'sotto_getState') as any).session.spentUsd, 20)
  assert.equal(await code(req(SITE, 'sotto_perpsOrder', { ...order, sizeUsd: 200 })), ERR.limitExceeded, '$40 margin > $30 left')
  assert.equal(await code(req(SITE, 'sotto_perpsOrder', { ...order, sizeUsd: 6000, leverage: 100 })), ERR.limitExceeded, 'the $5k notional cap')
  assert.equal((await req(SITE, 'sotto_getState') as any).session.spentUsd, 20, 'refused order released its margin')
  assert.equal(await req(SITE, 'sotto_perpsCancel', { coin: 'ETH', oid: 7 }), true)
  // a cancel Hyperliquid refused (per-order error status) is an error, not `true`
  await assert.rejects(req(SITE, 'sotto_perpsCancel', { coin: 'ETH', oid: 99 }), (e: any) => e.code === ERR.internal && /refused the cancel/.test(e.message))
  assert.deepEqual(await req(SITE, 'sotto_perpsClose', { coin: 'ETH', sizeUsd: 100 }), { status: 'filled', avgPx: '2001' })
  assert.ok(b.calls.includes('close ETH 0.05'))
  assert.equal(b.approvals.length, 0)

  // funding: standard amounts, valued at what leaves the vault
  assert.equal(await code(req(SITE, 'sotto_perpsFund', { amountUsd: 150 })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_perpsFund', { amountUsd: 100 })), ERR.limitExceeded, '$100.25 > $30 left')
  await c.sessions.end(SITE)
  assert.deepEqual(await req(SITE, 'sotto_perpsFund', { amountUsd: '100' }), { jobId: 'job1', status: 'vault-sent' })
  assert.equal(b.approvals.at(-1)!.payload.action, 'perpsFund')

  // withdraw: a window even inside a session
  await session({ kinds: ['perps'] })
  b.approvals.length = 0
  assert.deepEqual(await req(SITE, 'sotto_perpsWithdraw', { amountUsd: 25.5 }), { jobId: 'job2', status: 'scheduled' })
  assert.deepEqual(await req(SITE, 'sotto_perpsWithdraw', { all: true, timing: 'now' }), { jobId: 'job3', status: 'scheduled' })
  assert.deepEqual(b.approvals.map((x) => x.payload.action), ['perpsWithdraw', 'perpsWithdraw'])
  assert.deepEqual(b.calls.slice(-2), ['return 25.5 private', 'end now'])
  for (const bad of [{}, { all: true, amountUsd: 5 }, { amountUsd: 5, timing: 'later' }]) {
    assert.equal(await code(req(SITE, 'sotto_perpsWithdraw', bad)), ERR.invalidParams, JSON.stringify(bad))
  }
})

test('spot orders (Swap -> Hyperliquid spot): a spot window naming the pair, buys spend from a session, sells spend nothing', async () => {
  await connected()
  const buy = { coin: '@107', isBuy: true, sizeUsd: 40, leverage: 1, marginMode: 'cross', type: 'market' }
  assert.deepEqual(await req(SITE, 'sotto_perpsOrder', buy), { status: 'filled', oid: 9, filled: '2', avgPx: '45' })
  const w = b.approvals.at(-1)!.payload
  assert.equal(w.action, 'perpsOrder')
  assert.equal(w.title, 'Hyperliquid spot order')
  assert.deepEqual(w.rows, [['Market', 'HYPE/USDC (@107)'], ['Side', 'Buy'], ['Type', 'Market (at most 5% from the mid)'], ['Size', '$40.00']])
  assert.ok(!w.rows.some(([k]: [string]) => k === 'Leverage'), 'no perps terms in a spot window')
  assert.ok(b.calls.includes('spot @107 buy 40 usd lev undefined undefined'), 'through spotOrder, without leverage / margin mode')
  assert.ok(!b.calls.some((x) => x.startsWith('order ')), 'not the perps order path')

  // a sell sized in tokens: the window shows tokens and their value
  await req(SITE, 'sotto_perpsOrder', { ...buy, isBuy: false, sizeUsd: 90, sizeCoin: '2', type: 'limit', limitPx: '46' })
  assert.deepEqual(b.approvals.at(-1)!.payload.rows, [['Market', 'HYPE/USDC (@107)'], ['Side', 'Sell'], ['Type', 'Limit at 46'], ['Size', '2 HYPE (≈ $90.00)']])
  assert.ok(b.calls.includes('spot @107 sell 2 coin lev undefined undefined'))

  // inside a perps session: a buy spends its USD, a sell nothing
  await session({ kinds: ['perps'], maxSpendUsd: 50 })
  b.approvals.length = 0
  await req(SITE, 'sotto_perpsOrder', buy)
  await req(SITE, 'sotto_perpsOrder', { ...buy, isBuy: false, sizeUsd: 500, sizeCoin: '11' })
  assert.equal((await req(SITE, 'sotto_getState') as any).session.spentUsd, 40)
  assert.equal(await code(req(SITE, 'sotto_perpsOrder', { ...buy, sizeUsd: 20 })), ERR.limitExceeded, '$20 > $10 left')
  assert.equal(b.approvals.length, 0)

  // cancel names the pair too; perps terms on a spot coin are refused before any window
  await c.sessions.end(SITE)
  await req(SITE, 'sotto_perpsCancel', { coin: '@107', oid: 9 })
  assert.equal(b.approvals.at(-1)!.payload.title, 'Cancel spot order')
  assert.deepEqual(b.approvals.at(-1)!.payload.rows[0], ['Market', 'HYPE/USDC'])
  const n = b.approvals.length
  for (const bad of [{ leverage: 3 }, { reduceOnly: true }, { tp: '60' }, { sizeCoin: '0' }]) {
    assert.equal(await code(req(SITE, 'sotto_perpsOrder', { ...buy, ...bad })), ERR.invalidParams, JSON.stringify(bad))
  }
  assert.equal(await code(req(SITE, 'sotto_perpsOrder', { coin: 'ETH', isBuy: true, sizeUsd: 100, leverage: 5, marginMode: 'cross', type: 'market', sizeCoin: '1' })), ERR.invalidParams)
  assert.equal(b.approvals.length, n)
})

test("perps state carries the account's spot balances (USDC included) for the spot panel", async () => {
  await connected()
  const st0: any = await req(SITE, 'sotto_perpsState')
  assert.deepEqual(st0.spot, [])
  b.perps = () => {
    const p = fakePerps(b)
    const status = p.status.bind(p)
    p.status = async (o) => {
      const s = await status(o)
      return { ...s, summary: { ...s.summary, spot: [{ coin: 'USDC', total: 12.5, hold: 2, usdValue: 12.5, tokenIndex: 0 }, { coin: 'HYPE', total: 2, hold: 0, usdValue: 90, tokenIndex: 150 }] } }
    }
    return p
  }
  const st: any = await req(SITE, 'sotto_perpsState')
  assert.deepEqual(st.spot, [{ coin: 'USDC', total: 12.5, hold: 2, usdValue: 12.5 }, { coin: 'HYPE', total: 2, hold: 0, usdValue: 90 }])
})

test('perps order params are validated before any window', async () => {
  await connected()
  const ok = { coin: 'BTC', isBuy: true, sizeUsd: 100, leverage: 3, marginMode: 'isolated', type: 'limit', limitPx: '50000', tp: 60000, sl: '45000' }
  const { req: r } = parsePerpsOrder(ok)
  assert.deepEqual(r, { coin: 'BTC', side: 'buy', type: 'limit', size: '100', sizeIn: 'usd', reduceOnly: false, price: '50000', leverage: 3, marginMode: 'isolated', tp: '60000', sl: '45000' })
  for (const bad of [
    { coin: 'BTC<script>' }, { isBuy: 'yes' }, { sizeUsd: 0 }, { sizeUsd: 'x' }, { leverage: 0 }, { leverage: 2.5 }, { leverage: 101 },
    { marginMode: 'portfolio' }, { type: 'stop' }, { limitPx: undefined }, { limitPx: '-1' }, { tp: 'moon' }, { reduceOnly: 'no' },
  ]) {
    assert.equal(await code(req(SITE, 'sotto_perpsOrder', { ...ok, ...bad })), ERR.invalidParams, JSON.stringify(bad))
  }
  assert.equal(b.approvals.length, 0)
  assert.equal(await code(req(SITE, 'sotto_perpsCancel', { coin: 'ETH', oid: '7' })), ERR.invalidParams)
})

// ------------------------------------------------------------------ errors

test('error codes: relayer / network trouble is 5003, the perps cap 5001, user rejection 4001', () => {
  const guard = Object.assign(new Error('the relayer asks 5 (swap) in WHYPE, the wallet\'s cap is 1'), { name: 'RelayGuardError' })
  assert.equal(connectError(guard).code, ERR.serviceUnavailable)
  assert.equal(connectError(new TypeError('Failed to fetch')).code, ERR.serviceUnavailable)
  assert.equal(connectError(Object.assign(new Error('HTTP request failed.\n\nURL: http://127.0.0.1:8545'), { name: 'HttpRequestError', shortMessage: 'HTTP request failed.' })).code, ERR.serviceUnavailable, 'RPC down')
  assert.equal(connectError(new Error('indexer 502: bad gateway')).code, ERR.serviceUnavailable)
  assert.equal(connectError(new Error('relayer 503: busy')).code, ERR.serviceUnavailable)
  assert.equal(connectError(new Error('Set the Hyperliquid proxy URL for Local in Settings')).code, ERR.serviceUnavailable)
  assert.equal(connectError(new Error('Notional cap: this order would take the account to $6000.00')).code, ERR.limitExceeded)
  assert.equal(connectError(new Error('This quote expired. Get a new quote.')).code, ERR.quoteExpired)
  assert.equal(connectError(rejected()).code, ERR.userRejected)
  const other = connectError(new Error('something odd\n    at stack line'))
  assert.equal(other.code, ERR.internal)
  assert.equal(other.message, 'something odd', 'first line only')
})

test('a relayer cooldown (NOTES_COOLDOWN) is 5003 with the time to retry, so the site can say when', () => {
  const retryAfter = 1_900_000_000
  const cool = Object.assign(new Error('temporarily refused after a failed attempt; retry after 10:00:00'), { code: 'NOTES_COOLDOWN', retryAfter })
  const e = connectError(cool)
  assert.equal(e.code, ERR.serviceUnavailable)
  assert.deepEqual((e as any).data, { reason: 'NOTES_COOLDOWN', retryAfter })
})

test('the site client in the client library matches the extension (rdns, ticket sizes)', async () => {
  const sdk = await import('@sotto/client')
  const { BRAND } = await import('../src/brand')
  assert.equal(sdk.SOTTO_RDNS, BRAND.rdns)
  assert.deepEqual([...sdk.SOTTO_TICKET_SIZES], [...TICKET_SIZES])
  assert.deepEqual(sdk.TICKET_SIZES.map(String), [...TICKET_SIZES])
  assert.equal(sdk.SOTTO_ERRORS.limitExceeded, ERR.limitExceeded)
  assert.equal(sdk.SOTTO_ERRORS.quoteExpired, ERR.quoteExpired)
  assert.equal(sdk.SOTTO_ERRORS.serviceUnavailable, ERR.serviceUnavailable)
})

test('sotto_exitPreview: the rounded public amount and warnings, balances shared only; quotes carry what is really spent', async () => {
  await connected(SITE, false)
  assert.equal(await code(req(SITE, 'sotto_exitPreview', { token: WHYPE, amount: '1234567890123456789' })), ERR.unauthorized, 'needs balances shared')
  await connected(SITE, true)
  const r: any = await req(SITE, 'sotto_exitPreview', { token: WHYPE, amount: '1234567890123456789', kind: 'swap' })
  assert.equal(r.amount, '1230000000000000000')
  assert.equal(r.rounded, true)
  assert.equal(r.warnings[0].code, 'ROUNDED_EXIT')
  assert.ok(b.calls.includes('exitPreview swap'))
  assert.equal(await code(req(SITE, 'sotto_exitPreview', { token: 'nope', amount: '1' })), ERR.invalidParams)
  const q: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: '100000000000000000' })
  assert.equal(q.amountIn, '100000000000000000', 'the fake wallet spends exactly what was asked')
})

test('sotto_prepareDeposit: the vault call for a deposit paid by another wallet; connected only, no window, nothing spent', async () => {
  assert.equal(await code(req(SITE, 'sotto_prepareDeposit', { token: USDC, amount: '5000000' })), ERR.unauthorized, 'not connected')
  await connected(SITE, false)
  const r: any = await req(SITE, 'sotto_prepareDeposit', { token: USDC, amount: '5000000', from: '0x2222222222222222222222222222222222222222' })
  assert.deepEqual([r.method, r.vault, r.amount, r.notes[0].notePubkey, r.notes[0].encryptedOutput], ['shield', '0x1529da6884eF79aA8C585D91170c289931371aFc', '5000000', '7', '0xabcd'])
  assert.ok(b.calls.includes('prepareDeposit 5000000 from 0x2222222222222222222222222222222222222222'))
  assert.equal(b.approvals.length, 0, 'no window: this wallet spends nothing')
  assert.equal(await code(req(SITE, 'sotto_prepareDeposit', { token: USDC, amount: '1', from: 'x' })), ERR.invalidParams)
})

test('speed methods with a wallet that has no speed support: warm falls back to ticket warm-up, watch is a no-op, prepare is 4200; quick trades still never open a window', async () => {
  await connected()
  assert.deepEqual(await req(SITE, 'sotto_warm'), { warm: true, watching: 0 })
  assert.ok(b.calls.includes('warm'), 'warmTickets ran')
  assert.deepEqual(await req(SITE, 'sotto_watchQuotes', { tokens: [MEME] }), { watching: [], ttlMs: 15_000, available: false })
  assert.equal(await code(req(SITE, 'sotto_prepare', { kind: 'swap', tokenIn: WHYPE, tokenOut: MEME, amountIn: String(E18) })), ERR.unsupportedMethod)
  assert.equal(await code(req(SITE, 'sotto_submitPrepared', { id: 'prepared-swap-x' })), ERR.quoteExpired)
  assert.equal(await req(SITE, 'sotto_cancelPrepared', { id: 'prepared-swap-x' }), false)
  await session({ kinds: ['ticket'], maxSpendUsd: 50 })
  b.approvals.length = 0
  await req(SITE, 'sotto_ticket', { side: 'buy', token: MEME, amountIn: String(E18 / 10n), tag: 'qb-1' })
  await req(SITE, 'sotto_ticket', { side: 'sell', token: MEME, sellAll: true, tag: 'qs-1' })
  assert.equal(b.approvals.length, 0, 'ticket buy and sell inside the session: no window')
  assert.equal(b.events.filter((e) => e.event === 'sotto_progress').length, 0, 'a wallet without marks sends no progress')
})

test('quick trades (sotto_quickPrepare / sotto_quickStop): official connected sites only, background methods, never a window; a wallet without them says available: false', async () => {
  assert.equal(await code(req('https://evil.example', 'sotto_quickPrepare', { token: MEME, buyAmount: String(E18 / 10n) })), ERR.unauthorized)
  assert.equal(await code(req(SITE, 'sotto_quickPrepare', { token: MEME, buyAmount: String(E18 / 10n) })), ERR.unauthorized, 'not connected')
  await connected()
  b.approvals.length = 0
  assert.deepEqual(await req(SITE, 'sotto_quickPrepare', { token: MEME, buyAmount: String(E18 / 10n), sellBps: 10_000 }), { available: false })
  assert.equal(await req(SITE, 'sotto_quickStop', {}), true)
  assert.equal(await code(req(SITE, 'sotto_quickPrepare', { token: WHYPE, buyAmount: '1' })), ERR.invalidParams)
  assert.equal(b.approvals.length, 0, 'nothing is spent: no window')
  assert.ok(SOTTO_BACKGROUND_METHODS.has('sotto_quickPrepare') && SOTTO_BACKGROUND_METHODS.has('sotto_quickStop'), 'they do not extend the auto-lock')
})

// ------------------------------------------------------------------ HyperEVM (extension 1.0.10)

/** the popup's bridge as Connect sees it: records what ran; `visible` = no private HYPE for the relayer fee */
function withHyperEvm(f: Fake, o: { visible?: boolean } = {}) {
  let n = 0
  // USDC amounts are not rounded here (the fake wallet's rounding is for 18-decimal tokens)
  const w0 = f.wallet
  f.wallet = (c) => ({ ...w0(c), exitPreview: async (_t: Address, a: bigint) => ({ amount: a, requested: a, rounded: false, leftover: 0n, warnings: [] }) })
  f.hyperEvm = () => ({
    availability: () => ({ ok: true }),
    async quote(amount, recipient) {
      f.calls.push(`hq ${amount} ${recipient}`)
      return {
        id: `hq${++n}`, recipient, expiresAt: f.t + 60_000, feeVisible: !!o.visible,
        costs: { amount, vaultOutflow: (Number(amount) + 0.2025).toFixed(4), bridgeFee: '0.0025', keeperFee: '0.2', relayFee: '0.03', expectedArrival: (Number(amount) - 0.03).toFixed(2), minArrival: (Number(amount) * 0.98 - 0.1).toFixed(2),
          total: (Number(amount) + 0.2025 + (o.visible ? 0.5 : 0)).toFixed(4), relayerFee: o.visible ? '0.5' : '0.002', relayerFeeToken: o.visible ? 'USDC' : 'HYPE' },
      }
    },
    async send(id, x) {
      f.calls.push(`hsend ${id} visible=${!!x.allowVisibleFee}`)
      return { id: 'job-h', recipient: '0x3333333333333333333333333333333333333333', amount: '5000000', stage: 'sent', vaultTx: '0xv' }
    },
  })
}
const HTO = '0x3333333333333333333333333333333333333333'

test('HyperEVM: quote then send; the send ALWAYS opens a window (a session does not cover it); 5 USDC minimum', async () => {
  withHyperEvm(b)
  await connected()
  await session({ kinds: ['swap', 'ticket', 'perps'], maxSpendUsd: 10_000 })
  b.approvals.length = 0
  assert.equal(await code(req(SITE, 'sotto_hyperEvmQuote', { amount: '4990000', to: HTO })), ERR.invalidParams)
  const q = (await req(SITE, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO })) as any
  assert.equal(q.amount, '5000000')
  assert.equal(q.feeVisible, false)
  assert.equal(b.approvals.length, 0, 'a quote opens nothing')
  const r = (await req(SITE, 'sotto_hyperEvmSend', { quoteId: q.quoteId })) as any
  assert.equal(r.stage, 'sent')
  assert.equal(b.approvals.length, 1)
  assert.equal(b.approvals[0].kind, 'sottoAction')
  assert.equal(b.approvals[0].payload.action, 'hyperEvmSend')
  assert.ok(b.approvals[0].payload.rows.some(([k, v]: [string, string]) => k === 'Recipient on HyperEVM' && v === HTO))
  assert.ok(b.calls.includes('hsend hq1 visible=false'))
})

test('HyperEVM: a USDC relayer fee needs allowVisibleFee (before any window); unknown origin / not connected refused; old wallets 4200', async () => {
  withHyperEvm(b, { visible: true })
  assert.equal(await code(req(EVIL, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO })), ERR.unauthorized)
  assert.equal(await code(req(SITE, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO })), ERR.unauthorized, 'not connected')
  await connected(SITE, false)
  assert.equal(await code(req(SITE, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO })), ERR.unauthorized, 'balances not shared')
  await connected()
  const q = (await req(SITE, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO })) as any
  assert.equal(q.feeVisible, true)
  assert.equal(q.spend, '5702500')
  const e: any = await req(SITE, 'sotto_hyperEvmSend', { quoteId: q.quoteId }).catch((x) => x)
  assert.equal(e.code, ERR.invalidParams)
  assert.equal(e.data.reason, 'FEE_TOKEN_VISIBLE')
  assert.equal(b.approvals.length, 0)
  assert.ok(!b.calls.some((x) => x.startsWith('hsend')))
  await req(SITE, 'sotto_hyperEvmSend', { quoteId: q.quoteId, allowVisibleFee: true })
  assert.equal(b.approvals[0].payload.title, 'Send to HyperEVM (fee in USDC)')
  assert.ok(b.calls.includes('hsend hq1 visible=true'))
  // a wallet without the bridge (1.0.9 had no such method at all: 4200 either way)
  delete (b as any).hyperEvm
  assert.equal(await code(req(SITE, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO })), ERR.unsupportedMethod)
})

test('capabilities in sotto_getState / sotto_connect: hlSpot with perps, hyperevm with the bridge (the site tells 1.0.9 apart by their absence)', async () => {
  withHyperEvm(b)
  await connected()
  const st = (await req(SITE, 'sotto_getState')) as any
  for (const cap of ['swap', 'perps', 'hlSpot', 'hyperevm', 'balances']) assert.ok(st.capabilities.includes(cap), cap)
  const info = (await req(SITE, 'sotto_connect', { wantBalances: true })) as any
  assert.ok(info.capabilities.includes('hlSpot') && info.capabilities.includes('hyperevm'))
  assert.equal(((await req(DEV, 'sotto_getState')) as any).capabilities, undefined, 'nothing for a site that is not connected')
})

test('auto-lock: a HyperEVM send is a user action; its quote is not', async () => {
  const { extendsSession } = await import('../src/background/autolock')
  assert.equal(extendsSession({ from: 'site', method: 'sotto_hyperEvmSend' }), true)
  assert.equal(extendsSession({ from: 'site', method: 'sotto_hyperEvmQuote' }), false)
  assert.equal(extendsSession({ from: 'site', method: 'sotto_hyperEvmJobs' }), false)
})

test('HyperEVM as HYPE: the extension adapter (connectBridge.ts) offers HYPE and passes the asset to the bridge', async () => {
  const { connectBridge } = await import('../src/background/connectBridge')
  withHyperEvm(b) // the wallet fake; the bridge below replaces its hyperEvm
  const seen: unknown[] = []
  const activity: any[] = []
  const bridge = {
    availability: () => ({ ok: true as const }),
    assets: () => ['USDC', 'HYPE'],
    async quote(amount: string, recipient: string, o: { asset?: string } = {}) {
      seen.push(o.asset ?? 'USDC')
      const hype = o.asset === 'HYPE'
      return {
        id: `q${seen.length}`, recipient, expiresAt: b.t + 60_000, feeVisible: false, asset: hype ? 'HYPE' : 'USDC', assetDecimals: hype ? 18 : 6,
        costs: { amount, vaultOutflow: '5.2025', bridgeFee: '0.0025', keeperFee: '0.2', relayFee: '0.03', expectedArrival: hype ? '0.124' : '4.97', minArrival: hype ? '0.119' : '4.8', total: '5.2025', relayerFee: '0.002', relayerFeeToken: 'HYPE' },
      }
    },
    async jobs() { return [] },
    async send(id: string) { seen.push(`send ${id}`); return { id: 'job-h', recipient: HTO, amount: '5000000', asset: 'HYPE', stage: 'sent', vaultTx: '0xv' } },
  }
  b.hyperEvm = () => connectBridge(bridge as any, { keepAlive: (fn) => fn(), logActivity: async (a) => { activity.push(a) } })
  await connected()
  assert.ok(((await req(SITE, 'sotto_getState')) as any).capabilities.includes('hyperevmHype'))
  const q = (await req(SITE, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO, asset: 'HYPE' })) as any
  assert.equal(q.asset, 'HYPE')
  assert.equal(q.receive, '124000000000000000')
  b.approvals.length = 0
  await req(SITE, 'sotto_hyperEvmSend', { quoteId: q.quoteId })
  assert.equal(b.approvals[0].payload.title, 'Send to HyperEVM as HYPE')
  assert.equal(((await req(SITE, 'sotto_hyperEvmQuote', { amount: '5000000', to: HTO })) as any).asset, 'USDC', 'USDC stays the default')
  assert.deepEqual(seen, ['HYPE', 'send q1', 'USDC'])
  assert.equal(activity[0].amount, '-5 USDC')
})
