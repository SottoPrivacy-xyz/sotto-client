/**
 * Client-side orders in the extension: the popup form -> engine spec (src/shared/orderForm.ts: amounts to base units,
 * prices and relative levels, durations, the plain-sentence refusals) and the service worker's order actions
 * (src/background/orders.ts: one engine per account + network, the encrypted device store over a fake
 * chrome.storage.local, the alarm pass, lock / account switch, the popup messages). The wallet is a fake: what
 * matters is that a fire is one ordinary wallet call and that nothing readable about an order reaches the disk or the
 * popup broadcast.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Address } from 'viem'
import { SottoKeys, EncryptedStore, chromeStorageStore } from '@sotto/client'
import { OrderEngine, walletExecutor, walletPriceFeed, type OrderEvent, type OrderWallet } from '@sotto/wallet-core/orders'
import { parseAmount, parsePrice, parseDuration, parseCount, parseOrderForm, OrderFormError, type OrderForm } from '../src/shared/orderForm'
import { OrdersHost, sdkFreshAddress, fmtPrice, type OrdersScope } from '../src/background/orders'
import { extendsSession } from '../src/background/autolock'

const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MEME = '0x1111111111111111111111111111111111111111' as Address
const USDC = '0x3333333333333333333333333333333333333333' as Address
const DEST = '0x2222222222222222222222222222222222222222' as Address
const E18 = 10n ** 18n
const NOW = 1_700_000_000_000
const ctx = { now: NOW, tokenDecimals: 18, payDecimals: 18 }
const refuses = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: unknown) => e instanceof OrderFormError && re.test(e.message), String(re))

// ------------------------------------------------------------------ form parsing

test('amounts: whole tokens -> base units with the token decimals; plain refusals', () => {
  assert.equal(parseAmount('1', 18, 'x'), E18)
  assert.equal(parseAmount('0.5', 18, 'x'), E18 / 2n)
  assert.equal(parseAmount('.25', 6, 'x'), 250_000n)
  assert.equal(parseAmount('1,5', 6, 'x'), 1_500_000n, 'a lone comma is a decimal point')
  assert.equal(parseAmount('1,000.5', 6, 'x'), 1_000_500_000n, 'commas with a dot are thousands')
  assert.equal(parseAmount(' 2 ', 8, 'x'), 200_000_000n)
  assert.equal(parseAmount('3.', 18, 'x'), 3n * E18)
  refuses(() => parseAmount('', 18, 'the WHYPE to spend'), /^Enter the WHYPE to spend\.$/)
  refuses(() => parseAmount('0', 18, 'the amount'), /more than 0/)
  refuses(() => parseAmount('-1', 18, 'the amount'), /must be a number/)
  refuses(() => parseAmount('1e3', 18, 'the amount'), /must be a number/)
  refuses(() => parseAmount('0.1234567', 6, 'the amount'), /more than 6 decimals/)
})

test('prices: WHYPE per token, exponents, and moves from the current price', () => {
  assert.equal(parsePrice('0.0000021', 'p'), 0.0000021)
  assert.equal(parsePrice('2.1e-6', 'p'), 2.1e-6)
  assert.equal(parsePrice('0,5', 'p'), 0.5)
  assert.ok(Math.abs(parsePrice('+50%', 'p', 0.002) - 0.003) < 1e-15)
  assert.ok(Math.abs(parsePrice('-20%', 'p', 0.002) - 0.0016) < 1e-15)
  assert.ok(Math.abs(parsePrice('150%', 'p', 0.002) - 0.003) < 1e-15)
  refuses(() => parsePrice('+50%', 'the take-profit price', null), /current price is not known/)
  refuses(() => parsePrice('-100%', 'the stop-loss price', 1), /more than 0/)
  refuses(() => parsePrice('abc', 'the buy price'), /must be a number \(WHYPE per token\)/)
  refuses(() => parsePrice('0', 'the buy price'), /more than 0/)
  refuses(() => parsePrice(undefined, 'the buy price'), /^Enter the buy price\.$/)
})

test('durations and counts', () => {
  assert.equal(parseDuration({ value: '90', unit: 'm' }, 'x'), 90 * 60_000)
  assert.equal(parseDuration({ value: '1.5', unit: 'h' }, 'x'), 90 * 60_000)
  assert.equal(parseDuration({ value: '2', unit: 'd' }, 'x'), 2 * 86_400_000)
  refuses(() => parseDuration({ value: '', unit: 'h' }, 'the duration'), /Enter the duration/)
  refuses(() => parseDuration({ value: 'x', unit: 'h' }, 'the duration'), /must be a number/)
  refuses(() => parseDuration({ value: '1', unit: 'y' as any }, 'the duration'), /minutes, hours or days/)
  assert.equal(parseCount('7', 'parts'), 7)
  refuses(() => parseCount('0', 'the number of parts'), /1 to 50/)
  refuses(() => parseCount('51', 'the number of parts'), /1 to 50/)
  refuses(() => parseCount('2.5', 'the number of parts'), /whole number/)
})

test('form -> spec for every kind', () => {
  const t = { token: MEME.toLowerCase() }
  assert.deepEqual(parseOrderForm({ kind: 'limit-buy', ...t, amount: '0.5', maxPrice: '0.002', expiresIn: { value: '2', unit: 'h' }, slippagePct: '5' }, ctx),
    { kind: 'limit-buy', token: MEME, amount: E18 / 2n, maxPrice: 0.002, expiresAt: NOW + 2 * 3_600_000, slippageBps: 500 })
  assert.deepEqual(parseOrderForm({ kind: 'exit', ...t, takeProfit: '+100%', stopLoss: '-30%', trailingPct: '15', sellPct: '50' }, { ...ctx, refPrice: 0.5 }),
    { kind: 'exit', token: MEME, takeProfit: 1, stopLoss: 0.35, trailingBps: 1_500, fractionBps: 5_000 })
  assert.deepEqual(parseOrderForm({ kind: 'exit', ...t, stopLoss: '0.5', sellBy: 'amount', sellAmount: '1000' }, { ...ctx, tokenDecimals: 6 }),
    { kind: 'exit', token: MEME, stopLoss: 0.5, amount: 1_000_000_000n })
  assert.deepEqual(parseOrderForm({ kind: 'exit', ...t, trailingPct: '10' }, ctx), { kind: 'exit', token: MEME, trailingBps: 1_000, fractionBps: 10_000 }, 'default: sell all')
  assert.deepEqual(parseOrderForm({ kind: 'dca', ...t, amount: '0.1', every: { value: '1', unit: 'd' }, count: '10', maxPrice: '' }, ctx),
    { kind: 'dca', token: MEME, amount: E18 / 10n, intervalMs: 86_400_000, count: 10 })
  assert.deepEqual(parseOrderForm({ kind: 'twap', ...t, side: 'sell', total: '100', parts: '5', over: { value: '4', unit: 'h' }, limitPrice: '0.001' }, { ...ctx, tokenDecimals: 9 }),
    { kind: 'twap', token: MEME, side: 'sell', total: 100n * 10n ** 9n, parts: 5, durationMs: 4 * 3_600_000, limitPrice: 0.001 })
  assert.deepEqual(parseOrderForm({ kind: 'twap', ...t, side: 'buy', total: '3', parts: '3', over: { value: '2', unit: 'h' } }, { ...ctx, tokenDecimals: 9 }),
    { kind: 'twap', token: MEME, side: 'buy', total: 3n * E18, parts: 3, durationMs: 2 * 3_600_000 }, 'a TWAP buy spends WHYPE (pay decimals)')
  assert.deepEqual(parseOrderForm({ kind: 'snipe', ...t, amount: '1', maxPrice: '0.0001', expiresIn: { value: '24', unit: 'h' } }, ctx),
    { kind: 'snipe', token: MEME, amount: E18, maxPrice: 0.0001, expiresAt: NOW + 86_400_000 })
  assert.deepEqual(parseOrderForm({ kind: 'withdraw-waves', token: USDC, total: '600', parts: '3', over: { value: '1', unit: 'd' }, to: 'fresh', gasDrop: true, slippagePct: '3' }, { ...ctx, tokenDecimals: 6 }),
    { kind: 'withdraw-waves', token: USDC, total: 600_000_000n, parts: 3, durationMs: 86_400_000, to: 'fresh', gasDrop: true }, 'a withdrawal has no slippage')
  assert.deepEqual(parseOrderForm({ kind: 'withdraw-waves', token: USDC, total: '10', parts: '2', over: { value: '2', unit: 'h' }, to: 'list', recipients: `${DEST.toLowerCase()}\n` }, { ...ctx, tokenDecimals: 6 }),
    { kind: 'withdraw-waves', token: USDC, total: 10_000_000n, parts: 2, durationMs: 7_200_000, to: [DEST], gasDrop: false }, 'own addresses: no gas drop by default')
})

test('form refusals are one plain sentence', () => {
  const base = { token: MEME }
  const f = (x: Partial<OrderForm>, c: Partial<typeof ctx> & { refPrice?: number | null } = {}) => () => parseOrderForm({ ...base, ...x } as OrderForm, { ...ctx, ...c })
  refuses(f({ kind: 'limit-buy', token: '', amount: '1', maxPrice: '1' }), /^Choose the token\.$/)
  refuses(f({ kind: 'limit-buy', token: '0x12', amount: '1', maxPrice: '1' }), /must be a 0x address/)
  refuses(f({ kind: 'limit-buy', amount: '1' }), /Enter the buy price/)
  refuses(f({ kind: 'exit' }), /Set a take-profit, a stop-loss or a trailing stop/)
  refuses(f({ kind: 'exit', takeProfit: '1', stopLoss: '2' }), /stop-loss must be below the take-profit/)
  refuses(f({ kind: 'exit', takeProfit: '0.5' }, { refPrice: 1 }), /would sell at once/)
  refuses(f({ kind: 'exit', stopLoss: '2' }, { refPrice: 1 }), /would sell at once/)
  refuses(f({ kind: 'exit', trailingPct: '95' }), /trailing stop must be 0.1 to 90/)
  refuses(f({ kind: 'exit', stopLoss: '1', sellPct: '0' }), /share to sell must be 0.01 to 100/)
  refuses(f({ kind: 'dca', amount: '1', every: { value: '30', unit: 'm' }, count: '0' }), /number of buys must be 1 to 50/)
  refuses(f({ kind: 'dca', amount: '1', every: { value: '0.5', unit: 'm' }, count: '3' }), /at most once a minute/)
  refuses(f({ kind: 'twap', side: 'buy', total: '1', parts: '10', over: { value: '5', unit: 'm' } }), /at least a minute apart/)
  refuses(f({ kind: 'twap', total: '1', parts: '2', over: { value: '1', unit: 'h' } }), /Choose buy or sell/)
  refuses(f({ kind: 'withdraw-waves', total: '1', parts: '2', over: { value: '1', unit: 'h' }, to: 'list', recipients: ' ' }), /at least one 0x address/)
  refuses(f({ kind: 'withdraw-waves', total: '1', parts: '2', over: { value: '1', unit: 'h' }, to: 'list', recipients: 'nope' }), /each recipient must be a 0x address/i)
  refuses(f({ kind: 'withdraw-waves', total: '0.000001', parts: '50', over: { value: '1', unit: 'd' } }, { tokenDecimals: 6 }), /too small for that many waves/)
  refuses(f({ kind: 'limit-buy', amount: '1', maxPrice: '1', slippagePct: '80' }), /Max slippage must be 0.01 to 50/)
  refuses(f({ kind: 'nope' as any }), /Choose a kind of order/)
})

// ------------------------------------------------------------------ the worker's order host

/** chrome.storage.local as the client library's chromeStorageStore sees it */
function fakeArea() {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => data.has(x)).map((x) => [x, data.get(x)])),
    set: async (items: Record<string, unknown>) => { for (const [k, v] of Object.entries(items)) data.set(k, v) },
    remove: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) data.delete(x) },
  }
}

