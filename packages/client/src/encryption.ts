import { x25519 } from '@noble/curves/ed25519'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { ml_kem768 } from '@noble/post-quantum/ml-kem'
import { sha256 } from '@noble/hashes/sha2'
import { hkdf } from '@noble/hashes/hkdf'
import { randomBytes, concatBytes, utf8ToBytes } from '@noble/hashes/utils'
import { bytesToHex, hexToBytes } from './utils'
import { KEY_DOMAINS } from './domains'
import { MLKEM768_CIPHERTEXT_BYTES, pqKeyHash, pqKeyModulusOk, pqNoiseKey, type PqKeyPair } from './pq'

/*
 * On-chain note ciphertexts (ExtData.encryptedOutput1/2, encryptedGasOutput, shield / swap-output / ticket notes).
 *
 * WRITTEN today: one length for every note (UNIFORM_NOTES), 1137 + plaintext bytes (1224 for a vault note), all of one
 * shape, so an observer cannot tell a payment from change, a dummy or a deposit:
 *
 *   0x02 | head(32) | ML-KEM-768 ciphertext(1088) | XChaCha20-Poly1305(plaintext) + tag(16)
 *  - kind 'hybrid' (every note to someone else; the owner's own notes while self-note writes are off): head =
 *    ephemeral x25519 key, key ‖ nonce = HKDF(x25519 shared ‖ ML-KEM shared, ...), see encryptNoteHybrid.
 *  - kind 'self-long' (the wallet's own notes: change, deposits, gas notes, swap / ticket outputs): head = a real x25519
 *    public key of a discarded secret, the ML-KEM ciphertext a real encapsulation to a key nobody holds (pqNoiseKey),
 *    key ‖ nonce = HKDF(the wallet's symmetric self-note key, info = noteSelfLong ‖ head), associated data = everything
 *    before the AEAD part. No public-key step at all. See encryptSelfNoteLong.
 *  - dummies: hybrid notes to keys nobody holds (hybridNoteNoise).
 *
 * READ as well (notes written before, e.g. test wallets' funds): the 159-byte family (72 + plaintext)
 *   head(32) | nonce(24) | XChaCha20-Poly1305(plaintext) + tag(16)
 *  - kind 'x25519': head = ephemeral x25519 key, key = sha256(KEY_DOMAINS.note ‖ x25519(eph, recipient key)).
 *  - kind 'self': head = x25519 key of a discarded secret, key = the self-note key, associated data = head.
 *
 * Note plaintexts are 67 / 87 bytes, so a 159-family note is always shorter than HYBRID_NOTE_OVERHEAD and a long one
 * always longer: each kind rejects the other family on its length before any key work.
 * Decryption tries every kind in NOTE_FORMATS order; a failed AEAD tag is the normal "not mine" (null), never a throw.
 */

/** bytes before the AEAD ciphertext in every x25519-shaped note: head(32) | nonce(24) */
export const NOTE_HEAD_BYTES = 32
export const NOTE_NONCE_BYTES = 24
export const NOTE_TAG_BYTES = 16
export const NOTE_OVERHEAD_BYTES = NOTE_HEAD_BYTES + NOTE_NONCE_BYTES + NOTE_TAG_BYTES
/** bytes a 159-family (x25519 / self) note adds to its plaintext (= NOTE_OVERHEAD_BYTES) */
export const LEGACY_NOTE_OVERHEAD = NOTE_OVERHEAD_BYTES
/** first byte of a hybrid note */
export const HYBRID_NOTE_VERSION = 0x02
/** bytes a hybrid note adds to its plaintext: version + x25519 ephemeral key + ML-KEM-768 ciphertext + Poly1305 tag */
export const HYBRID_NOTE_OVERHEAD = 1 + 32 + MLKEM768_CIPHERTEXT_BYTES + 16

const NOTE_LABEL = utf8ToBytes(KEY_DOMAINS.note)

/** true if `b` has the hybrid layout (length and version byte); it says nothing about who can read it */
export const isHybridNote = (b: Uint8Array) => b.length >= HYBRID_NOTE_OVERHEAD && b[0] === HYBRID_NOTE_VERSION

