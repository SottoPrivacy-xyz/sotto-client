/** What a third-party site can learn without the user, and what an equal request does while an earlier one is open (real wallet) */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Note, assetOf } from '@sotto/client'
import { ERR } from '../src/errors'
import { MEME, TX_HASH, USDC, WHYPE } from '../../client/test/mockVault'
import { BOB, FEES, U, W, chain, err, setup } from './dappVault'

const usdc = (...a: bigint[]) => a.map((x) => ({ amount: x * U, token: USDC }))
const GAS = { amount: 100n * W, token: WHYPE }
const no = () => Object.assign(new Error('no'), { code: 4001 })
type X = ReturnType<typeof setup>
const pay = (x: X, amount: bigint) => x.req('sotto_requestPayment', { token: 'USDC', to: BOB, amount: String(amount * U) })
const swap = async (x: X, amount: bigint) => {
  const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: String(amount * U), slippageBps: 100 })
  return x.req('sotto_swap', { quoteId: q.quoteId })
}
const ASK = { payment: pay, swap }
const answer = (p: Promise<any>) => p.then((r) => JSON.stringify(r), (e) => JSON.stringify([e.code, e.message, e.data]))

// ------------------------------------------------------------------ no oracle

/** pools a site can make for itself: they tell apart amounts a hair above and below what it asks about */
const POOLS: Record<string, (asked: () => bigint) => (a: bigint) => { out: bigint }[]> = {
  fair: () => (a) => [{ out: a * 2n }],
  cliff: (asked) => (a) => (a >= asked() ? [{ out: 1n }] : []),
  'x*y=k with two units': (asked) => (a) => {
    const net = (a * 9970n) / 10_000n
    const o = (2n * net) / ((asked() * 9970n) / 10_000n + net)
    return o > 0n ? [{ out: o }] : []
  },
}

