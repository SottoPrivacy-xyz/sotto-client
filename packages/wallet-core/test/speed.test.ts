/**
 * Click -> inclusion speed: the Sotto Connect methods a trade screen uses (sotto_watchQuotes / sotto_unwatchQuotes /
 * sotto_warm / sotto_prepare / sotto_submitPrepared / sotto_cancelPrepared, `sotto_progress` events) and the private
 * wallet adapter's marks, timings, prepared transactions and quote client. The wallet is a fake that records calls:
 * the point is what the router lets through and in which order (approval BEFORE any relay).
 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'

import { SottoConnect, SOTTO_BACKGROUND_METHODS, type ConnectBackend, type ConnectGrants, type ConnectWallet } from '../src/connect'
import { ERR } from '../src/errors'
import { VaultWalletAdapter, quoteRpcOf } from '../src/privateWallet'
import { QuoteWatches, WATCH_TTL_MS, parseTag, wireMark, wireTiming } from '../src/speed'
import type { NetworkConfig } from '../src/networkTypes'

const SITE = 'https://sottoprivacy.xyz'
const OTHER = 'http://localhost:3300'
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const USDC = '0xb88339CB7199b77E23DB6E890353E22632Ba630f' as Address
const MEME = '0x1111111111111111111111111111111111111111' as Address
const MEME2 = '0x2222222222222222222222222222222222222222' as Address
const E18 = 10n ** 18n

interface Fake extends ConnectBackend {
  t: number
  locked: boolean
  data: ConnectGrants
  approvals: { origin: string; kind: string; payload: any }[]
  answer: (kind: string) => any
  events: { origin: string; event: string; data: any }[]
  calls: string[]
  /** prepared ids the fake wallet holds */
  held: Map<string, { state: string; amountIn: bigint; amountOut?: bigint; minOut?: bigint; quotedAt?: number; route?: string }>
  seq: number
  /** what buyFast / sellFast report (path, retryReason) */
  fast?: Record<string, unknown>
  /** quick selections the fake wallet holds */
  quick: Map<string, { buy?: bigint | null; sellBps?: number | null; slippageBps?: number }>
}

const TIMING = { timeline: [{ mark: 'click', at: 1 }, { mark: 'included', at: 300 }], relayer: { includeMs: 120 }, blockNumber: 77 }

function fakeWallet(f: Fake): ConnectWallet {
  const mark = (o: any, op: string) => {
    o?.onMark?.({ op, mark: 'click', at: f.t })
    o?.onMark?.({ op, mark: 'relayer-sent', at: f.t + 1, hash: '0xh' })
    o?.onMark?.({ op, mark: 'included', at: f.t + 2, hash: '0xh', blockNumber: 77 })
  }
  return {
    ticketsAvailable: true,
    async balances() {
      return [{ token: MEME, symbol: 'MEME', decimals: 18, balance: 1000n * E18 }]
    },
    async quote(tin, tout, amountIn, o) {
      f.calls.push(o?.shared ? 'quote shared' : 'quote')
      return { amountOut: tin === WHYPE ? amountIn * 1000n : amountIn / 1000n, route: 'test pool', amountIn }
    },
    async fee() { return 10n ** 15n },
    async swap(_tin, _tout, amountIn, o) {
      f.calls.push(`swap ${amountIn}`)
      mark(o, 'swap-1')
      return { hash: '0xswap', viaTicket: false, op: 'swap-1', ...TIMING }
    },
    async buyFast(_t, amount, o) {
      f.calls.push(`buy ${amount}`)
      mark(o, 'buy-1')
      return { hash: '0xbuy', viaTicket: true, op: 'buy-1', ...TIMING, ...(f.fast ?? {}) }
    },
    async sellFast(_t, bps, o) {
      f.calls.push(`sell ${bps}`)
      mark(o, 'sell-1')
      return { hash: '0xsell', viaTicket: true, op: 'sell-1', ...TIMING }
    },
    async tickets() { return [] },
    async warmTickets() { f.calls.push('warmTickets') },
    async warm() { f.calls.push('warm') },
    watchToken(t) { f.calls.push(`watch ${t.slice(0, 6)}`) },
    unwatchToken(t) { f.calls.push(`unwatch ${t.slice(0, 6)}`) },
    prepareSwap(_tin, _tout, amountIn, o) {
      const id = `prepared-swap-${++f.seq}`
      f.calls.push(`prepare ${amountIn} slip ${o?.slippageBps}`)
      f.held.set(id, { state: 'preparing', amountIn })
      return { id, kind: 'swap', state: 'preparing', amountIn, expiresAt: f.t + 120_000 }
    },
    preparedInfo(id) {
      const x = f.held.get(id)
      return x && {
        id, kind: 'swap', state: x.state, amountIn: x.amountIn, ...(x.amountOut !== undefined ? { amountOut: x.amountOut } : {}),
        ...(x.minOut !== undefined ? { minOut: x.minOut, quotedAt: x.quotedAt, route: x.route } : {}), expiresAt: f.t + 120_000,
      }
    },
    quickSet(token, sel) {
      f.calls.push(`quickSet ${token.slice(0, 6)} buy ${sel.buy} sell ${sel.sellBps} slip ${sel.slippageBps}`)
      f.quick.set(token, sel)
      return { token, buy: sel.buy ? { state: 'preparing' } : null, sell: sel.sellBps ? { state: 'preparing' } : null }
    },
    quickRenew(token) {
      f.calls.push(`quickRenew ${token?.slice(0, 6)}`)
      return f.quick.size
    },
    quickStop(token) {
      f.calls.push(`quickStop ${token?.slice(0, 6)}`)
      if (token) f.quick.delete(token)
      else f.quick.clear()
    },
    quickStatus(token) {
      const sel = f.quick.get(token)
      return { token, buy: sel?.buy ? { state: 'ready', amountIn: sel.buy, amountOut: sel.buy * 1000n, minOut: sel.buy * 970n, expiresAt: f.t + 60_000 } : null, sell: sel?.sellBps ? { state: 'waiting', note: 'nothing to sell' } : null }
    },
    async preparedReady(id) {
      const x = f.held.get(id)
      if (!x) throw new Error('unknown prepared transaction')
      x.state = 'ready'
      x.amountOut = x.amountIn * 1000n
      return { id, kind: 'swap', state: 'ready', amountIn: x.amountIn, amountOut: x.amountOut, expiresAt: f.t + 120_000 }
    },
    async submitPrepared(id, o) {
      f.calls.push(`submitPrepared ${id} kinds ${o?.kinds?.join(',')}`)
      const x = f.held.get(id)
      if (!x) throw Object.assign(new Error('gone'), { code: 5002 })
      f.held.delete(id)
      mark(o, 'swap-2')
      return { hash: '0xprep', reproved: false, amountIn: x.amountIn, amountOut: x.amountOut, op: 'swap-2', ...TIMING }
    },
    cancelPrepared(id) {
      f.calls.push(`cancel ${id}`)
      return f.held.delete(id)
    },
  }
}