/**
 * Note encryption for a recipient: ephemeral x25519 ECDH with the recipient's encryption key,
 * key = sha256(KEY_DOMAINS.note || shared), XChaCha20-Poly1305.
 * Layout: ephemeralPub(32) | nonce(24) | ciphertext+tag
 */
export function encryptNote(recipientEncPubkey: Uint8Array, plaintext: Uint8Array): `0x${string}` {
  const eph = randomBytes(32)
  const ephPub = x25519.getPublicKey(eph)
  const shared = x25519.getSharedSecret(eph, recipientEncPubkey)
  const key = sha256(concatBytes(NOTE_LABEL, shared))
  const nonce = randomBytes(NOTE_NONCE_BYTES)
  const ct = xchacha20poly1305(key, nonce).encrypt(plaintext)
  return bytesToHex(concatBytes(ephPub, nonce, ct))
}

/** x25519 notes only (kind 'x25519'); null if the note is not for this viewing key. See decryptNoteAny for wallets. */
export function decryptNote(viewingKey: Uint8Array, data: string | Uint8Array): Uint8Array | null {
  try {
    return openX25519(viewingKey, typeof data === 'string' ? hexToBytes(data) : data)
  } catch {
    return null
  }
}

function openX25519(viewingKey: Uint8Array, b: Uint8Array): Uint8Array | null {
  if (b.length < NOTE_OVERHEAD_BYTES || isHybridNote(b)) return null
  const shared = x25519.getSharedSecret(viewingKey, b.subarray(0, NOTE_HEAD_BYTES))
  const key = sha256(concatBytes(NOTE_LABEL, shared))
  return xchacha20poly1305(key, b.slice(NOTE_HEAD_BYTES, NOTE_HEAD_BYTES + NOTE_NONCE_BYTES)).decrypt(b.slice(NOTE_HEAD_BYTES + NOTE_NONCE_BYTES))
}

// ------------------------------------------------------------------ self-notes (symmetric, post-quantum)

/**
 * The wallet's 256-bit self-note key: HKDF-SHA256(ikm = the 32-byte wallet seed SottoKeys is built from, no salt,
 * info = KEY_DOMAINS.selfNote). Independent of the viewing key and the x25519 secret: knowing those (an auditor, or a
 * quantum attacker who solved the published encryption key) does not give it. SottoKeys derives it as `selfNoteKey`.
 */
export function deriveSelfNoteKey(seed: Uint8Array): Uint8Array {
  if (seed.length < 32) throw new Error('seed must be >= 32 bytes')
  return hkdf(sha256, seed, undefined, utf8ToBytes(KEY_DOMAINS.selfNote), 32)
}

function checkSelfKey(k: Uint8Array) {
  if (!(k instanceof Uint8Array) || k.length !== 32) throw new Error('self-note key must be 32 bytes')
}

/**
 * Encrypt a note for this wallet itself (change, deposits, gas notes, swap / perps / ticket outputs). Same length and
 * shape as encryptNote: head(32) | nonce(24) | ciphertext+tag, head = a real x25519 public key of a random, discarded
 * secret, bound as associated data. (Random 32 bytes with only the top bit cleared would NOT do: about half of such
 * strings are not the x-coordinate of a curve point, which anyone can test with one Legendre symbol, while a real
 * ephemeral key always is one, in the prime-order subgroup. One x25519 base multiplication per self-note buys exact
 * indistinguishability; the secret is never used.)
 */
export function encryptSelfNote(selfKey: Uint8Array, plaintext: Uint8Array): `0x${string}` {
  checkSelfKey(selfKey)
  const head = x25519.getPublicKey(randomBytes(32))
  const nonce = randomBytes(NOTE_NONCE_BYTES)
  const ct = xchacha20poly1305(selfKey, nonce, head).encrypt(plaintext)
  return bytesToHex(concatBytes(head, nonce, ct))
}

/** self-notes only (kind 'self'); null if the note is not this wallet's self-note (or was changed) */
export function decryptSelfNote(selfKey: Uint8Array, data: string | Uint8Array): Uint8Array | null {
  try {
    return openSelf(selfKey, typeof data === 'string' ? hexToBytes(data) : data)
  } catch {
    return null
  }
}

