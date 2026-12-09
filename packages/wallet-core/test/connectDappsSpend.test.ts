/** What a third party's window says against what is proved and handed to the relayer, through the real wallet (dappVault.ts) */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseUnits } from 'viem'
import { ERR } from '../src/errors'
import { MEME, TX_HASH, USDC, WHYPE } from '../../client/test/mockVault'
import { BOB, F, FEES, SHOP, U, W, err, leaves, setup } from './dappVault'

// ------------------------------------------------------------------ M1: the window is the limit

test('swap, fee paid in the token: never more than "You pay", never less than "At least" (40 random roundings)', async () => {
  for (const amountIn of [102_999_999_999n, 100_000n * U]) {
    for (let i = 0; i < 40; i++) {
      const x = setup({ notes: [{ amount: 200_000n * U, token: USDC }], env: { fees: FEES } })
      await x.req('sotto_connect')
      const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: String(amountIn), slippageBps: 100 })
      await x.req('sotto_swap', { quoteId: q.quoteId })
      const p = x.windows.at(-1)!.payload
      assert.equal(x.env.submitted.length, 1)
      const spent = leaves(x.env.submitted[0])
      assert.ok(spent <= parseUnits(p.pay, 6), `run ${i}: spent ${spent}, shown ${p.pay}`)
      assert.ok(spent <= amountIn)
      assert.ok(x.floors[0] >= parseUnits(p.atLeast, 18), `run ${i}: floor ${x.floors[0]}, shown ${p.atLeast}`)
    }
  }
})

test('swap: a window confirmed 16 minutes later still swaps the amount it shows', async () => {
  for (let i = 0; i < 15; i++) {
    const x = setup({ notes: [{ amount: 200_000n * U, token: USDC }, { amount: 100n * W, token: WHYPE }], env: { fees: FEES } })
    await x.req('sotto_connect')
    const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: '102999999999', slippageBps: 100 })
    const now = Date.now
    x.s.onWindow = () => { x.s.t += 16 * 60_000; Date.now = () => now() + 16 * 60_000; return true }
    try {
      await x.req('sotto_swap', { quoteId: q.quoteId })
    } finally {
      Date.now = now
    }
    const p = x.windows.at(-1)!.payload
    // the fee comes from a gas note: "You pay" is exactly what leaves
    assert.equal(-BigInt(x.env.submitted[0].body.extData.extAmount), parseUnits(p.pay, 6))
    assert.ok(x.floors[0] >= parseUnits(p.atLeast, 18))
  }
})

test('the relayer raises its fee while the window is open: up to the shown fee it is paid, above it nothing is sent', async () => {
  for (const [fee, ok] of [[(F * 12n) / 10n, true], [(F * 12n) / 10n + 1n, false]] as const) {
    for (const what of ['payment', 'swap']) {
      const fees = structuredClone(FEES)
      const x = setup({ notes: [{ amount: 200n * U, token: USDC }], env: { fees } })
      await x.req('sotto_connect')
      const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: String(100n * U) })
      x.s.onWindow = () => { fees.swap[USDC] = fees.transfer[USDC] = fee; return true }
      const run = what === 'swap' ? x.req('sotto_swap', { quoteId: q.quoteId }) : x.req('sotto_requestPayment', { token: 'USDC', amount: String(100n * U), to: BOB })
      if (ok) {
        await run
        assert.equal(BigInt(x.env.submitted[0].body.extData.fee), fee)
        assert.equal(x.windows.at(-1)!.payload.fee.amount, '0.06')
        if (what === 'swap') assert.ok(leaves(x.env.submitted[0]) <= parseUnits(x.windows.at(-1)!.payload.pay, 6))
      } else {
        const e = await err(run)
        assert.deepEqual([e.data.reason, e.data.sent, x.env.submitted.length], ['UNAVAILABLE', false, 0])
      }
    }
  }
})

// ------------------------------------------------------------------ M3: only the chain says "not sent"

const PAY = { token: 'USDC', amount: String(100n * U), to: BOB }
const REFUSALS = ['HTTP request failed', 'refused: these notes are already being relayed', 'simulation reverted: already spent', 'fee too low']