function fake(): Fake {
  const f: Fake = {
    t: 1_000_000, locked: false, data: {}, approvals: [], events: [], calls: [], held: new Map(), seq: 0, quick: new Map(),
    answer: (kind) => (kind === 'sottoConnect' ? { balancesShared: true } : true),
    unlocked: () => !f.locked,
    async ensureUnlocked() {},
    grants: () => (f.locked ? null : f.data),
    saveGrants: async () => {},
    async approve(origin, kind, payload) {
      f.calls.push(`approve ${kind}`)
      f.approvals.push({ origin, kind, payload })
      const r = f.answer(kind)
      if (r instanceof Error) throw r
      return r
    },
    publicAddress: () => '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    async grantAccount() {},
    async revokeAccounts() {},
    network: async () => ({ chainId: 31337, name: 'Local', whype: WHYPE, usdc: USDC }),
    wallet: () => wallet,
    perps: () => { throw new Error('no perps') },
    tokenInfo: async (_c, t) => (t === WHYPE ? { symbol: 'WHYPE', decimals: 18 } : t === USDC ? { symbol: 'USDC', decimals: 6 } : { symbol: 'MEME', decimals: 18 }),
    provisionTickets: () => {},
    run: (fn) => fn(),
    emit: (origin, event, data) => { f.events.push({ origin, event, data }) },
    now: () => f.t,
  }
  const wallet = fakeWallet(f)
  return f
}