function openSelf(selfKey: Uint8Array, b: Uint8Array): Uint8Array | null {
  if (b.length < NOTE_OVERHEAD_BYTES || selfKey.length !== 32 || isHybridNote(b)) return null
  const head = b.slice(0, NOTE_HEAD_BYTES)
  return xchacha20poly1305(selfKey, b.slice(NOTE_HEAD_BYTES, NOTE_HEAD_BYTES + NOTE_NONCE_BYTES), head).decrypt(b.slice(NOTE_HEAD_BYTES + NOTE_NONCE_BYTES))
}

// ------------------------------------------------------------------ long self-notes (hybrid-shaped)

const SELF_LONG_LABEL = utf8ToBytes(KEY_DOMAINS.noteSelfLong)
const LONG_HEADER_BYTES = 1 + 32 + MLKEM768_CIPHERTEXT_BYTES

function selfLongKdf(selfKey: Uint8Array, head: Uint8Array) {
  const okm = hkdf(sha256, selfKey, undefined, concatBytes(SELF_LONG_LABEL, head), 56)
  return { key: okm.slice(0, 32), nonce: okm.slice(32, 56) }
}

/**
 * A self-note in the long (hybrid) shape: 0x02 | head(32) | ML-KEM ciphertext(1088) | AEAD(plaintext). head is a real
 * x25519 public key of a random, discarded secret and the ML-KEM ciphertext a real encapsulation to a key whose secret
 * nobody holds (pqNoiseKey), so the note is distributed exactly like a hybrid note to someone else (random bytes would
 * not be: compressed ML-KEM coefficients are not uniform). key ‖ nonce = HKDF-SHA256(self-note key, info =
 * KEY_DOMAINS.noteSelfLong ‖ head); associated data = the whole header, so any changed byte is refused.
 */
export function encryptSelfNoteLong(selfKey: Uint8Array, plaintext: Uint8Array): `0x${string}` {
  checkSelfKey(selfKey)
  const head = x25519.getPublicKey(randomBytes(32))
  const { cipherText } = ml_kem768.encapsulate(pqNoiseKey())
  const header = concatBytes(Uint8Array.of(HYBRID_NOTE_VERSION), head, cipherText)
  const { key, nonce } = selfLongKdf(selfKey, head)
  return bytesToHex(concatBytes(header, xchacha20poly1305(key, nonce, header).encrypt(plaintext)))
}

function openSelfLong(selfKey: Uint8Array, b: Uint8Array): Uint8Array | null {
  if (!isHybridNote(b) || selfKey.length !== 32) return null
  const header = b.slice(0, LONG_HEADER_BYTES)
  const { key, nonce } = selfLongKdf(selfKey, b.slice(1, 33))
  return xchacha20poly1305(key, nonce, header).decrypt(b.slice(LONG_HEADER_BYTES))
}

// ------------------------------------------------------------------ write flags

/**
 * Self-notes are written by default: the wallet's own notes use the symmetric self-note key, not x25519. Off (tests,
 * or a deliberate choice): own notes are hybrid notes to the wallet's own keys (as quantum-resistant, a little slower
 * to scan). Reading every kind is always on.
 */
export const SELF_NOTE_WRITES_DEFAULT = true

/**
 * One output length for every note written (1224 bytes for a vault note): a private payment cannot be told from a
 * self-only transaction (change, merge, deposit, swap) by its size. false = own notes and dummies keep the 159-byte
 * form unless the transaction pays someone (then every output is long): ~5x smaller sync downloads, but every payment
 * to another person is visible as such on chain.
 */
export const UNIFORM_NOTES = true

let selfNoteWrites = SELF_NOTE_WRITES_DEFAULT

/** turn writing self-notes on/off for this process (Note.encrypt of owned notes). Reading is always on. */
export function setSelfNoteWrites(on: boolean) {
  selfNoteWrites = !!on
}

export const selfNoteWritesEnabled = () => selfNoteWrites

// ------------------------------------------------------------------ hybrid (to `sotto2` addresses)

