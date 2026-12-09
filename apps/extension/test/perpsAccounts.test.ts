/**
 * Perps with several open one-time accounts: what a page does is done on the account it shows or not at all, and the search for
 * accounts gets through hl-proxy's shared budget. Same simulated backend as perps.test.ts, the search through the real proxy code.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address } from 'viem'
import { accountsFromMnemonic, EncryptedStore, MemoryStore, perpsAccount, RELAY } from '@sotto/client'
import { PerpsService } from '../src/integrations/perps'
import { perpsActions } from '../src/background/perpsActions'
import { SottoConnect, type ConnectBackend } from '../src/background/connect'
import { ERR } from '../src/shared/errors'
import { createHlProxy } from '../../../services/hl-proxy/src/proxy'
import { fakeBackend, FAKE_BRIDGE, FAKE_BUILDER } from './fakes/perpsBackend'

const keys = accountsFromMnemonic('test test test test test test test test test test test junk').keys
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const A = (i: number) => perpsAccount(keys, i).address
const SITE = 'https://sottoprivacy.xyz'

function world(o: Record<string, unknown> = {}) {
  const b = fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  const inner = new MemoryStore()
  let off = 0
  b.hl.now = () => Date.now() + off
  const net = { fetch: b.fetch as typeof fetch }
  const tab = () => {
    const svc = new PerpsService({
      keys, store: new EncryptedStore(inner, keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
      deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: ((u: any, i: any) => net.fetch(u, i)) as typeof fetch,
      now: () => Date.now() + off, returnDelay: { minMs: 60_000, maxMs: 120_000 }, scanPace: { weight: 1e9 }, ...o,
    })
    return { svc, ui: perpsActions(async () => svc) as any }
  }
  return { b, net, tab, advance: (ms: number) => void (off += ms), stored: async () => JSON.parse((await new EncryptedStore(inner, keys).get('perps.v1.99901')) ?? 'null') }
}

const buy = { coin: 'ETH', side: 'buy', type: 'market', size: '50', sizeIn: 'usd', leverage: 5 } as const

/** #0 and #1 are open, both with a position; #0 is in use. `other` switches to #1 */
async function two(o: { shared?: boolean } = {}) {
  const w = world()
  for (const i of [0, 1]) w.b.hl.credit(A(i), 500)
  const t = w.tab()
  await t.svc.recover()
  for (const i of [1, 0]) {
    await t.svc.select(i)
    await t.svc.order(buy)
  }
  const other = w.tab()
  const windows: any[] = []
  const hook = { onWindow: async () => {} }
  const events: string[] = []
  const grants = { [SITE]: { balancesShared: o.shared !== false, createdAt: 1, lastUsed: 1 } } as any
  const c = new SottoConnect({
    unlocked: () => true, ensureUnlocked: async () => {}, grants: () => grants, saveGrants: async () => {}, publicAddress: () => A(9), network: async () => ({ chainId: 99901, name: 'Local', whype: WHYPE }),
    approve: async (_o: string, _k: string, p: any) => (windows.push(p), await hook.onWindow(), true),
    wallet: () => { throw new Error('no wallet') }, perps: () => t.svc, run: (fn: any) => fn(), emit: (_o: string, e: string) => void events.push(e),
  } as unknown as ConnectBackend, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  const call = (method: string, p: Record<string, unknown>) => c.handle(SITE, { method, params: p }) as Promise<any>
  const at = (i: number) => {
    const x = w.b.hl.acct(A(i))
    return JSON.stringify([x.perp[''].usdc, [...x.perp[''].positions.keys()], x.orders.length])
  }
  return { ...w, t, other, windows, hook, events, call, at, jobs: async () => (await w.stored()).jobs.length }
}

const ACTIONS: [string, Record<string, unknown>][] = [
  ['sotto_perpsOrder', { coin: 'ETH', isBuy: true, sizeUsd: 50, leverage: 5, marginMode: 'cross', type: 'market' }],
  ['sotto_perpsOrder', { coin: 'ETH', isBuy: false, sizeUsd: 50, leverage: 5, marginMode: 'cross', type: 'limit', limitPx: '9000' }],
  ['sotto_perpsClose', { coin: 'ETH' }],
  ['sotto_perpsWithdraw', { amountUsd: 100, timing: 'now' }],
  ['sotto_perpsWithdraw', { all: true, timing: 'now' }],
]
const changed = (e: any) => e.code === ERR.invalidParams && e.data?.reason === 'ACCOUNT_CHANGED' && !/0x/.test(e.message)

for (const [method, p] of ACTIONS) {
  const name = `${method} ${JSON.stringify(p).slice(0, 60)}`

  test(`${name}: another tab switched the account before the click: refused, no window, and the page is told to look again`, async () => {
    const w = await two()
    await w.other.svc.select(1)
    const was = [w.at(0), w.at(1)]
    await assert.rejects(w.call(method, { ...p, account: A(0) }), changed)
    assert.deepEqual([[w.at(0), w.at(1)], w.windows.length, await w.jobs()], [was, 0, 0])
    assert.ok(w.events.includes('sotto_perpsChanged'))
    // with the account that is shown now it works, and the other one is left alone
    await w.call(method, { ...p, account: A(1).toLowerCase() })
    assert.equal(w.at(0), was[0])
    assert.ok(w.at(1) !== was[1])
  })

  test(`${name}: switched while the window is open: the window named the account, nothing is done on the other one`, async () => {
    for (const account of [{ account: A(0) }, {}]) {
      const w = await two()
      const was = [w.at(0), w.at(1)]
      w.hook.onWindow = () => w.other.svc.select(1)
      await assert.rejects(w.call(method, { ...p, ...account }), changed)
      assert.deepEqual(w.windows[0].rows.at(-1), ['One-time account', A(0)])
      assert.deepEqual([[w.at(0), w.at(1)], await w.jobs()], [was, 0])
    }
  })

  test(`${name}: an older page names no account: it works as before`, async () => {
    const w = await two()
    const was = [w.at(0), w.at(1)]
    await w.call(method, p)
    assert.ok(w.at(0) !== was[0])
    assert.equal(w.at(1), was[1])
  })
}

test('a page that does not see the account cannot find out whether an address is the user\'s', async () => {
  const w = await two({ shared: false })
  for (const [method, p] of ACTIONS) {
    const said = []
    for (const account of [A(0), A(1), A(7)]) said.push(await w.call(method, { ...p, account }).then(() => 'done', (e) => `${e.code} ${e.message} ${JSON.stringify(e.data)}`))
    assert.equal(new Set(said).size, 1)
    assert.match(said[0], /^4100 /)
  }
  assert.equal(w.windows.length, 0)
  // and what it may do does not tell it one either
  const r = await w.call(...(ACTIONS[0] as [string, any]))
  assert.ok(!JSON.stringify([r, w.events]).includes(A(0).slice(2, 12)))
})

test('the window says what comes after "All": another open account, or a new one', async () => {
  const w = await two()
  await w.call('sotto_perpsWithdraw', { all: true, timing: 'now', account: A(0) })
  assert.match(w.windows.at(-1).note, /Your other open one-time account is used next/)
  await w.call('sotto_perpsWithdraw', { all: true, timing: 'now', account: A(1) })
  assert.match(w.windows.at(-1).note, /the next funding uses a new one-time account/)
})

test('the extension: the same for its own pages, with and without an account', async () => {
  const w = await two()
  const calls: [string, Record<string, unknown>][] = [['perpsOrder', buy], ['perpsOrderPreview', buy], ['perpsClose', { coin: 'ETH' }], ['perpsReturn', { amount: '10' }], ['perpsEndSession', {}]]
  await w.other.svc.select(1)
  const was = [w.at(0), w.at(1)]
  for (const [m, a] of calls) await assert.rejects(w.t.ui[m]({ ...a, account: A(0) }), (e: any) => e.code === 'ACCOUNT_CHANGED', m)
  assert.deepEqual([w.at(0), w.at(1)], was)
  for (const [m, a] of calls) await w.t.ui[m](m === 'perpsReturn' || m === 'perpsOrder' ? a : { ...a, account: A(1) })
  assert.equal(w.at(0), was[0])
})

test('the list of other accounts says what was seen on them last, without asking again', async () => {
  const w = await two()
  await w.t.svc.status({ balances: true })
  await w.t.svc.select(1)
  const asked: string[] = []
  w.net.fetch = (async (u: any, i: any) => (asked.push(String(i?.body)), w.b.fetch(u, i))) as typeof fetch
  for (const t of [w.t, w.tab()]) {
    const [o] = (await t.svc.status()).others
    assert.equal(o.index, 0)
    assert.ok(Math.abs(o.worth!.usd - 500) < 5, String(o.worth!.usd))
  }
  assert.ok(!asked.some((x) => x.toLowerCase().includes(A(0).toLowerCase())))
})

// ------------------------------------------------------------------ a return that could not be sent

async function waiting() {
  const w = await two()
  const down = (async (u: any, i: any) => (/bridge\/quote/.test(String(u)) ? new Response('{"error":"down"}', { status: 503 }) : w.b.fetch(u, i))) as typeof fetch
  w.net.fetch = down
  const j = await w.t.svc.returnFunds({ amount: '300', timing: 'now' })
  const job = async () => (await w.t.svc.status()).jobs.find((x) => x.id === j.id)
  assert.equal((await job())!.auto, true)
  const later = async () => {
    w.net.fetch = w.b.fetch as typeof fetch
    for (let i = 0; i < 10; i++) {
      w.advance(60_000)
      w.b.keeper.run()
      await w.t.svc.tick()
    }
    return w.b.hl.sent.filter((x) => x.action.type === 'sendAsset').length
  }
  return { ...w, id: j.id, job, later }
}

test('an automatic retry: it leaves when nobody minds, and not after it was cancelled', async () => {
  assert.equal(await (await waiting()).later(), 1)
  const w = await waiting()
  await w.t.svc.cancelRetry(w.id)
  assert.deepEqual([await w.later(), await w.job()], [0, undefined])
  // of an ended session: the account is open again, with its USDC
  const e = await two()
  e.net.fetch = (async (u: any, i: any) => (/bridge\/quote/.test(String(u)) ? new Response('{"error":"down"}', { status: 503 }) : e.b.fetch(u, i))) as typeof fetch
  const { job } = await e.t.svc.endSession({ timing: 'now' })
  assert.equal((await e.t.svc.status()).others.some((x) => x.index === 0 && x.state === 'open'), false)
  await e.t.svc.cancelRetry(job!.id)
  const st = await e.t.svc.status()
  assert.ok([st.active, ...st.others].some((x: any) => x?.index === 0 && x.state !== 'closing' && x.state !== 'returned'))
  assert.equal(st.jobs.length, 0)
  // one that was sent cannot be cancelled like this
  const s = await waiting()
  await s.later()
  await assert.rejects(s.t.svc.cancelRetry(s.id), /not waiting/)
})

test('an automatic retry stops when the user opens a position on the account, not when he closes one; Retry still sends it', async () => {
  const c = await waiting()
  await c.t.svc.closePosition('ETH')
  assert.equal(await c.later(), 1)
  const w = await waiting()
  await w.t.svc.order(buy)
  assert.equal(await w.later(), 0)
  const j = (await w.job())!
  assert.deepEqual([j.stage, j.auto, j.actions.includes('retry')], ['retry', undefined, true])
  await w.t.svc.jobAction(w.id, 'retry')
  assert.equal(await w.later(), 1)
})

// ------------------------------------------------------------------ the search and the shared budget

/**
 * The whole clock runs 100 times as fast (Date.now and every timer), so the service's own pace, the client's retries and the
 * proxy's minute keep their real proportions
 */
async function fast<T>(fn: () => Promise<T>): Promise<T> {
  const real = { now: Date.now, set: globalThis.setTimeout, every: globalThis.setInterval }
  const t0 = real.now()
  const p0 = performance.now()
  Date.now = () => Math.floor(t0 + (performance.now() - p0) * 100)
  globalThis.setTimeout = ((f: any, ms = 0, ...a: any[]) => real.set(f, ms / 100, ...a)) as any
  globalThis.setInterval = ((f: any, ms = 0, ...a: any[]) => real.every(f, ms / 100, ...a)) as any
  try {
    return await fn()
  } finally {
    Date.now = real.now
    globalThis.setTimeout = real.set
    globalThis.setInterval = real.every
  }
}

/** the real proxy with its real budget */
function throughProxy(w: ReturnType<typeof world>) {
  const upstream = (async (_u: any, i: any) => new Response(JSON.stringify(w.b.hl.info(JSON.parse(i.body))))) as unknown as typeof fetch
  const proxy = createHlProxy({ upstream: 'http://hl', fetch: upstream, cacheMs: { fast: 0, meta: 0 } })
  const n = { busy: 0, ledger: new Map<string, number>(), down: false }
  w.net.fetch = (async (u: any, i: any) => {
    if (!String(u).endsWith('/info')) return w.b.fetch(u, i)
    if (n.down) throw new TypeError('fetch failed')
    const b = JSON.parse(i.body)
    const r = await proxy.info(i.body)
    if (r.status === 503) n.busy++
    else if (b.type === 'userNonFundingLedgerUpdates') n.ledger.set(b.user, (n.ledger.get(b.user) ?? 0) + 1)
    return new Response(r.body, { status: r.status })
  }) as typeof fetch
  /** another user: is there still room for him? */
  const other = async (weight: number) => {
    let ok = 0
    for (let i = 0; i < weight / 20; i++) ok += (await proxy.info(JSON.stringify({ type: 'frontendOpenOrders', user: A(99) }))).status === 200 ? 1 : 0
    return ok * 20
  }
  return { n, other }
}

for (const [name, accounts, usdc] of [['30 accounts with dust', 30, 0.3], ['30 empty accounts', 30, 0], ['12 accounts with funds', 12, 50]] as const) {
  test(`search: ${name} are all found, and other users get their reads meanwhile`, () => fast(async () => {
    const w = world({ scanPace: undefined })
    for (let i = 0; i < accounts; i++) {
      w.b.hl.credit(A(i), 50)
      w.b.hl.acct(A(i)).perp[''].usdc = usdc
    }
    const p = throughProxy(w)
    const t = w.tab()
    let got = 0
    let wanted = 0
    const rest = setInterval(() => void (wanted += 200, p.other(200).then((x) => (got += x))), 60_000)
    const r = await t.svc.recover().finally(() => clearInterval(rest))
    assert.deepEqual(r.added.map((a) => a.state), Array(accounts).fill(usdc > 1 ? 'open' : 'returned'))
    assert.equal((await w.stored()).book.nextIndex, accounts)
    assert.ok(wanted > 0 && got >= wanted * 0.9, `${got} of ${wanted}`)
  }))
}

test('search: after an error, and after the page was closed, the next one goes on where it stopped and reports everything', () => fast(async () => {
  const w = world({ scanPace: undefined })
  for (let i = 0; i < 12; i++) {
    w.b.hl.credit(A(i), 50)
    if (i % 3) w.b.hl.acct(A(i)).perp[''].usdc = 0
  }
  const p = throughProxy(w)
  const known = async () => (await w.stored())?.book.accounts.length ?? 0
  const reach = async (n: number) => {
    for (let i = 0; i < 2_000 && (await known()) < n; i++) await new Promise((r) => setTimeout(r, 2))
  }
  const t = w.tab()
  const first = t.svc.recover()
  first.catch(() => {})
  await reach(4)
  p.n.down = true
  await assert.rejects(first, /What was found so far is kept/)
  const found = await known()
  assert.ok(found >= 4 && found < 12)
  // what was found can be used at once: the largest is shown
  assert.ok([0, 3].includes((await t.svc.status()).active!.index))
  p.n.down = false
  const r = await w.tab().svc.recover()
  assert.deepEqual(r.added.map((a) => [a.index, a.state]), Array.from({ length: 12 }, (_, i) => [i, i % 3 ? 'returned' : 'open']))
  for (let i = 0; i < found; i++) assert.equal(p.n.ledger.get(A(i)), 1, `#${i} was read once`)
  assert.equal((await w.stored()).scan, undefined)
  // the next search looks at everything again: an account that was empty has money now
  w.b.hl.acct(A(1)).perp[''].usdc = 80
  assert.deepEqual((await w.tab().svc.recover()).reopened.map((a) => a.index), [1])
}))

test('search: a proxy that stays busy ends it with an error that says so, a search in a second tab is refused', async () => {
  const w = world({ scanPace: { busyMs: 5, patienceMs: 60 } })
  w.b.hl.credit(A(0), 50)
  const t = w.tab()
  let busy = false
  w.net.fetch = (async (u: any, i: any) => (busy && /userNonFunding/.test(String(i?.body)) ? new Response('{"error":"proxy busy, retry shortly"}', { status: 503 }) : w.b.fetch(u, i))) as typeof fetch
  await t.svc.markets()
  busy = true
  const one = t.svc.recover()
  await assert.rejects(w.tab().svc.recover(), /looked for already/)
  await assert.rejects(one, /busy right now/)
  busy = false
  assert.equal((await t.svc.recover()).added.length, 1)
})

test('search: the account the user switches to meanwhile stays in use', () => fast(async () => {
  const w = world({ scanPace: undefined })
  for (const [i, usd] of [100, 40, 900].entries()) w.b.hl.credit(A(i), usd)
  const t = w.tab()
  const other = w.tab()
  w.net.fetch = (async (u: any, i: any) => {
    const b = JSON.parse(String(i?.body ?? '{}'))
    if (b.type === 'userNonFundingLedgerUpdates' && getAddress(b.user) === A(2)) await other.svc.select(1)
    return w.b.fetch(u, i)
  }) as typeof fetch
  await t.svc.recover()
  assert.equal((await t.svc.status()).active!.index, 1)
}))