let b: Fake
let c: SottoConnect
beforeEach(() => {
  b = fake()
  c = new SottoConnect(b, { officialDomains: ['sottoprivacy.xyz'], dev: true })
  // the WHYPE price for the session cap: cached (as the perps mid would give it), $40
  ;(c.pricer as any).cache.set(`31337:${WHYPE.toLowerCase()}`, { ppu: 40 / 1e18, at: b.t })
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
const connected = async (origin = SITE) => {
  await req(origin, 'sotto_connect', { wantBalances: true })
  b.approvals.length = 0
  b.calls.length = 0
}
const session = (kinds: string[], maxSpendUsd = 100, origin = SITE) => req(origin, 'sotto_startSession', { maxSpendUsd, ttlSec: 3600, kinds })

// ------------------------------------------------------------------ permissions

test('watch / warm / prepare / cancel need only a connected site (no window, no session); others get 4100', async () => {
  for (const m of ['sotto_watchQuotes', 'sotto_warm', 'sotto_prepare', 'sotto_submitPrepared', 'sotto_cancelPrepared', 'sotto_unwatchQuotes']) {
    assert.equal(await code(req('https://evil.example', m, {})), ERR.unauthorized, `foreign origin: ${m}`)
  }
  assert.equal(await code(req(SITE, 'sotto_warm')), ERR.unauthorized, 'not connected')
  assert.equal(await code(req(SITE, 'sotto_watchQuotes', { tokens: [MEME] })), ERR.unauthorized)
  assert.equal(await code(req(SITE, 'sotto_prepare', { kind: 'swap', tokenIn: USDC, tokenOut: WHYPE, amountIn: '1000000' })), ERR.unauthorized)
  await connected()
  assert.deepEqual(await req(SITE, 'sotto_watchQuotes', { tokens: [MEME] }), { watching: [MEME], ttlMs: WATCH_TTL_MS, available: true })
  assert.deepEqual(await req(SITE, 'sotto_warm'), { warm: true, watching: 1 })
  const p: any = await req(SITE, 'sotto_prepare', { kind: 'swap', tokenIn: USDC, tokenOut: WHYPE, amountIn: '1000000' })
  assert.equal(p.state, 'preparing')
  assert.equal(await req(SITE, 'sotto_cancelPrepared', { id: p.id }), true)
  assert.deepEqual(b.approvals, [], 'nothing asked: nothing was spent')
  assert.ok(b.calls.includes('warm') && b.calls.includes(`cancel ${p.id}`))
  // locked: 4900
  b.locked = true
  assert.equal(await code(req(SITE, 'sotto_warm')), ERR.disconnected)
  // repeated background calls do not count as user activity (extension auto-lock)
  for (const m of ['sotto_warm', 'sotto_watchQuotes', 'sotto_unwatchQuotes', 'sotto_cancelPrepared']) assert.ok(SOTTO_BACKGROUND_METHODS.has(m))
  assert.ok(!SOTTO_BACKGROUND_METHODS.has('sotto_submitPrepared'))
})

test('params: tokens array, kind swap only, tag shape', async () => {
  await connected()
  for (const bad of [{}, { tokens: [] }, { tokens: 'x' }, { tokens: ['nope'] }, { tokens: Array(9).fill(MEME) }]) {
    assert.equal(await code(req(SITE, 'sotto_watchQuotes', bad)), ERR.invalidParams, JSON.stringify(bad))
  }
  assert.equal(await code(req(SITE, 'sotto_prepare', { kind: 'send', tokenIn: USDC, tokenOut: WHYPE, amountIn: '1' })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_prepare', { kind: 'withdraw', tokenIn: USDC, tokenOut: WHYPE, amountIn: '1' })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_prepare', { tokenIn: USDC, tokenOut: USDC, amountIn: '1' })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_prepare', { tokenIn: USDC, tokenOut: WHYPE, amountIn: '0' })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_prepare', { tokenIn: USDC, tokenOut: WHYPE, amountIn: '1', slippageBps: 5000 })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_submitPrepared', { id: 5 })), ERR.invalidParams)
  await session(['ticket'])
  assert.equal(await code(req(SITE, 'sotto_ticket', { side: 'buy', token: MEME, amountIn: (E18 / 10n).toString(), tag: 'bad tag!' })), ERR.invalidParams)
  assert.equal(b.calls.filter((x) => x.startsWith('buy')).length, 0)
  assert.equal(parseTag('buy-1:abc_x.y'), 'buy-1:abc_x.y')
  assert.throws(() => parseTag('x'.repeat(41)))
})

// ------------------------------------------------------------------ quote watches

test('quote watches: one wallet watch per token across sites, unwatched when the last site leaves or its watch expires', async () => {
  await connected(SITE)
  await connected(OTHER)
  await req(SITE, 'sotto_watchQuotes', { tokens: [MEME, WHYPE] })
  await req(OTHER, 'sotto_watchQuotes', { tokens: [MEME, MEME2] })
  assert.deepEqual(b.calls.filter((x) => x.startsWith('watch')), ['watch 0x1111', 'watch 0x2222'], 'WHYPE is not a meme; MEME once')
  await req(SITE, 'sotto_unwatchQuotes', { tokens: [MEME] })
  assert.deepEqual(b.calls.filter((x) => x.startsWith('unwatch')), [], 'OTHER still watches MEME')
  // OTHER stops renewing: its watches expire; SITE keeps renewing (sotto_warm)
  await req(SITE, 'sotto_watchQuotes', { tokens: [MEME2] })
  b.t += WATCH_TTL_MS - 1_000
  await req(SITE, 'sotto_warm')
  b.t += 2_000
  await req(SITE, 'sotto_warm')
  assert.deepEqual(b.calls.filter((x) => x.startsWith('unwatch')), ['unwatch 0x1111'], 'MEME expired with OTHER; MEME2 renewed by SITE')
  b.t += WATCH_TTL_MS + 1
  c.watches.sweep()
  assert.deepEqual(b.calls.filter((x) => x.startsWith('unwatch')), ['unwatch 0x1111', 'unwatch 0x2222'])
  assert.equal(c.watches.size, 0)
})

test('quote watches: at most 8 tokens per site (5001); disconnect drops them', async () => {
  await connected()
  const many = Array.from({ length: 8 }, (_, i) => `0x${String(i + 1).padStart(40, 'a')}`)
  await req(SITE, 'sotto_watchQuotes', { tokens: many })
  assert.equal(await code(req(SITE, 'sotto_watchQuotes', { tokens: [MEME] })), ERR.limitExceeded)
  await req(SITE, 'sotto_disconnect')
  assert.equal(c.watches.size, 0)
  assert.equal(b.calls.filter((x) => x.startsWith('unwatch')).length, 8)
})

// ------------------------------------------------------------------ prepared swaps

test('prepare: answers at once, then sotto_prepared (ready, amounts, minOut); wait:true answers when ready', async () => {
  await connected()
  const p: any = await req(SITE, 'sotto_prepare', { kind: 'swap', tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), slippageBps: 200 })
  assert.deepEqual(Object.keys(p).sort(), ['amountIn', 'expiresAt', 'id', 'kind', 'state'])
  await new Promise((r) => setImmediate(r))
  const ev = b.events.find((e) => e.event === 'sotto_prepared')
  assert.deepEqual(ev, {
    origin: SITE, event: 'sotto_prepared',
    data: { id: p.id, kind: 'swap', state: 'ready', amountIn: E18.toString(), expiresAt: b.t + 120_000, amountOut: (E18 * 1000n).toString(), minOut: ((E18 * 1000n * 9800n) / 10000n).toString() },
  })
  const w: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), wait: true })
  assert.equal(w.state, 'ready')
  assert.ok(b.calls.includes(`prepare ${E18} slip 300`), 'default slippage = sotto_swap default')
})

