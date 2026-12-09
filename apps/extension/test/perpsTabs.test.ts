/**
 * Perps in two tabs. Every tab of the site (and every page with the SDK) runs its own PerpsService on ONE device store: no tab
 * may write over what the other one stored, and none may do again what the other one is doing. Same simulated backend as
 * perps.test.ts; packages/sotto-sdk/test/web runs it in real Chromium tabs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { accountsFromMnemonic, EncryptedStore, MemoryStore, perpsAccount, RELAY } from '@sotto/client'
import { PerpsService } from '../src/integrations/perps'
import { perpsActions } from '../src/background/perpsActions'
import { fakeBackend, FAKE_BRIDGE, FAKE_BUILDER } from './fakes/perpsBackend'

const keys = accountsFromMnemonic('test test test test test test test test test test test junk').keys
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MIN = 60_000
const KEY = 'perps.v1.99901'

function world() {
  const b = fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  const inner = new MemoryStore()
  const raw = new EncryptedStore(inner, keys)
  let off = 0
  b.hl.now = () => Date.now() + off
  const tab = (o: Record<string, unknown> = {}) => {
    const svc = new PerpsService({
      keys, store: new EncryptedStore(inner, keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
      deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: b.fetch,
      now: () => Date.now() + off, returnDelay: { minMs: MIN, maxMs: 2 * MIN }, scanPace: { weight: 1e9 }, ...o,
    })
    const ui = perpsActions(async () => svc) as any
    return {
      svc, ui,
      see: () => ui.perpsStatus({}) as Promise<any>,
      fund: async (amount: string) => ui.perpsFund({ quoteId: (await ui.perpsFundQuote({ amount })).id }),
    }
  }
  return {
    b, tab, advance: (ms: number) => void (off += ms),
    /** what is on the device */
    stored: async () => JSON.parse((await raw.get(KEY)) ?? 'null'),
    put: (s: unknown) => raw.set(KEY, JSON.stringify(s)),
    /** the keeper forwards, Relay credits, and tab `t` sees it */
    deliver: async (t: { svc: PerpsService }) => {
      b.keeper.run()
      await t.svc.tick()
    },
    returnsSent: () => b.hl.sent.filter((x) => x.action.type === 'sendAsset').length,
  }
}

/** holds the first call until `go`; `here` resolves when it is there */
function gate() {
  let go = () => {}
  let arrived = () => {}
  const open = new Promise<void>((r) => (go = r))
  const here = new Promise<void>((r) => (arrived = r))
  let first = true
  return {
    here,
    go,
    pass: async () => {
      if (!first) return
      first = false
      arrived()
      await open
    },
  }
}

/** a vault whose payment waits at `g` */
const slowVault = (b: ReturnType<typeof fakeBackend>, g: ReturnType<typeof gate>) => ({
  fee: b.vault.fee, unshield: b.vault.unshield,
  spendToAdapter: async (...a: Parameters<typeof b.vault.spendToAdapter>) => {
    await g.pass()
    return b.vault.spendToAdapter(...a)
  },
})

for (const forwarded of [true, false]) {
  test(`a tab that looked at perps before keeps what another tab funded since (${forwarded ? 'credited' : 'not forwarded yet'})`, async () => {
    const w = world()
    const [a, b] = [w.tab(), w.tab()]
    assert.equal((await a.see()).active, null)
    const first = await b.fund('500')
    if (forwarded) await w.deliver(b)
    w.advance(MIN)
    assert.equal((await a.see()).active?.index, 0, 'tab A sees the account that tab B opened')
    const second = await a.fund('100')
    assert.equal(second.accountIndex, 0, 'a top-up of the same account')
    const s = await w.stored()
    assert.deepEqual(s.jobs.map((j: any) => [j.id, j.transferIndex]), [[first.id, first.transferIndex], [second.id, second.transferIndex]])
    assert.equal(s.funded[0], '600000000')
    // opened again: nobody forwards what is still out, so it is refunded with the stored transfer index
    if (forwarded) return
    const c = w.tab()
    w.advance(3 * 60 * MIN)
    await c.svc.tick()
    for (const j of [first, second]) {
      assert.equal((await c.see()).jobs.find((x: any) => x.id === j.id).stage, 'stuck')
      await c.ui.perpsJob({ id: j.id, action: 'gasDropVault' })
      await c.ui.perpsJob({ id: j.id, action: 'refund' })
    }
    assert.deepEqual(w.b.chain.calls.map((x) => x.fn), ['refund', 'refund'])
  })
}

