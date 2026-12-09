/**
 * Perps: every account that holds funds can be reached, and a return that fails gets the money home. Same simulated backend as
 * perps.test.ts.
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
const KEY = 'perps.v1.99901'
const A = (i: number) => perpsAccount(keys, i).address
const never = () => new Promise<never>(() => {})

type Answer = (url: string, init: RequestInit | undefined, go: () => Promise<Response>) => Promise<Response>

function world() {
  const b = fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  const inner = new MemoryStore()
  const raw = new EncryptedStore(inner, keys)
  let off = 0
  b.hl.now = () => Date.now() + off
  const w = {
    b,
    /** stands between the wallet and all services */
    net: undefined as Answer | undefined,
    quotes: 0,
    tab: (o: { net?: Answer } = {}) => {
      const f = (async (u: string, i?: RequestInit) => {
        if (/bridge\/quote/.test(String(u))) w.quotes++
        const net = o.net ?? w.net
        return net ? net(String(u), i, () => b.fetch(u, i)) : b.fetch(u, i)
      }) as typeof fetch
      return new PerpsService({
        keys, store: new EncryptedStore(inner, keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
        deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: f,
        now: () => Date.now() + off, returnDelay: { minMs: MIN, maxMs: 2 * MIN }, scanPace: { weight: 1e9 },
      })
    },
    advance: (ms: number) => void (off += ms),
    stored: async () => JSON.parse((await raw.get(KEY)) ?? 'null'),
    put: (s: unknown) => raw.set(KEY, JSON.stringify(s)),
    /** the store as it is after `fn` changed it */
    edit: async (fn: (s: any) => void) => {
      const s = await w.stored()
      fn(s)
      await w.put(s)
    },
    /** returns that Hyperliquid carried out */
    left: (i = 0) => b.hl.acct(A(i)).ledger.filter((e) => e.delta.nonce !== undefined).length,
    usdc: (i = 0) => b.hl.acct(A(i)).perp[''].usdc,
    /** minutes go by with a page open */
    pass: async (t: PerpsService, minutes: number, step = 1) => {
      for (let m = 0; m < minutes; m += step) {
        off += step * MIN
        b.keeper.run()
        await t.tick()
      }
    },
    funded: async (amount = '1000') => {
      const t = w.tab()
      await t.fund((await t.fundQuote(amount)).id)
      b.keeper.run()
      await t.tick()
      return t
    },
  }
  return w
}

const body = (i?: RequestInit) => String(i?.body ?? '')
const isSend = (u: string, i?: RequestInit) => /\/exchange$/.test(u) && /sendAsset/.test(body(i))
const quoteDown: Answer = async (u, _i, go) => (/bridge\/quote/.test(u) ? new Response('{"error":"down"}', { status: 503 }) : go())
const job = async (t: PerpsService, id: string) => (await t.status()).jobs.find((x) => x.id === id) as any
const state = async (w: ReturnType<typeof world>, i = 0) => (await w.stored()).book.accounts.find((a: any) => a.index === i)?.state

// ------------------------------------------------------------------ which account is shown

test('"Find my accounts" never takes the account in use away: dust is not opened, its position can be closed', async () => {
  const w = world()
  for (const i of [0, 1, 2]) w.b.hl.credit(A(i), 0.3)
  const t = await w.funded()
  await t.order({ coin: 'ETH', side: 'buy', type: 'market', size: '500', sizeIn: 'usd', leverage: 10 })
  assert.equal((await t.status()).active!.index, 3)
  const r = await t.recover()
  assert.deepEqual(r.added.map((a) => [a.index, a.state]), [[0, 'returned'], [1, 'returned'], [2, 'returned']])
  assert.equal((await t.status()).active!.index, 3)
  await t.closePosition('ETH')
  assert.equal(w.b.hl.acct(A(3)).perp[''].positions.size, 0)
})

test('"Find my accounts" finds real money on a lower index: the account in use stays, the other one can be switched to', async () => {
  const w = world()
  w.b.hl.credit(A(0), 250)
  const t = await w.funded()
  assert.equal((await t.status()).active!.index, 1)
  assert.deepEqual((await t.recover()).added.map((a) => [a.index, a.state]), [[0, 'open']])
  let st = await t.status()
  assert.deepEqual([st.active!.index, st.others.map((o) => [o.index, o.state])], [1, [[0, 'open']]])
  // the same in a page that opens later
  assert.equal((await w.tab().status()).active!.index, 1)
  await t.select(0)
  st = await w.tab().status({ balances: true })
  assert.deepEqual([st.active!.index, (st.summary as any).accountValueUsd], [0, 250])
  await assert.rejects(t.select(7), /not open/)
  // its session ends: the other one is shown again
  await t.endSession({ timing: 'now' })
  assert.equal((await t.status()).active!.index, 1)
})

