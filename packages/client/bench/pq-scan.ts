/**
 * Scan cost of the note formats in node (one core): every wallet trial-decrypts every note on chain.
 *   node --import tsx bench/pq-scan.ts      (N=... notes per kind, default 1000)
 * Compares the old 159-byte notes (x25519 / short self-notes) with the uniform 1224-byte ones (hybrid to others, long
 * self-notes) for a wallet scanning notes that are NOT its own (almost every leaf) and its own ones.
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem'
import { x25519 } from '@noble/curves/ed25519'
import { randomBytes } from '@noble/hashes/utils'
import { SottoKeys, encryptNote, encryptSelfNote, encryptSelfNoteLong, encryptNoteHybrid, decryptNoteAny, noteKeysOf } from '../src'

const N = Number(process.env.N ?? 1000)
const me = new SottoKeys(randomBytes(32))
const other = new SottoKeys(randomBytes(32))
const keys = noteKeysOf(me)
void me.pq // keygen outside the loops
const pt = new Uint8Array(87)
const per1000 = (label: string, notes: string[]) => {
  for (const n of notes.slice(0, 30)) decryptNoteAny(keys, n)
  const t = performance.now()
  for (const n of notes) decryptNoteAny(keys, n)
  const ms = ((performance.now() - t) / notes.length) * 1000
  console.log(`${label.padEnd(62)} ${ms.toFixed(0).padStart(6)} ms per 1000 notes`)
  return ms
}
const gen = (f: () => string) => Array.from({ length: N }, f)

console.log(`node ${process.version}, ${N} notes per kind`)
const kp = ml_kem768.keygen(randomBytes(64))
const { cipherText } = ml_kem768.encapsulate(kp.publicKey)
const t0 = performance.now(); for (let i = 0; i < 200; i++) ml_kem768.decapsulate(cipherText, kp.secretKey)
console.log(`ml-kem-768 decapsulate ${((performance.now() - t0) / 200).toFixed(3)} ms; x25519`, (() => { const s = randomBytes(32), p = x25519.getPublicKey(randomBytes(32)); const t = performance.now(); for (let i = 0; i < 200; i++) x25519.getSharedSecret(s, p); return ((performance.now() - t) / 200).toFixed(3) })(), 'ms')

const oldForeign = per1000('old 159-byte notes of others (x25519)', gen(() => encryptNote(other.encryptionPubkey, pt)))
const newForeignHybrid = per1000('new 1224-byte notes of others: hybrid payments', gen(() => encryptNoteHybrid({ encryptionPubkey: other.encryptionPubkey, pqPubkey: other.pq.publicKey }, pt)))
const newForeignSelf = per1000('new 1224-byte notes of others: their long self-notes', gen(() => encryptSelfNoteLong(other.selfNoteKey, pt)))
per1000('own old 159-byte self-notes', gen(() => encryptSelfNote(me.selfNoteKey, pt)))
per1000('own new long self-notes', gen(() => encryptSelfNoteLong(me.selfNoteKey, pt)))
per1000('own new hybrid notes (received)', gen(() => encryptNoteHybrid({ encryptionPubkey: me.encryptionPubkey, pqPubkey: me.pq.publicKey }, pt)))
console.log(`=> foreign notes: ${(newForeignHybrid / oldForeign).toFixed(2)}x (hybrid) and ${(newForeignSelf / oldForeign).toFixed(2)}x (self) the old x25519 scan`)
const t1 = performance.now(); for (let i = 0; i < 200; i++) encryptSelfNoteLong(me.selfNoteKey, pt)
const t2 = performance.now(); for (let i = 0; i < 200; i++) encryptNoteHybrid({ encryptionPubkey: other.encryptionPubkey, pqPubkey: other.pq.publicKey }, pt)
const t3 = performance.now(); for (let i = 0; i < 200; i++) encryptSelfNote(me.selfNoteKey, pt)
const t4 = performance.now()
console.log(`write: long self-note ${((t2 - t1) / 200).toFixed(2)} ms, hybrid ${((t3 - t2) / 200).toFixed(2)} ms, old self-note ${((t4 - t3) / 200).toFixed(2)} ms`)