function world() {
  const area = fakeArea()
  const clock = { t: NOW }
  const prices = new Map<string, number | null>([[MEME.toLowerCase(), 0.01]])
  const calls: string[] = []
  const notes: unknown[] = []
  const events: OrderEvent['type'][] = []
  let hash = 0
  const accounts = [new SottoKeys(new Uint8Array(32).fill(7)), new SottoKeys(new Uint8Array(32).fill(9))]
  const state = { unlocked: true, account: 0, private: true }
  const wallet: OrderWallet = {
    quote: async (i, o, amountIn) => {
      // buy: WHYPE -> token at the token's price; sell: token -> WHYPE at the same price
      const sell = o.toLowerCase() === WHYPE.toLowerCase()
      const p = prices.get((sell ? i : o).toLowerCase())
      return { amountIn, amountOut: p ? BigInt(Math.round(sell ? Number(amountIn) * p : Number(amountIn) / p)) : 0n, route: 'fake' }
    },
    swap: async (i, o, a) => { calls.push(`swap ${i === WHYPE ? 'buy' : 'sell'} ${a}`); return { hash: `0x${(++hash).toString(16).padStart(64, '0')}` as `0x${string}` } },
    sellFast: async (_t, bps) => { calls.push(`sellFast ${bps}`); return { hash: `0x${(++hash).toString(16).padStart(64, '0')}` as `0x${string}` } },
    unshieldTimed: async (_t, a, to, g) => { calls.push(`unshield ${a} ${to} ${g}`); return { hash: `0x${(++hash).toString(16).padStart(64, '0')}` as `0x${string}` } },
    freshAddress: async () => ({ address: '0x00000000000000000000000000000000000000f1', index: 7 }),
    balances: async () => [],
  }
  const host = new OrdersHost({
    async scope() {
      if (!state.unlocked) return { unavailable: 'Orders are paused while the wallet is locked: unlock to run them.', locked: true }
      if (!state.private) return { unavailable: 'Set the indexer and relayer URLs in Settings' }
      return { key: `99901:acct${state.account}`, chainId: 99901, payToken: WHYPE }
    },
    engine(scope: OrdersScope, onEvent) {
      const keys = accounts[Number(scope.key.slice(-1))]
      return new OrderEngine({
        store: new EncryptedStore(chromeStorageStore(area), keys), key: `orders.v1.${scope.chainId}`,
        feed: walletPriceFeed(wallet, { decimals: () => 18 }),
        executor: walletExecutor(wallet, { freshAddress: async () => DEST }),
        defaultPayToken: scope.payToken, now: () => clock.t, jitterMs: { min: 0, max: 0 }, confirmSamples: 1, onEvent,
      })
    },
    tokenInfo: async (_s, t) => (t.toLowerCase() === WHYPE.toLowerCase() ? { symbol: 'WHYPE', decimals: 18 } : t.toLowerCase() === USDC.toLowerCase() ? { symbol: 'USDC', decimals: 6 } : { symbol: 'MEME', decimals: 18 }),
    price: async (_s, t) => prices.get(t.toLowerCase()) ?? null,
    notify: (m) => notes.push(m),
    onEvent: (_s, e) => events.push(e.type),
    autoLockMinutes: async () => 20,
    now: () => clock.t,
    intervalMs: 0, // no loop: the test drives passes like the alarm does
  })
  const ui = host.actions()
  /** one pass as the alarm runs it, after the immediate pass ordersCreate starts has finished (all fakes are microtasks) */
  const settle = () => new Promise((r) => setImmediate(r))
  const tick = async () => { await settle(); await host.tick(); await settle() }
  const setPrice = (p: number | null) => prices.set(MEME.toLowerCase(), p)
  return { area, clock, calls, notes, events, host, ui, state, setPrice, tick }
}

