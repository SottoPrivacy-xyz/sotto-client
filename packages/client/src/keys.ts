import { keccak_256 } from '@noble/hashes/sha3'
import { x25519 } from '@noble/curves/ed25519'
import { utf8ToBytes, concatBytes } from '@noble/hashes/utils'
import { poseidon, bytesToBigInt, bytesToHex, hexToBytes, toHex, mod } from './utils'
import { MAIN_KEY_INDEX } from './constants'
import { deriveSelfNoteKey, type NoteKeys } from './encryption'
import { ADDRESS_PREFIX, KEY_DOMAINS, LEGACY_PRODUCT_TAGS, PRODUCT_NAME, PRODUCT_TAG } from './domains'
import { pqKeySeed, pqKeyPairFromKeySeed, pqKeyHash, isValidPqPublicKey, sameBytes, PQ_KEY_HASH_BYTES, MLKEM768_PUBLIC_KEY_BYTES, type PqKeyPair } from './pq'

/** ML-KEM KeyGen seed / keypair of each SottoKeys, kept off the object (no enumerable secret field) */
const pqSeeds = new WeakMap<object, Uint8Array>()
const pqPairs = new WeakMap<object, PqKeyPair>()

/**
 * Sotto keys, all derived from one 32-byte wallet seed:
 *  - spendingKey: Poseidon-field private key. Needed to spend notes (nullifiers). Never leaves the device.
 *  - viewingKey:  x25519 key that decrypts incoming notes. Can be shared with an auditor/exchange:
 *                 it reveals history and balances but cannot spend.
 *  - selfNoteKey: 256-bit symmetric key = HKDF-SHA256(seed, KEY_DOMAINS.selfNote). Encrypts the notes the wallet makes
 *                 for itself (change, deposits, swap outputs: encryption.ts encryptSelfNote) without x25519, so a
 *                 quantum attacker who solves the public encryption key cannot read them. Not derivable from the
 *                 viewing key: an exported viewing key does not reveal self-notes.
 *  - notePubkey = Poseidon(spendingKey) is what goes into commitments (Tornado Nova keypair model).
 *  - one-time note keys: spendingKey_i = Poseidon(spendingKey, i). Used for proofless shields
 *    (swap outputs, perps returns) so the public note key in calldata does not link the user's activity.
 *  - pq: ML-KEM-768 keypair, from HKDF(seed, KEY_DOMAINS.pqKem) (pq.ts). Receives the hybrid notes sent to the
 *    post-quantum `sotto2` address. Computed on first use (~1-2 ms).
 */
export class SottoKeys {
  readonly spendingKey: bigint
  readonly viewingKey: Uint8Array
  readonly notePubkey: bigint
  readonly encryptionPubkey: Uint8Array
  readonly selfNoteKey: Uint8Array

  constructor(seed: Uint8Array) {
    if (seed.length < 32) throw new Error('seed must be >= 32 bytes')
    this.spendingKey = mod(bytesToBigInt(keccak_256(concatBytes(utf8ToBytes(KEY_DOMAINS.spend), seed))))
    this.viewingKey = keccak_256(concatBytes(utf8ToBytes(KEY_DOMAINS.view), seed))
    this.notePubkey = poseidon([this.spendingKey])
    this.encryptionPubkey = x25519.getPublicKey(this.viewingKey)
    this.selfNoteKey = deriveSelfNoteKey(seed)
    pqSeeds.set(this, pqKeySeed(seed))
  }

  /** ML-KEM-768 keypair (deterministic from the seed). secretKey is as secret as the viewing key. */
  get pq(): PqKeyPair {
    let p = pqPairs.get(this)
    if (!p) pqPairs.set(this, (p = pqKeyPairFromKeySeed(pqSeeds.get(this)!)))
    return p
  }

  /** private key for a note: main key, or one-time key i */
  privkeyFor(keyIndex: number): bigint {
    return keyIndex === MAIN_KEY_INDEX ? this.spendingKey : poseidon([this.spendingKey, BigInt(keyIndex)])
  }

  pubkeyFor(keyIndex: number): bigint {
    return poseidon([this.privkeyFor(keyIndex)])
  }