test('no oracle: above or below the balance, with or without HYPE, one note or five: one answer, one window, the same look-ups', async () => {
  for (const [pool, make] of Object.entries(POOLS)) {
    for (const what of ['payment', 'swap'] as const) {
      const seen = new Map<string, string[]>()
      for (const notes of [[500n], [100n, 100n, 100n, 100n, 100n], [137n], []]) {
        for (const gas of [true, false]) {
          for (const amount of [2n, 136n, 499n, 500n, 501n, 100_000n]) {
            for (const clicks of ['reject', 'confirm if possible'] as const) {
              const x = setup({ notes: [...usdc(...notes), ...(gas ? [GAS] : [])], env: { fees: FEES }, routes: make(() => amount * U) })
              await x.req('sotto_connect')
              x.windows.length = 0
              x.s.onWindow = (_k, p) => (clicks === 'reject' || !p.blocked ? no() : true)
              const r = await answer(ASK[what](x, amount))
              const is = `${r} windows ${x.windows.length} quotes ${x.quoted.length} submitted ${x.env.submitted.length}`
              seen.set(is, [...(seen.get(is) ?? []), `${notes}${gas ? '+gas' : ''} asked ${amount}`])
            }
          }
        }
      }
      assert.equal(seen.size, 1, `${pool} ${what}: ${JSON.stringify([...seen].map(([k, v]) => [k, v.slice(0, 3)]))}`)
      assert.match([...seen.keys()][0], /^\[4001,.*windows 1 .*submitted 0$/)
    }
  }
})

/** writes down every call to the wallet and out of it */
function spy(x: X, log: string[]) {
  const text = (a: unknown[]) => JSON.stringify(a, (k, v) => (typeof v === 'bigint' ? String(v) : k === 'abi' ? undefined : v))
  const wrap = (o: any, name: string, methods: string[]) => {
    for (const k of methods) {
      const f = o[k]
      if (typeof f === 'function') o[k] = (...a: unknown[]) => { log.push(`${name}.${k} ${text(a).replaceAll(BOB, 'BOB').slice(0, 160)}`); return f.apply(o, a) }
    }
  }
  const all = (o: any) => [...new Set([...Object.keys(o), ...Object.getOwnPropertyNames(Object.getPrototypeOf(o))])].filter((k) => k !== 'constructor')
  wrap(x.a, 'wallet', ['balances', 'quote', 'roundExit', 'spendPreview', 'spendOutcome', 'resolveRecipient', 'sendTimed', 'swap'])
  wrap(x.inner, 'quote', ['quoteRoutes'])
  for (const k of ['indexer', 'relayer', 'client']) wrap(x.inner[k], k, all(x.inner[k]))
  wrap(x.dapps, 'dapps', ['token'])
}

test('no oracle: before the window, and after the page has gone, nothing depends on the wallet: the same calls, the same time', async () => {
  const RTT = 40
  for (const what of ['swap', 'payment'] as const) {
    // what a site can slow down at will (here: for ever): its pool for every amount but the one it names; or all of the wallet's part
    for (const slow of ['its pool', 'everything']) {
      // when the page goes: at once, just before the window, with the window open; or the user says no while the wallet still works
      for (const ends of ['at once', 'before the window', 'window open', 'rejected']) {
        const seen = new Map<string, string[]>()
        for (const notes of [[500n], [100n, 100n, 100n, 100n, 100n], [137n], []]) {
          for (const gas of [true, false]) {
            for (const amount of [100n, 136n, 499n, 501n, 100_000n]) {
              const x = setup({ notes: [...usdc(...notes), ...(gas ? [GAS] : [])], env: { fees: FEES } })
              await x.req('sotto_connect')
              const q = what === 'swap' && (await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: String(amount * U), slippageBps: 100 }))
              x.windows.length = 0
              const page = new AbortController()
              const log: string[] = []
              const routes = x.inner.quoteRoutes
              x.inner.quoteRoutes = async (a: unknown, b: unknown, n: bigint) => {
                if (n !== amount * U) await new Promise(() => {})
                if (!x.windows.length) x.s.t += RTT // the clock of the request: work beside the open window does not hold it up
                return routes(a, b, n)
              }
              if (slow === 'everything') for (const k of ['spendPreview', 'spendOutcome']) x.a[k] = () => new Promise(() => {})
              spy(x, log)
              x.dapps.wait = async (ms: number) => {
                x.s.t += ms
                if (ends === 'before the window') page.abort()
              }
              let calls = ''
              let no = () => {}
              if (ends === 'rejected') {
                const approve = x.b.approve as any
                x.b.approve = ((...a: unknown[]) => Promise.race([approve(...a), new Promise((_, f) => { no = () => f(Object.assign(new Error('no'), { code: 4001 })) })])) as any
              }
              x.s.onWindow = () => new Promise(() => {}) // the user takes his time
              x.s.onOpen = () => {
                calls = `window after ${log.length} calls; `
                setTimeout(() => (ends === 'rejected' ? no() : page.abort()), 5)
              }
              const t = x.s.t
              const run = answer(x.c.handle('https://shop.example', q ? { method: 'sotto_swap', params: { quoteId: q.quoteId } } : { method: 'sotto_requestPayment', params: { token: 'USDC', to: BOB, amount: String(amount * U) } }, page.signal))
              if (ends === 'at once') page.abort()
              let timer!: ReturnType<typeof setTimeout>
              const r = await Promise.race([run, new Promise<string>((ok) => { timer = setTimeout(() => ok('STILL PENDING'), 300) })])
              clearTimeout(timer)
              const before = calls ? log.slice(0, Number(/\d+/.exec(calls)![0])) : log
              const free = (await err(x.req('sotto_swap', { quoteId: 'none' }))).data.reason
              const is = `${r} then ${free} after ${x.s.t - t} ms; windows ${x.windows.length}; ${calls}${before.join(' | ').replaceAll(String(amount * U), 'ASKED')}`
              seen.set(is, [...(seen.get(is) ?? []), `${notes}${gas ? '+gas' : ''} asked ${amount}`])
            }
          }
        }
        const name = `${what}, slow: ${slow}, ends: ${ends}`
        assert.equal(seen.size, 1, `${name}: ${JSON.stringify([...seen].map(([k, v]) => [k, v.slice(0, 3)]), null, 1)}`)
        const [is] = seen.keys()
        assert.match(is, new RegExp(`^\\[4001,.*then QUOTE_EXPIRED after 500 ms; windows ${ends === 'window open' || ends === 'rejected' ? 1 : 0}; `), name)
        assert.doesNotMatch(is, /balances|spendPreview|spendOutcome|roundExit|relayer\.|leaves|nullif/i, name)
      }
    }
  }
})

test('no oracle: nothing that depends on the wallet fails before the window, whatever breaks', async () => {
  for (const what of ['payment', 'swap'] as const) {
    for (const breaks of ['fees', 'the price of the rounded amount', 'fee token']) {
      const x = setup({ notes: usdc(500_000n), env: { fees: FEES }, routes: (a) => (breaks.startsWith('the price') && a !== 102_999n * U ? [] : [{ out: a * 2n }]) })
      await x.req('sotto_connect')
      if (breaks === 'fees') x.a.spendPreview = async () => { throw new Error('relayer 502') }
      if (breaks === 'fee token') x.a.spendPreview = async () => ({ via: 'token', fee: 1n, feeToken: '0x0000000000000000000000000000000000000bad', merges: 0 })
      x.s.onWindow = () => no()
      x.windows.length = 0
      const e = await err(ASK[what](x, 102_999n))
      assert.deepEqual([e.code, e.data, x.windows.length], [4001, { reason: 'REJECTED', sent: false }, 1], `${what}: ${breaks}`)
      if (breaks === 'fees' || (what === 'swap' && breaks.startsWith('the price'))) assert.ok(x.windows[0].payload.blocked, `${what}: ${breaks}`)
    }
  }
})

