/**
 * Client-side orders in the SITE wallet worker (src/siteConnect.ts SiteOrders + SiteConnect wiring): the page's
 * allowlisted `orders*` methods, form validation, the engine per wallet (selected one runs, others stop, lock stops
 * all), events to the page without levels or amounts, orders at rest only in the wallet's EncryptedStore.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EncryptedStore, MemoryStore } from '@sotto/client'
import type { Address } from 'viem'

import { Keyring } from '../src/keyring'
import { MemoryKV } from '../src/kv'
import type { NetworkConfig } from '../src/networkTypes'
import { OrderEngine, walletExecutor, walletPriceFeed, type OrderEvent, type OrderWallet } from '../src/orders'
import { orderFormOf, SiteConnect, SiteOrders, SITE_ORDER_METHODS, siteOrdersKey, type SiteOrdersScope, type SiteOrderView } from '../src/siteConnect'
import { parseOrderForm, OrderFormError } from '../src/orderForm'

const kdf = { N: 1024, r: 8, p: 1 }
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MEME = '0x1111111111111111111111111111111111111111' as Address
const PHRASE_A = 'test test test test test test test test test test test junk'
const PHRASE_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

async function ringOf(phrase: string) {
  const r = new Keyring(new MemoryKV(), { kdf })
  await r.create(phrase, 'pw-123456')
  return r
}

/** a fake private wallet: a settable price (WHYPE per MEME) and a log of what was submitted */
function fakeWallet() {
  const st = { price: 0.004 as number | null, calls: [] as string[] }
  const w: OrderWallet = {
    quote: async (_i, _o, amountIn) => ({ amountIn, route: 'r', amountOut: st.price === null ? 0n : BigInt(Math.round(Number(amountIn) / st.price)) }),
    swap: async (i, o, amount) => {
      st.calls.push(`swap ${i}->${o} ${amount}`)
      return { hash: `0x${'a'.repeat(64)}` }
    },
    sellFast: async (t, bps) => {
      st.calls.push(`sellFast ${t} ${bps}`)
      return { hash: `0x${'b'.repeat(64)}` }
    },
    unshieldTimed: async (t, amount, to) => {
      st.calls.push(`unshield ${t} ${amount} ${to ?? 'fresh'}`)
      return { hash: `0x${'c'.repeat(64)}` }
    },
    balances: async () => [],
  }
  return { st, w }
}

async function harness(intervalMs = 0) {
  const raw = new Map<string, string>()
  const store = { get: async (k: string) => raw.get(k) ?? null, set: async (k: string, v: string) => void raw.set(k, v), delete: async (k: string) => void raw.delete(k) }
  const rings = { A: await ringOf(PHRASE_A), B: await ringOf(PHRASE_B) }
  const state = { selected: 'A' as 'A' | 'B' | null }
  const notes: unknown[] = []
  const created: string[] = []
  const fw = fakeWallet()
  const decimals = async () => 18
  const orders = new SiteOrders({
    scope: () => (state.selected ? { key: `99901:${state.selected}`, payToken: WHYPE } : { unavailable: 'Orders are paused while the wallet is locked: unlock to run them.', locked: true }),
    engine: (scope: SiteOrdersScope, onEvent: (e: OrderEvent) => void) => {
      created.push(scope.key)
      const ring = scope.key.endsWith('A') ? rings.A : rings.B
      return new OrderEngine({
        store: new EncryptedStore(store, ring.sottoKeys()),
        key: siteOrdersKey(99901),
        feed: walletPriceFeed(fw.w, { decimals }),
        executor: walletExecutor(fw.w),
        defaultPayToken: WHYPE,
        jitterMs: { min: 0, max: 0 },
        onEvent,
      })
    },
    tokenInfo: async (t) => (t.toLowerCase() === WHYPE.toLowerCase() ? { symbol: 'WHYPE', decimals: 18 } : { symbol: 'MEME', decimals: 18 }),
    price: (scope, token) => walletPriceFeed(fw.w, { decimals }).price(token, scope.payToken),
    notify: (m) => notes.push(m),
    autoLockMinutes: () => 15,
    intervalMs,
  })
  return { orders, raw, state, notes, created, fw, rings }
}

