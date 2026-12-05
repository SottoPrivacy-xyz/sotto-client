/**
 * Privacy audit 2026-12-01 #7 ("small tags"):
 *  - the gas note split off a WHYPE deposit (shieldTwo) has a fixed standard size, whatever the client and amount;
 *  - buy tickets follow the root-age rule too (not proved on a root right after their note appeared, e.g. the split
 *    that made it), with a random extra wait per note.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address } from 'viem'
import { GAS_NOTE_SIZES, SottoKeys, MemoryStore, Note, TicketDesk, assetOf, type TicketDeskHost } from '../src'
import { mockVault, relayerFee, WHYPE, USDC, GWEI } from './mockVault'

const E18 = 10n ** 18n
const fees = () => ({ transfer: { [WHYPE]: relayerFee('transfer', GWEI), [USDC]: 200_000n } })

test('#7 shieldTwo: the gas note is one fixed standard size for every deposit amount (no client / amount fingerprint)', async () => {
  const sizes = new Set<bigint>()
  for (const owner of ['alice', 'bob']) {
    const { w } = mockVault({ owner, env: { fees: fees() } })
    for (const amount of [E18 / 10n, E18 / 5n, E18, 7n * E18, 123_456_789_000_000_000n]) {
      const g: bigint = await (w as any).gasReserve(amount)
      assert.ok(g === 0n || (GAS_NOTE_SIZES as readonly bigint[]).includes(g), String(g))
      if (g) sizes.add(g)
      assert.ok(g * 2n <= amount, 'never more than half the deposit')
    }
    assert.equal(await (w as any).gasReserve(E18 / 20n), 0n, 'too small to carry a gas note: not split')
  }
  assert.deepEqual([...sizes], [GAS_NOTE_SIZES[0]], 'the same size for every amount and every wallet')
})

test('#7 buy tickets: a note waits minInsertsBeforeProve (+ a random extra) after it appeared before a ticket is proved on it', () => {
  const keys = new SottoKeys(new TextEncoder().encode('desk'.padEnd(32, '_')))
  const host = { keys, store: new MemoryStore(), adapter: getAddress('0x0000000000000000000000000000000000007ac0') } as unknown as TicketDeskHost
  const desk = new TicketDesk(host, { minInsertsBeforeProve: 30 }) as any
  const note = new Note({ owner: keys, amount: E18 / 10n, asset: assetOf(WHYPE as Address) })
  note.index = 400
  desk.tree = { at: Date.now(), nextIndex: 404, rootCount: 1 } // the split that made the note was the last insert
  assert.equal(desk.oldEnough(note), false, 'right after its split: wait')
  desk.tree = { at: Date.now(), nextIndex: 404 + 4 * 29, rootCount: 1 }
  assert.equal(desk.oldEnough(note), false, 'below the minimum')
  desk.tree = { at: Date.now(), nextIndex: 404 + 4 * 61, rootCount: 1 }
  assert.equal(desk.oldEnough(note), true, 'past minimum + the largest random extra')
  // the extra is random per note and bounded by the minimum
  const extras = new Set<number>()
  for (let i = 0; i < 40; i++) {
    const n = new Note({ owner: keys, amount: E18 / 10n, asset: assetOf(WHYPE as Address) })
    const x = desk.jitter(n.commitment, 30)
    assert.ok(x >= 0 && x <= 30)
    extras.add(x)
  }
  assert.ok(extras.size > 5)
})
