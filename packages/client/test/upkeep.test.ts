/**
 * Background upkeep (keepTradeReady, 2026-12-11): a balance split into many parts gets joined behind the user's back
 * only under its fee rules: never dust, never ticket-sized notes, never while the user trades, at most a daily budget.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockVault, relayerFee, WHYPE, E18, GWEI } from './mockVault'

const FEE = relayerFee('transfer', GWEI)
const fees = () => ({ transfer: { [WHYPE]: FEE } })
const parts = (n: number, each: bigint) => Array.from({ length: n }, () => ({ amount: each, token: WHYPE }))
const GAS = { amount: E18 / 50n, token: WHYPE }

test('upkeep: a balance split into many parts gets its two smallest parts joined (one transaction, fee recorded)', async () => {
  const { w, env } = mockVault({ notes: [...parts(5, (E18 * 13n) / 100n), GAS], env: { fees: fees(), stream: 'included' } })
  const r = await w.keepTradeReady()
  assert.equal(r.action, 'merge')
  assert.equal(env.submitted.length, 1)
  if (r.action === 'merge') assert.equal(r.fee, FEE)
  const day = JSON.parse((await w.store.get('upkeep/v1'))!)
  assert.equal(BigInt(day.fees), FEE)
})

test('upkeep: dust is never joined (the two parts together are worth less than ten fees)', async () => {
  const each = FEE * 4n // two of them: 8 fees
  const { w, env } = mockVault({ notes: [...parts(6, each), GAS], env: { fees: fees() } })
  assert.deepEqual(await w.keepTradeReady(), { action: 'none', reason: 'trade-ready' })
  assert.equal(env.submitted.length, 0)
})

test('upkeep: a balance mostly in two notes is already trade-ready', async () => {
  const { w, env } = mockVault({ notes: [{ amount: 3n * E18, token: WHYPE }, { amount: 2n * E18, token: WHYPE }, { amount: E18 / 5n, token: WHYPE }, GAS], env: { fees: fees() } })
  assert.deepEqual(await w.keepTradeReady(), { action: 'none', reason: 'trade-ready' })
  assert.equal(env.submitted.length, 0)
})

test('upkeep: the daily fee budget is never exceeded', async () => {
  const now = Date.UTC(2026, 11, 11, 12)
  const { w, env } = mockVault({ notes: [...parts(5, (E18 * 13n) / 100n), GAS], env: { fees: fees() } })
  await w.store.set('upkeep/v1', JSON.stringify({ day: '2026-12-11', fees: String(2n * 10n ** 16n - FEE + 1n) }))
  assert.deepEqual(await w.keepTradeReady({ now }), { action: 'none', reason: 'daily fee limit reached' })
  // the next day starts a new budget
  assert.equal((await w.keepTradeReady({ now: now + 86_400_000 })).action, 'merge')
  assert.equal(env.submitted.length, 1)
})

test('upkeep: nothing while a trade screen is open (warm) or right after the user acted', async () => {
  const { w, env } = mockVault({ notes: [...parts(5, (E18 * 13n) / 100n), GAS], env: { fees: fees() } })
  w.warm()
  assert.deepEqual(await w.keepTradeReady(), { action: 'none', reason: 'busy' })
  assert.equal(env.submitted.length, 0)
})

test('upkeep: ticket-sized notes are left for the ticket desk', async () => {
  // 0.12 WHYPE = a 0.1 ticket with its change and fee bound: never joined by the upkeep
  const { w, env } = mockVault({ notes: [...parts(6, (E18 * 12n) / 100n), GAS], env: { fees: fees() } })
  assert.deepEqual(await w.keepTradeReady(), { action: 'none', reason: 'trade-ready' })
  assert.equal(env.submitted.length, 0)
})