const limitForm = { kind: 'limit-buy', token: MEME, amount: '0.5', maxPrice: '0.002' }

test('only the allowlisted order methods run; unknown ones are refused before anything happens', async () => {
  const { orders, created } = await harness()
  for (const m of ['ordersExport', 'create', 'sotto_getBalances', '__proto__', 'constructor']) {
    await assert.rejects(orders.handle({ method: m }), /unknown method/)
  }
  assert.equal(created.length, 0, 'no engine was even built')
  assert.deepEqual([...SITE_ORDER_METHODS].sort(), ['ordersCancel', 'ordersClear', 'ordersCreate', 'ordersList', 'ordersPause', 'ordersPrice', 'ordersResume', 'ordersStatus'])
})

test('locked: status says so (with the run note), the rest refuses', async () => {
  const { orders, state } = await harness()
  state.selected = null
  const st = (await orders.handle({ method: 'ordersStatus' })) as { available: boolean; locked: boolean; note: string; autoLockMinutes: number }
  assert.deepEqual([st.available, st.locked, st.autoLockMinutes], [false, true, 15])
  assert.match(st.note, /this device only/)
  await assert.rejects(orders.handle({ method: 'ordersList' }), /locked/)
  await assert.rejects(orders.handle({ method: 'ordersCreate', params: { form: limitForm } }), /locked/)
})

test('create from the form, list, pause / resume / cancel, clear; ids and forms validated; events carry {event, id} only', async () => {
  const { orders, notes } = await harness()
  const st = (await orders.handle({ method: 'ordersStatus' })) as { available: boolean; payToken: string }
  assert.deepEqual([st.available, st.payToken], [true, WHYPE])

  const v = (await orders.handle({ method: 'ordersCreate', params: { form: limitForm } })) as SiteOrderView
  assert.equal(v.kind, 'limit-buy')
  assert.equal(v.line, 'Buy 0.5 WHYPE at ≤ 0.002')
  assert.deepEqual([v.status, v.canPause, v.canCancel, v.side, v.symbol], ['active', true, true, 'buy', 'MEME'])

  const list = (await orders.handle({ method: 'ordersList' })) as { open: SiteOrderView[]; closed: SiteOrderView[] }
  assert.deepEqual([list.open.length, list.closed.length], [1, 0])

  assert.equal(((await orders.handle({ method: 'ordersPause', params: { id: v.id } })) as SiteOrderView).status, 'paused')
  assert.equal(((await orders.handle({ method: 'ordersResume', params: { id: v.id } })) as SiteOrderView).status, 'active')
  assert.equal(((await orders.handle({ method: 'ordersCancel', params: { id: v.id } })) as SiteOrderView).status, 'cancelled')
  await assert.rejects(orders.handle({ method: 'ordersCancel', params: { id: v.id } }), /already cancelled/)
  await assert.rejects(orders.handle({ method: 'ordersCancel', params: { id: 'ord-zzzzzzzzzz' } }), /no longer exists/)
  for (const id of [undefined, 42, 'x', 'ord-', `ord-${'a'.repeat(40)}`, { toString: () => v.id }]) {
    await assert.rejects(orders.handle({ method: 'ordersPause', params: { id } }), /unknown order/)
  }
  assert.deepEqual(await orders.handle({ method: 'ordersClear' }), { cleared: 1 })

  // readable form errors (one sentence), never a crash
  await assert.rejects(orders.handle({ method: 'ordersCreate', params: { form: { ...limitForm, kind: 'margin' } } }), /Choose a kind of order/)
  await assert.rejects(orders.handle({ method: 'ordersCreate', params: { form: { ...limitForm, token: 'nope' } } }), /address/)
  await assert.rejects(orders.handle({ method: 'ordersCreate', params: { form: { ...limitForm, token: WHYPE } } }), /other than WHYPE/)
  await assert.rejects(orders.handle({ method: 'ordersCreate', params: { form: { ...limitForm, amount: '-1' } } }), /number/)
  await assert.rejects(orders.handle({ method: 'ordersCreate', params: { form: null } }), /Choose a kind/)

  // what the page heard: event names and ids, nothing else
  assert.ok(notes.length >= 4)
  for (const n of notes) {
    assert.deepEqual(Object.keys(n as object).sort(), ['event', 'id'])
    assert.doesNotMatch(JSON.stringify(n), /0\.5|0\.002|500000000000000000/)
  }
})