test('the price that fell since the quote is told before the window: every wallet gets that answer', async () => {
  for (const notes of [usdc(500n), []]) {
    let rate = 200n
    const x = setup({ notes: [...notes, GAS], env: { fees: FEES }, routes: (a) => [{ out: a * rate }] })
    await x.req('sotto_connect')
    x.windows.length = 0
    const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: String(100n * U), slippageBps: 100 })
    rate = 190n
    assert.equal((await err(x.req('sotto_swap', { quoteId: q.quoteId }))).data.reason, 'QUOTE_EXPIRED')
    assert.equal(x.windows.length, 0)
  }
})

test('the window opens in steps of half a second after the request', async () => {
  for (const [took, waits] of [[0, 500], [120, 380], [499, 1], [500, 500], [1_730, 270]]) {
    for (const what of ['payment', 'swap'] as const) {
      const x = setup({ notes: [...usdc(500n), GAS], env: { fees: FEES } })
      const waited: number[] = []
      x.dapps.wait = async (ms: number) => void waited.push(ms)
      await x.req('sotto_connect')
      const token = x.dapps.token
      let first = true
      x.dapps.token = async (c, t) => { if (first) x.s.t += took; first = false; return token(c, t) }
      x.s.onWindow = () => { waited.push(-1); return no() }
      await err(ASK[what](x, 100n))
      assert.deepEqual(waited, [waits, -1], `${what} ${took}`)
    }
  }
})

// ------------------------------------------------------------------ equal requests

/** the relayer takes the submission and the answer is lost, or it refuses it and keeps it */
const FIRST = { 'lost answer': { status: 502, body: { error: 'bad gateway' } }, 'already being relayed': { status: 400, body: { error: 'nullifier already being relayed' } }, refusal: { status: 400, body: { error: 'simulation failed: rpc error' } } }
const nulls = (x: X, i: number) => x.env.submitted[i].body.proof.inputNullifiers as string[]
const share = (x: X, i: number, j: number) => nulls(x, i).some((n) => nulls(x, j).includes(n))

async function openOne(what: 'payment' | 'swap', why: keyof typeof FIRST, notes = usdc(100n, 90n)) {
  const x = setup({ notes: [...notes, GAS, GAS], env: { fees: FEES } })
  x.inner.earlierWaitMs = 50
  await x.req('sotto_connect')
  x.env.submitError = FIRST[why]
  const e = await err(ASK[what](x, 50n))
  assert.deepEqual([e.code, e.data.sent], [ERR.outcomeUnknown, 'unknown'])
  x.env.submitError = undefined
  x.s.t += 20_000
  return { x, first: x.env.submitted.length }
}

test('an equal payment or swap while the first is open: a warning, and a proof that excludes every earlier one', async () => {
  for (const what of ['payment', 'swap'] as const) {
    for (const why of Object.keys(FIRST) as (keyof typeof FIRST)[]) {
      const { x, first } = await openOne(what, why)
      // notes that fit better arrive: without the exclusion the second one would take them, and both could land
      for (const [k, amount, token] of [[5_000, 60n * U, USDC], [5_001, 50n * W, WHYPE]] as const) {
        const n = new Note({ owner: x.keys, keyIndex: k, amount, asset: assetOf(token) })
        x.env.rows.push({ index: x.env.rows.length, commitment: `0x${n.commitment.toString(16).padStart(64, '0')}`, encryptedOutput: n.encrypt() })
      }
      const r = await ASK[what](x, 50n)
      assert.equal(x.env.submitted.length, first + 1)
      for (let i = 0; i < first; i++) assert.ok(share(x, i, first), `${what} ${why}: submission ${i} and the repeat could both land`)
      assert.deepEqual(x.windows.at(-1)!.payload.repeat, ['open'], `${what} ${why}`)
      assert.deepEqual(r, { hash: TX_HASH, status: 'included' })
    }
  }
})

