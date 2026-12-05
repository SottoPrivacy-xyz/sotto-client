import { poseidon1, poseidon2, poseidon3, poseidon4 } from 'poseidon-lite'
import { poseidon2Hash } from '@zkpassport/poseidon2'
import { randomBytes } from '@noble/hashes/utils'
import { FIELD_SIZE } from './constants'

export const poseidon = (items: bigint[]): bigint => {
  if (items.length === 1) return poseidon1(items)
  if (items.length === 2) return poseidon2(items)
  if (items.length === 3) return poseidon3(items)
  if (items.length === 4) return poseidon4(items)
  throw new Error('unsupported poseidon arity')
}
export const poseidonHash2 = (a: bigint | string | number, b: bigint | string | number): string =>
  poseidon2([BigInt(a), BigInt(b)]).toString()

/**
 * Poseidon2 (BN254, t=4, Barretenberg/Noir compatible sponge): the vault's tree, commitment and nullifier hash.
 * Same as Noir `Poseidon2::hash(xs, xs.length)` and poseidon2-evm `hash_2`/`hash_3` on-chain.
 */
export const poseidonV2 = (items: bigint[]): bigint => poseidon2Hash(items)
export const poseidonV2Hash2 = (a: bigint | string | number, b: bigint | string | number): string =>
  poseidon2Hash([BigInt(a), BigInt(b)]).toString()

export const randomField = (nbytes = 31): bigint => bytesToBigInt(randomBytes(nbytes))

export function bytesToBigInt(b: Uint8Array): bigint {
  let r = 0n
  for (const x of b) r = (r << 8n) | BigInt(x)
  return r
}

export function bigIntToBytes(v: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length)
  let x = v
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn)
    x >>= 8n
  }
  if (x !== 0n) throw new Error('value does not fit')
  return out
}

export const toHex = (v: bigint | number | string, length = 32): `0x${string}` =>
  ('0x' + BigInt(v).toString(16).padStart(length * 2, '0')) as `0x${string}`

export const bytesToHex = (b: Uint8Array): `0x${string}` =>
  ('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')) as `0x${string}`

export function hexToBytes(h: string): Uint8Array {
  const s = h.startsWith('0x') ? h.slice(2) : h
  if (s.length % 2) throw new Error('odd hex')
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16)
  return out
}

export const mod = (v: bigint) => ((v % FIELD_SIZE) + FIELD_SIZE) % FIELD_SIZE

export function shuffle<T>(arr: T[]): T[] {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Number(randomField(4) % BigInt(i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}