export interface HybridRecipient {
  /** x25519 encryption key (the `sotto1` / `sotto2` address part) */
  encryptionPubkey: Uint8Array
  /** ML-KEM-768 public key, already checked against the address's hash (see withPqPubkey in keys.ts) */
  pqPubkey: Uint8Array
}

/**
 * KDF of a hybrid note (standard hybrid-KEM combiner, both shared secrets + every public value of the exchange):
 *   key(32) ‖ nonce(24) = HKDF-SHA256(ikm = ss_x25519 ‖ ss_mlkem, salt = none,
 *                                     info = KEY_DOMAINS.noteHybrid ‖ 0x02 ‖ ephPub ‖ recipient x25519 key
 *                                            ‖ SHA3-256(recipient ML-KEM key) ‖ ML-KEM ciphertext)
 * The note stays secret while EITHER x25519 or ML-KEM-768 holds. The key is fresh per note, so the nonce can be derived.
 */
function hybridKdf(ssX: Uint8Array, ssK: Uint8Array, ephPub: Uint8Array, recipientX: Uint8Array, pkHash: Uint8Array, ct: Uint8Array) {
  const info = concatBytes(utf8ToBytes(KEY_DOMAINS.noteHybrid), Uint8Array.of(HYBRID_NOTE_VERSION), ephPub, recipientX, pkHash, ct)
  const okm = hkdf(sha256, concatBytes(ssX, ssK), undefined, info, 56)
  return { key: okm.slice(0, 32), nonce: okm.slice(32, 56) }
}

/** Hybrid X25519 + ML-KEM-768 note. Layout: 0x02 | ephPub(32) | ML-KEM ct(1088) | ciphertext+tag (AAD = 0x02) */
export function encryptNoteHybrid(r: HybridRecipient, plaintext: Uint8Array): `0x${string}` {
  if (r.encryptionPubkey?.length !== 32) throw new Error('bad x25519 encryption key')
  if (!(r.pqPubkey instanceof Uint8Array) || !pqKeyModulusOk(r.pqPubkey)) throw new Error('bad ML-KEM-768 public key')
  const eph = randomBytes(32)
  const ephPub = x25519.getPublicKey(eph)
  const ssX = x25519.getSharedSecret(eph, r.encryptionPubkey)
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(r.pqPubkey)
  const { key, nonce } = hybridKdf(ssX, sharedSecret, ephPub, r.encryptionPubkey, pqKeyHash(r.pqPubkey), cipherText)
  const ver = Uint8Array.of(HYBRID_NOTE_VERSION)
  const ct = xchacha20poly1305(key, nonce, ver).encrypt(plaintext)
  return bytesToHex(concatBytes(ver, ephPub, cipherText, ct))
}

function openHybrid(keys: NoteKeys, b: Uint8Array): Uint8Array | null {
  if (!isHybridNote(b) || !keys.viewingKey) return null
  const pq = keys.pq
  if (!pq) return null
  const recipientX = keys.encryptionPubkey ?? x25519.getPublicKey(keys.viewingKey)
  const ephPub = b.slice(1, 33)
  const ct = b.slice(33, 33 + MLKEM768_CIPHERTEXT_BYTES)
  const ssX = x25519.getSharedSecret(keys.viewingKey, ephPub)
  // ML-KEM implicit rejection: a ciphertext for another key gives a pseudo-random secret, then the tag check fails
  const ssK = ml_kem768.decapsulate(ct, pq.secretKey)
  const { key, nonce } = hybridKdf(ssX, ssK, ephPub, recipientX, pq.keyHash, ct)
  return xchacha20poly1305(key, nonce, b.slice(0, 1)).decrypt(b.slice(33 + MLKEM768_CIPHERTEXT_BYTES))
}

/** hybrid notes only (kind 'hybrid'); null if it is not ours / not a hybrid note / tampered (never throws) */
export function decryptNoteHybrid(keys: NoteKeys, data: string | Uint8Array): Uint8Array | null {
  try {
    return openHybrid(keys, typeof data === 'string' ? hexToBytes(data) : data)
  } catch {
    return null
  }
}

