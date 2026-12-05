/**
 * Note kinds together: the per-transaction length rule (UNIFORM_NOTES: every note 1224 bytes), the trial order, the
 * sync cache kinds and the auditor export.
 *
 *   self-note writes   outputs of a private send
 *   on (default)       1224 bytes: payment hybrid, change long self-note, dummies hybrid noise
 *   off                1224 bytes: payment hybrid, change hybrid to the sender's own keys, dummies hybrid noise
 *   (a transaction paying nobody: the same, without the payment)
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Hex } from 'viem'
import {
  SottoKeys, Note, assetOf, encodeAddress, openNote, setSelfNoteWrites, SELF_NOTE_WRITES_DEFAULT, NOTE_FORMATS, noteKeysOf,
  encryptNoteHybrid, decryptNoteAny, exportAuditorKeys, pqKeyPairFromKeySeed, EncryptedStore, MemoryStore, bytesToHex, hexToBytes,
  SELF_NOTE_FORMAT, X25519_NOTE_FORMAT, HYBRID_NOTE_FORMAT, SELF_LONG_NOTE_FORMAT, encryptSelfNoteLong, encryptSelfNote, encryptNote,
} from '../src'
import { mockVault, relayerFee, seed, WHYPE, VAULT, E18, GWEI } from './mockVault'

afterEach(() => setSelfNoteWrites(SELF_NOTE_WRITES_DEFAULT))

const alice = new SottoKeys(seed('alice'))
const bob = new SottoKeys(seed('bob'))
const carol = new SottoKeys(seed('carol'))
const fees = { transfer: { [WHYPE]: relayerFee('transfer', GWEI) } }
const hex32 = (x: bigint) => ('0x' + x.toString(16).padStart(64, '0')) as Hex
const outputsOf = (body: any): Hex[] => [body.extData.encryptedOutput1, body.extData.encryptedOutput2, body.extData.encryptedGasOutput]
const kindFor = (k: SottoKeys, o: Hex) => openNote(noteKeysOf(k), o)?.kind ?? null

for (const writes of [false, true]) {
  test(`send with self-note writes ${writes ? 'ON' : 'OFF'}: every output 1224 bytes; payment hybrid; change ${writes ? 'long self-note' : 'hybrid'}`, async () => {
    setSelfNoteWrites(writes)
    const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
    env.pqKeys.push(bytesToHex(bob.pq.publicKey))
    await w.send(WHYPE, encodeAddress(bob.address), E18 / 10n)
    const outs = outputsOf(env.submitted[0].body)
    for (const o of outs) assert.equal(hexToBytes(o).length, 1224, 'one length per transaction')
    assert.deepEqual(outs.map((o) => kindFor(bob, o)).filter(Boolean), ['hybrid'], 'exactly one output for bob')
    const aliceKinds = outs.map((o) => kindFor(alice, o)).filter(Boolean)
    assert.ok(aliceKinds.length >= 1, 'alice finds her change')
    for (const k of aliceKinds) assert.equal(k, writes ? 'self-long' : 'hybrid')
    for (const o of outs) assert.equal(kindFor(carol, o), null)
    // the x25519 secret alone (what a quantum attacker gets from the address) opens nothing
    for (const o of outs) assert.equal(decryptNoteAny({ viewingKey: alice.viewingKey }, o), null)
  })

  test(`self-only transaction (withdrawal with change) with writes ${writes ? 'ON' : 'OFF'}: also 1224 bytes, same shape as a send`, async () => {
    setSelfNoteWrites(writes)
    const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: { withdraw: { [WHYPE]: relayerFee('withdraw', GWEI) } } } })
    await w.withdraw(WHYPE, E18 / 10n, '0x000000000000000000000000000000000000dEaD', { gasDrop: false })
    const outs = outputsOf(env.submitted[0].body)
    for (const o of outs) {
      assert.equal(hexToBytes(o).length, 1224)
      assert.equal(hexToBytes(o)[0], 0x02, 'the same first byte as a hybrid note')
    }
  })
}

test('trial order self-long, hybrid, self, x25519; each kind rejects the other length family', () => {
  assert.deepEqual(NOTE_FORMATS.map((f) => f.kind), ['self-long', 'hybrid', 'self', 'x25519'])
  const nk = noteKeysOf(bob)
  const tryOpen = (f: { open: typeof HYBRID_NOTE_FORMAT.open }, b: Uint8Array) => { try { return f.open(nk, b) } catch { return null } }
  const h = hexToBytes(encryptNoteHybrid({ encryptionPubkey: bob.encryptionPubkey, pqPubkey: bob.pq.publicKey }, new Uint8Array(87)))
  assert.equal(tryOpen(SELF_NOTE_FORMAT, h), null)
  assert.equal(tryOpen(X25519_NOTE_FORMAT, h), null)
  assert.equal(tryOpen(SELF_LONG_NOTE_FORMAT, h), null, 'a hybrid note is not a self-note')
  assert.ok(tryOpen(HYBRID_NOTE_FORMAT, h))
  const sl = hexToBytes(encryptSelfNoteLong(bob.selfNoteKey, new Uint8Array(87)))
  assert.equal(sl.length, 1224)
  assert.ok(tryOpen(SELF_LONG_NOTE_FORMAT, sl))
  assert.equal(tryOpen(HYBRID_NOTE_FORMAT, sl), null, 'a long self-note is not a hybrid note to its owner')
  assert.equal(openNote(noteKeysOf(alice), sl), null)
  // every byte of a long self-note is authenticated
  for (const i of [0, 5, 40, 600, 1120, 1121, 1200, 1223]) {
    const t = sl.slice()
    t[i] ^= 1
    assert.equal(openNote(nk, t), null, `byte ${i}`)
  }
  // old 159-byte notes still open
  const s = hexToBytes(encryptSelfNote(bob.selfNoteKey, new Uint8Array(87)))
  assert.equal(tryOpen(HYBRID_NOTE_FORMAT, s), null)
  assert.equal(tryOpen(SELF_LONG_NOTE_FORMAT, s), null)
  assert.equal(openNote(nk, s)?.kind, 'self')
  assert.equal(openNote(nk, encryptNote(bob.encryptionPubkey, new Uint8Array(87)))?.kind, 'x25519')
})

test('the ML-KEM key is only touched for a long note that is not an own self-note (lazy pq in noteKeysOf)', () => {
  const fresh = new SottoKeys(seed('lazy'))
  let touched = 0
  const nk = noteKeysOf(fresh)
  const spy = { ...nk, get pq() { touched++; return fresh.pq } }
  setSelfNoteWrites(true)
  assert.ok(decryptNoteAny(spy, new Note({ owner: fresh, amount: 1n, asset: assetOf(WHYPE) }).encrypt()), 'own long self-note: opened first')
  decryptNoteAny(spy, encryptNote(carol.encryptionPubkey, new Uint8Array(87))) // an old 159-byte note
  assert.equal(touched, 0)
  decryptNoteAny(spy, new Note({ recipient: carol.address, amount: 1n, asset: assetOf(WHYPE) }).encrypt())
  assert.equal(touched, 1)
})

test('sync cache written by an older client (kinds without self-long) is discarded: the wallet re-scans and finds long self-notes', async () => {
  const store = new MemoryStore()
  const keys = new SottoKeys(seed('alice'))
  const VAULT_KEY = `sync/v1/${VAULT.toLowerCase()}/meta`
  const mk = (rows?: any[]) => mockVault({ notes: rows ? [] : [{ amount: E18, token: WHYPE }], env: rows ? { rows } : {}, options: { store } })
  const a = mk()
  const h = new Note({ owner: keys, keyIndex: 4242, amount: 2n * E18, asset: assetOf(WHYPE) })
  a.env.rows.push({ index: a.env.rows.length, commitment: hex32(h.commitment), encryptedOutput: h.encrypt() })
  assert.equal(await a.w.balance(WHYPE), 3n * E18)
  await a.w.saveSync()
  const enc = new EncryptedStore(store, keys)
  const meta = JSON.parse((await enc.get(VAULT_KEY))!)
  assert.deepEqual(meta.kinds, ['self-long', 'hybrid', 'self', 'x25519'])
  // what the previous build would have saved: no 'self-long', and without the long self-note it could not read
  await enc.set(VAULT_KEY, JSON.stringify({ ...meta, kinds: ['hybrid', 'self', 'x25519'], notes: meta.notes.filter((n: any) => BigInt('0x' + n.a) !== 2n * E18) }))
  const c = mk(a.env.rows)
  c.env.requests.length = 0
  await c.w.start()
  assert.equal(c.w.localBalance(WHYPE), 3n * E18, 'the long self-note is found after the update')
  assert.ok(c.env.requests.some((r) => r.includes('/commitments?from=0')), 'full sync from leaf 0')
})

test('auditor export: viewing key + self-note key + ML-KEM seed read every kind; any one missing hides a kind', () => {
  setSelfNoteWrites(true)
  const asset = assetOf(WHYPE)
  const self = new Note({ owner: bob, amount: 1n, asset }).encrypt()
  const x = encryptNote(bob.encryptionPubkey, new Uint8Array(87)) // an old x25519 note
  const hyb = new Note({ recipient: bob.address, amount: 3n, asset }).encrypt()
  const a = exportAuditorKeys(bob)
  const full = { viewingKey: hexToBytes(a.viewingKey.slice(2).padStart(64, '0')), selfKey: hexToBytes(a.selfNoteKey), pq: pqKeyPairFromKeySeed(hexToBytes(a.pqKeySeed)) }
  assert.deepEqual(full.pq.keyHash, bob.pq.keyHash)
  for (const n of [self, x, hyb]) assert.ok(decryptNoteAny(full, n))
  assert.equal(decryptNoteAny({ ...full, pq: undefined }, hyb), null)
  assert.equal(decryptNoteAny({ ...full, selfKey: undefined }, self), null)
  assert.ok(decryptNoteAny({ viewingKey: full.viewingKey }, x))
})