test('orders: create -> list -> the alarm pass fires one ordinary private swap -> done, with its fill', async () => {
  const w = world()
  const st: any = await w.ui.ordersStatus({})
  assert.equal(st.available, true)
  assert.equal(st.autoLockMinutes, 20)
  assert.match(st.note, /only while this wallet is running/)
  const o: any = await w.ui.ordersCreate({ form: { kind: 'limit-buy', token: MEME, amount: '0.5', maxPrice: '0.008' } })
  assert.equal(o.status, 'active')
  assert.equal(o.symbol, 'MEME')
  assert.match(o.line, /^Buy 0\.5 WHYPE at ≤ 0\.008$/)
  await w.tick() // the alarm: price 0.01 > 0.008, nothing
  assert.deepEqual(w.calls, [])
  w.setPrice(0.0075)
  await w.tick()
  assert.deepEqual(w.calls, [`swap buy ${E18 / 2n}`], 'one ordinary private swap of exactly the order amount')
  const l: any = await w.ui.ordersList({})
  assert.equal(l.open.length, 0)
  assert.equal(l.closed[0].status, 'done')
  assert.equal(l.closed[0].fills.length, 1)
  assert.equal(l.closed[0].fills[0].amount, '0.5 WHYPE')
  assert.equal(l.closed[0].fills[0].reason, 'limit')
  assert.ok(w.events.includes('submitted'))
  assert.deepEqual(await w.ui.ordersClear({}), { cleared: 1 })
  assert.deepEqual(await w.ui.ordersList({}), { open: [], closed: [] })
})