test('prepare: at most 3 per site (the oldest is cancelled); a site cannot touch another site\'s prepared swap', async () => {
  await connected(SITE)
  await connected(OTHER)
  const ids: string[] = []
  for (let i = 1; i <= 4; i++) ids.push(((await req(SITE, 'sotto_prepare', { tokenIn: USDC, tokenOut: WHYPE, amountIn: String(i * 1_000_000) })) as any).id)
  assert.ok(b.calls.includes(`cancel ${ids[0]}`))
  assert.equal(await req(OTHER, 'sotto_cancelPrepared', { id: ids[1] }), false)
  assert.equal(await code(req(OTHER, 'sotto_submitPrepared', { id: ids[1] })), ERR.quoteExpired)
  assert.ok(!b.calls.some((x) => x.startsWith('submitPrepared')))
  // and SITE's is still usable after that attempt
  await session(['swap'], 1_000)
  const r: any = await req(SITE, 'sotto_submitPrepared', { id: ids[1] })
  assert.equal(r.hash, '0xprep')
})

test('submitPrepared without a swap session: the SAME approval window as sotto_swap, before anything is relayed', async () => {
  await connected()
  await session(['ticket']) // a ticket-only session does not cover swaps
  b.approvals.length = 0
  const p: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), wait: true })
  b.calls.length = 0
  const r: any = await req(SITE, 'sotto_submitPrepared', { id: p.id, tag: 'swap-ui-1' })
  assert.deepEqual(b.calls.filter((x) => x.startsWith('approve') || x.startsWith('submitPrepared')), ['approve sottoAction', `submitPrepared ${p.id} kinds swap`])
  const a = b.approvals[0]
  assert.equal(a.payload.action, 'swap')
  assert.equal(a.payload.title, 'Private swap')
  assert.deepEqual(a.payload.rows.map((x: string[]) => x[0]), ['You pay', 'You get (expected)', 'At least', 'Route', 'Swap fee', 'Value'])
  assert.equal(r.status, 'included')
  assert.equal(r.reproved, false)
  assert.equal(r.op, 'swap-2')
  assert.deepEqual(r.timeline, TIMING.timeline)
  assert.equal(r.blockNumber, 77)
  // single use
  assert.equal(await code(req(SITE, 'sotto_submitPrepared', { id: p.id })), ERR.quoteExpired)

  // rejected in the window: 4001, nothing relayed, the prepared notes are freed
  const p2: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), wait: true })
  b.answer = () => Object.assign(new Error('User rejected the request'), { code: ERR.userRejected })
  b.calls.length = 0
  assert.equal(await code(req(SITE, 'sotto_submitPrepared', { id: p2.id })), ERR.userRejected)
  assert.deepEqual(b.calls.filter((x) => !x.startsWith('quote')), ['approve sottoAction', `cancel ${p2.id}`])
})

test('submitPrepared inside a swap session: no window, the USD cap is reserved and enforced', async () => {
  await connected()
  await session(['swap'], 50)
  b.approvals.length = 0
  const p: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), wait: true })
  b.calls.length = 0
  await req(SITE, 'sotto_submitPrepared', { id: p.id })
  assert.deepEqual(b.approvals, [])
  assert.deepEqual(b.calls, [`submitPrepared ${p.id} kinds swap`], 'no quote on the click path')
  assert.equal(c.sessions.get(SITE)!.spentUsd, 40)
  // the next one would exceed $50
  const p2: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), wait: true })
  b.calls.length = 0
  assert.equal(await code(req(SITE, 'sotto_submitPrepared', { id: p2.id })), ERR.limitExceeded)
  assert.deepEqual(b.calls, [`cancel ${p2.id}`])
})