test('no action of a tab that loaded earlier writes over the other tab', async () => {
  const acts: Record<string, (t: ReturnType<ReturnType<typeof world>['tab']>, job: string) => Promise<unknown>> = {
    'quote': (t) => t.ui.perpsFundQuote({ amount: '100' }),
    'order': (t) => t.ui.perpsOrder({ coin: 'ETH', side: 'buy', type: 'market', size: '20', sizeIn: 'usd' }),
    'order on a HIP-3 dex': (t) => t.ui.perpsOrder({ coin: 'xyz:TSLA', side: 'buy', type: 'market', size: '20', sizeIn: 'usd' }),
    'return': (t) => t.ui.perpsReturn({ amount: '10' }),
    'find my accounts': (t) => t.ui.perpsRecover(),
    'remove a finished transfer': (t, job) => t.ui.perpsJob({ id: job, action: 'dismiss' }),
    'tick': (t) => t.svc.tick(),
  }
  for (const [name, act] of Object.entries(acts)) {
    const w = world()
    const [a, b] = [w.tab(), w.tab()]
    const old = await a.fund('500')
    await w.deliver(a)
    assert.equal((await a.see()).jobs[0].stage, 'ready')
    const job = await b.fund('1000')
    await act(a, old.id)
    const s = await w.stored()
    assert.equal(s.jobs.find((j: any) => j.id === job.id)?.transferIndex, job.transferIndex, name)
    assert.equal(s.funded[0], '1500000000', name)
  }
})

test('a funding is on record, with its transfer index, before the keeper or the vault hears of it', async () => {
  const w = world()
  const seen: unknown[] = []
  const look = async () => seen.push((await w.stored())?.jobs.map((j: any) => [j.stage, typeof j.transferIndex, !!j.struct]))
  const t = w.tab({
    fetch: (async (u: string, i?: RequestInit) => {
      if (i?.method === 'POST' && /\/v1\/jobs$/.test(String(u))) await look()
      return w.b.fetch(u, i)
    }) as typeof fetch,
    vault: { fee: w.b.vault.fee, unshield: w.b.vault.unshield, spendToAdapter: async (...a: Parameters<typeof w.b.vault.spendToAdapter>) => (await look(), w.b.vault.spendToAdapter(...a)) },
  })
  await t.fund('500')
  assert.deepEqual(seen, [[['submitting', 'number', true]], [['submitting', 'number', true]]])
})

test('while one tab pays in, the other one works on, sees it, and cannot open a second account or go over the cap', async () => {
  const w = world()
  const g = gate()
  const a = w.tab({ vault: slowVault(w.b, g) })
  const b = w.tab()
  const qb = await b.ui.perpsFundQuote({ amount: '1000' })
  const paying = a.fund('5000')
  await g.here
  const at = Date.now()
  assert.equal((await b.see()).jobs[0].stage, 'submitting')
  await assert.rejects(b.ui.perpsFund({ quoteId: qb.id }), /opened meanwhile/)
  await assert.rejects(b.fund('1000'), /can take 0 USDC more/)
  // minutes later it is still being paid: not "interrupted"
  w.advance(10 * MIN)
  await b.svc.tick()
  assert.equal((await b.see()).jobs[0].stage, 'submitting')
  assert.ok(Date.now() - at < 5_000, 'nothing waited for the other tab')
  g.go()
  assert.equal((await paying).stage, 'vault-sent')
  assert.equal((await b.see()).active.funded, '5000')
  assert.equal(w.b.vault.spends.length, 1)
})