test('several accounts found in a new browser: positions or orders first, then the largest; all can be reached', async () => {
  for (const what of ['position', 'order'] as const) {
    const w = world()
    w.b.hl.credit(A(0), 40)
    w.b.hl.credit(A(1), 900)
    w.b.hl.credit(A(2), 120)
    const other = w.tab()
    // another install trades on #2
    await w.put({ v: 1, book: { version: 1, mode: 'perSession', nextIndex: 3, accounts: [{ index: 2, address: A(2), purpose: 'session', dexes: [], openedAt: 1, state: 'open' }] }, funded: {}, jobs: [] })
    await other.order({ coin: 'ETH', side: 'buy', size: '50', sizeIn: 'usd', leverage: 5, ...(what === 'position' ? { type: 'market' as const } : { type: 'limit' as const, price: '1000' }) })
    await w.put({ v: 1, book: { version: 1, mode: 'perSession', nextIndex: 0, accounts: [] }, funded: {}, jobs: [] })
    const t = w.tab()
    await t.recover()
    const seen = []
    for (let a = (await t.status()).active; a; a = (await t.status()).active) {
      seen.push(a.index)
      await t.endSession({ timing: 'now' })
    }
    assert.deepEqual(seen, [2, 1, 0], what)
    await w.pass(t, 3)
    for (const i of [0, 1, 2]) assert.ok(w.usdc(i) < 1, `#${i} is home`)
  }
})

// ------------------------------------------------------------------ a return that fails

test('end of session while the quote service is down: it is sent by itself once the service is back', async () => {
  const w = world()
  const t = await w.funded()
  w.net = quoteDown
  const { job: j } = await t.endSession({ timing: 'now' })
  assert.deepEqual([j!.stage, (await job(t, j!.id)).auto, await state(w)], ['retry', true, 'closing'])
  assert.match(j!.error!, /^Not sent: /)
  // it is not asked all the time
  const before = w.quotes
  for (let i = 0; i < 360; i++) {
    w.advance(10_000)
    await t.tick()
  }
  assert.ok(w.quotes - before <= 6, `${w.quotes - before} quotes in an hour`)
  assert.ok(w.quotes - before >= 4)
  // the search does not call it missing
  const r = await t.recover()
  assert.deepEqual([r.added, r.reopened, r.returning.map((a) => a.index)], [[], [], [0]])
  w.net = undefined
  await w.pass(t, 70, 5)
  assert.deepEqual([(await job(t, j!.id)).stage, w.left(), await state(w)], ['done', 1, 'returned'])
  assert.ok(w.usdc() < 0.01)
})

test('two tabs try the failed return again: it leaves once', async () => {
  const w = world()
  const t = await w.funded()
  w.net = quoteDown
  await t.endSession({ timing: 'now' })
  w.net = undefined
  const u = w.tab()
  w.advance(5 * MIN)
  await Promise.all([t.tick(), u.tick()])
  await Promise.all([t.tick(), u.tick()])
  assert.equal(w.left(), 1)
})

/** what 481869b leaves behind when the quote service is down at the end of a session */
const stuck = (s: any) => {
  const j = s.jobs.find((x: any) => x.kind === 'return')
  for (const k of ['submitted', 'tries', 'retryAt', 'nonce', 'sentAt']) delete j[k]
  return j
}

test('a user whose ended session is stuck since the last version: the money comes home, only its own account is asked for', async () => {
  const w = world()
  const t = await w.funded()
  w.net = quoteDown
  const { job: j } = await t.endSession({ timing: 'now' })
  await w.edit(stuck)
  w.advance(24 * 60 * MIN)
  const asked = new Set<string>()
  w.net = async (u, i, go) => {
    const user = /"user":"(0x[0-9a-fA-F]{40})"/.exec(body(i))?.[1]
    if (user) asked.add(user.toLowerCase())
    return go()
  }
  const n = w.tab()
  const st = await n.status()
  assert.equal(st.jobs.find((x) => x.id === j!.id)!.stage, 'sent', 'sent with the first look at the page')
  await w.pass(n, 2)
  assert.deepEqual([(await job(n, j!.id)).stage, w.left(), await state(w)], ['done', 1, 'returned'])
  assert.deepEqual([...asked], [A(0).toLowerCase()])
})

test('a return of the last version that did leave, whatever its record says, is not repeated', async () => {
  const w = world()
  const t = await w.funded()
  const relay = w.b.hl.onRelayDeposit
  w.b.hl.onRelayDeposit = () => {} // on its way
  const { job: j } = await t.endSession({ timing: 'now' })
  await w.edit((s) => Object.assign(stuck(s), { stage: 'retry' }))
  w.b.hl.credit(A(0), 2_000) // enough for another one
  w.b.hl.onRelayDeposit = relay
  const n = w.tab()
  await n.tick()
  assert.deepEqual([(await job(n, j!.id)).stage, w.left()], ['sent', 1])
})