// ------------------------------------------------------------------ tickets (quick buy / sell) + progress events

test('quick buy AND sell inside the ticket session: no window at all; marks arrive as sotto_progress with the tag', async () => {
  await connected()
  await session(['ticket'], 100)
  b.approvals.length = 0
  b.events.length = 0
  const buy: any = await req(SITE, 'sotto_ticket', { side: 'buy', token: MEME, amountIn: (E18 / 10n).toString(), tag: 'qb-1' })
  const sell: any = await req(SITE, 'sotto_ticket', { side: 'sell', token: MEME, sellAll: true, tag: 'qs-1' })
  const half: any = await req(SITE, 'sotto_ticket', { side: 'sell', token: MEME, fractionBps: 5_000 })
  assert.deepEqual(b.approvals, [], 'no window for ticket buys or sells within the session')
  assert.equal(buy.viaTicket, true)
  assert.equal(buy.op, 'buy-1')
  assert.deepEqual(buy.timeline, TIMING.timeline)
  assert.deepEqual(buy.relayer, { includeMs: 120 })
  assert.equal(sell.op, 'sell-1')
  assert.equal(half.hash, '0xsell')
  const prog = b.events.filter((e) => e.event === 'sotto_progress')
  assert.deepEqual(prog.filter((e) => e.data.tag === 'qb-1').map((e) => e.data.mark), ['click', 'relayer-sent', 'included'])
  assert.deepEqual(prog.find((e) => e.data.tag === 'qb-1' && e.data.mark === 'included')!.data, { tag: 'qb-1', op: 'buy-1', mark: 'included', at: b.t + 2, hash: '0xh', blockNumber: 77 })
  assert.equal(prog.filter((e) => e.data.tag === 'qs-1').length, 3)
  assert.ok(prog.every((e) => e.origin === SITE))
  // spend cap: 0.1 WHYPE = $4 counted, sells count nothing
  assert.equal(c.sessions.get(SITE)!.spentUsd, 4)
  // without a session: 4100 (the page then routes the trade through a confirmed swap)
  await req(SITE, 'sotto_endSession')
  assert.equal(await code(req(SITE, 'sotto_ticket', { side: 'sell', token: MEME, sellAll: true })), ERR.unauthorized)
})

test('sotto_swap: tag + timing in the result; lock forgets watches and prepared swaps', async () => {
  await connected()
  await session(['swap'], 1_000)
  b.events.length = 0
  const r: any = await req(SITE, 'sotto_swap', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), tag: 'sw-1' })
  assert.equal(r.op, 'swap-1')
  assert.equal(r.blockNumber, 77)
  assert.equal(b.events.filter((e) => e.event === 'sotto_progress' && e.data.tag === 'sw-1').length, 3)
  await req(SITE, 'sotto_watchQuotes', { tokens: [MEME] })
  const p: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString() })
  c.onLock([SITE])
  assert.equal(c.watches.size, 0)
  b.locked = false
  assert.equal(await code(req(SITE, 'sotto_submitPrepared', { id: p.id })), ERR.quoteExpired)
})

// ------------------------------------------------------------------ wire helpers

test('wire marks / timings: JSON-safe (no bigint), finite numbers only', () => {
  const m = wireMark({ op: 'buy-1', mark: 'included', at: 5, blockNumber: 12n, timings: { includeMs: 80, simMs: 'x', bogus: 1 } as any }, '0xabc')
  assert.deepEqual(m, { op: 'buy-1', mark: 'included', at: 5, hash: '0xabc', blockNumber: 12, timings: { includeMs: 80 } })
  assert.doesNotThrow(() => JSON.stringify(m))
  const t = wireTiming({ timeline: [{ mark: 'click', at: 1 }], relayer: { totalMs: 9 }, blockNumber: 3n }, 'sell-2')
  assert.deepEqual(t, { op: 'sell-2', timeline: [{ mark: 'click', at: 1 }], relayer: { totalMs: 9 }, blockNumber: 3 })
})

test('QuoteWatches: renew keeps a watch alive; clear() forgets without calling wallets', () => {
  let now = 0
  const calls: string[] = []
  const w = { watchToken: (t: Address) => calls.push(`w ${t.slice(0, 4)}`), unwatchToken: (t: Address) => calls.push(`u ${t.slice(0, 4)}`) }
  const q = new QuoteWatches(() => now, 1_000)
  q.watch('popup', 1, [MEME], () => w)
  now = 900
  q.renew('popup')
  now = 1_800
  q.sweep()
  assert.deepEqual(calls, ['w 0x11'])
  now = 2_000
  q.sweep()
  assert.deepEqual(calls, ['w 0x11', 'u 0x11'])
  q.watch('popup', 1, [MEME], () => w)
  q.clear()
  assert.equal(q.size, 0)
  assert.deepEqual(calls, ['w 0x11', 'u 0x11', 'w 0x11'])
})

