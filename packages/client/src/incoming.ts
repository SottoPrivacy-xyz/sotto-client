/**
 * View-only reading of the payments others send to an address: the x25519 viewing key and the ML-KEM-768 key seed, no
 * spending key and no self-note key. Such a reader does not open the wallet's own notes (change, deposits, swap outputs)
 * made since 2026-12-03. Older own notes were encrypted to the viewing key: whoever holds it can decrypt those, although
 * the function below never reports them. Payments in the old X25519-only format are not reported either.
 */
import { getAddress, type Address } from 'viem'
import { x25519 } from '@noble/curves/ed25519'
import { HYBRID_NOTE_FORMAT, openNote, type NoteKeys } from './encryption'
import { pqKeyPairFromKeySeed, type PqKeyPair } from './pq'
import { vaultCommitment } from './note'
import { MAIN_KEY_INDEX } from './constants'
import { bytesToBigInt } from './utils'
import type { ShieldedAddress } from './keys'

/** what opens (never spends) the notes others sent to one address */
export interface IncomingNoteKeys {
  viewingKey: Uint8Array
  encryptionPubkey: Uint8Array
  /** the address's note key: every note is checked against it */
  notePubkey: bigint
  pq: PqKeyPair
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/** the view-only keys of `a`, or null when the viewing key or the ML-KEM seed does not belong to that address */
export function incomingNoteKeys(a: ShieldedAddress, viewingKey: Uint8Array, pqKeySeed: Uint8Array): IncomingNoteKeys | null {
  if (viewingKey.length !== 32 || pqKeySeed.length !== 64) return null
  const encryptionPubkey = x25519.getPublicKey(viewingKey)
  const pq = pqKeyPairFromKeySeed(pqKeySeed)
  if (!same(encryptionPubkey, a.encryptionPubkey) || !same(pq.keyHash, a.pqKeyHash)) return null
  return { viewingKey, encryptionPubkey, notePubkey: a.notePubkey, pq }
}

/**
 * The payment in one encrypted vault output, or null when it is not one to this address. Only hybrid notes to the
 * address's main note key count, and amount, token and owner must hash to `commitment` (so the wallet can spend it).
 * That the commitment is in the vault is for the caller to check.
 */
export function openIncomingNote(k: IncomingNoteKeys, data: string | Uint8Array, commitment: bigint): { token: Address; amount: bigint } | null {
  const keys: NoteKeys = { viewingKey: k.viewingKey, encryptionPubkey: k.encryptionPubkey, pq: k.pq }
  const p = openNote(keys, data, [HYBRID_NOTE_FORMAT])?.plaintext
  // version(1) = 2 | amount(31) | blinding(31) | keyIndex(4) | asset(20): see Note.encrypt
  if (!p || p.length !== 87 || p[0] !== 2) return null
  const amount = bytesToBigInt(p.slice(1, 32))
  const asset = bytesToBigInt(p.slice(67, 87))
  if (amount <= 0n || asset === 0n || Number(bytesToBigInt(p.slice(63, 67))) !== MAIN_KEY_INDEX) return null
  if (vaultCommitment(amount, k.notePubkey, bytesToBigInt(p.slice(32, 63)), asset) !== commitment) return null
  return { token: getAddress(`0x${asset.toString(16).padStart(40, '0')}`), amount }
}
