/** Max leaves the fee, and a deposit the account has no gas for says so (both found with the store build, 2026-12-08). */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { depositError } from '../src/background/gasNeeded'
import { maxSpend, refuseShort } from '../src/background/spendable'
import { humanText } from '../src/popup/humanize'
import { GAS_LEFT, maxPublic } from '../src/popup/max'

const e15 = 10n ** 15n

/** notes of a token whose fees come out of it: two per transaction, the 2nd and 3rd largest merged first (client spendPreview) */
const pays = (notes: bigint[], fee: bigint, mergeFee: bigint) => async (x: bigint) => {
  const desc = (l: bigint[]) => [...l].sort((a, b) => (a > b ? -1 : 1))
  for (let ns = desc(notes); ; ) {
    if ((ns[0] ?? 0n) + (ns[1] ?? 0n) >= x + fee) return {}
    if (ns.length < 3 || ns[1] + ns[2] <= mergeFee) return { short: true }
    ns = desc([ns[0], ns[1] + ns[2] - mergeFee, ...ns.slice(3)])
  }
}

test('Max on the private side leaves the fee, and one more for every merge', async () => {
  assert.equal(await maxSpend(50n * e15, pays([50n * e15], 5n * e15, 3n * e15)), 45n * e15)
  assert.equal(await maxSpend(2_877_200n, pays([1_000_000n, 900_000n, 600_000n, 377_200n], 200_000n, 200_000n)), 2_877_200n - 600_000n)
  // a piece worth less than its merge is left behind
  assert.equal(await maxSpend(2_000_005n, pays([1_000_000n, 1_000_000n, 5n], 200_000n, 1_000_100n)), 1_800_000n)
  assert.equal(await maxSpend(7n, async () => ({})), 7n, 'a private WHYPE note pays: everything')
  assert.equal(await maxSpend(3n, pays([3n], 5n, 5n)), 0n)
  assert.equal(await maxSpend(0n, async () => assert.fail('nothing to ask')), 0n)
})

test('an amount that can never be paid is refused before anything is sent; a missing answer does not block', async () => {
  const p = pays([1_000_000n, 900_000n, 600_000n, 377_200n], 200_000n, 200_000n)
  await assert.rejects(refuseShort(2_677_200n, p, p), /^Error: insufficient private balance$/)
  await refuseShort(2_277_200n, p, p)
  await refuseShort(5n, async () => { throw new Error('relayer 502') }, p)
  let synced = false // a deposit this device had not read yet
  await refuseShort(5n, async () => ({ short: !synced }), async () => { synced = true; return {} })
})

test('Max on the public side leaves HYPE for gas; other tokens go out whole', () => {
  assert.equal(maxPublic({ token: 'native', balance: 100n * e15 }, 'shield'), 100n * e15 - GAS_LEFT.shield)
  assert.equal(maxPublic({ token: 'native', balance: 100n * e15 }, 'send'), 100n * e15 - GAS_LEFT.send)
  assert.equal(maxPublic({ token: 'native', balance: e15 }, 'shield'), 0n)
  assert.equal(maxPublic({ token: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65', balance: 7n }, 'shield'), 7n)
})

const reverted = new Error('The contract function "shield" reverted.\n\nDetails: execution reverted')
const at = (balance: bigint, hype = false) => ({ hype, balance: async () => balance, maxFeePerGas: async () => 600_120_000n })

test('a deposit the account cannot pay gas for names the missing HYPE', async () => {
  const e = await depositError(reverted, at(876_519_746_376_561n)) // the real case
  assert.match(humanText(e), /^Not enough HYPE on this public account for the network fee, so the deposit was not sent/)
})

test('with enough HYPE, for a deposit that failed on chain, or when the node does not answer, the error stays', async () => {
  assert.equal(await depositError(reverted, at(5n * e15)), reverted)
  const sent = new Error(`deposit reverted: 0x${'ab'.repeat(32)}`)
  assert.equal(await depositError(sent, at(0n)), sent)
  const other = new Error('not enough tokens')
  assert.equal(await depositError(other, at(0n)), other)
  assert.equal(await depositError(reverted, { hype: false, balance: async () => { throw new Error('down') }, maxFeePerGas: async () => 1n }), reverted)
})
