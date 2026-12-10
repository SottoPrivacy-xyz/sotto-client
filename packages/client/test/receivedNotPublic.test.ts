/**
 * Mainnet 2026-12-10: 1 wNVDAx received as a private payment was flagged "This equals an amount of yours that is
 * already public" on its first swap. A note someone else sealed to this wallet (hybrid / x25519) and private sends /
 * merges are not public amounts; this wallet's own notes, deposits and public history still are.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SottoKeys, Note } from '../src'
import { mockVault, seed, MEME, WHYPE } from './mockVault'
import { assetOf } from '../src/vaultTx'

const ONE = 10n ** 18n

test('scan: a note sealed to us by someone else is marked received, our own self-note is not', () => {
  const me = new SottoKeys(seed('me'))
  const asset = assetOf(MEME)
  const paid = new Note({ recipient: me.address, amount: ONE, asset })
  const got = Note.tryDecrypt(me, paid.encrypt(), paid.commitment, 7)
  assert.ok(got && got.amount === ONE && got.received === true)
  const own = new Note({ owner: me, amount: ONE, asset })
  const mine = Note.tryDecrypt(me, own.encrypt(), own.commitment, 8)
  assert.ok(mine && !mine.received)
})

test('exitPreview: a received amount and a private send amount are not "already public"; an own note amount is', async () => {
  const m = mockVault({ notes: [{ amount: 10n ** 17n, token: WHYPE }], env: {} })
  const me = (m.w as any).keys as SottoKeys
  const received = new Note({ owner: me, amount: ONE, asset: assetOf(MEME) })
  received.received = true
  const own = new Note({ owner: me, amount: 3n * ONE, asset: assetOf(MEME) })
  ;(m.w as any).notes = async () => ({ notes: [received, own], all: [received, own], leaves: [] })
  ;(m.w as any).localHistory = async () => [
    { time: 1, type: 'send', token: MEME, amount: (5n * ONE).toString(), hash: '0x1' },
    { time: 2, type: 'swap', token: MEME, amount: (7n * ONE).toString(), hash: '0x2' },
  ]
  ;(m.w as any).depositRecords = async () => []
  const exact = async (a: bigint) => (await m.w.exitPreview(MEME, a, { kind: 'swap' })).warnings.some((w) => w.code === 'EXACT_PUBLIC_AMOUNT')
  assert.equal(await exact(ONE), false, 'received privately: never public')
  assert.equal(await exact(5n * ONE), false, 'a private send')
  assert.equal(await exact(3n * ONE), true, 'an own note (deposit / swap output)')
  assert.equal(await exact(7n * ONE), true, 'a public swap in history')
})