/** x25519 key of the 159-family dummy notes (nobody knows its discrete log) */
export const NOISE_X25519_KEY = new Uint8Array(32).fill(9)

/**
 * An undecryptable hybrid note of `plainLength` bytes of plaintext (a dummy output of a hybrid transaction). It is a
 * real encryption, to a key whose secret nobody holds, so it cannot be told from a hybrid note to someone else.
 */
export function hybridNoteNoise(plainLength: number): `0x${string}` {
  return encryptNoteHybrid({ encryptionPubkey: NOISE_X25519_KEY, pqPubkey: pqNoiseKey() }, new Uint8Array(plainLength))
}

// ------------------------------------------------------------------ any kind

/** key material a wallet tries notes with; a kind whose key is missing is skipped */
export interface NoteKeys {
  /** x25519 viewing key (kinds 'x25519' and 'hybrid') */
  viewingKey?: Uint8Array
  /** symmetric self-note key (kind 'self') */
  selfKey?: Uint8Array
  /** x25519 public key of viewingKey, bound into the hybrid KDF (computed from viewingKey when missing) */
  encryptionPubkey?: Uint8Array
  /** the wallet's ML-KEM-768 keypair (kind 'hybrid'; only secretKey and keyHash are used). May be a lazy getter. */
  readonly pq?: Pick<PqKeyPair, 'secretKey' | 'keyHash'>
}

/** @deprecated name of NoteKeys from the hybrid branch */
export type NoteDecryptionKeys = NoteKeys

export type NoteKind = 'x25519' | 'self' | 'self-long' | 'hybrid' | (string & {})

/** one ciphertext kind. `open` returns the plaintext, or null when the note is not this kind for these keys. */
export interface NoteFormat {
  readonly kind: NoteKind
  open(keys: NoteKeys, note: Uint8Array): Uint8Array | null
}

export const HYBRID_NOTE_FORMAT: NoteFormat = {
  kind: 'hybrid',
  open: (k, b) => openHybrid(k, b),
}

export const SELF_LONG_NOTE_FORMAT: NoteFormat = {
  kind: 'self-long',
  open: (k, b) => (k.selfKey ? openSelfLong(k.selfKey, b) : null),
}

export const SELF_NOTE_FORMAT: NoteFormat = {
  kind: 'self',
  open: (k, b) => (k.selfKey ? openSelf(k.selfKey, b) : null),
}

export const X25519_NOTE_FORMAT: NoteFormat = {
  kind: 'x25519',
  open: (k, b) => (k.viewingKey ? openX25519(k.viewingKey, b) : null),
}

/**
 * Trial order: 'self-long' first (a miss is one HKDF + one Poly1305 pass, ~0.03 ms), then 'hybrid' (x25519 +
 * ML-KEM decapsulation); both reject 159-byte notes on their length, and 'self' / 'x25519' reject long ones, so each
 * note costs one family's work. Old 159-byte notes: 'self' (cheap) before 'x25519'.
 */
export const NOTE_FORMATS: readonly NoteFormat[] = [SELF_LONG_NOTE_FORMAT, HYBRID_NOTE_FORMAT, SELF_NOTE_FORMAT, X25519_NOTE_FORMAT]

/** decrypt a note of any kind; null when it is not ours (never throws on bad / foreign / tampered input) */
export function openNote(keys: NoteKeys, data: string | Uint8Array, formats: readonly NoteFormat[] = NOTE_FORMATS): { kind: NoteKind; plaintext: Uint8Array } | null {
  let b: Uint8Array
  try {
    b = typeof data === 'string' ? hexToBytes(data) : data
  } catch {
    return null
  }
  for (const f of formats) {
    try {
      const plaintext = f.open(keys, b)
      if (plaintext) return { kind: f.kind, plaintext }
    } catch {
      // AEAD tag mismatch / bad point: not this kind for these keys
    }
  }
  return null
}

/** plaintext of a note of any kind for these keys, or null (see openNote) */
export function decryptNoteAny(keys: NoteKeys, data: string | Uint8Array, formats?: readonly NoteFormat[]): Uint8Array | null {
  return openNote(keys, data, formats)?.plaintext ?? null
}