test('a funding whose tab was closed while it paid: the money is found, or the transfer ends', async () => {
  for (const paid of [true, false]) {
    const w = world()
    const t = w.tab()
    const job = await t.fund('500')
    // the tab was closed before it could store the result
    const s = await w.stored()
    Object.assign(s.jobs[0], { stage: 'submitting', vaultTx: undefined })
    s.funded = {}
    await w.put(s)
    if (!paid) w.b.chain.usdc.clear()
    const [a, b] = [w.tab(), w.tab()]
    w.advance(3 * MIN)
    await Promise.all([a.svc.tick(), b.svc.tick()])
    assert.equal((await a.see()).jobs[0].stage, 'vault-error')
    if (paid) {
      w.b.keeper.run()
      await Promise.all([a.svc.tick(), b.svc.tick()])
      await Promise.all([a.svc.tick(), b.svc.tick()])
      const x = await a.see()
      assert.equal(x.jobs[0].stage, 'ready')
      assert.equal(x.active.funded, '500', 'counted once, although both tabs saw it')
    } else {
      w.advance(24 * 60 * MIN)
      await b.svc.tick()
      assert.equal((await a.see()).jobs.find((j: any) => j.id === job.id).stage, 'failed')
    }
  }
})

test('a return goes out once: both tabs tick, one is slow, and minutes later the other one still leaves it alone', async () => {
  const w = world()
  const g = gate()
  let slow = false
  const a = w.tab({
    fetch: (async (u: string, i?: RequestInit) => {
      if (slow && i?.method === 'POST' && /\/v1\/jobs$/.test(String(u))) await g.pass()
      return w.b.fetch(u, i)
    }) as typeof fetch,
  })
  const b = w.tab()
  await a.fund('1000')
  await w.deliver(a)
  const j = await a.ui.perpsReturn({ amount: '100', timing: 'private' })
  w.advance(3 * MIN)
  slow = true
  const ticking = a.svc.tick()
  await g.here
  await b.svc.tick()
  w.advance(10 * MIN)
  await b.svc.tick()
  assert.equal((await b.see()).jobs.find((x: any) => x.id === j.id).stage, 'sending', 'neither repeated nor called interrupted')
  await assert.rejects(b.ui.perpsJob({ id: j.id, action: 'cancel' }), /not possible/)
  await assert.rejects(b.ui.perpsJob({ id: j.id, action: 'retry' }), /not possible/)
  await assert.rejects(b.ui.perpsEndSession({}), /being moved/)
  assert.equal(w.returnsSent(), 0)
  g.go()
  await ticking
  assert.equal(w.returnsSent(), 1)
  assert.equal((await b.see()).jobs.find((x: any) => x.id === j.id).stage, 'sent')
  w.b.keeper.run()
  await Promise.all([a.svc.tick(), b.svc.tick()])
  assert.equal((await b.see()).jobs.find((x: any) => x.id === j.id).stage, 'done')
})

test('two tabs cannot return the same USDC twice', async () => {
  const w = world()
  const [a, b] = [w.tab(), w.tab()]
  await a.fund('100')
  await w.deliver(a)
  const r = await Promise.allSettled([a.ui.perpsReturn({ amount: '80' }), b.ui.perpsReturn({ amount: '80' })])
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected'])
  assert.equal((await w.stored()).jobs.filter((j: any) => j.kind === 'return').length, 1)
})

test('"Send now", "Retry" and "Cancel" in both tabs at once: each is done once', async () => {
  const w = world()
  const [a, b] = [w.tab(), w.tab()]
  await a.fund('1000')
  await w.deliver(a)
  const j = await a.ui.perpsReturn({ amount: '100' })
  await Promise.allSettled([a, b].map((t) => t.ui.perpsJob({ id: j.id, action: 'sendNow' })))
  assert.equal(w.returnsSent(), 1)
  // interrupted, then retried in both tabs (Hyperliquid has no record of it)
  const s = await w.stored()
  Object.assign(s.jobs.find((x: any) => x.id === j.id), { stage: 'retry', submitted: true, sentAt: undefined })
  w.b.hl.acct(perpsAccount(keys, 0).address).ledger.pop()
  await w.put(s)
  const r = await Promise.allSettled([a, b].map((t) => t.ui.perpsJob({ id: j.id, action: 'retry' })))
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected'])
  assert.equal(w.returnsSent(), 2)
  assert.equal((await w.stored()).jobs.filter((x: any) => x.kind === 'return').length, 2)
  // cancelled in one tab: the other one does not bring it back
  const c = await a.ui.perpsReturn({ amount: '50' })
  await b.see()
  await b.ui.perpsJob({ id: c.id, action: 'cancel' })
  await assert.rejects(a.ui.perpsJob({ id: c.id, action: 'sendNow' }), /unknown transfer/)
  w.advance(5 * MIN)
  await a.svc.tick()
  assert.equal(w.returnsSent(), 2)
})

