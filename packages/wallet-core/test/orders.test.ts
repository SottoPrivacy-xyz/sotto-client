/**
 * Client-side order engine (src/orders.ts) with a fake clock, a fake price feed and a fake executor: triggers,
 * OCO exits, trailing stops, DCA / TWAP / waves schedules, snipes on first liquidity, jitter, retries, persistence
 * (only to the given store) and what the executor receives (one ordinary action per part, never a plan).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { OrderEngine, randomSplit, scheduleSlots, validateSpec, walletPriceFeed, walletExecutor, describeOrder, OrderError, type OrderEvent } from '../src/orders'

const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const MEME = '0x1111111111111111111111111111111111111111' as Address
const DEST = '0x2222222222222222222222222222222222222222' as Address
const E18 = 10n ** 18n

function seeded(seed = 1) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function harness(o: { jitter?: { min: number; max: number }; failTimes?: number; seed?: number; samples?: number; failAfterSubmit?: number; quote?: (side: string, amountIn: bigint) => { amountIn: bigint; amountOut: bigint; price: number } | null; reconcile?: (x: any) => Promise<{ hash: string } | null>; data?: Map<string, string> } = {}) {
  const clock = { t: 1_700_000_000_000 }
  const prices = new Map<string, number | null>()
  const calls: { op: string; args: unknown[] }[] = []
  const data = o.data ?? new Map<string, string>()
  const events: OrderEvent[] = []
  let fails = o.failTimes ?? 0
  let lost = o.failAfterSubmit ?? 0
  let n = 0
  // the options object minus the callbacks (what the wallet is asked to do)
  const rec = (op: string, args: unknown[]) => calls.push({ op, args: args.map((a) => (a && typeof a === 'object' && 'onMark' in (a as object) ? (({ onMark: _m, beforeRelay: _b, mayRelay: _g, ...rest }) => rest)(a as any) : a)) })
  const run = (args: unknown[], ok: () => { hash: string }) => {
    const x = args.at(-1) as { onMark?: (m: { mark: string; hash?: string }) => void }
    if (fails > 0) { fails--; throw new Error('relayer busy') }
    if (lost > 0) {
      lost--
      x?.onMark?.({ mark: 'submitted' })
      x?.onMark?.({ mark: 'relayer-sent', hash: '0xlost' })
      throw new Error('fetch failed')
    }
    return ok()
  }
  const engine = new OrderEngine({
    store: { get: async (k) => data.get(k) ?? null, set: async (k, v) => void data.set(k, v) },
    feed: {
      price: async (t) => (prices.has(t.toLowerCase()) ? prices.get(t.toLowerCase())! : null),
      ...(o.quote ? { quote: async (_t: Address, _p: Address, side: 'buy' | 'sell', amountIn: bigint) => o.quote!(side, amountIn) } : {}),
    },
    executor: {
      async buy(...args) {
        rec('buy', args)
        return run(args, () => ({ hash: `0xb${++n}` }))
      },
      async sell(...args) {
        rec('sell', args)
        return run(args, () => ({ hash: `0x5${++n}` }))
      },
      async withdraw(...args) {
        rec('withdraw', args)
        return { hash: `0xw${++n}`, ...(args[2] === 'fresh' ? { to: DEST, freshIndex: 40 + n } : {}) }
      },
      balance: async () => 1_000n * E18,
    },
    defaultPayToken: WHYPE,
    now: () => clock.t,
    random: seeded(o.seed),
    jitterMs: o.jitter ?? { min: 0, max: 0 },
    confirmSamples: o.samples ?? 1,
    onEvent: (e) => events.push(e),
    ...(o.reconcile ? { reconcile: o.reconcile } : {}),
  })
  const setPrice = (p: number | null) => prices.set(MEME.toLowerCase(), p)
  return { engine, clock, setPrice, calls, data, events }
}

test('limit buy fires once when the price reaches the level, then is done', async () => {
  const h = harness()
  const o = await h.engine.create({ kind: 'limit-buy', token: MEME, amount: E18 / 10n, maxPrice: 0.002 })
  h.setPrice(0.0025)
  assert.deepEqual(await h.engine.tick(), [])
  h.setPrice(null) // no route: nothing
  assert.deepEqual(await h.engine.tick(), [])
  h.setPrice(0.0019)
  const sent = await h.engine.tick()
  assert.equal(sent.length, 1)
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0], { op: 'buy', args: [MEME, WHYPE, E18 / 10n, { slippageBps: 300 }] })
  assert.equal((await h.engine.get(o.id))!.status, 'done')
  assert.deepEqual(await h.engine.tick(), [])
})

test('jitter: a trigger waits a random delay inside the window before it submits', async () => {
  const h = harness({ jitter: { min: 1_000, max: 3_000 } })
  await h.engine.create({ kind: 'limit-buy', token: MEME, amount: 1n * E18, maxPrice: 1 })
  h.setPrice(0.5)
  assert.deepEqual(await h.engine.tick(), [])
  const trig = h.events.find((e) => e.type === 'triggered') as Extract<OrderEvent, { type: 'triggered' }>
  const delay = trig.fireAt - h.clock.t
  assert.ok(delay >= 1_000 && delay <= 3_000, `delay ${delay}`)
  h.clock.t += delay - 1
  assert.deepEqual(await h.engine.tick(), [])
  h.clock.t += 1
  assert.equal((await h.engine.tick()).length, 1)
})

test('exit (OCO): take-profit wins, stop-loss alone, never both', async () => {
  const h = harness()
  const a = await h.engine.create({ kind: 'exit', token: MEME, takeProfit: 2, stopLoss: 1, fractionBps: 5_000 })
  h.setPrice(1.5)
  await h.engine.tick()
  assert.equal(h.calls.length, 0)
  h.setPrice(2.1)
  await h.engine.tick()
  // a take-profit with a share sells that share as an exact amount, with the level as its floor
  assert.equal(h.calls[0].op, 'sell')
  assert.deepEqual(h.calls[0].args[2], { amount: 500n * E18 })
  assert.equal((await h.engine.get(a.id))!.fills[0].reason, 'take-profit')
  h.setPrice(0.5)
  await h.engine.tick()
  assert.equal(h.calls.length, 1, 'the other leg is gone (one-cancels-other)')

  const b = await h.engine.create({ kind: 'exit', token: MEME, stopLoss: 1, amount: 7n })
  await h.engine.tick()
  assert.deepEqual(h.calls[1].args[2], { amount: 7n })
  assert.equal((await h.engine.get(b.id))!.fills[0].reason, 'stop-loss')
})

test('trailing stop follows the peak and fires on the pullback', async () => {
  const h = harness()
  const o = await h.engine.create({ kind: 'exit', token: MEME, trailingBps: 1_000 })
  for (const p of [1, 1.2, 1.5, 1.5, 1.4, 1.36]) {
    h.setPrice(p)
    await h.engine.tick()
  }
  assert.equal(h.calls.length, 0)
  assert.equal((await h.engine.get(o.id))!.peak, 1.5)
  h.setPrice(1.35) // 10 % under 1.5
  await h.engine.tick()
  assert.equal(h.calls.length, 1)
  assert.equal((await h.engine.get(o.id))!.fills[0].reason, 'trailing')
})

test('DCA: one buy per slot, slots above maxPrice are skipped, done after count', async () => {
  const h = harness()
  const o = await h.engine.create({ kind: 'dca', token: MEME, amount: E18 / 100n, intervalMs: 3_600_000, count: 3, maxPrice: 2 })
  h.setPrice(1)
  await h.engine.tick() // slot 1 is due now
  assert.equal(h.calls.length, 1)
  h.clock.t += 30 * 60_000
  await h.engine.tick()
  assert.equal(h.calls.length, 1, 'slot 2 is not due yet')
  h.clock.t += 60 * 60_000
  h.setPrice(3)
  await h.engine.tick()
  assert.equal(h.calls.length, 1, 'slot 2 skipped above the cap')
  h.clock.t += 60 * 60_000
  h.setPrice(1.5)
  await h.engine.tick()
  assert.equal(h.calls.length, 2)
  const x = (await h.engine.get(o.id))!
  assert.equal(x.status, 'done')
  assert.equal(x.fillsDone, 2)
})

test('TWAP: parts sum exactly to the total, randomised sizes and times, separate submissions', async () => {
  const h = harness()
  const total = 10n * E18
  const o = await h.engine.create({ kind: 'twap', token: MEME, side: 'sell', total, parts: 5, durationMs: 4 * 3_600_000 })
  const slots = (await h.engine.get(o.id))!.slots!
  assert.equal(slots.reduce((a, s) => a + s.amount, 0n), total)
  assert.ok(new Set(slots.map((s) => s.amount)).size > 1, 'sizes vary')
  for (const s of slots) assert.ok(s.amount >= (total / 5n) * 80n / 100n && s.amount <= (total / 5n) * 120n / 100n)
  for (let i = 0; i < 60 * 5; i++) {
    await h.engine.tick()
    h.clock.t += 60_000
  }
  assert.equal(h.calls.length, 5)
  assert.ok(h.calls.every((c) => c.op === 'sell' && 'amount' in (c.args[2] as object)))
  assert.equal(h.calls.reduce((a, c) => a + (c.args[2] as { amount: bigint }).amount, 0n), total)
  assert.equal((await h.engine.get(o.id))!.status, 'done')
})

test('snipe: waits for first liquidity, respects maxPrice, expires', async () => {
  const h = harness()
  const a = await h.engine.create({ kind: 'snipe', token: MEME, amount: E18, maxPrice: 0.001, expiresAt: h.clock.t + 600_000 })
  await h.engine.tick()
  assert.equal(h.calls.length, 0, 'no route yet')
  h.setPrice(0.01)
  await h.engine.tick()
  assert.equal(h.calls.length, 0, 'too expensive')
  h.setPrice(0.0009)
  await h.engine.tick()
  assert.equal(h.calls.length, 1)
  assert.equal((await h.engine.get(a.id))!.fills[0].reason, 'first-liquidity')

  const b = await h.engine.create({ kind: 'snipe', token: '0x3333333333333333333333333333333333333333', amount: E18, expiresAt: h.clock.t + 1_000 })
  h.clock.t += 2_000
  await h.engine.tick()
  assert.equal((await h.engine.get(b.id))!.status, 'expired')
})

test('withdraw in waves: fresh recipient and gas drop per part, cycled explicit recipients', async () => {
  const h = harness()
  await h.engine.create({ kind: 'withdraw-waves', token: WHYPE, total: 3n * E18, parts: 3, durationMs: 2 * 3_600_000 })
  for (let i = 0; i < 200; i++) {
    await h.engine.tick()
    h.clock.t += 60_000
  }
  assert.equal(h.calls.length, 3)
  for (const c of h.calls) assert.deepEqual([c.op, c.args[2], c.args[3]], ['withdraw', 'fresh', { gasDrop: true }])
  assert.equal(h.calls.reduce((a, c) => a + (c.args[1] as bigint), 0n), 3n * E18)
  const times = h.events.filter((e) => e.type === 'submitted').map((e) => e.order.updatedAt)
  assert.ok(times[1] - times[0] > 30 * 60_000, 'parts are spread over the window')

  const h2 = harness()
  await h2.engine.create({ kind: 'withdraw-waves', token: WHYPE, total: 4n, parts: 2, durationMs: 60_000, to: [DEST] })
  for (let i = 0; i < 10; i++) {
    await h2.engine.tick()
    h2.clock.t += 30_000
  }
  assert.deepEqual(h2.calls.map((c) => [c.args[2], c.args[3]]), [[DEST, { gasDrop: false }], [DEST, { gasDrop: false }]])
})

test('failures retry with a pause, then the order fails for good', async () => {
  const h = harness({ failTimes: 1 })
  const a = await h.engine.create({ kind: 'exit', token: MEME, stopLoss: 1 })
  h.setPrice(0.5)
  await h.engine.tick()
  let x = (await h.engine.get(a.id))!
  assert.equal(x.status, 'active')
  assert.equal(x.lastError, 'relayer busy')
  await h.engine.tick()
  assert.equal(h.calls.length, 1, 'no retry before the pause')
  h.clock.t += 15_000
  await h.engine.tick()
  x = (await h.engine.get(a.id))!
  assert.equal(x.status, 'done')
  assert.equal(h.calls.length, 2)

  const h2 = harness({ failTimes: 99 })
  const b = await h2.engine.create({ kind: 'exit', token: MEME, stopLoss: 1 })
  h2.setPrice(0.5)
  for (let i = 0; i < 10; i++) {
    await h2.engine.tick()
    h2.clock.t += 120_000
  }
  assert.equal((await h2.engine.get(b.id))!.status, 'failed')
  assert.equal(h2.calls.length, 3)
})

test('persistence: orders survive a restart through the store only; cancel / pause / resume', async () => {
  const h = harness()
  const a = await h.engine.create({ kind: 'limit-buy', token: MEME, amount: 5n, maxPrice: 1 })
  const raw = h.data.get('orders.v1')!
  assert.match(raw, /"amount":"5"/)
  const again = new OrderEngine({
    store: { get: async (k) => h.data.get(k) ?? null, set: async (k, v) => void h.data.set(k, v) },
    feed: { price: async () => 0.5 }, executor: { buy: async () => ({ hash: '0x1' }), sell: async () => ({ hash: '0x2' }), withdraw: async () => ({ hash: '0x3' }) },
    defaultPayToken: WHYPE, jitterMs: { min: 0, max: 0 }, confirmSamples: 1,
  })
  const got = (await again.get(a.id))!
  assert.equal(got.spec.kind, 'limit-buy')
  assert.equal((got.spec as { amount: bigint }).amount, 5n)
  await again.pause(a.id)
  assert.deepEqual(await again.tick(), [])
  await again.resume(a.id)
  assert.equal((await again.tick()).length, 1)
  await assert.rejects(again.cancel(a.id), (e: unknown) => e instanceof OrderError && e.code === 'ORDER_CLOSED')
  assert.equal(await again.clearClosed(), 1)
  assert.equal((await again.list()).length, 0)
})

test('validation refuses nonsense', () => {
  const now = Date.now()
  const bad = (s: any, re: RegExp) => assert.throws(() => validateSpec(s, now), re)
  bad({ kind: 'limit-buy', token: MEME, amount: 1n }, /maxPrice/)
  bad({ kind: 'limit-buy', token: 'x', amount: 1n, maxPrice: 1 }, /token/)
  bad({ kind: 'exit', token: MEME }, /takeProfit, stopLoss or trailingBps/)
  bad({ kind: 'exit', token: MEME, takeProfit: 1, stopLoss: 2 }, /below/)
  bad({ kind: 'dca', token: MEME, amount: 1n, intervalMs: 1_000, count: 2 }, /intervalMs/)
  bad({ kind: 'twap', token: MEME, side: 'buy', total: 10n, parts: 5, durationMs: 60_000 }, /minute apart/)
  bad({ kind: 'withdraw-waves', token: MEME, total: 10n, parts: 2, durationMs: 3_600_000, to: [] }, /recipient/)
  bad({ kind: 'nope', token: MEME }, /unknown order kind/)
})

test('randomSplit / scheduleSlots', () => {
  const r = seeded(7)
  for (const [total, parts] of [[100n, 1], [100n, 7], [10n ** 18n, 50], [12n, 12]] as const) {
    const s = randomSplit(total, parts, 0.15, r)
    assert.equal(s.length, parts)
    assert.equal(s.reduce((a, b) => a + b, 0n), total)
    assert.ok(s.every((x) => x > 0n))
  }
  assert.throws(() => randomSplit(3n, 4, 0.1, r), /too small/)
  const t = scheduleSlots(0, 10 * 3_600_000, 11, 0.2, r)
  assert.equal(t.length, 11)
  assert.ok(t.every((x, i) => i === 0 || x >= t[i - 1]))
  assert.ok(t[10] <= 10 * 3_600_000 + 12 * 60_000)
})

test('wallet adapters: price at a FIXED reference size; executor maps to ordinary wallet calls', async () => {
  const quotes: bigint[] = []
  const feed = walletPriceFeed({ quote: async (_i, _o, amountIn) => { quotes.push(amountIn); return { amountOut: 50n * E18, amountIn, route: 'x' } } }, { decimals: () => 18 })
  assert.equal(await feed.price(MEME, WHYPE), 0.1 / 50)
  assert.deepEqual(quotes, [E18 / 10n])
  const log: string[] = []
  const ex = walletExecutor({
    quote: async () => ({ amountOut: 0n, amountIn: 0n, route: '' }),
    swap: async (i, o, a, x) => { log.push(`swap ${i.slice(0, 4)}>${o.slice(0, 4)} ${a} ${x?.slippageBps}`); return { hash: '0xa' } },
    sellFast: async (t, bps) => { log.push(`sellFast ${bps}`); return { hash: '0xb' } },
    unshieldTimed: async (t, a, to, g) => { log.push(`unshield ${a} ${to?.slice(0, 4)} ${g}`); return { hash: '0xc' } },
    balances: async () => [{ token: MEME, balance: 9n, decimals: 18 }],
  }, { freshAddress: async () => DEST })
  await ex.buy(MEME, WHYPE, 3n, { slippageBps: 100 })
  await ex.sell(MEME, WHYPE, { fractionBps: 2_500 }, { slippageBps: 100 })
  await ex.sell(MEME, WHYPE, { amount: 4n }, { slippageBps: 100 })
  await ex.withdraw(WHYPE, 2n, 'fresh', { gasDrop: true })
  assert.deepEqual(log, ['swap 0x55>0x11 3 100', 'sellFast 2500', 'swap 0x11>0x55 4 100', 'unshield 2 0x22 true'])
  assert.equal(await ex.balance!(MEME), 9n)
  assert.match(describeOrder({ spec: { kind: 'exit', token: MEME, takeProfit: 2, stopLoss: 1 }, fillsDone: 0 }), /TP 2 · SL 1 · sell 100 %/)
})

test('stop() halts a pass in flight; idle() waits for it', async () => {
  const h = harness()
  h.setPrice(0.5)
  await h.engine.create({ kind: 'exit', token: MEME, stopLoss: 1 })
  await h.engine.create({ kind: 'exit', token: MEME, stopLoss: 1 })
  const p = h.engine.tick()
  h.engine.stop()
  await h.engine.idle()
  await p
  assert.ok(h.calls.length <= 1, `submitted ${h.calls.length} after stop`)
  assert.deepEqual(await h.engine.tick(), [], 'a stopped engine does not tick')
})

test('withdraw waves use STANDARD amounts when the token has them; a remainder becomes one last part', async () => {
  const { standardSplit, denominationsFor } = await import('../src/orders')
  const U = (x: number) => BigInt(x) * 1_000_000n
  const usdc = [10, 50, 100, 500, 1_000, 5_000].map(U)
  assert.deepEqual(standardSplit(U(2_500), 5, usdc).parts.sort((a, b) => Number(a - b)), [U(500), U(500), U(500), U(500), U(500)])
  assert.deepEqual(standardSplit(U(2_500), 1, usdc), { parts: [U(1_000), U(1_000), U(500)], remainder: 0n })
  assert.deepEqual(standardSplit(U(1_234), 3, usdc).remainder, U(4))
  const USDC_ADDR = '0xb88339CB7199b77E23DB6E890353E22632Ba630f' as Address
  const den = denominationsFor({ USDC: USDC_ADDR, WHYPE })
  assert.equal(den(USDC_ADDR)!.length, 6)
  assert.equal(den(MEME), undefined)

  const clock = { t: 1_700_000_000_000 }
  const calls: bigint[] = []
  const e = new OrderEngine({
    store: { get: async () => null, set: async () => {} }, feed: { price: async () => null },
    executor: { buy: async () => ({ hash: '0x' }), sell: async () => ({ hash: '0x' }), withdraw: async (_t, a) => (calls.push(a), { hash: '0x1' }) },
    defaultPayToken: WHYPE, now: () => clock.t, random: seeded(3), jitterMs: { min: 0, max: 0 }, denominations: den,
  })
  const o = await e.create({ kind: 'withdraw-waves', token: USDC_ADDR, total: U(1_234), parts: 3, durationMs: 3_600_000 })
  assert.equal(o.note, 'one part is not a standard amount')
  assert.equal(o.slots!.at(-1)!.amount, U(4), 'the remainder goes last')
  for (let i = 0; i < 100; i++) {
    await e.tick()
    clock.t += 60_000
  }
  assert.equal(calls.reduce((a, b) => a + b, 0n), U(1_234))
  assert.ok(calls.slice(0, -1).every((a) => usdc.includes(a)))
})

// ------------------------------------------------------------------ review client-1 regressions

test('H2: a part that reached the relayer and then failed is NEVER re-submitted: the order pauses with outcome unknown', async () => {
  const h = harness({ failAfterSubmit: 1 })
  const a = await h.engine.create({ kind: 'exit', token: MEME, stopLoss: 1, fractionBps: 5_000 })
  h.setPrice(0.5)
  for (let i = 0; i < 10; i++) {
    await h.engine.tick()
    h.clock.t += 120_000
  }
  assert.equal(h.calls.length, 1, 'sold once, never again')
  const x = (await h.engine.get(a.id))!
  assert.equal(x.status, 'paused')
  assert.equal(x.fills[0].unknown, true)
  assert.equal(x.fills[0].hash, '0xlost')
  assert.match(x.note!, /outcome is unknown/)
  assert.ok(h.events.some((e) => e.type === 'outcome-unknown'))
  // TWAP: the unknown part is counted, the next part never repeats it automatically
  const t = harness({ failAfterSubmit: 1 })
  const tw = await t.engine.create({ kind: 'twap', side: 'buy', token: MEME, total: 3n * E18, parts: 3, durationMs: 2 * 3_600_000 })
  for (let i = 0; i < 60 && !t.calls.length; i++) {
    await t.engine.tick()
    t.clock.t += 60_000
  }
  for (let i = 0; i < 200; i++) {
    await t.engine.tick()
    t.clock.t += 60_000
  }
  assert.equal(t.calls.length, 1, 'the paused TWAP sends nothing more by itself')
  assert.equal((await t.engine.get(tw.id))!.slots!.length, 2)
  assert.equal((await t.engine.get(tw.id))!.status, 'paused')
})

test('H2: the in-flight marker is saved BEFORE the submission; on load it is reconciled from history, else paused', async () => {
  const data = new Map<string, string>()
  const h = harness({ data })
  const a = await h.engine.create({ kind: 'limit-buy', token: MEME, amount: E18, maxPrice: 1 })
  // a wallet killed in the middle of the submission: the executor never returns
  ;(h.engine as any).o.executor.buy = () => new Promise(() => {})
  h.setPrice(0.5)
  void h.engine.tick()
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(JSON.parse(data.get('orders.v1')!)[0].inFlight, 'persisted before submitting')
  // restart with the history showing the swap: recorded as a fill, not re-sent
  const found = harness({ data: new Map(data), reconcile: async () => ({ hash: '0xfound' }) })
  const x = (await found.engine.get(a.id))!
  assert.equal(x.status, 'done')
  assert.equal(x.fills[0].hash, '0xfound')
  await found.engine.tick()
  assert.equal(found.calls.length, 0)
  // restart without a matching history line: paused, outcome unknown, nothing sent
  const lost = harness({ data: new Map(data), reconcile: async () => null })
  const y = (await lost.engine.get(a.id))!
  assert.equal(y.status, 'paused')
  assert.equal(y.fills[0].unknown, true)
  lost.setPrice(0.5)
  await lost.engine.tick()
  assert.equal(lost.calls.length, 0)
})

test('H2: outcomeUnknown classifies relayer refusals and reverts as safe to retry', async () => {
  const { outcomeUnknown } = await import('../src/orders')
  assert.equal(outcomeUnknown(new Error('fetch failed'), { submitted: false }), false)
  assert.equal(outcomeUnknown(new Error('relayer 400: simulation failed'), { submitted: true }), false)
  assert.equal(outcomeUnknown(new Error('fetch failed'), { submitted: true }), true)
  assert.equal(outcomeUnknown(new Error('timeout'), { submitted: true, hash: '0x1' }), true)
  assert.equal(outcomeUnknown(new Error('transaction 0x1 reverted'), { submitted: true, hash: '0x1' }), false)
  assert.equal(outcomeUnknown(Object.assign(new Error('x'), { code: 'OUTCOME_UNKNOWN' }), { submitted: false }), true)
})

test('H4: two samples before arming; the level is re-checked at the FULL size and passed as the floor', async () => {
  let fullPrice = 0.9
  const h = harness({ samples: 2, quote: (_side, amountIn) => ({ amountIn, amountOut: BigInt(Math.floor(Number(amountIn) / fullPrice)), price: fullPrice }) })
  const a = await h.engine.create({ kind: 'limit-buy', token: MEME, amount: 10n * E18, maxPrice: 1 })
  h.setPrice(0.5)
  await h.engine.tick()
  assert.equal(h.calls.length, 0, 'one sample is not enough')
  h.setPrice(2)
  await h.engine.tick()
  h.setPrice(0.5)
  await h.engine.tick()
  assert.equal(h.calls.length, 0, 'a spike in between resets the count')
  // the reference price says yes, but at the order's own size the price is 1.3: no fill
  fullPrice = 1.3
  await h.engine.tick()
  assert.equal(h.calls.length, 0)
  assert.equal((await h.engine.get(a.id))!.status, 'active')
  fullPrice = 0.9
  await h.engine.tick()
  await h.engine.tick()
  assert.equal(h.calls.length, 0, 'backing off after the failure at size')
  h.clock.t += 61_000
  await h.engine.tick()
  await h.engine.tick()
  assert.equal(h.calls.length, 1)
  const opt = h.calls[0].args[3] as { floor: { out: bigint; per: bigint }; slippageBps: number }
  // the floor is the output at exactly the limit price: 10 WHYPE / 1 = 10 tokens
  assert.equal(opt.floor.per, 10n * E18)
  const floorTokens = Number(opt.floor.out) / 1e18
  assert.ok(Math.abs(floorTokens - 10) < 1e-6, `floor ${floorTokens}`)
})

test('H4: a one-check spike lifts the trailing peak by at most 20 %; L4: exits watch the SELL side', async () => {
  const sides: string[] = []
  const h = harness()
  ;(h.engine as any).o.feed.price = async (_t: Address, _p: Address, side: string) => (sides.push(side), price)
  let price = 1
  const o = await h.engine.create({ kind: 'exit', token: MEME, trailingBps: 1_000 })
  await h.engine.tick()
  price = 10 // a one-block spike
  await h.engine.tick()
  assert.equal((await h.engine.get(o.id))!.peak, 1.2)
  price = 1.15 // within 10 % of the capped peak: no sale (the spike alone would have sold)
  await h.engine.tick()
  assert.equal(h.calls.length, 0)
  assert.ok(sides.every((s) => s === 'sell'))
})

test('M4: waves refuse an oversized total and too many parts for the window', async () => {
  const U = (x: number) => BigInt(x) * 1_000_000n
  const USDC_ADDR = '0xb88339CB7199b77E23DB6E890353E22632Ba630f' as Address
  const { denominationsFor } = await import('../src/orders')
  const e = new OrderEngine({
    store: { get: async () => null, set: async () => {} }, feed: { price: async () => null },
    executor: { buy: async () => ({ hash: '0x' }), sell: async () => ({ hash: '0x' }), withdraw: async () => ({ hash: '0x' }) },
    defaultPayToken: WHYPE, denominations: denominationsFor({ USDC: USDC_ADDR, WHYPE }),
  })
  await assert.rejects(e.create({ kind: 'withdraw-waves', token: USDC_ADDR, total: U(1_000_000), parts: 5, durationMs: 6 * 3_600_000 }), /too large/)
  await assert.rejects(e.create({ kind: 'withdraw-waves', token: USDC_ADDR, total: U(400), parts: 2, durationMs: 60_000 }), /window of at least/)
  const ok = await e.create({ kind: 'withdraw-waves', token: USDC_ADDR, total: U(2_500), parts: 5, durationMs: 4 * 3_600_000 })
  assert.equal(ok.slots!.length, 5)
})

test('H5: fresh withdrawals record the address and its index in the fill', async () => {
  const h = harness()
  const o = await h.engine.create({ kind: 'withdraw-waves', token: WHYPE, total: 2n * E18, parts: 2, durationMs: 3_600_000 })
  for (let i = 0; i < 70; i++) {
    await h.engine.tick()
    h.clock.t += 60_000
  }
  const fills = (await h.engine.get(o.id))!.fills
  assert.equal(fills.length, 2)
  assert.ok(fills.every((f) => f.to === DEST && typeof f.freshIndex === 'number'))
  // the wallet executor passes the index through
  const ex = walletExecutor({
    quote: async () => ({ amountOut: 0n, amountIn: 0n, route: '' }), swap: async () => ({ hash: '0xa' }), sellFast: async () => ({ hash: '0xb' }),
    unshieldTimed: async () => ({ hash: '0xc' }), balances: async () => [], freshAddress: async () => ({ address: DEST, index: 77 }),
  })
  assert.deepEqual(await ex.withdraw(WHYPE, 1n, 'fresh', { gasDrop: true }), { hash: '0xc', to: DEST, freshIndex: 77 })
})

test('M1: share sells pass the order slippage (only a prepared sell with that slippage may be used)', async () => {
  const seen: unknown[] = []
  const ex = walletExecutor({
    quote: async () => ({ amountOut: 0n, amountIn: 0n, route: '' }), swap: async () => ({ hash: '0xa' }),
    sellFast: async (_t, _bps, o) => (seen.push(o?.slippageBps), { hash: '0xb' }),
    unshieldTimed: async () => ({ hash: '0xc' }), balances: async () => [],
  })
  await ex.sell(MEME, WHYPE, { fractionBps: 5_000 }, { slippageBps: 120 })
  assert.deepEqual(seen, [120])
})

test('L4: walletPriceFeed sell side quotes the token amount that the reference buys, and prices what selling gives', async () => {
  const q: string[] = []
  const feed = walletPriceFeed({
    quote: async (i, o, amountIn) => {
      q.push(`${i === WHYPE ? 'buy' : 'sell'} ${amountIn}`)
      // buy: 0.1 WHYPE -> 50 MEME; sell: 50 MEME -> 0.08 WHYPE (a 20 % sell tax)
      return i === WHYPE ? { amountIn, amountOut: 50n * E18, route: 'x' } : { amountIn, amountOut: (8n * E18) / 100n, route: 'x' }
    },
  }, { decimals: () => 18 })
  assert.equal(await feed.price(MEME, WHYPE, 'sell'), 0.08 / 50)
  assert.deepEqual(q, [`buy ${E18 / 10n}`, `sell ${50n * E18}`])
  const full = await feed.quote!(MEME, WHYPE, 'sell', 500n * E18)
  assert.equal(full!.amountIn, 500n * E18)
})

test('M2: a snipe waits while a buy-and-sell-back round trip loses more than maxLossBps (anti-snipe window / sniper fee)', async () => {
  const px = { buy: 0.001 as number | null, sell: 0.0006 as number | null }
  const calls: string[] = []
  const e = new OrderEngine({
    store: { get: async () => null, set: async () => {} },
    feed: { price: async (_t, _p, side) => (side === 'sell' ? px.sell : px.buy) },
    executor: { buy: async () => (calls.push('buy'), { hash: '0x1' }), sell: async () => ({ hash: '0x' }), withdraw: async () => ({ hash: '0x' }) },
    defaultPayToken: WHYPE, jitterMs: { min: 0, max: 0 }, confirmSamples: 1,
  })
  await e.create({ kind: 'snipe', token: MEME, amount: E18 })
  await e.tick()
  assert.deepEqual(calls, [], '40 % round-trip loss: the launch surcharge is still on')
  px.sell = 0.00092 // 8 %: the window is over
  await e.tick()
  assert.deepEqual(calls, ['buy'])
  assert.throws(() => validateSpec({ kind: 'snipe', token: MEME, amount: 1n, maxLossBps: 9_500 } as any, Date.now()), /maxLossBps/)
})

test('N2: a level that keeps failing at the order size backs off exponentially: few order-size quotes, persisted', async () => {
  const sizes: bigint[] = []
  const h = harness({ quote: (_side, amountIn) => (sizes.push(amountIn), { amountIn, amountOut: amountIn, price: 1.5 }) })
  const o = await h.engine.create({ kind: 'limit-buy', token: MEME, amount: 10n * E18, maxPrice: 1 })
  h.setPrice(0.5) // the reference size looks fine; the order's own size never does
  for (let i = 0; i < 120; i++) {
    await h.engine.tick()
    h.clock.t += 5_000 // 10 minutes of 5 s passes
  }
  assert.ok(sizes.length <= 4, `${sizes.length} order-size quotes in 10 minutes`)
  assert.equal(h.calls.length, 0)
  const x = (await h.engine.get(o.id))!
  assert.ok(x.sizeMisses! >= 1 && x.sizeRetryAt! > h.clock.t - 3_600_000)
  assert.ok(Math.abs(x.impact! - 3) < 1e-9, 'the measured impact of the size is kept as a local estimate')
  assert.ok(JSON.parse(h.data.get('orders.v1')!)[0].sizeRetryAt, 'the backoff is persisted')
})

test('N1: reconciliation matches the part only by its own amount and within a few minutes', async () => {
  const { historyReconciler } = await import('../src/orders')
  const at = 1_700_000_000_000
  const base = { id: 'ord-x', status: 'active', createdAt: at, updatedAt: at, fillsDone: 0, fills: [], failures: 0 } as any
  const sell = { ...base, spec: { kind: 'exit', token: MEME, payToken: WHYPE, stopLoss: 1 }, inFlight: { at, reason: 'stop-loss', amount: '0', expect: '1000' } }
  const hist = (e: any[]) => historyReconciler(async () => e)
  // a manual 1 % sell an hour later is NOT the stop-loss fill
  assert.equal(await hist([{ time: at + 3_600_000, type: 'swap', token: MEME, tokenOut: WHYPE, amount: '1000', hash: '0xlate' }])(sell), null)
  assert.equal(await hist([{ time: at + 10_000, type: 'swap', token: MEME, tokenOut: WHYPE, amount: '10', hash: '0xsmall' }])(sell), null)
  // the part itself (rounded down a little) right after it started
  assert.deepEqual(await hist([{ time: at + 10_000, type: 'swap', token: MEME, tokenOut: WHYPE, amount: '995', hash: '0xok' }])(sell), { hash: '0xok' })
  // a share of an unknown position cannot be matched: stays unknown
  assert.equal(await hist([{ time: at + 1_000, type: 'swap', token: MEME, tokenOut: WHYPE, amount: '5', hash: '0x1' }])({ ...sell, inFlight: { at, reason: 'stop-loss', amount: '0' } }), null)
  // a buy: the pay token in, the token out, the same amount
  const buy = { ...base, spec: { kind: 'limit-buy', token: MEME, payToken: WHYPE, amount: 7n, maxPrice: 1 }, inFlight: { at, reason: 'limit', amount: '7' } }
  assert.deepEqual(await hist([{ time: at + 2_000, type: 'swap', token: WHYPE, tokenOut: MEME, amount: '7', hash: '0xb' }])(buy), { hash: '0xb' })
  assert.equal(await hist([{ time: at + 2_000, type: 'swap', token: WHYPE, tokenOut: MEME, amount: '70', hash: '0xb' }])(buy), null)
})

test('N10: every order fill reaches the wallet as a background spend (noPreempt)', async () => {
  const seen: unknown[] = []
  const ex = walletExecutor({
    quote: async () => ({ amountOut: 0n, amountIn: 0n, route: '' }),
    swap: async (_i, _o, _a, o) => (seen.push(o?.noPreempt), { hash: '0xa' }),
    sellFast: async (_t, _b, o) => (seen.push(o?.noPreempt), { hash: '0xb' }),
    unshieldTimed: async (_t, _a, _to, _g, o) => (seen.push(o?.noPreempt), { hash: '0xc' }),
    balances: async () => [],
  })
  await ex.buy(MEME, WHYPE, 1n, { slippageBps: 100 })
  await ex.sell(MEME, WHYPE, { amount: 1n }, { slippageBps: 100 })
  await ex.sell(MEME, WHYPE, { fractionBps: 10_000 }, { slippageBps: 100 })
  await ex.withdraw(WHYPE, 1n, DEST, { gasDrop: false })
  assert.deepEqual(seen, [true, true, true, true])
})

test('R2: a relayer 5xx (gateway 502 / 504) after submission is an UNKNOWN outcome; 4xx and stream errors before sent are refusals', async () => {
  const { outcomeUnknown } = await import('../src/orders')
  assert.equal(outcomeUnknown(new Error('relayer 502: <html>Bad Gateway</html>'), { submitted: true }), true)
  assert.equal(outcomeUnknown(new Error('relayer 504: gateway timeout'), { submitted: true }), true)
  assert.equal(outcomeUnknown(new Error('relayer 400: simulation failed'), { submitted: true }), false)
  assert.equal(outcomeUnknown(new Error('relayer: simulation reverted'), { submitted: true }), false)
})

test('N1 (round 3): a part whose transaction hash was seen is reconciled by that exact hash only', async () => {
  const { historyReconciler } = await import('../src/orders')
  const at = 1_700_000_000_000
  const x = { id: 'ord-x', status: 'active', createdAt: at, updatedAt: at, fillsDone: 0, fills: [], failures: 0, spec: { kind: 'limit-buy', token: MEME, payToken: WHYPE, amount: 7n, maxPrice: 1 }, inFlight: { at, reason: 'limit', amount: '7', hash: '0xabc' } } as any
  const same = { time: at + 1_000, type: 'swap', token: WHYPE, tokenOut: MEME, amount: '7' }
  assert.equal(await historyReconciler(async () => [{ ...same, hash: '0xother' }])(x), null, 'same token / amount / time, another tx: not this part')
  assert.deepEqual(await historyReconciler(async () => [{ ...same, hash: '0xABC', time: at + 86_400_000 }])(x), { hash: '0xABC' })
  // the engine records the hash the moment the relayer reports it, before the outcome is known
  const data = new Map<string, string>()
  const h = harness({ data })
  await h.engine.create({ kind: 'limit-buy', token: MEME, amount: E18, maxPrice: 1 })
  ;(h.engine as any).o.executor.buy = (_t: unknown, _p: unknown, _a: unknown, o: any) => (o.onMark({ mark: 'relayer-sent', hash: '0xsent' }), new Promise(() => {}))
  h.setPrice(0.5)
  void h.engine.tick()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(JSON.parse(data.get('orders.v1')!)[0].inFlight.hash, '0xsent')
})

test('R3: during the size backoff an order still arms when the impact-corrected price clears the level by 10 %', async () => {
  let full = 1.5
  const h = harness({ quote: (_side, amountIn) => ({ amountIn, amountOut: amountIn, price: full }) })
  const o = await h.engine.create({ kind: 'limit-buy', token: MEME, amount: 10n * E18, maxPrice: 1 })
  h.setPrice(0.5)
  await h.engine.tick() // fails at size: impact 3, backoff 1 min
  assert.ok((await h.engine.get(o.id))!.sizeRetryAt! > h.clock.t)
  h.setPrice(0.32) // 0.32 x 3 = 0.96: under the level but not by 10 %: waits for the backoff
  h.clock.t += 5_000
  await h.engine.tick()
  assert.equal(h.calls.length, 0)
  full = 0.8
  h.setPrice(0.28) // 0.28 x 3 = 0.84: clears the level by more than 10 %
  h.clock.t += 5_000
  await h.engine.tick()
  assert.equal(h.calls.length, 1, 'armed and filled inside the backoff')
})

// ---------------------------------------------------------------- a store that reaches the disk later (SDK fileStore)

/** values live in memory; `disk` is what a killed process leaves behind */
function lateStore(disk = new Map<string, string>()) {
  const mem = new Map(disk)
  const s = { disk, broken: false, get: async (k: string) => mem.get(k) ?? null, set: async (k: string, v: string) => void mem.set(k, v), flush: async () => { if (s.broken) throw new Error('disk full'); for (const [k, v] of mem) disk.set(k, v) } }
  return s
}
function lateEngine(store: ReturnType<typeof lateStore>, send: () => Promise<{ hash: string }>, found: { hash: string } | null = null) {
  const part = async (x: any) => { await store.flush().catch(() => {}); await x.beforeRelay({ nullifiers: ['0x01'], commitments: ['0x02'] }); x.onMark?.({ mark: 'submitted' }); return send() }
  return new OrderEngine({
    store, defaultPayToken: WHYPE, jitterMs: { min: 0, max: 0 }, confirmSamples: 1, exclusive: (fn) => fn(), changes: (fn) => fn(), reconcile: async () => found,
    feed: { price: async () => 1 },
    executor: { recordsHandover: true, buy: (_t, _p, _a, x) => part(x), sell: (_t, _p, _h, x) => part(x), withdraw: (_t, _a, _d, x) => part(x), balance: async () => 100n * E18 },
  })
}