// ------------------------------------------------------------------ the adapter (marks, prepared, quote client)

const NET: NetworkConfig = {
  chainId: 99901, name: 'Elysium', rpcUrl: 'http://127.0.0.1:1', currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, tokens: [], builtin: true,
  private: { deployment: { vault: '0x1529da6884eF79aA8C585D91170c289931371aFc', WHYPE, USDC, chainId: 99901 } },
}
const KEYS = { spendingKey: 1n, notePubkey: 2n, viewingKey: new Uint8Array(32).fill(3) } as any

function adapter(quoteProxyUrl?: string) {
  const a = new VaultWalletAdapter({ network: NET, indexerUrl: 'http://127.0.0.1:1', relayerUrl: 'http://127.0.0.1:1', artifacts: { prover: {} } as any, quoteProxyUrl }, KEYS, 'sotto1x')
  return a
}

test('adapter: route quotes read through the keeper (quoteClient = /v1/swap/rpc) when a keeper URL is set', () => {
  assert.equal(quoteRpcOf({ quoteProxyUrl: 'https://bridge.sottoprivacy.xyz/' }), 'https://bridge.sottoprivacy.xyz/v1/swap/rpc')
  assert.equal(quoteRpcOf({ quoteProxyUrl: 'https://k', quoteRpcUrl: '' }), undefined, "'' turns it off")
  assert.equal(quoteRpcOf({}), undefined)
  const on = adapter('https://bridge.sottoprivacy.xyz')
  assert.equal(on.quoteRpc, 'https://bridge.sottoprivacy.xyz/v1/swap/rpc')
  assert.equal(on.quotesViaProxy, true)
  const off = adapter()
  assert.equal(off.quoteRpc, undefined)
  assert.equal(off.quotesViaProxy, false)
})

test('adapter: an action\'s marks go to its own onMark (hash carried to later marks) and to global listeners; result has the timing', async () => {
  const a = adapter()
  const progress = (a as any).progress.bind(a)
  // a fake client wallet that emits like the real one: `click` synchronously at the call, the rest later
  const sdk = {
    dep: { WHYPE },
    buyFast(_t: Address, _amount: bigint) {
      progress({ stage: 'mark', op: 'buy-aa', mark: 'click', at: 1 })
      return (async () => {
        await Promise.resolve()
        progress({ stage: 'mark', op: 'other-1', mark: 'click', at: 2 }) // an unrelated action
        progress({ stage: 'mark', op: 'buy-aa', mark: 'relayer-sent', at: 3, hash: '0xfeed', timings: { sendMs: 4 } })
        progress({ stage: 'mark', op: 'buy-aa', mark: 'included', at: 5, blockNumber: 9n, timings: { includeMs: 60 } })
        return { hash: '0xfeed', viaTicket: true, timeline: [{ mark: 'click', at: 1 }, { mark: 'included', at: 5 }], relayer: { sendMs: 4, includeMs: 60 }, blockNumber: 9n }
      })()
    },
  }
  ;(a as any).w = sdk
  const mine: any[] = []
  const all: any[] = []
  const off = a.onMark((m) => all.push(m))
  const r = await a.buyFast(MEME, E18 / 10n, { onMark: (m) => mine.push(m) })
  off()
  assert.deepEqual(mine.map((m) => m.mark), ['click', 'relayer-sent', 'included'])
  assert.deepEqual(mine[2], { op: 'buy-aa', mark: 'included', at: 5, hash: '0xfeed', blockNumber: 9, timings: { includeMs: 60 } })
  assert.equal(all.length, 4, 'global listeners see every action')
  assert.deepEqual(r, { hash: '0xfeed', viaTicket: true, op: 'buy-aa', timeline: [{ mark: 'click', at: 1 }, { mark: 'included', at: 5 }], relayer: { sendMs: 4, includeMs: 60 }, blockNumber: 9 })
  assert.doesNotThrow(() => JSON.stringify(r))
})