test('an ended session whose return is not on record any more is open again; one that is empty is returned', async () => {
  for (const [left, is] of [[998, 'open'], [0.4, 'returned']] as const) {
    const w = world()
    const t = await w.funded()
    await w.edit((s) => {
      s.book.accounts[0].state = 'closing'
      s.jobs = []
    })
    w.b.hl.acct(A(0)).perp[''].usdc = left
    await t.tick()
    assert.equal(await state(w), is)
    assert.equal((await t.status()).active?.index, is === 'open' ? 0 : undefined)
  }
})

test('no answer from Hyperliquid: not called refused, never repeated by itself, and Retry asks the ledger first', async () => {
  for (const delivered of [true, false]) {
    const w = world()
    const t = await w.funded()
    w.b.hl.onRelayDeposit = () => {} // and the bridge is slow
    w.net = async (u, i, go) => {
      if (!isSend(u, i)) return go()
      if (delivered) await go()
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    const j = await t.returnFunds({ amount: '100', timing: 'now' })
    assert.equal(j.stage, 'retry')
    assert.match(j.error!, /may have gone through/)
    assert.doesNotMatch(j.error!, /refused/)
    w.net = undefined
    const usdc = w.usdc()
    if (!delivered) await assert.rejects(t.jobAction(j.id, 'retry'), /Wait two minutes/)
    await w.pass(t, 20)
    assert.equal((await job(t, j.id)).auto, undefined)
    assert.equal(w.left(), delivered ? 1 : 0, 'not repeated by itself')
    const r = (await t.jobAction(j.id, 'retry')) as any
    assert.equal(r.stage, 'sent')
    assert.equal(r.id === j.id, delivered, 'the same transfer if it went through, a new one if not')
    assert.equal(w.left(), 1)
    assert.ok(Math.abs(usdc - w.usdc() - (delivered ? 0 : 100)) < 1e-6)
  }
})

test('refused by Hyperliquid: says so, waits for the user, and "Find my accounts" opens the account again', async () => {
  const w = world()
  const t = await w.funded()
  w.net = async (u, i, go) => (isSend(u, i) ? new Response('{"status":"err","response":"Insufficient balance"}', { status: 200 }) : go())
  const { job: j } = await t.endSession({ timing: 'now' })
  assert.match(j!.error!, /^Hyperliquid refused the transfer: .*Insufficient balance/)
  w.net = undefined
  await w.pass(t, 10)
  assert.deepEqual([w.left(), await state(w), (await job(t, j!.id)).actions], [0, 'closing', ['retry', 'cancel']])
  assert.deepEqual((await t.recover()).reopened.map((a) => a.index), [0])
  assert.equal((await t.status()).active!.index, 0)
  // ended again: one return for everything, and the refused one is done with
  const again = await t.endSession({ timing: 'now' })
  await w.pass(t, 3)
  assert.deepEqual([(await job(t, again.job!.id)).stage, (await job(t, j!.id)).retired, w.left(), await state(w)], ['done', true, 1, 'returned'])
  assert.ok(w.usdc() < 0.01)
})

test('a part of the balance: tried again for an hour, then it waits for the user; never more than the account holds', async () => {
  const w = world()
  const t = await w.funded()
  w.net = quoteDown
  const j = await t.returnFunds({ amount: '100', timing: 'now' })
  assert.ok((await job(t, j.id)).auto)
  await assert.rejects(t.returnFunds({ amount: '950' }), /Only 898/, 'it is still going to leave')
  await w.pass(t, 130, 5)
  assert.equal((await job(t, j.id)).auto, undefined)
  w.net = undefined
  await w.pass(t, 24 * 60, 120)
  assert.equal(w.left(), 0, 'not days later, out of an account in use')
  assert.deepEqual((await job(t, j.id)).actions, ['retry', 'cancel'])
  assert.equal(((await t.jobAction(j.id, 'retry')) as any).stage, 'sent')

  const k = await t.returnFunds({ amount: '200' })
  w.b.hl.acct(A(0)).perp[''].usdc = 50 // lost in a trade
  await w.pass(t, 5)
  assert.deepEqual([(await job(t, k.id)).stage, (await job(t, k.id)).auto], ['retry', undefined])
  assert.equal((await t.returnFunds({ amount: '20', timing: 'now' })).stage, 'sent', 'it holds nothing back')
  const end = await t.endSession({ timing: 'now' })
  assert.equal(end.job!.amount, '30000000')
  await w.pass(t, 3)
  assert.deepEqual([w.usdc() < 0.01, await state(w)], [true, 'returned'])
})

test('the tab is closed while it sends: what was not handed over yet is sent by itself', async () => {
  const w = world()
  await w.funded()
  let there = () => {}
  const here = new Promise<void>((r) => (there = r))
  const dying = w.tab({ net: async (u, i, go) => (/\/v1\/jobs$/.test(u) && i?.method === 'POST' ? (there(), never()) : go()) })
  // the lease of a closed tab ends with it: here the record is what it leaves behind
  void dying.returnFunds({ amount: '100', timing: 'now' }).catch(() => {})
  await here
  const s = await w.stored()
  assert.deepEqual([s.jobs[1].stage, s.jobs[1].submitted], ['sending', false])
  const x = world()
  await x.funded()
  await x.put(s)
  const t = x.tab()
  await x.pass(t, 5)
  assert.deepEqual([(await t.status()).jobs.map((j) => j.stage).sort(), x.left()], [['done', 'ready'], 1])
})

test('a return that left as its tab was closed is not taken off twice when the session ends', async () => {
  for (const delivered of [true, false]) {
    const w = world()
    const t = await w.funded()
    const j = await t.returnFunds({ amount: '100', timing: 'now' })
    assert.equal(j.stage, 'sent')
    // closed before the answer came
    await w.edit((s) => Object.assign(s.jobs.find((q: any) => q.id === j.id), { stage: 'sending', submitted: true, updatedAt: Date.now() }))
    if (!delivered) {
      const a = w.b.hl.acct(A(0))
      a.ledger.pop()
      a.perp[''].usdc += 100
      for (const k of w.b.chain.usdc.keys()) w.b.chain.usdc.set(k, 0n)
    }
    const n = w.tab()
    const r = await n.endSession({ timing: 'now' })
    assert.ok(w.usdc() < 0.01, `everything left (${w.usdc()})`)
    assert.ok(Math.abs(Number(r.job!.amount) / 1e6 - (delivered ? 898.48 : 998.48)) < 0.01, r.job!.amount)
    await w.pass(n, 3)
    assert.equal(await state(w), 'returned')
  }
})

// ------------------------------------------------------------------ other dexes

test('money on a HIP-3 dex that is not on record: found, shown, closed and returned', async () => {
  for (const main of [0, 0.004, 400]) {
    const w = world()
    const t = await w.funded()
    await t.order({ coin: 'xyz:TSLA', side: 'buy', type: 'market', size: '500', sizeIn: 'usd', leverage: 2 })
    const a = w.b.hl.acct(A(0))
    a.perp.xyz.usdc += a.perp[''].usdc - main
    a.perp[''].usdc = main
    await w.edit((s) => Object.assign(s, { book: { ...s.book, nextIndex: 0, accounts: [] }, jobs: [], funded: {} }))
    const n = w.tab()
    assert.deepEqual((await n.recover()).added.map((x) => x.state), ['open'])
    const st = await n.status({ balances: true })
    assert.deepEqual(st.active!.dexes, ['xyz'])
    assert.ok(Math.abs((st.summary as any).accountValueUsd - 998.36) < 0.1)
    const r = await n.endSession({ timing: 'now' })
    assert.deepEqual([r.closed, r.job!.stage, a.perp.xyz.positions.size], [1, 'sent', 0])
    assert.ok(a.perp.xyz.usdc < 0.01 && a.perp[''].usdc < 0.01)
  }
})

test('the end of a session closes a dex that is not on record, and does not end while money is left there', async () => {
  const w = world()
  const t = await w.funded()
  await t.order({ coin: 'xyz:TSLA', side: 'buy', type: 'market', size: '500', sizeIn: 'usd', leverage: 2 })
  await w.edit((s) => (s.book.accounts[0].dexes = [])) // as an account that the last version found
  w.net = async (u, i, go) => (isSend(u, i) && /"sourceDex":"xyz"/.test(body(i)) ? new Response('{"status":"err","response":"busy"}', { status: 200 }) : go())
  const n = w.tab()
  await assert.rejects(n.endSession({ timing: 'now' }), /back from xyz/)
  assert.deepEqual([await state(w), (await n.status()).active!.index], ['open', 0])
  w.net = undefined
  await n.endSession({ timing: 'now' })
  const a = w.b.hl.acct(A(0))
  assert.deepEqual([a.perp.xyz.positions.size, a.perp.xyz.usdc < 0.01, w.usdc() < 0.01], [0, true, true])
})

test('an ended session is not called returned while a dex that is not on record holds money', async () => {
  const w = world()
  const t = await w.funded()
  const { job: j } = await t.endSession({ timing: 'private' })
  w.b.hl.acct(A(0)).perp.xyz.usdc = 60
  await w.pass(t, 5)
  assert.equal((await job(t, j!.id)).stage, 'done')
  const st = await t.status()
  assert.deepEqual([st.active!.index, st.active!.dexes], [0, ['xyz']])
})