  /**
   * The private address (encodeAddress: `sotto1` + note key + x25519 key + SHA3-256 of the ML-KEM-768 key). Notes sent
   * to it are hybrid (x25519 + ML-KEM-768). Senders take the ML-KEM key from the key directory (the wallet publishes it
   * at start, SottoVaultWallet.publishPqKey) or from a payment link (encodePaymentLink); the key is carried here too.
   */
  get address(): ShieldedAddress {
    return { notePubkey: this.notePubkey, encryptionPubkey: this.encryptionPubkey, pqKeyHash: this.pq.keyHash, pqPubkey: this.pq.publicKey }
  }

  /** console.log / util.inspect / JSON never show the secret keys */
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return 'Keys { [secret keys hidden] }'
  }

  toJSON() {
    return { keys: '[hidden]' }
  }
}

/**
 * The 64-byte ML-KEM KeyGen seed of `k` (what an auditor needs to read the hybrid notes sent to the address:
 * pqKeyPairFromKeySeed rebuilds the keypair). As sensitive as the viewing key: it reads, it cannot spend.
 */
export function pqKeySeedOf(k: SottoKeys): Uint8Array {
  return pqSeeds.get(k)!.slice()
}

/**
 * Every key a wallet reads notes with (encryption.ts NOTE_FORMATS): viewing key (x25519 + hybrid), self-note key, and
 * the ML-KEM keypair as a lazy getter (generated only when a hybrid-length note is met).
 */
export function noteKeysOf(k: SottoKeys): NoteKeys {
  return {
    viewingKey: k.viewingKey,
    selfKey: k.selfNoteKey,
    encryptionPubkey: k.encryptionPubkey,
    get pq() {
      return k.pq
    },
  }
}

export interface ShieldedAddress {
  notePubkey: bigint
  /** x25519 encryption key (the classical half of the hybrid note encryption) */
  encryptionPubkey: Uint8Array
  /** SHA3-256 of the recipient's ML-KEM-768 public key (FIPS 203 H(ek)). Every note to it is hybrid. */
  pqKeyHash: Uint8Array
  /** the ML-KEM-768 public key itself, once fetched and checked against pqKeyHash (withPqPubkey) */
  pqPubkey?: Uint8Array
}

const ADDRESS_HEX = 192
const OLD_ADDRESS_HEX = 128

/** ADDRESS_PREFIX (`sotto1`) + 64 hex note pubkey + 64 hex x25519 key + 64 hex ML-KEM key hash (198 characters) */
export function encodeAddress(a: ShieldedAddress): string {
  if (!(a.pqKeyHash instanceof Uint8Array) || a.pqKeyHash.length !== PQ_KEY_HASH_BYTES) throw new Error('address without its post-quantum key hash')
  return ADDRESS_PREFIX + toHex(a.notePubkey).slice(2) + bytesToHex(a.encryptionPubkey).slice(2) + bytesToHex(a.pqKeyHash).slice(2)
}

/** pre-launch address format: legacy tag + 128 hex (never accepted, only recognised for a clear error) */
const isLegacyAddress = (s: string) => LEGACY_PRODUCT_TAGS.some((t) => s.startsWith(t) && /^[0-9a-f]{128}$/i.test(s.slice(t.length)))

/** the pre-PQ address form (`sotto1` + 128 hex: no ML-KEM key hash); refused with a clear error */
export const isOldAddress = (s: string) => s.startsWith(ADDRESS_PREFIX) && new RegExp(`^[0-9a-f]{${OLD_ADDRESS_HEX}}$`, 'i').test(s.slice(ADDRESS_PREFIX.length))

/** error text for an address in the pre-PQ form (UIs match /old Sotto address format/) */
export const OLD_ADDRESS_ERROR = `old ${PRODUCT_NAME} address format, ask the recipient for their current address (it is ${ADDRESS_PREFIX.length + ADDRESS_HEX} characters long)`

/** error of an @name send / registration while SottoRegistryV2 is not deployed (UIs match /@names are not available/) */
export const NAMES_UNAVAILABLE = `@names are not available yet: the post-quantum name registry is not deployed. Send to the full ${ADDRESS_PREFIX}… address instead.`

/** true if `s` should be parsed as a private address (and not, e.g., as an @name) */
export function isAddressString(s: string): boolean {
  return s.startsWith(ADDRESS_PREFIX) || isLegacyAddress(s)
}