test('another amount, another pair or another site is another request: nothing is excluded, no warning', async () => {
  const { x, first } = await openOne('swap', 'lost answer')
  await swap(x, 51n)
  assert.deepEqual(x.windows.at(-1)!.payload.repeat, [])
  assert.equal(x.disk.filter((d) => d.status === 'pending').length, 1)
  await x.req('sotto_connect', undefined, 'https://other.example')
  const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: String(50n * U) }, 'https://other.example')
  await x.req('sotto_swap', { quoteId: q.quoteId }, 'https://other.example')
  assert.deepEqual(x.windows.at(-1)!.payload.repeat, [])
  assert.equal(x.env.submitted.length, first + 2)
})

test('the first one lands while the window of the second is open: its hash is the answer, marked, and nothing is sent', async () => {
  for (const what of ['payment', 'swap'] as const) {
    const { x, first } = await openOne(what, 'lost answer')
    x.s.onWindow = () => {
      x.env.spentNullifiers = [...nulls(x, 0)]
      x.land(0)
      return true
    }
    const r = await ASK[what](x, 50n)
    assert.deepEqual(r, { hash: TX_HASH, status: 'included', earlier: true }, what)
    assert.equal(x.env.submitted.length, first)
    assert.deepEqual(x.disk.map((d) => [d.status, d.hash]), [['confirmed', TX_HASH]], 'one payment, one entry')
    // now it is settled: the same once more is a real second payment
    x.s.onWindow = () => true
    x.s.t += 20_000
    delete (x.inner.indexer as any).spentBy
    const again = await ASK[what](x, 50n)
    assert.deepEqual(x.windows.at(-1)!.payload.repeat, ['paid'])
    assert.deepEqual([again.earlier, x.env.submitted.length], [undefined, first + 1])
    assert.equal(share(x, 0, first), false, 'other notes')
  }
})

test('the repeat stops before it is handed over while the first is open: the answer stays "unknown"', async () => {
  for (const what of ['payment', 'swap'] as const) {
    const { x, first } = await openOne(what, 'lost answer')
    const send = what === 'payment' ? 'sendTimed' : 'swap'
    x.a[send] = async () => { throw Object.assign(new Error('notes are not free'), { code: 'EARLIER_NOTES_BUSY' }) }
    const e = await err(ASK[what](x, 50n))
    assert.deepEqual([e.code, e.data.sent, x.env.submitted.length], [ERR.outcomeUnknown, 'unknown', first])
    assert.equal(x.disk.filter((d) => d.status === 'pending').length, 1)
    // another transaction spent the notes of the first: now "nothing was sent" is true
    x.s.t += 20_000
    x.land(0, true)
    x.s.onWindow = () => true
    assert.equal((await err(ASK[what](x, 50n))).data.sent, false)
  }
})

test('an answer that was "unknown" is pointed out however late, until the user confirmed an equal one', async () => {
  const { x } = await openOne('payment', 'lost answer')
  x.land(0)
  await x.c.settleSpends(31337)
  assert.equal(x.disk[0].status, 'confirmed')
  delete (x.inner.indexer as any).spentBy
  x.s.t += 24 * 3_600_000
  x.s.onWindow = () => no()
  await err(pay(x, 50n))
  assert.deepEqual(x.windows.at(-1)!.payload.repeat, ['paid'])
  x.s.onWindow = () => true
  x.s.t += 24 * 3_600_000
  await pay(x, 50n)
  assert.deepEqual(x.windows.at(-1)!.payload.repeat, ['paid'])
  x.s.t += 24 * 3_600_000
  await pay(x, 50n)
  assert.deepEqual(x.windows.at(-1)!.payload.repeat, [])
})

test('a merge that landed before the payment was refused: the repeat still excludes the payment', async () => {
  const x = setup({ notes: [...usdc(20n, 20n, 20n, 20n), GAS], env: { fees: FEES } })
  let refuse = true
  chain(x, (i) => i === 0 || !refuse)
  await x.req('sotto_connect')
  const push = x.env.submitted.push
  x.env.submitted.push = (...a) => {
    const n = push(...a)
    if (n >= 1 && refuse) x.env.submitErrorOnce = { status: 400, body: { error: 'simulation reverted' } }
    if (n === 1) x.env.submitErrorOnce = undefined
    return n
  }
  const e = await err(pay(x, 50n))
  assert.equal(e.code, ERR.outcomeUnknown)
  const sent = x.env.submitted.length
  refuse = false
  x.env.submitErrorOnce = undefined
  x.s.t += 20_000
  await pay(x, 50n)
  assert.deepEqual(x.windows.at(-1)!.payload.repeat, ['open'])
  for (let i = 1; i < sent; i++) assert.ok(share(x, i, x.env.submitted.length - 1))
})
