/**
 * Sotto seed phrase: ONE set of 12 words gives the user's public EVM wallet AND their private Sotto keys.
 *
 *   const words = generateMnemonic()                     // show once, user writes it down
 *   const { evm, keys } = accountsFromMnemonic(words)    // evm: same address MetaMask/Rabby derive (m/44'/60'/0'/0/0)
 *   const vault = await encryptVault(words, password)    // store this (localStorage / extension storage)
 *   const words2 = await decryptVault(vault, password)   // unlock on the next visit
 *
 * Standard BIP39 + BIP44, so the same words restore the public wallet in any EVM wallet; the Sotto keys come from the
 * BIP39 seed under a separate label and never touch the EVM key. The vault is scrypt (N=2^17) + XChaCha20-Poly1305.
 */
import { generateMnemonic as gen, mnemonicToSeedSync, validateMnemonic as valid } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { HDKey } from '@scure/bip32'
import { scryptAsync } from '@noble/hashes/scrypt'
import { keccak_256 } from '@noble/hashes/sha3'
import { randomBytes, utf8ToBytes, concatBytes, bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { privateKeyToAccount } from 'viem/accounts'
import { SottoKeys } from './keys'
import { KEY_DOMAINS } from './domains'

export const EVM_PATH = "m/44'/60'/0'/0/0"

/** 12 words (128 bits) by default; 24 words with strength 256 */
export const generateMnemonic = (strength: 128 | 256 = 128) => gen(wordlist, strength)
export const validateMnemonic = (m: string) => valid(normalize(m), wordlist)
const normalize = (m: string) => m.trim().toLowerCase().split(/\s+/).join(' ')

/**
 * Public EVM account (index i of the standard path) and the private Sotto keys OF THAT ACCOUNT from one mnemonic.
 * Account i is one identity: public address i and private address i. Account 0's private keys are unchanged from
 * the first release (label ‖ seed); account i > 0 appends `/i` to the label, so a second account never shares the
 * first one's private address (it did before 2026-12-01: adding an account changed only the public address).
 */
export function accountsFromMnemonic(mnemonic: string, o: { passphrase?: string; accountIndex?: number } = {}) {
  const m = normalize(mnemonic)
  if (!valid(m, wordlist)) throw new Error('invalid seed phrase')
  const index = o.accountIndex ?? 0
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new Error('bad account index')
  const seed = mnemonicToSeedSync(m, o.passphrase ?? '')
  const node = HDKey.fromMasterSeed(seed).derive(`m/44'/60'/0'/0/${index}`)
  const evm = privateKeyToAccount(`0x${bytesToHex(node.privateKey!)}`)
  // Sotto keys: separate label, so the EVM key and the Sotto keys are independent
  const label = index === 0 ? KEY_DOMAINS.mnemonicSeed : `${KEY_DOMAINS.mnemonicSeed}/${index}`
  const keys = new SottoKeys(keccak_256(concatBytes(utf8ToBytes(label), seed)))
  return { evm, keys }
}

export interface Vault {
  version: 1
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  nonce: string
  ciphertext: string
}

const SCRYPT = { N: 2 ** 17, r: 8, p: 1 }

/** Encrypt the seed phrase with a password (for storage on the device) */
export async function encryptVault(mnemonic: string, password: string, kdf = SCRYPT): Promise<Vault> {
  if (!validateMnemonic(mnemonic)) throw new Error('invalid seed phrase')
  if (password.length < 8) throw new Error('password too short (min 8)')
  const salt = randomBytes(16)
  const key = await scryptAsync(utf8ToBytes(password), salt, { ...kdf, dkLen: 32 })
  const nonce = randomBytes(24)
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(utf8ToBytes(normalize(mnemonic)))
  return { version: 1, kdf: { name: 'scrypt', ...kdf, salt: bytesToHex(salt) }, nonce: bytesToHex(nonce), ciphertext: bytesToHex(ciphertext) }
}

/** Decrypt a vault; throws "wrong password" if the password does not match */
export async function decryptVault(v: Vault, password: string): Promise<string> {
  if (v.version !== 1 || v.kdf.name !== 'scrypt') throw new Error('unsupported vault')
  const key = await scryptAsync(utf8ToBytes(password), hexToBytes(v.kdf.salt), { N: v.kdf.N, r: v.kdf.r, p: v.kdf.p, dkLen: 32 })
  try {
    return new TextDecoder().decode(xchacha20poly1305(key, hexToBytes(v.nonce)).decrypt(hexToBytes(v.ciphertext)))
  } catch {
    throw new Error('wrong password')
  }
}