export function decodeAddress(s: string): ShieldedAddress {
  s = s.trim()
  if (isLegacyAddress(s) || isOldAddress(s)) throw new Error(OLD_ADDRESS_ERROR)
  const hex = s.slice(ADDRESS_PREFIX.length)
  if (!s.startsWith(ADDRESS_PREFIX) || !new RegExp(`^[0-9a-f]{${ADDRESS_HEX}}$`, 'i').test(hex)) {
    throw new Error(`invalid ${PRODUCT_NAME} private address (expected "${ADDRESS_PREFIX}" + ${ADDRESS_HEX} hex characters)`)
  }
  return { notePubkey: BigInt('0x' + hex.slice(0, 64)), encryptionPubkey: hexToBytes(hex.slice(64, 128)), pqKeyHash: hexToBytes(hex.slice(128)) }
}

/**
 * The address with its ML-KEM public key attached, for a hybrid note. The key comes from `lookup` (the key directory,
 * IndexerClient.pqKey) unless the address already carries it (a payment link), and is accepted ONLY if it is a valid
 * ML-KEM-768 key whose SHA3-256 equals the hash in the address: a directory can withhold a key, never substitute one.
 */
export async function withPqPubkey(a: ShieldedAddress, lookup: (keyHash: Uint8Array) => Promise<Uint8Array>): Promise<ShieldedAddress> {
  if (!a.pqKeyHash) throw new Error('address without its post-quantum key hash')
  if (a.pqPubkey && isValidPqPublicKey(a.pqPubkey, a.pqKeyHash)) return a
  const pk = await lookup(a.pqKeyHash)
  if (!isValidPqPublicKey(pk, a.pqKeyHash)) throw new Error('post-quantum key does not match the address (the key directory returned a different key)')
  return { ...a, pqPubkey: pk }
}

/** the checked ML-KEM key of a resolved address (throws if it is missing or does not match) */
export function pqPubkeyOf(a: ShieldedAddress): Uint8Array {
  if (!a.pqKeyHash) throw new Error('address without its post-quantum key hash')
  if (!a.pqPubkey) throw new Error("the recipient's post-quantum key was not fetched: resolve the address first")
  // the modulus check runs in encryptNoteHybrid
  if (!sameBytes(pqKeyHash(a.pqPubkey), a.pqKeyHash)) throw new Error('post-quantum key does not match the address')
  return a.pqPubkey
}

// ------------------------------------------------------------------ payment links (address + the full ML-KEM key)

const PAYMENT_SCHEME = `${PRODUCT_TAG}:`

const b64url = (b: Uint8Array) => {
  let s = ''
  for (const x of b) s += String.fromCharCode(x)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const unb64url = (s: string) => {
  const t = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  return Uint8Array.from(t, (c) => c.charCodeAt(0))
}

/**
 * `sotto:<address>` or, with `withKey`, `sotto:<address>?pk=<ML-KEM key, base64url>` (about 1,800 characters: a dense
 * QR code). With the key a sender needs no key directory; the key is still checked against the address's hash.
 */
export function encodePaymentLink(a: ShieldedAddress, o: { withKey?: boolean } = {}): string {
  const base = PAYMENT_SCHEME + encodeAddress(a)
  if (!o.withKey) return base
  if (!a.pqPubkey) throw new Error('the address has no ML-KEM key to put in the link')
  return `${base}?pk=${b64url(a.pqPubkey)}`
}

/** a payment link or a bare address -> the address (with its ML-KEM key when the link carried a matching one) */
export function decodePaymentLink(s: string): ShieldedAddress {
  let t = s.trim()
  if (t.startsWith(PAYMENT_SCHEME)) t = t.slice(PAYMENT_SCHEME.length)
  const [addr, query] = t.split('?')
  const a = decodeAddress(addr)
  const pk = new URLSearchParams(query ?? '').get('pk')
  if (!pk) return a
  const key = unb64url(pk)
  if (key.length !== MLKEM768_PUBLIC_KEY_BYTES || !isValidPqPublicKey(key, a.pqKeyHash)) throw new Error('the payment link carries a post-quantum key that does not match its address')
  return { ...a, pqPubkey: key }
}
