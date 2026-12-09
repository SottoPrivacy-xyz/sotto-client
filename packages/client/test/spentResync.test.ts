/**
 * Same seed on several devices (mainnet 2026-12-01): the other device spent a note this one had reserved for a
 * prepared transaction. The relayer refuses with "Input is already spent"; before re-proving, the wallet re-syncs the
 * spent set, releases reservations of notes now known spent and re-proves with other notes (not blind).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toHex } from '../src/utils'
import { mockVault, relayerFee, WHYPE, E18, GWEI } from './mockVault'

const nullifiersOf = (body: any) => (body.proof.inputNullifiers as string[]).map((x) => x.toLowerCase())

test('prepared send refused "Input is already spent": nullifiers re-synced, reservation released, re-proved with other notes', async () => {
  const fee = relayerFee('transfer', GWEI)
  const m = mockVault({
    notes: [{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 10n ** 16n, token: WHYPE }],
    env: { fees: { transfer: { [WHYPE]: fee } } },
  })
  const w = m.w as any
  const bob = mockVault({ owner: 'bob' }).keys
  const p = m.w.prepareSend(WHYPE, bob.address, E18 / 2n)
  await p.ready
  assert.equal(m.env.proofs, 1)
  // what the prepared transaction reserved
  const reserved = [...w.prepReserved] as string[]
  assert.ok(reserved.length > 0)
  const owned = [...w.owned.values()] as any[]
  const held = owned.filter((n) => reserved.includes(n.commitment.toString()))
  // the other device spends those notes; this device's indexer view has not synced it yet
  m.env.spentNullifiers = held.map((n) => toHex(n.nullifier).toLowerCase())
  m.env.submitErrorOnce = { status: 400, body: { error: 'simulation failed: execution reverted: Input is already spent' } }
  const before = m.env.requests.filter((r) => r.endsWith('/nullifiers?from=0') || r.includes('/nullifiers')).length
  const r = await p.submit()
  assert.equal(r.reproved, true)
  const after = m.env.requests.filter((x) => x.includes('/nullifiers')).length
  assert.ok(after > before, 'the spent set was synced again after the refusal')
  const [first, second] = m.env.submitted.map((s) => nullifiersOf(s.body))
  assert.ok(first.some((n) => m.env.spentNullifiers!.includes(n)), 'the refused proof used the notes spent elsewhere')
  assert.ok(!second.some((n) => m.env.spentNullifiers!.includes(n)), 'the re-proof avoids every note now known spent')
  assert.equal(w.prepReserved.size, 0, 'no reservation left on spent notes')
})

test('"Input is already spent" with a lagging indexer: waits until it catches up, refused inputs avoided; other reservations on spent notes released', async () => {
  const fee = relayerFee('transfer', GWEI)
  const m = mockVault({
    notes: [{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 10n ** 16n, token: WHYPE }, { amount: 10n ** 16n, token: WHYPE }, { amount: 10n ** 16n, token: WHYPE }],
    env: { fees: { transfer: { [WHYPE]: fee } } },
  })
  const w = m.w as any
  const bob = mockVault({ owner: 'bob' }).keys
  const p1 = m.w.prepareSend(WHYPE, bob.address, E18 / 2n)
  await p1.ready
  const r1 = new Set([...w.prepReserved] as string[])
  const p2 = m.w.prepareSend(WHYPE, bob.address, E18 / 4n)
  await p2.ready
  const r2 = ([...w.prepReserved] as string[]).filter((k) => !r1.has(k))
  assert.ok(r2.length > 0, 'the second prepared send holds its own notes')
  const owned = [...w.owned.values()] as any[]
  const byKey = (k: string) => owned.find((n) => n.commitment.toString() === k)
  // the other device spent p2's notes (the indexer already shows them) and p1's notes (the indexer lags: not yet)
  m.env.spentNullifiers = r2.map((k) => toHex(byKey(k).nullifier).toLowerCase())
  m.env.submitErrorOnce = { status: 400, body: { error: 'simulation failed: execution reverted: Input is already spent' } }
  // until the index shows p1's notes spent, other notes could pay a second time: nothing else is used meanwhile
  setTimeout(() => {
    assert.equal(m.env.submitted.length, 1)
    for (const k of r1) {
      const until = w.suspect.get(k)
      assert.ok(until && until - Date.now() > 5 * 60_000, 'refused input not shown spent yet: avoided until the index catches up, not 1 min')
    }
    m.env.spentNullifiers = [...m.env.spentNullifiers!, ...[...r1].map((k) => toHex(byKey(k).nullifier).toLowerCase())]
  }, 200)
  const r = await p1.submit()
  assert.equal(r.reproved, true)
  const [a, b] = m.env.submitted.map((s) => nullifiersOf(s.body))
  assert.ok(!a.some((n) => b.includes(n)), 'the first proof is dead: other notes')
  for (const k of r2) assert.ok(!w.prepReserved.has(k), 'reservation of a note known spent released at once')
  p2.cancel?.()
})
