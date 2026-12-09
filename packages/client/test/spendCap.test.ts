/**
 * What a confirm window may promise (spendPreview, SendOptions.cap, ExactSwapOptions): the fees and merges of the preview are
 * what the spend really pays, and a spend that would cost more stops before anything is sent. Mocked relayer, indexer, RPC.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address, Hex } from 'viem'
import { SottoKeys, encodePaymentLink, type Route, type SpendFingerprints } from '../src'
import { mockVault, seed, ADAPTER, MEME, USDC, WHYPE } from './mockVault'

const BOB = encodePaymentLink(new SottoKeys(seed('bob')).address, { withKey: true })
const W = 10n ** 15n // relayer fee in WHYPE
const F = 50_000n // relayer fee in USDC
const U = 10n ** 6n
const table = () => ({ swap: { [USDC]: 2n * F, [WHYPE]: 2n * W }, transfer: { [USDC]: F, [WHYPE]: W } })

/** every accepted transaction lands: its nullifiers are spent, its outputs are new leaves */
function chain(notes: { amount: bigint; token: Address }[], fees = table()) {
  const m = mockVault({ notes, env: { fees, receipt: null, spentNullifiers: [] } })
  const push = m.env.submitted.push.bind(m.env.submitted)
  m.env.submitted.push = (x) => {
    const { proof, extData: e } = x.body
    if (!m.env.submitError && !m.env.submitErrorOnce) {
      m.env.spentNullifiers!.push(...proof.inputNullifiers)
      ;[e.encryptedOutput1, e.encryptedOutput2, e.encryptedGasOutput].forEach((encryptedOutput, i) => m.env.rows.push({ index: m.env.rows.length, commitment: proof.outputCommitments[i], encryptedOutput }))
    }
    return push(x)
  }
  const i = m.w as any
  i.routeExecution = async () => ({ target: ADAPTER, callData: '0x', nativeIn: false, nativeOut: false, usePermit2: false })
  i.quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => [2n, 1n].map((k) => ({ venue: 'montra', description: `x${k}`, tokenIn, tokenOut, amountIn, amountOut: amountIn * k }) as unknown as Route)
  return m
}
const paid = (m: ReturnType<typeof chain>, token: Address) => m.env.submitted.reduce((s, x) => s + BigInt(token === WHYPE && BigInt(x.body.extData.gasFee) > 0n ? x.body.extData.gasFee : x.body.extData.fee), 0n)

test('spendPreview is what the spend pays: fees, fee token and merges, over many note sets', async () => {
  let seen = { merged: 0, gas: 0, token: 0, short: 0 }
  let r = 7
  const rnd = (n: number) => (r = (r * 48_271) % 2_147_483_647) % n
  for (let i = 0; i < 60; i++) {
    const token = i % 3 === 0 ? WHYPE : USDC
    const unit = token === WHYPE ? W : F
    const notes = Array.from({ length: 1 + rnd(7) }, () => ({ amount: unit * BigInt(1 + rnd(40)), token }))
    if (token === USDC && i % 2) notes.push({ amount: W * BigInt(1 + rnd(8)), token: WHYPE })
    const total = notes.filter((n) => n.token === token).reduce((s, n) => s + n.amount, 0n)
    const amount = (total * BigInt(30 + rnd(75))) / 100n
    const m = chain(notes)
    const p = await m.w.spendPreview(token, 'transfer', amount)
    const send = () => m.w.sendTimed(token, BOB, amount, { cap: { feeToken: p.feeToken, fee: p.fee, merges: p.merges }, ...(p.via === 'gas-note' ? { noVisibleFee: true } : {}) })
    const what = `${i}: ${notes.map((n) => `${n.amount / (n.token === WHYPE ? W : F)}${n.token === WHYPE ? 'w' : 'u'}`)} pay ${amount} ${JSON.stringify({ ...p, fee: String(p.fee) })}`
    if (p.short) {
      seen.short++
      await assert.rejects(send(), () => true, what)
      continue
    }
    await send().catch((e) => assert.fail(`${what}: ${e.message}`))
    assert.equal(m.env.submitted.length, p.merges + 1, what)
    assert.equal(paid(m, p.feeToken), p.fee, what)
    seen[p.via === 'token' ? 'token' : 'gas']++
    if (p.merges) seen.merged++
  }
  assert.ok(seen.merged > 5 && seen.gas > 5 && seen.token > 5 && seen.short > 3, JSON.stringify(seen))
})

test('cap: a higher fee, a fee in another token or one more merge stops before anything is sent', async () => {
  const over = (e: any) => e.code === 'SPEND_OVER_CAP' || e.code === 'FEE_TOKEN_VISIBLE'
  const one = () => chain([{ amount: 100n * U, token: USDC }, { amount: 100n * W, token: WHYPE }])
  const cap = { feeToken: WHYPE, fee: W, merges: 0 }
  for (const [m, o] of [
    [one(), { cap: { ...cap, fee: W - 1n } }], [one(), { cap: { ...cap, feeToken: USDC, fee: F - 1n } }],
    [chain([{ amount: 100n * U, token: USDC }]), { cap: { ...cap, fee: 10n ** 30n } }], [chain([{ amount: 100n * U, token: USDC }]), { cap: { ...cap, fee: 10n ** 30n }, noVisibleFee: true }],
    [chain([...Array(4).fill({ amount: 4n * U, token: USDC }), { amount: 100n * W, token: WHYPE }]), { cap: { ...cap, fee: 10n * W } }],
  ] as const) {
    await assert.rejects(m.w.sendTimed(USDC, BOB, 10n * U, o), over)
    assert.equal(m.env.submitted.length, 0)
  }
  // the fee table is read again: a rise since the preview is seen here, not refused by the relayer
  const m = one()
  await m.w.spendPreview(USDC, 'transfer', 10n * U)
  m.env.fees.transfer[WHYPE] = 2n * W
  await assert.rejects(m.w.sendTimed(USDC, BOB, 10n * U, { cap }), over)
  assert.equal(m.env.submitted.length, 0)
})

test('exact swap: the amount is not rounded again and the fee comes on top; every further route conflicts with the earlier ones', async () => {
  const m = chain([{ amount: 60n * U, token: USDC }, { amount: 60n * U, token: USDC }, { amount: 60n * U, token: USDC }])
  m.env.submitErrorOnce = { status: 400, body: { error: 'simulation reverted: TooLittleReceived' } }
  const told: SpendFingerprints[] = []
  const amount = 51_234_567n
  await m.w.swap(USDC, MEME, amount, { exactIn: true, cap: { feeToken: USDC, fee: 2n * F, merges: 0 }, beforeRelay: async (x) => void told.push(x) })
  assert.equal(m.env.submitted.length, 2)
  for (const x of m.env.submitted) assert.deepEqual([x.body.extData.extAmount, x.body.extData.fee].map(BigInt), [-amount, 2n * F])
  assert.deepEqual(told.map((x) => x.nullifiers), m.env.submitted.map((x) => x.body.proof.inputNullifiers))
  const real = new Set<Hex>(m.env.spentNullifiers as Hex[])
  assert.ok(told[0].nullifiers.some((n) => real.has(n)), 'the second one spends a note of the first: at most one lands')
})
