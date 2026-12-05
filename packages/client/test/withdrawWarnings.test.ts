/**
 * The withdraw form's privacy checks (exitPreview kind 'withdraw'): amount close to / soon after one of this wallet's
 * deposits, few depositors of a token the wallet deposited, a recipient that deposited, and no duplicate of the
 * exact-amount warning. A swap preview gets none of them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress } from 'viem'
import { saveJson } from '../src/scheduler'
import { mockVault, relayerFee, USDC, WHYPE, GWEI } from './mockVault'

const fees = () => ({
  transfer: { [WHYPE]: relayerFee('transfer', GWEI), [USDC]: 200_000n },
  withdraw: { [WHYPE]: relayerFee('withdraw', GWEI), [USDC]: 200_000n },
  swap: { [WHYPE]: relayerFee('swap', GWEI), [USDC]: 300_000n },
  ticket: { [WHYPE]: relayerFee('ticket', GWEI) },
})
const U6 = 10n ** 6n
const DEPOSITOR = getAddress('0x00000000000000000000000000000000dead0001')
const OTHER = getAddress('0x00000000000000000000000000000000c0ffee02')
const HOUR = 3600_000

function wallet(deposits: { amount: bigint; ago: number }[], publicDeposits = 100) {
  const m = mockVault({ notes: [{ amount: 500n * U6, token: USDC }, { amount: 10n ** 17n, token: WHYPE }], env: { fees: fees() } })
  const w = m.w as any
  w.publicDeposits = async () => publicDeposits
  const ready = saveJson(w.store, 'deposits', deposits.map((d) => ({ token: USDC, amount: d.amount.toString(), from: DEPOSITOR, time: Date.now() - d.ago })))
  return { m, ready }
}
const codes = (p: { warnings: { code: string }[] }) => p.warnings.map((w) => w.code).sort()

test('withdrawal close to a deposit, an hour after it: both warnings, and waves are suggested in the messages', async () => {
  const { m, ready } = wallet([{ amount: 100n * U6, ago: HOUR }])
  await ready
  const p = await m.w.exitPreview(USDC, 99_500_000n, { kind: 'withdraw' })
  assert.deepEqual(codes(p).filter((c) => c !== 'ROUNDED_EXIT'), ['AMOUNT_MATCHES_DEPOSIT', 'TIMING_NEAR_DEPOSIT'])
  const timing = p.warnings.find((w) => w.code === 'TIMING_NEAR_DEPOSIT')!
  assert.match(timing.message, /an hour ago/)
  assert.match(timing.message, /waves/)
})

test('the exact deposit amount: one warning (exact), not also "close to a deposit"', async () => {
  const { m, ready } = wallet([{ amount: 100n * U6, ago: 3 * 24 * HOUR }])
  await ready
  const p = await m.w.exitPreview(USDC, 100n * U6, { kind: 'withdraw' })
  assert.ok(p.warnings.some((w) => w.code === 'EXACT_PUBLIC_AMOUNT'))
  assert.ok(!p.warnings.some((w) => w.code === 'AMOUNT_MATCHES_DEPOSIT'))
  assert.ok(!p.warnings.some((w) => w.code === 'TIMING_NEAR_DEPOSIT'), 'three days later is outside the window')
})

test('recipient that deposited: WITHDRAW_TO_DEPOSITOR (danger); another address: none', async () => {
  const { m, ready } = wallet([{ amount: 100n * U6, ago: 3 * 24 * HOUR }])
  await ready
  const to = await m.w.exitPreview(USDC, 37n * U6, { kind: 'withdraw', recipient: DEPOSITOR })
  const d = to.warnings.find((w) => w.code === 'WITHDRAW_TO_DEPOSITOR')
  assert.equal(d?.level, 'danger')
  const other = await m.w.exitPreview(USDC, 37n * U6, { kind: 'withdraw', recipient: OTHER })
  assert.deepEqual(codes(other), [])
})

test('few depositors: only for a token this wallet deposited itself', async () => {
  const { m, ready } = wallet([{ amount: 100n * U6, ago: 3 * 24 * HOUR }], 3)
  await ready
  const p = await m.w.exitPreview(USDC, 37n * U6, { kind: 'withdraw' })
  assert.equal(p.warnings.find((w) => w.code === 'LOW_ANONYMITY')?.level, 'danger')
  // no deposit of its own: the token came in privately (a swap), there is no deposit of the user's to trace back to
  const { m: m2 } = wallet([], 3)
  const p2 = await m2.w.exitPreview(USDC, 37n * U6, { kind: 'withdraw' })
  assert.ok(!p2.warnings.some((w) => w.code === 'LOW_ANONYMITY'))
})

test('a swap preview gets no deposit checks; no standard-amount noise on a withdrawal', async () => {
  const { m, ready } = wallet([{ amount: 100n * U6, ago: HOUR }], 3)
  await ready
  const s = await m.w.exitPreview(USDC, 99_500_000n, { kind: 'swap' })
  assert.ok(!s.warnings.some((w) => ['AMOUNT_MATCHES_DEPOSIT', 'TIMING_NEAR_DEPOSIT', 'LOW_ANONYMITY', 'WITHDRAW_TO_DEPOSITOR'].includes(w.code)))
  const p = await m.w.exitPreview(USDC, 37n * U6, { kind: 'withdraw' })
  assert.ok(!p.warnings.some((w) => w.code === 'NON_STANDARD_AMOUNT' || w.code === 'MAX_PRIVACY_OFF'))
})
