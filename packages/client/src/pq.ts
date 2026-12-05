/**
 * Post-quantum key material for notes sent to OTHER users (hybrid X25519 + ML-KEM-768, see encryption.ts).
 *
 *  - The ML-KEM-768 keypair is derived from the wallet seed: d||z = HKDF-SHA256(seed, info = KEY_DOMAINS.pqKem, 64),
 *    then FIPS 203 ML-KEM.KeyGen_internal(d, z). A seed restore re-creates the same keypair.
 *    It is NOT derived from the viewing key: the viewing key is an x25519 scalar that a quantum computer can recover
 *    from the public encryption key (up to the few clamped bits), which would hand it the ML-KEM key as well.
 *  - A `sotto2` address carries only pqKeyHash = SHA3-256(ek) (FIPS 203 H(ek)), 32 bytes. The 1184-byte public key
 *    lives in a public key directory (the indexer, `/v1/pq-keys`). It is content addressed: a sender accepts a key
 *    only if its hash equals the one in the address, so the directory can withhold a key but never substitute one.
 *  - Directory lookups are bucketed: the sender downloads every key whose hash starts with the same `bits` bits as the
 *    one it needs (an anonymity set of >= PQ_MIN_BUCKET keys once the directory is large; the whole directory while it
 *    is small) and picks the right one locally, so the indexer does not learn which address is about to be paid.
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { sha3_256 } from '@noble/hashes/sha3'
import { utf8ToBytes, randomBytes } from '@noble/hashes/utils'
import { KEY_DOMAINS } from './domains'

export const MLKEM768_PUBLIC_KEY_BYTES = 1184
export const MLKEM768_SECRET_KEY_BYTES = 2400
export const MLKEM768_CIPHERTEXT_BYTES = 1088
export const PQ_KEY_HASH_BYTES = 32

export interface PqKeyPair {
  /** ML-KEM-768 encapsulation key (1184 bytes), published in the key directory */
  publicKey: Uint8Array
  /** ML-KEM-768 decapsulation key (2400 bytes). Secret. */
  secretKey: Uint8Array
  /** SHA3-256(publicKey): what a `sotto2` address carries */
  keyHash: Uint8Array
}

/** the 64-byte ML-KEM KeyGen seed (d || z) of a wallet seed */
export const pqKeySeed = (seed: Uint8Array): Uint8Array => hkdf(sha256, seed, undefined, utf8ToBytes(KEY_DOMAINS.pqKem), 64)

/** deterministic ML-KEM-768 keypair from a 64-byte KeyGen seed (pqKeySeed) */
export function pqKeyPairFromKeySeed(keySeed: Uint8Array): PqKeyPair {
  if (keySeed.length !== 64) throw new Error('ML-KEM key seed must be 64 bytes')
  const { publicKey, secretKey } = ml_kem768.keygen(keySeed)
  return { publicKey, secretKey, keyHash: pqKeyHash(publicKey) }
}

/** SHA3-256 of an ML-KEM-768 public key (= FIPS 203 H(ek)) */
export const pqKeyHash = (publicKey: Uint8Array): Uint8Array => sha3_256(publicKey)

/**
 * true if `pk` is a well-formed ML-KEM-768 public key (length + the FIPS 203 modulus check)
 * and, when `expectedHash` is given, hashes to it.
 */
export function isValidPqPublicKey(pk: Uint8Array, expectedHash?: Uint8Array): boolean {
  if (!(pk instanceof Uint8Array) || pk.length !== MLKEM768_PUBLIC_KEY_BYTES) return false
  if (expectedHash && !sameBytes(pqKeyHash(pk), expectedHash)) return false
  return pqKeyModulusOk(pk)
}

const Q = 3329
/**
 * FIPS 203 section 7.2 encapsulation key check: ByteEncode12(ByteDecode12(ek)) == ek, i.e. every 12-bit coefficient
 * of the 3 x 256 packed polynomials is < q. Done here because @noble/post-quantum 0.4.1 runs this check with an
 * identity decoder (it never reduces mod q), so its own check passes any key.
 */
export function pqKeyModulusOk(pk: Uint8Array): boolean {
  if (pk.length !== MLKEM768_PUBLIC_KEY_BYTES) return false
  for (let i = 0; i < 1152; i += 3) {
    const a = pk[i] | ((pk[i + 1] & 0x0f) << 8)
    const b = (pk[i + 1] >> 4) | (pk[i + 2] << 4)
    if (a >= Q || b >= Q) return false
  }
  return true
}

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

// ------------------------------------------------------------------------------------- key directory buckets

/** smallest anonymity set a sender accepts for a directory lookup (keys per bucket, once the directory is large) */
export const PQ_MIN_BUCKET = 128
/** most bits a bucket prefix can have (the directory indexes the first 16 bits of each hash) */
export const PQ_MAX_BUCKET_BITS = 16

/** bucket prefix length for a directory of `count` keys: 0 (everything) until it holds 2 x PQ_MIN_BUCKET keys */
export function pqBucketBits(count: number): number {
  if (!(count >= 2 * PQ_MIN_BUCKET)) return 0
  return Math.min(PQ_MAX_BUCKET_BITS, Math.floor(Math.log2(count / PQ_MIN_BUCKET)))
}

/** bucket number of a key hash: its first `bits` bits */
export function pqBucketOf(keyHash: Uint8Array, bits: number): number {
  if (!Number.isInteger(bits) || bits < 0 || bits > PQ_MAX_BUCKET_BITS) throw new Error('bad bucket bits')
  return bits === 0 ? 0 : (((keyHash[0] << 8) | keyHash[1]) >>> (16 - bits))
}

// ------------------------------------------------------------------------------------- noise recipient

let noiseKey: Uint8Array | undefined
/**
 * ML-KEM public key that dummy (zero) outputs of a hybrid transaction are encrypted to: random per process, its secret
 * key is dropped at once, so nobody can decapsulate a dummy and tell it from a real note (a fixed, publicly derivable
 * key would let anyone spot the dummies).
 */
export function pqNoiseKey(): Uint8Array {
  noiseKey ??= ml_kem768.keygen(randomBytes(64)).publicKey
  return noiseKey
}