for (const spec of [
  { kind: 'dca', token: MEME, amount: E18, intervalMs: 3_600_000, count: 1 },
  { kind: 'limit-buy', token: MEME, amount: E18, maxPrice: 2 },
  { kind: 'exit', token: MEME, amount: E18, stopLoss: 2 },
] as any[]) test(`a process killed right after the hand-over does not send the part again (${spec.kind})`, async () => {
  const store = lateStore()
  let sent = 0
  let left: Map<string, string> | undefined
  const a = lateEngine(store, async () => { sent++; left = new Map(store.disk); return { hash: '0xaa' } })
  await a.create(spec)
  await a.tick()
  assert.equal(sent, 1)
  // the next process starts from what was on disk when the relayer got the transaction
  const b = lateEngine(lateStore(left), async () => { sent++; return { hash: '0xbb' } })
  await b.load()
  for (let i = 0; i < 3; i++) await b.tick()
  assert.equal(sent, 1)
  const [o] = await b.list()
  assert.notEqual(o.status, 'active')
  assert.equal(o.relayed?.length ?? 1, 1)
})

test('nothing is handed over when the record cannot be written to disk', async () => {
  const store = lateStore()
  let sent = 0
  const a = lateEngine(store, async () => { sent++; return { hash: '0xaa' } })
  await a.create({ kind: 'limit-buy', token: MEME, amount: E18, maxPrice: 2 } as any)
  store.broken = true
  await a.tick()
  assert.equal(sent, 0)
})

test('a cancelled order stays cancelled after a kill', async () => {
  const store = lateStore()
  const a = lateEngine(store, async () => ({ hash: '0xaa' }))
  const o = await a.create({ kind: 'limit-buy', token: MEME, amount: E18, maxPrice: 0.5 } as any)
  await store.flush()
  await a.cancel(o.id)
  const b = lateEngine(lateStore(store.disk), async () => ({ hash: '0xbb' }))
  await b.load()
  assert.equal((await b.list())[0].status, 'cancelled')
})