test('exit with relative levels uses the current price; refuses a stop-loss above it', async () => {
  const { orders } = await harness()
  const v = (await orders.handle({ method: 'ordersCreate', params: { form: { kind: 'exit', token: MEME, takeProfit: '+100%', stopLoss: '-50%', sellPct: '50' } } })) as SiteOrderView
  assert.equal(v.line, 'TP 0.008 · SL 0.002 · sell 50 %')
  await assert.rejects(orders.handle({ method: 'ordersCreate', params: { form: { kind: 'exit', token: MEME, stopLoss: '0.01' } } }), /at or above the current price/)
  const p = (await orders.handle({ method: 'ordersPrice', params: { token: MEME } })) as { price: number; symbol: string; paySymbol: string }
  assert.deepEqual([p.price, p.symbol, p.paySymbol], [0.004, 'MEME', 'WHYPE'])
})

test('a limit buy fires once the price drops: one ordinary private swap of the order amount', async () => {
  const { orders, fw } = await harness()
  await orders.handle({ method: 'ordersCreate', params: { form: limitForm } })
  const c = await orders.current()
  assert.ok(!('unavailable' in c))
  await new Promise((r) => setTimeout(r, 20)) // the first check, started by create, is over
  await c.engine.tick()
  assert.deepEqual(fw.st.calls, [], 'price above the limit: nothing')
  fw.st.price = 0.0015
  await c.engine.tick()
  await c.engine.tick()
  assert.deepEqual(fw.st.calls, [`swap ${WHYPE}->${MEME} 500000000000000000`])
  const list = (await orders.handle({ method: 'ordersList' })) as { open: SiteOrderView[]; closed: SiteOrderView[] }
  assert.equal(list.closed[0].status, 'done')
  assert.equal(list.closed[0].fills[0].amount, '0.5 WHYPE')
  assert.equal(list.closed[0].fills[0].hash, `0x${'a'.repeat(64)}`)
})

test('one engine per wallet: switching stops the other, switching back reloads its orders; lock stops all', async () => {
  const { orders, state, created } = await harness()
  await orders.handle({ method: 'ordersCreate', params: { form: limitForm } })
  state.selected = 'B'
  orders.settle()
  const b = (await orders.handle({ method: 'ordersList' })) as { open: SiteOrderView[] }
  assert.equal(b.open.length, 0, "B does not see A's orders")
  state.selected = 'A'
  const a = (await orders.handle({ method: 'ordersList' })) as { open: SiteOrderView[] }
  assert.equal(a.open.length, 1, "A's order waited in its encrypted store")
  assert.deepEqual(created, ['99901:A', '99901:B', '99901:A'])
  orders.stopAll()
  assert.equal(orders.running, 0)
})

test('the loop runs while unlocked (engine.start) and stops on lock', async () => {
  const h = await harness(60_000)
  const orders = h.orders
  const c = await orders.current()
  assert.ok(!('unavailable' in c) && c.engine.isRunning)
  assert.equal(orders.running, 1)
  h.state.selected = null
  orders.settle()
  assert.equal(orders.running, 0)
  assert.ok(!c.engine.isRunning)
})

test('orders at rest: only ciphertext in the device store, under the wallet namespace', async () => {
  const { orders, raw } = await harness()
  await orders.handle({ method: 'ordersCreate', params: { form: { ...limitForm, label: 'moonbag' } } })
  assert.equal(raw.size, 1)
  const [[k, v]] = [...raw]
  assert.ok(k.endsWith(siteOrdersKey(99901)) && k !== siteOrdersKey(99901), 'namespaced per wallet')
  assert.doesNotMatch(k + v, /moonbag|limit-buy|0\.002|1111111111111111111111111111111111111111/)
})

test('the page form is sanitised before parsing: unknown fields dropped, sizes bounded, durations shaped', () => {
  const f = orderFormOf({ kind: 'dca', token: MEME, amount: '1', every: { value: '1', unit: 'h' }, count: 3, extra: 'x', over: { value: '1', unit: 'y' }, label: 'z'.repeat(500), gasDrop: 'yes' })
  assert.deepEqual(f, { kind: 'dca', token: MEME, amount: '1', every: { value: '1', unit: 'h' }, count: '3', label: 'z'.repeat(120) })
  assert.throws(() => orderFormOf({ kind: 'nope' }), OrderFormError)
  const spec = parseOrderForm({ ...f, token: MEME }, { now: 0, tokenDecimals: 18, payDecimals: 18 })
  assert.equal(spec.kind, 'dca')
})