test('a refund clicked in both tabs is sent once', async () => {
  const w = world()
  const g = gate()
  const [a, b] = [w.tab({ chain: Object.assign(Object.create(w.b.chain), w.b.chain, { send: async (...x: Parameters<typeof w.b.chain.send>) => (await g.pass(), w.b.chain.send(...x)) }) }), w.tab()]
  const j = await a.fund('500')
  w.advance(3 * 60 * MIN)
  await a.svc.tick()
  await a.ui.perpsJob({ id: j.id, action: 'gasDropVault' })
  const one = a.ui.perpsJob({ id: j.id, action: 'refund' })
  await g.here
  await assert.rejects(b.ui.perpsJob({ id: j.id, action: 'refund' }), /being worked on/)
  g.go()
  await one
  await assert.rejects(b.ui.perpsJob({ id: j.id, action: 'refund' }), /not possible/)
  assert.deepEqual(w.b.chain.calls.map((x) => x.fn), ['refund'])
})

test('the end of a session: once, with every dex the other tab traded on, and no order slips in', async () => {
  const w = world()
  const g = gate()
  let slow = false
  const a = w.tab({
    fetch: (async (u: string, i?: RequestInit) => {
      if (slow && /"frontendOpenOrders"/.test(String(i?.body ?? ''))) await g.pass()
      return w.b.fetch(u, i)
    }) as typeof fetch,
  })
  const b = w.tab()
  await a.fund('1000')
  await w.deliver(a)
  await a.ui.perpsStatus({ balances: true }) // tab A has its trader from before
  await b.ui.perpsOrder({ coin: 'xyz:TSLA', side: 'buy', type: 'market', size: '50', sizeIn: 'usd', leverage: 2 })
  const acct = w.b.hl.acct(perpsAccount(keys, 0).address)
  assert.equal(acct.perp.xyz.positions.size, 1)
  slow = true
  const ending = a.ui.perpsEndSession({ timing: 'private' })
  await g.here
  await assert.rejects(b.ui.perpsOrder({ coin: 'ETH', side: 'buy', type: 'market', size: '20', sizeIn: 'usd' }), /being ended/)
  await assert.rejects(b.ui.perpsEndSession({}), /being ended/)
  g.go()
  const r = await ending
  assert.equal(acct.perp.xyz.positions.size, 0, 'the position on the other dex is closed')
  assert.ok(Math.abs(acct.perp.xyz.usdc) < 0.01, 'and its margin is back')
  await assert.rejects(b.ui.perpsEndSession({}), /No active session/)
  await assert.rejects(b.ui.perpsOrder({ coin: 'ETH', side: 'buy', type: 'market', size: '20', sizeIn: 'usd' }), /No active one-time account/)
  const s = await w.stored()
  assert.deepEqual(s.jobs.filter((j: any) => j.kind === 'return').map((j: any) => j.id), [r.job.id])
  assert.equal(s.book.accounts[0].state, 'closing')
})

test('a funding that starts while the other tab ends the session: the account stays open', async () => {
  const w = world()
  const g = gate()
  let slow = false
  const a = w.tab({
    fetch: (async (u: string, i?: RequestInit) => {
      if (slow && /"frontendOpenOrders"/.test(String(i?.body ?? ''))) await g.pass()
      return w.b.fetch(u, i)
    }) as typeof fetch,
  })
  const b = w.tab()
  await a.fund('1000')
  await w.deliver(a)
  slow = true
  const ending = a.ui.perpsEndSession({})
  await g.here
  await b.fund('500')
  g.go()
  await assert.rejects(ending, /still on its way/)
  const x = await b.see()
  assert.equal(x.active.index, 0)
  assert.equal(x.active.funded, '1500')
})

