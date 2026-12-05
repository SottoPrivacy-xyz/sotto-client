import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GAS_DROP_UNITS, FEE_CAP_DEFAULTS, bucketUp } from '../src'

const GWEI = 10n ** 9n

test('gas drop: covers one later deposit from the fresh address (1.3M gas x 1.5 margin at 2x base fee)', () => {
  // a deposit ("make private") is ~1.22M gas; a wallet must hold gas limit x max fee (= 2 x base fee) to send it
  assert.ok(GAS_DROP_UNITS >= (1_300_000n * 3n) / 2n * 2n, 'drop too small for one deposit')
  for (const gp of [GWEI / 2n, GWEI, 2n * GWEI]) {
    const drop = bucketUp(GAS_DROP_UNITS * gp)
    assert.ok(drop >= 1_220_000n * 2n * gp, `drop ${drop} cannot pay a 1.22M-gas deposit at ${gp} wei (max fee 2x)`)
  }
  // at today's ~0.5 gwei: 0.002 HYPE (was 0.0007 with 1M units)
  assert.equal(bucketUp(GAS_DROP_UNITS * (GWEI / 2n)), 2n * 10n ** 15n)
})

test('gas drop: the wallet fee cap accepts exactly the relayer default (one constant)', () => {
  assert.equal(FEE_CAP_DEFAULTS.gasDropUnits, GAS_DROP_UNITS)
})