test('orders: stored encrypted only; the popup broadcast carries no level and no amount', async () => {
  const w = world()
  await w.ui.ordersCreate({ form: { kind: 'exit', token: MEME, takeProfit: '0.0234567', stopLoss: '0.0054321', sellBy: 'amount', sellAmount: '777.77' } })
  await w.ui.ordersCreate({ form: { kind: 'withdraw-waves', token: USDC, total: '612.34', parts: '3', over: { value: '1', unit: 'd' } } })
  const disk = JSON.stringify([...w.area.data.entries()])
  for (const secret of ['0.0234567', '0.0054321', '777770000000000000000', '612340000', 'exit', 'withdraw-waves', 'takeProfit', MEME.slice(2).toLowerCase(), USDC.slice(2).toLowerCase()]) {
    assert.ok(!disk.toLowerCase().includes(secret.toLowerCase()), `"${secret}" is not readable on disk`)
  }
  assert.ok(w.area.data.size >= 1)
  for (const n of w.notes as any[]) assert.deepEqual(Object.keys(n).sort(), ['event', 'id', 'type'])
  const l: any = await w.ui.ordersList({})
  assert.equal(l.open.length, 2)
  assert.match(l.open.find((x: any) => x.kind === 'exit').line, /TP 0\.02346 · SL 0\.005432 · sell 777\.77 MEME/)
})