test('adapter: prepared transactions — single use, kinds filter (a swap cannot be submitted as a send), cap, cancel', async () => {
  const a = adapter()
  const progress = (a as any).progress.bind(a)
  let n = 0
  const made: any[] = []
  const prepared = (kind: string, amountIn: bigint) => {
    const id = `prepared-${kind}-${++n}`
    let state = 'preparing'
    const p: any = {
      id, kind, amountIn, amountOut: kind === 'swap' ? 5n : undefined, expiresAt: Date.now() + 60_000,
      get state() { return state },
      ready: Promise.resolve().then(() => { if (state === 'preparing') state = 'ready' }),
      cancel() { state = 'cancelled' },
      submit() {
        if (state === 'cancelled') return Promise.reject(new Error('this prepared transaction was cancelled'))
        progress({ stage: 'mark', op: `${kind}-op${n}`, mark: 'click', at: 1 })
        state = 'submitted'
        return Promise.resolve({ hash: '0xp', reproved: false, timeline: [{ mark: 'click', at: 1 }] })
      },
    }
    made.push(p)
    return p
  }
  ;(a as any).w = {
    dep: { WHYPE },
    prepareSend: (_t: Address, _to: string, amt: bigint) => prepared('send', amt),
    prepareWithdraw: (_t: Address, amt: bigint) => prepared('withdraw', amt),
    prepareSwap: (_i: Address, _o: Address, amt: bigint) => prepared('swap', amt),
  }
  const s = a.prepareSend(USDC, '@bob', 7n)
  assert.equal(s.kind, 'send')
  assert.equal((await a.preparedReady(s.id)).state, 'ready')
  const sw = a.prepareSwap(USDC, MEME, 9n)
  await assert.rejects(a.submitPrepared(sw.id, { kinds: ['send', 'withdraw'] }), (e: any) => e.code === -32602)
  assert.ok(a.preparedInfo(sw.id), 'still held after a refused kind')
  const r = await a.submitPrepared(s.id, { kinds: ['send', 'withdraw'] })
  assert.deepEqual([r.hash, r.reproved, r.kind, r.op], ['0xp', false, 'send', 'send-op2'])
  await assert.rejects(a.submitPrepared(s.id), (e: any) => e.code === 5002, 'single use')
  assert.equal(a.cancelPrepared(sw.id), true)
  assert.equal(made[1].state, 'cancelled')
  // cap: the oldest is cancelled
  const ids = Array.from({ length: 7 }, () => a.prepareUnshield(USDC, 1n, MEME).id)
  assert.equal(a.preparedInfo(ids[0]), undefined)
  assert.equal(made[2].state, 'cancelled')
  assert.ok(a.preparedInfo(ids[6]))
  a.cancelAllPrepared()
  assert.equal(a.preparedInfo(ids[6]), undefined)
})

// ------------------------------------------------------------------ quick trades (option F)

