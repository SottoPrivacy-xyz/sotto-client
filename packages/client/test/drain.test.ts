/**
 * Emptying a wallet (2026-12-03 mainnet drain left 0.027 HYPE: "insufficient private balance", then "value does not
 * fit"). withdrawAll takes two notes per withdrawal with the fee from them, no change, no merges; the spend path never
 * merges two notes worth less than the fee together (that asked for a negative note).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockVault, relayerFee, WHYPE, USDC, GWEI } from './mockVault'

const F = relayerFee('withdraw', GWEI)
const T = relayerFee('transfer', GWEI)
const fees = { transfer: { [WHYPE]: T }, withdraw: { [WHYPE]: F } }
const EOA = '0x00000000000000000000000000000000000000E0' as const
const exts = (env: any) => env.submitted.map((x: any) => x.body.extData)

test('withdrawAll: pairs of notes, fee from them, no change; dust that cannot pay its fee stays (reported)', async () => {
  // a big note, dust left by earlier fees, a mid note
  const amounts = [10n * F, F / 2n + 1n, 2n * F, F / 3n, F / 4n]
  const { w, env } = mockVault({ notes: amounts.map((amount) => ({ amount, token: WHYPE })), env: { fees } })
  const r = await w.withdrawAll(WHYPE, EOA)
  const e = exts(env)
  assert.equal(e.length, 1)
  for (const x of e) {
    assert.equal(BigInt(x.fee), F, 'the fee comes from the withdrawn notes')
    assert.equal(BigInt(x.gasFee), 0n, 'no gas note')
    assert.equal(x.recipient.toLowerCase(), EOA.toLowerCase())
  }
  // 10F + 2F -> 11F; F/2 + F/3 -> < F: stop. Left: F/2+1 + F/3 + F/4 (dust)
  assert.equal(r.withdrawn, 11n * F)
  assert.equal(r.left, F / 2n + 1n + F / 3n + F / 4n)
  assert.equal(r.dust, 3)
  assert.ok(r.left < 2n * F)
})

test('a spend that would merge two notes worth less than the fee together fails clearly (no "value does not fit")', async () => {
  // no gas note above the fee besides the two inputs: the old path merged notes[1] + notes[2] with the fee from them
  const amounts = [F - 1n, F / 3n, F / 3n, F / 4n]
  const { w, env } = mockVault({ notes: amounts.map((amount) => ({ amount, token: WHYPE })), env: { fees }, options: { privacy: { roundPublicExits: false } } })
  const bal = await w.balance(WHYPE)
  await assert.rejects(w.withdraw(WHYPE, bal - F, EOA, { gasDrop: false }), (e: Error) => /smaller than a relayer fee/.test(e.message) && !/does not fit/.test(e.message))
  assert.equal(env.submitted.length, 0)
})

test('USDC in many small notes: the spend merges them (the dust check uses the token own fee, not the WHYPE fee in wei)', async () => {
  // mainnet 2026-12-04: 10.03 USDC in 13 notes, a 5.7 USDC send failed with "notes smaller than a relayer fee" because
  // two USDC notes (6 decimals) were compared with the WHYPE transfer fee (wei)
  const U = 1_000_000n
  const usdcFees = { transfer: { [WHYPE]: T, [USDC]: 50_000n }, withdraw: { [WHYPE]: F, [USDC]: 60_000n } }
  const amounts = [2n * U, 2n * U, 2n * U, 2n * U, 1n * U, 1n * U]
  const { w, env } = mockVault({ notes: amounts.map((amount) => ({ amount, token: USDC })), env: { fees: usdcFees }, options: { privacy: { roundPublicExits: false } } })
  // the mock vault does not mint the merged note, so only the first step is checked: a merge is sent, no dust error
  const err = await w.withdraw(USDC, 5n * U, EOA, { gasDrop: false }).then(() => null, (e: Error) => e)
  assert.ok(!err || !/smaller than a relayer fee/.test(err.message), err?.message)
  assert.ok(env.submitted.length >= 1, 'a merge went to the relayer')
  assert.equal(env.submitted[0].body.extData.recipient.toLowerCase(), '0x0000000000000000000000000000000000000000', 'the first transaction is a private merge, not the withdrawal')
})