test('orders: pause / resume / cancel by id, refusals for unknown ids and closed orders', async () => {
  const w = world()
  const o: any = await w.ui.ordersCreate({ form: { kind: 'exit', token: MEME, stopLoss: '0.005' } })
  assert.equal(((await w.ui.ordersPause({ id: o.id })) as any).status, 'paused')
  w.setPrice(0.001)
  await w.tick()
  assert.deepEqual(w.calls, [], 'a paused order never fires')
  await assert.rejects(w.ui.ordersPause({ id: o.id }), /already paused/)
  assert.equal(((await w.ui.ordersResume({ id: o.id })) as any).status, 'active')
  assert.equal(((await w.ui.ordersCancel({ id: o.id })) as any).status, 'cancelled')
  await w.tick()
  assert.deepEqual(w.calls, [])
  await assert.rejects(w.ui.ordersCancel({ id: o.id }), /already cancelled/)
  await assert.rejects(w.ui.ordersCancel({ id: 'ord-zzzzzzzzzz' }), /no longer exists/)
  await assert.rejects(w.ui.ordersCancel({ id: '../x' }), /unknown order/)
  await assert.rejects(w.ui.ordersCreate({ form: { kind: 'limit-buy', token: MEME, amount: '', maxPrice: '1' } }), /^Error: Enter the WHYPE to spend\.$/)
  await assert.rejects(w.ui.ordersCreate({ form: { kind: 'limit-buy', token: WHYPE, amount: '1', maxPrice: '1' } }), /other than WHYPE/)
  await assert.rejects(w.ui.ordersCreate({ form: { kind: 'limit-buy', token: 'bad', amount: '1', maxPrice: '1' } }), /bad token/)
  await assert.rejects(w.ui.ordersCreate({ form: { kind: 'exit', token: MEME, takeProfit: '0.0009' } }), /would sell at once/, 'checked against the current price')
})