test('sotto_quickPrepare: connected site only (no window, no session); sotto_warm renews it and reports readiness; stop / disconnect stop it', async () => {
  assert.equal(await code(req(SITE, 'sotto_quickPrepare', { token: MEME, buyAmount: (E18 / 10n).toString() })), ERR.unauthorized)
  await connected()
  const r: any = await req(SITE, 'sotto_quickPrepare', { token: MEME, buyAmount: (E18 / 10n).toString(), sellBps: 10_000, slippageBps: 300 })
  assert.equal(r.available, true)
  assert.deepEqual(r.buy, { state: 'preparing' })
  assert.deepEqual(b.approvals, [], 'no window: nothing is spent')
  assert.deepEqual(b.calls, [`quickSet 0x1111 buy ${E18 / 10n} sell 10000 slip 300`])
  assert.ok(SOTTO_BACKGROUND_METHODS.has('sotto_quickPrepare') && SOTTO_BACKGROUND_METHODS.has('sotto_quickStop'))
  b.calls.length = 0
  const w: any = await req(SITE, 'sotto_warm')
  assert.ok(b.calls.includes('quickRenew 0x1111'))
  assert.deepEqual(w.quick, [{ token: MEME, buy: { state: 'ready', amountIn: (E18 / 10n).toString(), amountOut: (E18 * 100n).toString(), minOut: (E18 * 97n).toString(), expiresAt: b.t + 60_000 }, sell: { state: 'waiting', note: 'nothing to sell' } }])
  // params
  assert.equal(await code(req(SITE, 'sotto_quickPrepare', { token: WHYPE, buyAmount: '1' })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_quickPrepare', { token: MEME, sellBps: 0 })), ERR.invalidParams)
  assert.equal(await code(req(SITE, 'sotto_quickPrepare', { token: MEME, buyAmount: '-1' })), ERR.invalidParams)
  // at most 4 tokens per site
  for (const t of ['0x3333333333333333333333333333333333333333', '0x4444444444444444444444444444444444444444', '0x6666666666666666666666666666666666666666']) {
    await req(SITE, 'sotto_quickPrepare', { token: t, buyAmount: '1' })
  }
  assert.equal(await code(req(SITE, 'sotto_quickPrepare', { token: MEME2, buyAmount: '1' })), ERR.limitExceeded)
  // stop one (hidden tab), then disconnect stops the rest
  b.calls.length = 0
  assert.equal(await req(SITE, 'sotto_quickStop', { tokens: [MEME] }), true)
  assert.deepEqual(b.calls, ['quickStop 0x1111'])
  b.calls.length = 0
  await req(SITE, 'sotto_disconnect')
  assert.equal(b.calls.filter((x) => x.startsWith('quickStop')).length, 3)
})

test('sotto_quickPrepare: another site showing the same token keeps it running when one site stops', async () => {
  await connected()
  await connected(OTHER)
  await req(SITE, 'sotto_quickPrepare', { token: MEME, buyAmount: '100' })
  await req(OTHER, 'sotto_quickPrepare', { token: MEME, buyAmount: '100' })
  b.calls.length = 0
  await req(SITE, 'sotto_quickStop')
  assert.deepEqual(b.calls, [], 'still shown on the other site')
  await req(OTHER, 'sotto_quickStop')
  assert.deepEqual(b.calls, ['quickStop 0x1111'])
})

test('sotto_ticket: path and retryReason of the wallet reach the site (the session count is the same for every path)', async () => {
  await connected()
  await session(['ticket'], 100)
  b.fast = { viaTicket: false, path: 'prepared' }
  const r: any = await req(SITE, 'sotto_ticket', { side: 'buy', token: MEME, amountIn: (E18 / 10n).toString() })
  assert.equal(r.path, 'prepared')
  assert.equal(r.viaTicket, false)
  assert.equal(c.sessions.get(SITE)!.spentUsd, 4, '0.1 WHYPE = $4, counted exactly like a ticket buy')
  b.fast = { viaTicket: false, path: 'fallback', reproved: true, retryReason: 'prepared swap: the relayer refused it: relayer 400: {"error":"simulation reverted: slippage"}' }
  const f: any = await req(SITE, 'sotto_ticket', { side: 'buy', token: MEME, amountIn: (E18 / 10n).toString() })
  assert.equal(f.path, 'fallback')
  assert.equal(f.reproved, true)
  assert.match(f.retryReason, /simulation reverted: slippage/)
})

test('submitPrepared without a session: the sheet rows come from the prepared swap (no quote) while its quote is fresh, else it re-quotes', async () => {
  await connected()
  const p: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), wait: true })
  const x = b.held.get(p.id)!
  Object.assign(x, { amountOut: 990n * E18, minOut: 960n * E18, quotedAt: b.t - 10_000, route: 'KyberSwap (test)' })
  b.calls.length = 0
  const r: any = await req(SITE, 'sotto_submitPrepared', { id: p.id })
  assert.deepEqual(b.calls.filter((y) => !y.startsWith('warm')), ['approve sottoAction', `submitPrepared ${p.id} kinds swap`], 'no quote before the sheet')
  const rows = Object.fromEntries(b.approvals[0].payload.rows as [string, string][])
  assert.equal(rows['You get (expected)'], '990 MEME')
  assert.equal(rows['At least'], '960 MEME (slippage 3.00 %)', 'the minimum the proof enforces')
  assert.equal(rows['Route'], 'KyberSwap (test)')
  assert.equal(rows['You pay'], '1 WHYPE')
  assert.equal(r.path, 'prepared')
  // an older quote (> 30 s): quoted again for the sheet, as before
  const q: any = await req(SITE, 'sotto_prepare', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString(), wait: true })
  Object.assign(b.held.get(q.id)!, { minOut: 960n * E18, quotedAt: b.t - 31_000, route: 'old' })
  b.calls.length = 0
  b.approvals.length = 0
  await req(SITE, 'sotto_submitPrepared', { id: q.id })
  assert.equal(b.calls[0], 'quote')
  assert.equal(Object.fromEntries(b.approvals[0].payload.rows as [string, string][])['Route'], 'test pool')
})

test('wire: a retry mark carries its reason; timings carry retryReason (one line, bounded)', () => {
  const m = wireMark({ op: 'buy-1', mark: 'retry', at: 5, reason: `ticket: relayer 400: x\nstack` })
  assert.equal(m.reason, 'ticket: relayer 400: x')
  const t = wireTiming({ timeline: [], retryReason: 'r'.repeat(500) })
  assert.equal(t.retryReason!.length, 240)
  assert.equal(wireTiming({ timeline: [] }).retryReason, undefined)
})

test('quote load: a panel live quote (sotto_quote) and the USD price use the shared quote stream of the wallet; a swap re-quotes fresh at the click', async () => {
  await connected()
  await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString() })
  assert.deepEqual(b.calls.filter((x) => x.startsWith('quote')), ['quote shared'])
  // a price of the meme (session cap of a sell): shared too
  b.calls.length = 0
  await c.pricer.value({ chainId: 31337, name: 'Local', whype: WHYPE, usdc: USDC }, MEME, E18, { wallet: () => fakeWallet(b), perps: () => null })
  assert.deepEqual(b.calls.filter((x) => x.startsWith('quote')), ['quote shared'])
  // sotto_swap with a quoteId: re-quoted fresh (not shared) before the relay
  b.calls.length = 0
  const q: any = await req(SITE, 'sotto_quote', { tokenIn: WHYPE, tokenOut: MEME, amountIn: E18.toString() })
  await session(['swap'], 1_000)
  b.calls.length = 0
  await req(SITE, 'sotto_swap', { quoteId: q.quoteId })
  assert.equal(b.calls.filter((x) => x === 'quote').length, 1, 'the click path is fresh')
})