test('the relayer answers 4xx after the proof was handed over: unknown, landed or dead, and the repeat warning stays', async () => {
  for (const error of REFUSALS) {
    for (const end of ['open', 'landed', 'dead'] as const) {
      const x = setup({ notes: [{ amount: 500n * U, token: USDC }], env: { fees: FEES, submitErrorOnce: { status: 400, body: { error } } } })
      await x.req('sotto_connect')
      const push = x.env.submitted.push.bind(x.env.submitted)
      x.env.submitted.push = (...a) => {
        assert.equal(x.disk[0]?.status, 'pending', 'on record before the relayer has the proof')
        assert.deepEqual(x.disk[0].txs.at(-1)!.nullifiers, a[0].body.proof.inputNullifiers)
        const n = push(...a)
        if (end !== 'open') x.land(0, end === 'dead')
        return n
      }
      const r = await x.req('sotto_requestPayment', PAY).catch((e) => e)
      if (end === 'landed') assert.deepEqual(r, { hash: TX_HASH, status: 'included' })
      else if (end === 'dead') assert.deepEqual(r.data, { reason: 'FAILED', sent: false })
      else assert.deepEqual([r.code, r.data], [ERR.outcomeUnknown, { reason: 'OUTCOME_UNKNOWN', sent: 'unknown' }], error)
      assert.equal(x.disk[0].status, { open: 'pending', landed: 'confirmed', dead: 'failed' }[end])
      x.env.submitted.push = push
      x.s.onWindow = () => Object.assign(new Error('no'), { code: 4001 })
      await err(x.req('sotto_requestPayment', PAY))
      assert.deepEqual(x.windows.at(-1)!.payload.repeat, { open: ['open'], landed: ['paid'], dead: [] }[end], `${error} ${end}`)
    }
  }
})

test('swap routes: after a refusal the next route spends a note of the first, so only one can land; a refusal proves nothing', async () => {
  const routes = (a: bigint) => [{ out: a * 2n }, { out: a * 2n - 1n }]
  const run = async (o: { landed?: boolean; below?: boolean }) => {
    const x = setup({
      notes: [{ amount: 150n * U, token: USDC }, { amount: 150n * U, token: USDC }], env: { fees: FEES, submitErrorOnce: { status: 400, body: { error: 'simulation reverted: route' } } },
      routes: o.below ? (a) => [{ out: a * 2n }, { out: a }] : routes,
    })
    await x.req('sotto_connect')
    const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: String(100n * U) })
    if (o.landed) {
      const push = x.env.submitted.push.bind(x.env.submitted)
      x.env.submitted.push = (...a) => { const n = push(...a); x.land(0); return n }
    }
    return { x, r: await x.req('sotto_swap', { quoteId: q.quoteId }).catch((e) => e) }
  }
  const both = await run({})
  assert.equal(both.r.status, 'included')
  const [a, b] = both.x.env.submitted.map((s) => s.body.proof.inputNullifiers as string[])
  assert.ok(a.some((n) => b.includes(n)), 'the second proof conflicts with the first')
  assert.equal(both.x.disk[0].txs.length, 2)
  // route 2 is below the floor, so nothing more is handed over: route 1 is still only refused by word
  const one = await run({ below: true })
  assert.deepEqual([one.x.env.submitted.length, one.r.code, one.r.data], [1, ERR.outcomeUnknown, { reason: 'OUTCOME_UNKNOWN', sent: 'unknown' }])
  // and when the chain has it, that is the answer
  assert.deepEqual((await run({ below: true, landed: true })).r, { hash: TX_HASH, status: 'included' })
})

// ------------------------------------------------------------------ L4: merges

test('many small notes: the window has the number of merges and the fees of all transactions', async () => {
  const x = setup({ notes: Array.from({ length: 5 }, () => ({ amount: 10n * U, token: USDC })), env: { fees: FEES } })
  await x.req('sotto_connect')
  x.s.onWindow = () => Object.assign(new Error('no'), { code: 4001 })
  await err(x.req('sotto_requestPayment', { ...PAY, amount: String(35n * U) }))
  const p = x.windows.at(-1)!.payload
  const preview = await x.a.spendPreview(USDC, 'transfer', 35n * U)
  assert.ok(preview.merges > 0)
  assert.equal(p.fee.merges, preview.merges)
  assert.equal(preview.fee, F * BigInt(preview.merges + 1))
  assert.equal(parseUnits(p.fee.amount, 6), (preview.fee * 12n) / 10n)
})

// ------------------------------------------------------------------ M4: quotes say nothing about the wallet

test('a pool that returns its whole reserve: two sites get the same numbers, and only the amount they asked for is quoted', async () => {
  const seen = new Set<string>()
  for (let i = 0; i < 12; i++) {
    const x = setup({ notes: [{ amount: 200_000n * U, token: USDC }], env: { fees: FEES }, owner: `wallet ${i}`, routes: (a) => [{ out: 10n ** 30n / a }] })
    for (const o of [SHOP, 'https://other.example']) {
      await x.req('sotto_connect', undefined, o)
      const q = await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: '102999999999' }, o)
      seen.add([q.amountIn, q.amountOut, q.minOut].join())
    }
    assert.deepEqual([...new Set(x.quoted)], [102_999_999_999n])
  }
  assert.equal(seen.size, 1, 'every wallet and every site: one answer')
})