test('orders: exit with trailing stop sells a share through the fast sell; waves go to fresh addresses with gas', async () => {
  const w = world()
  await w.ui.ordersCreate({ form: { kind: 'exit', token: MEME, trailingPct: '10', sellPct: '25' } })
  for (const p of [0.01, 0.012, 0.011]) { w.setPrice(p); await w.tick() }
  assert.deepEqual(w.calls, [])
  w.setPrice(0.0107) // 10.8 % under the 0.012 high
  await w.tick()
  assert.deepEqual(w.calls, ['sellFast 2500'])
  const l: any = await w.ui.ordersList({})
  assert.equal(l.closed[0].fills[0].amount, '25 % of the position')
  assert.equal(l.closed[0].fills[0].reason, 'trailing')

  await w.ui.ordersCreate({ form: { kind: 'withdraw-waves', token: USDC, total: '9', parts: '3', over: { value: '1', unit: 'h' } } })
  for (let i = 0; i < 120; i++) { await w.tick(); w.clock.t += 60_000 }
  const waves = (w.calls as string[]).filter((c) => c.startsWith('unshield'))
  assert.equal(waves.length, 3)
  assert.ok(waves.every((c) => c.endsWith(`${DEST} true`)))
  assert.equal(waves.reduce((a, c) => a + BigInt(c.split(' ')[1]), 0n), 9_000_000n)
})

test('orders: lock stops the engine and counts what waits; another account has its own orders; unavailable says why', async () => {
  const w = world()
  await w.ui.ordersCreate({ form: { kind: 'limit-buy', token: MEME, amount: '1', maxPrice: '0.001' } })
  await w.ui.ordersCreate({ form: { kind: 'dca', token: MEME, amount: '0.1', every: { value: '1', unit: 'd' }, count: '3', maxPrice: '0.0001' } })
  assert.equal(w.host.running, 1)
  // the lock (keyring.onLock): stopped at once, then counted for the locked screen
  w.state.unlocked = false
  assert.equal(await w.host.stopAndCount(), 2)
  assert.equal(w.host.running, 0)
  w.setPrice(0.0005)
  await w.tick() // the alarm while locked: nothing runs
  assert.deepEqual(w.calls, [])
  const st: any = await w.ui.ordersStatus({})
  assert.deepEqual([st.available, st.locked], [false, true])
  await assert.rejects(w.ui.ordersList({}), /paused while the wallet is locked/)
  // another account: its own (empty) encrypted orders, never the first account's
  w.state.unlocked = true
  w.state.account = 1
  assert.deepEqual(await w.ui.ordersList({}), { open: [], closed: [] })
  await w.tick()
  assert.deepEqual(w.calls, [], "account 0's orders do not run while account 1 is selected")
  // back to account 0: its orders load from the store and run
  w.state.account = 0
  assert.equal(((await w.ui.ordersList({})) as any).open.length, 2)
  await w.tick()
  assert.deepEqual(w.calls, [`swap buy ${E18}`])
  w.state.private = false
  const st2: any = await w.ui.ordersStatus({})
  assert.equal(st2.available, false)
  assert.match(st2.reason, /indexer and relayer/)
})