// ------------------------------------------------------------------ the SiteConnect wiring (no network calls)

const NET: NetworkConfig = {
  chainId: 99901, name: 'Elysium', rpcUrl: 'http://127.0.0.1:1', currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  tokens: [{ symbol: 'WHYPE', address: WHYPE, decimals: 18 }, { symbol: 'MEME', address: MEME, decimals: 18 }],
  builtin: true,
  private: { deployment: { vault: '0x1529da6884eF79aA8C585D91170c289931371aFc', WHYPE }, indexerUrl: 'http://127.0.0.1:1', relayerUrl: 'http://127.0.0.1:1' },
}

test('SiteConnect: orders per selected wallet, stored in its EncryptedStore; reset on lock stops them', async () => {
  const ring = await ringOf(PHRASE_A)
  const store = new MemoryStore()
  const events: { e: string; data: unknown }[] = []
  let current: Keyring | null = ring
  const sc = new SiteConnect({
    origin: 'http://localhost:3300', ring: () => current, network: NET, prover: { prove: async () => { throw new Error('no prover in tests') } } as never,
    store, approve: async () => true as never, emit: (e, data) => events.push({ e, data }), autoLockMinutes: () => 30, ordersIntervalMs: 0,
  })
  const st = (await sc.orders.handle({ method: 'ordersStatus' })) as { available: boolean; payToken: string; autoLockMinutes: number }
  assert.deepEqual([st.available, st.payToken, st.autoLockMinutes], [true, WHYPE, 30])
  const v = (await sc.orders.handle({ method: 'ordersCreate', params: { form: limitForm } })) as SiteOrderView
  assert.equal(v.line, 'Buy 0.5 WHYPE at ≤ 0.002')
  // the record is the wallet's EncryptedStore value, readable with its keys only
  const plain = await new EncryptedStore(store, ring.sottoKeys()).get(siteOrdersKey(99901))
  assert.ok(plain && plain.includes(v.id))
  const other = await new EncryptedStore(store, (await ringOf(PHRASE_B)).sottoKeys()).get(siteOrdersKey(99901))
  assert.equal(other, null)
  for (const x of events.filter((x) => x.e === 'orders')) assert.deepEqual(Object.keys(x.data as object).sort(), ['event', 'id'])
  current = null
  sc.reset()
  assert.equal(sc.orders.running, 0)
  const locked = (await sc.orders.handle({ method: 'ordersStatus' })) as { available: boolean; locked: boolean }
  assert.deepEqual([locked.available, locked.locked], [false, true])
})

/** an in-process Web Locks stand-in shared by "tabs": exclusive per name, abortable while waiting */
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>()
  return {
    request<T>(name: string, o: { signal?: AbortSignal }, cb: () => Promise<T> | T): Promise<T> {
      const prev = tails.get(name) ?? Promise.resolve()
      let release!: () => void
      const mine = new Promise<void>((r) => (release = r))
      tails.set(name, prev.then(() => mine))
      return prev.then(async () => {
        if (o.signal?.aborted) {
          release()
          throw new Error('aborted')
        }
        try {
          return await cb()
        } finally {
          release()
        }
      })
    },
  }
}