test('the leverage of an order is the one it was placed with, whatever the other tab set since', async () => {
  const w = world()
  const [a, b] = [w.tab(), w.tab()]
  await a.fund('1000')
  await w.deliver(a)
  const order = (t: typeof a, leverage: number) => t.ui.perpsOrder({ coin: 'ETH', side: 'buy', type: 'market', size: '20', sizeIn: 'usd', leverage })
  const now = () => w.b.hl.acct(perpsAccount(keys, 0).address).leverage.get('ETH')?.leverage
  await order(a, 3)
  await order(b, 10)
  assert.equal(now(), 10)
  await order(a, 3)
  assert.equal(now(), 3)
})

test('"Find my accounts": a lost account comes back, a returned one only when it holds more than dust', async () => {
  const w = world()
  const t = w.tab()
  await t.fund('500')
  await w.deliver(t)
  const lost = await w.stored()
  // what a page of an older version left behind: the account and its transfer are gone
  await w.put({ ...lost, book: { ...lost.book, nextIndex: 0, accounts: [] }, jobs: [], funded: {} })
  assert.equal((await t.see()).active, null)
  assert.deepEqual((await t.ui.perpsRecover()).added.map((x: any) => x.index), [0])
  assert.equal((await t.see()).active.index, 0)
  const acct = w.b.hl.acct(perpsAccount(keys, 0).address)
  for (const [left, state] of [[0.4, 'returned'], [40, 'open']] as const) {
    const s = await w.stored()
    s.book.accounts[0].state = 'returned'
    await w.put(s)
    acct.perp[''].usdc = left
    const r = await t.ui.perpsRecover()
    assert.equal((await w.stored()).book.accounts[0].state, state)
    assert.equal(r.reopened.length, state === 'open' ? 1 : 0)
  }
})

test('the record of live users (perps.v1 as 481869b writes it) loads and keeps working', async () => {
  const w = world()
  const address = perpsAccount(keys, 0).address
  const at = Date.now() - 60 * MIN
  const old = {
    v: 1,
    book: { version: 1, mode: 'perSession', nextIndex: 1, accounts: [{ index: 0, address, purpose: 'session', dexes: ['xyz'], openedAt: at, state: 'open' }] },
    transfers: { 0: 2 },
    funded: { 0: '500000000' },
    live: { 0: true },
    jobs: [{
      id: 'aaaaaaaaaaaaaaaa', kind: 'fund', accountIndex: 0, account: address, transferIndex: 1, amount: '500000000', stage: 'ready', createdAt: at, updatedAt: at,
      plannedAt: Math.floor(at / 1000), minArrival: '489245400', expected: '499230000', baseline: '0', keeperState: 'done',
    }],
  }
  await w.put(old)
  w.b.hl.credit(address, 499.23)
  const t = w.tab()
  const s = await t.see()
  assert.deepEqual([s.active.index, s.active.funded, s.active.dexes, s.jobs[0].stage], [0, '500', ['xyz'], 'ready'])
  assert.deepEqual(await w.stored(), old, 'looking changes nothing')
  await t.ui.perpsReturn({ amount: '100' })
  const now = await w.stored()
  assert.deepEqual({ ...now, jobs: now.jobs.slice(0, 1) }, old, 'the same format; only the new transfer is added')
  assert.equal(now.jobs.length, 2)
})

test('without a way to keep other tabs out, nothing new is funded; what is out there can be brought back', async () => {
  const w = world()
  await w.tab().fund('500')
  await w.deliver(w.tab())
  const t = w.tab({ exclusive: false })
  assert.equal((await t.see()).funding.ok, false)
  await assert.rejects(t.fund('100'), /Web Locks/)
  await t.ui.perpsReturn({ amount: '100', timing: 'now' })
  assert.equal(w.returnsSent(), 1)
})