test('orders: reference price for the form, fmtPrice, fresh addresses from the client library wallet, auto-lock counts user actions', async () => {
  const w = world()
  assert.deepEqual(await w.ui.ordersPrice({ token: MEME }), { price: 0.01, symbol: 'MEME', decimals: 18, paySymbol: 'WHYPE' })
  await assert.rejects(w.ui.ordersPrice({ token: 'x' }), /bad token/)
  assert.equal(fmtPrice(0.0000021), '0.0000021')
  assert.equal(fmtPrice(0.00212345), '0.002123')
  assert.equal(fmtPrice(91284.5), '91,280')
  assert.equal(await sdkFreshAddress({ w: { freshAddress: async () => ({ address: DEST.toLowerCase(), index: 5 }) } }), DEST)
  await assert.rejects(sdkFreshAddress({}), /one-time addresses/)
  for (const a of ['ordersCreate', 'ordersCancel', 'ordersPause', 'ordersResume', 'ordersClear']) assert.equal(extendsSession({ from: 'ui', action: a }), true, a)
  for (const a of ['ordersList', 'ordersStatus', 'ordersPrice']) assert.equal(extendsSession({ from: 'ui', action: a }), false, a)
})

test('worker wiring: encrypted store with the account keys, an orders alarm >= 30 s, stop on lock and account switch', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../src/background/index.ts'), 'utf8')
  assert.match(src, /store: new EncryptedStore\(chromeStorageStore\(chrome\.storage\.local\), keys\),\s*key: `orders\.v1\.\$\{n\.chainId\}`/)
  const m = /chrome\.alarms\.create\('orders', \{ periodInMinutes: ([\d.]+) \}\)/.exec(src)
  assert.ok(m && Number(m[1]) >= 0.5, 'Chrome runs alarms at most every 30 s')
  assert.match(src, /keyring\.onLock = \(\) => \{\s*\/\/[^\n]*\n\s*void orders\.stopAndCount\(\)/)
  assert.match(src, /function switchedIdentity\(\) \{\s*orders\.stopAll\(\)/)
  assert.match(src, /function switchedWallet\(\) \{\s*orders\.stopAll\(\)/)
  // a pass that was already running cannot spend from another account or after the lock
  assert.match(src, /if \(!keyring\.unlocked \|\| scopeKey\(n\.chainId\) !== scope\.key\) throw/)
  const manifest = readFileSync(resolve(import.meta.dirname, '../build.ts'), 'utf8')
  assert.match(manifest, /permissions: \[[^\]]*'alarms'/)
})

test('H6: a stopped engine still submitting is drained before a new engine of that scope loads; its fill still reaches the activity log; L6: orders of another account are reported paused', async () => {
  const area = fakeArea()
  const keys = new SottoKeys(new Uint8Array(32).fill(7))
  const other = new SottoKeys(new Uint8Array(32).fill(9))
  const state = { account: 0 }
  let release!: () => void
  const hold = new Promise<void>((r) => (release = r))
  let swaps = 0
  const logged: string[] = []
  const wallet: OrderWallet = {
    quote: async (i, _o, amountIn) => ({ amountIn, amountOut: i === WHYPE ? amountIn * 200n : amountIn / 200n, route: 'fake' }),
    swap: async () => {
      swaps++
      await hold // the first submission hangs (relayer slow) while the user locks / switches accounts
      return { hash: `0x${'1'.repeat(64)}` as `0x${string}` }
    },
    sellFast: async () => ({ hash: `0x${'2'.repeat(64)}` as `0x${string}` }),
    unshieldTimed: async () => ({ hash: `0x${'3'.repeat(64)}` as `0x${string}` }),
    balances: async () => [],
  }
  const host = new OrdersHost({
    async scope() {
      return { key: `99901:acct${state.account}`, chainId: 99901, payToken: WHYPE }
    },
    engine(scope: OrdersScope, onEvent) {
      return new OrderEngine({
        store: new EncryptedStore(chromeStorageStore(area), scope.key.endsWith('0') ? keys : other), key: 'orders.v1.99901',
        feed: walletPriceFeed(wallet, { decimals: () => 18 }), executor: walletExecutor(wallet),
        defaultPayToken: WHYPE, jitterMs: { min: 0, max: 0 }, confirmSamples: 1, onEvent,
      })
    },
    tokenInfo: async () => ({ symbol: 'MEME', decimals: 18 }),
    price: async () => 0.005,
    notify: () => {},
    onEvent: (_s, e) => logged.push(e.type),
    intervalMs: 0,
  })
  const ui = host.actions()
  await ui.ordersCreate({ form: { kind: 'limit-buy', token: MEME, amount: '1', maxPrice: '0.01' } })
  const pass = host.tick() // fires and hangs inside the swap
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(swaps, 1)
  state.account = 1 // switch A -> B -> A while the swap is still in flight
  await host.current()
  state.account = 0
  const back = host.current() // must wait for the stopped engine's pass
  let loaded = false
  void back.then(() => (loaded = true))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(loaded, false, 'the new engine waits for the old pass')
  release()
  await pass
  await back
  await host.tick()
  assert.equal(swaps, 1, 'never fired twice')
  assert.ok(logged.includes('submitted'), "the stopped engine's fill reached the activity log")
  const l: any = await ui.ordersList({})
  assert.equal(l.open.length, 0, 'the new engine sees the fill the old one saved')
  // L6: back on account B, the open orders of account A are reported as paused
  await ui.ordersCreate({ form: { kind: 'limit-buy', token: MEME, amount: '1', maxPrice: '0.0001' } })
  state.account = 1
  await host.current()
  await host.drained()
  await new Promise((r) => setTimeout(r, 10))
  const st: any = await ui.ordersStatus({})
  assert.equal(st.pausedElsewhere, 1)
})

test('N7: an engine whose scope is no longer selected after draining is never installed or started', async () => {
  const area = fakeArea()
  const keys = new SottoKeys(new Uint8Array(32).fill(7))
  const state = { account: 0, locked: false }
  let release!: () => void
  const hold = new Promise<void>((r) => (release = r))
  let swaps = 0
  const wallet: OrderWallet = {
    quote: async (i, _o, amountIn) => ({ amountIn, amountOut: i === WHYPE ? amountIn * 200n : amountIn / 200n, route: 'fake' }),
    swap: async () => (swaps++, await hold, { hash: `0x${'1'.repeat(64)}` as `0x${string}` }),
    sellFast: async () => ({ hash: `0x${'2'.repeat(64)}` as `0x${string}` }),
    unshieldTimed: async () => ({ hash: `0x${'3'.repeat(64)}` as `0x${string}` }),
    balances: async () => [],
  }
  const made: string[] = []
  const host = new OrdersHost({
    async scope() {
      if (state.locked) return { unavailable: 'locked', locked: true }
      return { key: `99901:acct${state.account}`, chainId: 99901, payToken: WHYPE }
    },
    engine(scope: OrdersScope, onEvent) {
      made.push(scope.key)
      return new OrderEngine({
        store: new EncryptedStore(chromeStorageStore(area), keys), key: 'orders.v1.99901',
        feed: walletPriceFeed(wallet, { decimals: () => 18 }), executor: walletExecutor(wallet),
        defaultPayToken: WHYPE, jitterMs: { min: 0, max: 0 }, confirmSamples: 1, onEvent,
      })
    },
    tokenInfo: async () => ({ symbol: 'MEME', decimals: 18 }),
    price: async () => 0.005,
    notify: () => {},
    intervalMs: 0,
  })
  const ui = host.actions()
  await ui.ordersCreate({ form: { kind: 'limit-buy', token: MEME, amount: '1', maxPrice: '0.01' } })
  const pass = host.tick() // hangs in the swap
  await new Promise((r) => setTimeout(r, 30))
  state.account = 1
  await host.current() // account 0's engine stops and drains
  state.account = 0
  const back = host.current() // waits for the drain...
  await new Promise((r) => setTimeout(r, 10))
  state.locked = true // ...and the wallet locks meanwhile
  release()
  await pass
  const r: any = await back
  assert.ok('unavailable' in r, 'nothing installed for a locked wallet')
  assert.equal(host.running, 0)
  assert.equal(swaps, 1)
})