test('H3: two tabs on one wallet and one store never fire an order twice and never undo each other (cross-tab lock)', async () => {
  const raw = new Map<string, string>()
  const store = { get: async (k: string) => raw.get(k) ?? null, set: async (k: string, v: string) => void raw.set(k, v), delete: async (k: string) => void raw.delete(k) }
  const ring = await ringOf(PHRASE_A)
  const fw = fakeWallet()
  const locks = fakeLocks()
  const tab = () => new SiteOrders({
    scope: () => ({ key: '99901:A', payToken: WHYPE }),
    engine: (scope: SiteOrdersScope, onEvent: (e: OrderEvent) => void) => new OrderEngine({
      store: new EncryptedStore(store, ring.sottoKeys()), key: siteOrdersKey(99901),
      feed: walletPriceFeed(fw.w, { decimals: async () => 18 }), executor: walletExecutor(fw.w),
      defaultPayToken: WHYPE, jitterMs: { min: 0, max: 0 }, confirmSamples: 1, onEvent,
      exclusive: (fn) => locks.request(`sotto-orders-${scope.key}`, {}, fn),
    }),
    tokenInfo: async () => ({ symbol: 'MEME', decimals: 18 }),
    price: async () => 0.004,
    notify: () => {},
    intervalMs: 0,
  })
  const [t1, t2] = [tab(), tab()]
  fw.st.price = 0.004
  await t1.handle({ method: 'ordersCreate', params: { form: { ...limitForm, maxPrice: '0.01' } } })
  const victim = (await t1.handle({ method: 'ordersCreate', params: { form: { ...limitForm, maxPrice: '0.0001' } } })) as SiteOrderView
  // both tabs run passes at the same time
  const e1 = (await t1.current()) as any
  const e2 = (await t2.current()) as any
  await Promise.all([e1.engine.tick(), e2.engine.tick(), e1.engine.tick(), e2.engine.tick()])
  assert.equal(fw.st.calls.filter((c) => c.startsWith('swap')).length, 1, 'fired once across both tabs')
  // a cancel in tab 2 survives a pass in tab 1 (tab 1 re-reads the store inside the lock)
  await t2.handle({ method: 'ordersCancel', params: { id: victim.id } })
  await e1.engine.tick()
  const l = (await t1.handle({ method: 'ordersList' })) as { open: SiteOrderView[] }
  assert.equal(l.open.length, 0)
})

test('N8: a read that started before a pass never swaps the map under it (the fill of the pass is kept)', async () => {
  const raw = new Map<string, string>()
  let hold = false
  let release: (() => void) | undefined
  const store = {
    get: async (k: string) => {
      const v = raw.get(k) ?? null // the value as it is when the read starts
      if (hold) {
        hold = false
        await new Promise<void>((r) => (release = r))
      }
      return v
    },
    set: async (k: string, v: string) => void raw.set(k, v),
  }
  const locks = fakeLocks()
  const e = new OrderEngine({
    store,
    feed: { price: async () => 0.5 },
    // the slow read's snapshot (order still active) arrives while the part is being submitted
    executor: { buy: async () => (buys++, release?.(), await new Promise((r) => setTimeout(r, 5)), { hash: '0xfill' }), sell: async () => ({ hash: '0x' }), withdraw: async () => ({ hash: '0x' }) },
    defaultPayToken: WHYPE, jitterMs: { min: 0, max: 0 }, confirmSamples: 1, exclusive: (fn) => locks.request('l', {}, fn),
  })
  let buys = 0
  const a = await e.create({ kind: 'limit-buy', token: MEME, amount: 1n, maxPrice: 1 })
  hold = true
  const read = e.list() // starts before the pass, its snapshot (order still active) arrives during the pass
  await new Promise((r) => setTimeout(r, 2))
  await e.tick()
  await read
  await e.tick()
  const stored = JSON.parse(raw.get('orders.v1')!)[0]
  assert.equal(stored.status, 'done', 'the fill was not overwritten by the old snapshot')
  assert.equal(buys, 1, 'bought exactly once')
  assert.equal(stored.fills.length, 1, 'filled exactly once')
  assert.equal((await e.get(a.id))!.status, 'done')
})

test('R4: the site wallet allocates fresh addresses under a Web Lock per wallet (sotto-fresh-<wallet>)', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/siteConnect.ts', import.meta.url), 'utf8')
  assert.match(src, /sotto-fresh-\$\{this\.d\.network\.chainId\}:\$\{ring\.privateAddress\(\)\}/)
  assert.match(src, /freshLock: <T>\(fn: \(\) => Promise<T>\) => locks\.request\(lockName, \{ mode: 'exclusive' \}, fn\)/)
  const pw = (await import('node:fs')).readFileSync(new URL('../src/privateWallet.ts', import.meta.url), 'utf8')
  assert.match(pw, /\.\.\.\(env\.freshLock \? \{ freshLock: env\.freshLock \} : \{\}\)/)
})
