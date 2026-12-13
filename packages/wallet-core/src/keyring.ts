/**
 * Keyring: one BIP39 seed phrase -> many public EVM accounts (m/44'/60'/0'/0/i) + the private (shielded) keys.
 *
 * At rest (chrome.storage.local):
 *   - vault: client `encryptVault` (scrypt N=2^17 + XChaCha20-Poly1305) over the seed phrase
 *   - state: XChaCha20-Poly1305 under a key derived from the seed (HKDF-SHA256), so account names, connected sites,
 *     custom networks and service URLs are unreadable while locked (no browsing history at rest)
 * In memory (service worker only, while unlocked): the seed phrase, the derived accounts and the private keys.
 * Lock = drop every reference and zero the byte keys we own. A service-worker restart also locks.
 */
import { generateMnemonic, validateMnemonic, accountsFromMnemonic, encryptVault, decryptVault, encodeAddress, type Vault, type SottoKeys } from '@sotto/client'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { randomBytes, utf8ToBytes, bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import type { PrivateKeyAccount } from 'viem/accounts'
import { getAddress } from 'viem'
import type { KV } from './kv'
import { STORE, STATE_KEY_INFO, DEFAULT_AUTOLOCK_MINUTES } from './constants'
import type { PermissionsData } from './permissions'
import type { ConnectGrants } from './connect'
import type { NetworkConfig } from './networkTypes'
import type { Contact } from './contacts'

export interface AccountMeta {
  index: number
  name: string
}

export type ProverMode = 'in-worker' | 'offscreen'

/** everything private that is not a key: encrypted at rest */
export interface PrivateState {
  v: 1
  accounts: AccountMeta[]
  selected: number
  permissions: PermissionsData
  networks: NetworkConfig[] // user-added (wallet_addEthereumChain)
  // per chain overrides (indexer / relayer of the vault; Hyperliquid proxy + bridge keeper of perps)
  services: Record<number, { indexerUrl?: string; relayerUrl?: string; hlProxyUrl?: string; keeperUrl?: string }>
  prover: ProverMode
  /** the prover was picked in Settings; without it the extension uses its default (offscreen with fallback, 1.0.20) */
  proverChosen?: boolean
  /** this wallet's name when the extension holds several (walletSet.ts) */
  walletName?: string
  /** Sotto Connect grants of the official site(s): "show my private balance" per origin (connect.ts) */
  connect?: ConnectGrants
  /** extension: what this wallet did on this device (Activity tab), newest first, capped */
  activity?: unknown[]
  /** extension: Hyperliquid spot buys waiting for their funding to arrive */
  pendingSpot?: unknown[]
  /** extension: this wallet's address book (contacts.ts / contactBook.ts); only on this device, locked with the wallet */
  contacts?: Contact[]
}

export interface Settings {
  autoLockMinutes: number
}

interface EncryptedState {
  nonce: string
  ciphertext: string
}

interface Session {
  mnemonic: string
  dataKey: Uint8Array
  state: PrivateState
  evm: Map<number, PrivateKeyAccount>
  /** private keys per account index (account i = public address i + private address i) */
  sotto: Map<number, SottoKeys>
}

export interface KeyringOptions {
  /** scrypt params for new vaults (tests use a small N) */
  kdf?: { N: number; r: number; p: number }
  now?: () => number
  /** the auto-lock is run outside (the extension's WalletSession): no timer of this keyring's own */
  externalLock?: boolean
  /**
   * failure counter + back-off shared by EVERY password check (unlock, show phrase, change password, reset, add /
   * remove a wallet), also while locked. A WalletSet passes one for all its wallets (review-3 L-10); default: own one.
   */
  throttle?: PasswordThrottle
}

/**
 * One counter for wrong passwords: after 5 misses every further check waits 1, 2, 4 … up to 300 s (on top of scrypt).
 * With a KV the counter survives a service-worker restart (non-secret: a count and a time).
 */
export class PasswordThrottle {
  private failures = 0
  private blockedUntil = 0
  private loaded = false
  constructor(private readonly kv?: KV, private readonly now: () => number = Date.now, private readonly key = 'wx.pwThrottle.v1') {}

  private async load() {
    if (this.loaded || !this.kv) return
    this.loaded = true
    const r = await this.kv.get<{ failures: number; blockedUntil: number }>(this.key).catch(() => undefined)
    if (r) {
      this.failures = Math.max(this.failures, Number(r.failures) || 0)
      this.blockedUntil = Math.max(this.blockedUntil, Number(r.blockedUntil) || 0)
    }
  }

  private async save() {
    await this.kv?.set(this.key, { failures: this.failures, blockedUntil: this.blockedUntil }).catch(() => {})
  }

  /** throws while a back-off is running */
  async check() {
    await this.load()
    if (this.now() < this.blockedUntil) throw new Error(`too many attempts, wait ${Math.ceil((this.blockedUntil - this.now()) / 1000)} s`)
  }

  async failed() {
    if (++this.failures >= 5) this.blockedUntil = this.now() + Math.min(2 ** (this.failures - 5), 300) * 1000
    await this.save()
  }

  async succeeded() {
    if (!this.failures && !this.blockedUntil) return
    this.failures = 0
    this.blockedUntil = 0
    await this.save()
  }

  /** runs one password check under the counter */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.check()
    let r: T
    try {
      r = await fn()
    } catch (e) {
      await this.failed()
      throw e
    }
    await this.succeeded()
    return r
  }
}

const freshState = (): PrivateState => ({
  v: 1, accounts: [{ index: 0, name: 'Account 1' }], selected: 0, permissions: {}, networks: [], services: {}, prover: 'in-worker',
})

export class Keyring {
  private s: Session | null = null
  private lastActive = 0
  private readonly throttle: PasswordThrottle
  private lockTimer: ReturnType<typeof setTimeout> | undefined
  private autoLockMs = DEFAULT_AUTOLOCK_MINUTES * 60_000
  /** called after lock() (the provider broadcasts accountsChanged []) */
  onLock?: () => void
  private readonly now: () => number

  constructor(private readonly kv: KV, private readonly opts: KeyringOptions = {}) {
    this.now = opts.now ?? Date.now
    this.throttle = opts.throttle ?? new PasswordThrottle(undefined, this.now)
  }

  // ---------------------------------------------------------------- lifecycle

  static generate(strength: 128 | 256 = 128) {
    return generateMnemonic(strength)
  }

  async hasVault() {
    return !!(await this.kv.get<Vault>(STORE.vault))
  }

  get unlocked() {
    return this.s !== null
  }

  /** create (new phrase) or import (existing phrase). Refuses to overwrite an existing vault unless `replace` */
  async create(mnemonic: string, password: string, o: { replace?: boolean } = {}) {
    if (!validateMnemonic(mnemonic)) throw new Error('invalid seed phrase')
    if (!o.replace && (await this.hasVault())) throw new Error('a wallet already exists on this device')
    const vault = await encryptVault(mnemonic, password, this.opts.kdf)
    const words = await decryptVault(vault, password) // normalised form; also proves the round trip
    await this.kv.set(STORE.vault, vault)
    this.open(words, freshState())
    await this.persist()
    this.autoLockMs = (await this.settings()).autoLockMinutes * 60_000
    this.touch()
  }

  async unlock(password: string) {
    const words = await this.checkPassword(password)
    const dataKey = this.deriveDataKey(words)
    const enc = await this.kv.get<EncryptedState>(STORE.state)
    const state = enc ? this.decryptState(dataKey, enc) : freshState()
    this.open(words, state, dataKey)
    this.autoLockMs = (await this.settings()).autoLockMinutes * 60_000
    this.touch()
  }

  lock() {
    if (!this.s) return
    this.s.dataKey.fill(0)
    this.s.evm.clear()
    this.s.sotto.clear()
    // strings (the phrase) cannot be zeroed in JS; dropping the last reference is the best we can do
    this.s = null
    clearTimeout(this.lockTimer)
    this.onLock?.()
  }

  /** extends the auto-lock deadline (call on every user or dapp interaction) */
  touch() {
    this.lastActive = this.now()
    clearTimeout(this.lockTimer)
    if (this.s && this.autoLockMs > 0 && !this.opts.externalLock) {
      this.lockTimer = setTimeout(() => this.lock(), this.autoLockMs)
      ;(this.lockTimer as any)?.unref?.() // node (tests): do not keep the process alive
    }
  }

  /** alarm-based check: timers do not fire reliably across sleep, alarms do */
  lockIfExpired() {
    if (this.s && this.autoLockMs > 0 && !this.opts.externalLock && this.now() - this.lastActive >= this.autoLockMs) this.lock()
  }

  async settings(): Promise<Settings> {
    return { autoLockMinutes: DEFAULT_AUTOLOCK_MINUTES, ...((await this.kv.get<Settings>(STORE.settings)) ?? {}) }
  }

  /** minutes without use before the password is asked again; 0 = only when the browser closes (extension) */
  async setAutoLock(minutes: number) {
    if (!(minutes === 0 || (minutes >= 1 && minutes <= 24 * 60))) throw new Error('auto-lock must be 0 (browser close) or 1..1440 minutes')
    await this.kv.set(STORE.settings, { ...(await this.settings()), autoLockMinutes: minutes })
    this.autoLockMs = minutes * 60_000
    this.touch()
  }

  /**
   * Re-opens the wallet from the phrase kept in chrome.storage.session after a service-worker restart (walletSession.ts):
   * no password, no scrypt. The phrase must open this device's encrypted state, so a wrong or foreign phrase fails.
   */
  async resume(mnemonic: string) {
    if (!validateMnemonic(mnemonic)) throw new Error('invalid seed phrase')
    if (!(await this.hasVault())) throw new Error('no wallet on this device')
    const dataKey = this.deriveDataKey(mnemonic)
    const enc = await this.kv.get<EncryptedState>(STORE.state)
    const state = enc ? this.decryptState(dataKey, enc) : freshState() // throws when the phrase is not this wallet's
    this.open(mnemonic, state, dataKey)
    this.autoLockMs = (await this.settings()).autoLockMinutes * 60_000
    this.touch()
  }

  /** the unlocked phrase, for the in-memory session record only (walletSession.ts); never written to disk */
  sessionSecret(): string {
    return this.session().mnemonic
  }

  /**
   * THE password check (unlock, show phrase, change password, reset, add / remove a wallet): scrypt against the vault,
   * counted by the shared throttle (scrypt already makes each guess slow; a growing pause after 5 misses). Returns the
   * phrase. Works the same while locked.
   */
  async checkPassword(password: string): Promise<string> {
    const vault = await this.kv.get<Vault>(STORE.vault)
    if (!vault) throw new Error('no wallet on this device')
    return this.throttle.run(() => decryptVault(vault, password))
  }

  /** checks the password again before showing the phrase */
  async revealMnemonic(password: string) {
    return this.checkPassword(password)
  }

  /**
   * Backup check without handing the phrase out: true when every `{ index, word }` (0-based) matches the unlocked
   * phrase. Used by the site wallet's "confirm your backup" step.
   */
  verifyWords(pairs: readonly { index: number; word: string }[]): boolean {
    const words = this.session().mnemonic.trim().split(/\s+/)
    return pairs.length > 0 && pairs.every((p) => Number.isInteger(p.index) && words[p.index] !== undefined && words[p.index] === p.word.trim().toLowerCase())
  }

  /** number of words of the unlocked phrase (12 or 24) */
  wordCount(): number {
    return this.session().mnemonic.trim().split(/\s+/).length
  }

  async changePassword(oldPassword: string, newPassword: string) {
    const words = await this.checkPassword(oldPassword)
    await this.kv.set(STORE.vault, await encryptVault(words, newPassword, this.opts.kdf))
  }

  /** wipes the wallet from this device (the phrase is the only backup) */
  async reset() {
    this.lock()
    await this.kv.remove(STORE.vault)
    await this.kv.remove(STORE.state)
  }

  // ---------------------------------------------------------------- accounts

  accounts() {
    const s = this.session()
    return s.state.accounts.map((a) => ({ ...a, address: this.evm(a.index).address, privateAddress: this.privateAddress(a.index) }))
  }

  get selected() {
    const s = this.session()
    return { index: s.state.selected, address: this.evm(s.state.selected).address }
  }

  /** a new account (its own public AND private address); selected unless `select: false` */
  async addAccount(name?: string, o: { select?: boolean } = {}) {
    const s = this.session()
    const index = Math.max(...s.state.accounts.map((a) => a.index)) + 1
    s.state.accounts.push({ index, name: name?.trim().slice(0, 40) || `Account ${index + 1}` })
    if (o.select !== false) s.state.selected = index
    await this.persist()
    return { index, address: this.evm(index).address }
  }

  async renameAccount(index: number, name: string) {
    const a = this.session().state.accounts.find((x) => x.index === index)
    if (!a) throw new Error('unknown account')
    a.name = name.trim().slice(0, 40) || a.name
    await this.persist()
  }

  async select(index: number) {
    const s = this.session()
    if (!s.state.accounts.some((a) => a.index === index)) throw new Error('unknown account')
    s.state.selected = index
    await this.persist()
  }

  /** public address of account `index` (also one not added yet: the next account's address) */
  evmAddressOf(index: number) {
    return this.evm(index).address
  }

  /** true if `address` is one of our accounts */
  owns(address: string) {
    try {
      this.signer(address)
      return true
    } catch {
      return false
    }
  }

  /** signer for one of our addresses; throws if the address is not ours */
  signer(address: string): PrivateKeyAccount {
    const s = this.session()
    const want = getAddress(address)
    for (const a of s.state.accounts) {
      const acc = this.evm(a.index)
      if (acc.address === want) return acc
    }
    throw new Error('address is not an account of this wallet')
  }

  /**
   * private (shielded) keys of an account (default: the selected one). Each account is one identity: switching the
   * account switches the private address too (before 2026-12-01 every account of a seed shared account 0's keys).
   */
  sottoKeys(index = this.session().state.selected): SottoKeys {
    const s = this.session()
    let k = s.sotto.get(index)
    if (!k) {
      const r = accountsFromMnemonic(s.mnemonic, { accountIndex: index })
      k = r.keys
      s.sotto.set(index, k)
      if (!s.evm.has(index)) s.evm.set(index, r.evm)
    }
    return k
  }

  privateAddress(index?: number) {
    return encodeAddress(this.sottoKeys(index).address)
  }

  // ---------------------------------------------------------------- private state

  get state(): PrivateState {
    return this.session().state
  }

  /** mutates the private state and writes it back encrypted */
  async update(fn: (s: PrivateState) => void) {
    fn(this.session().state)
    await this.persist()
  }

  // ---------------------------------------------------------------- internals

  private session(): Session {
    if (!this.s) throw new Error('wallet is locked')
    return this.s
  }

  private open(mnemonic: string, state: PrivateState, dataKey = this.deriveDataKey(mnemonic)) {
    this.s = { mnemonic, dataKey, state, evm: new Map(), sotto: new Map() }
  }

  private evm(index: number) {
    const s = this.session()
    let acc = s.evm.get(index)
    if (!acc) {
      const r = accountsFromMnemonic(s.mnemonic, { accountIndex: index })
      acc = r.evm
      s.evm.set(index, acc)
      if (!s.sotto.has(index)) s.sotto.set(index, r.keys)
    }
    return acc
  }

  private deriveDataKey(mnemonic: string) {
    return hkdf(sha256, utf8ToBytes(mnemonic), undefined, utf8ToBytes(STATE_KEY_INFO), 32)
  }

  private decryptState(key: Uint8Array, enc: EncryptedState): PrivateState {
    const pt = xchacha20poly1305(key, hexToBytes(enc.nonce)).decrypt(hexToBytes(enc.ciphertext))
    return { ...freshState(), ...JSON.parse(new TextDecoder().decode(pt)) }
  }

  private async persist() {
    const s = this.session()
    const nonce = randomBytes(24)
    const ct = xchacha20poly1305(s.dataKey, nonce).encrypt(utf8ToBytes(JSON.stringify(s.state)))
    await this.kv.set(STORE.state, { nonce: bytesToHex(nonce), ciphertext: bytesToHex(ct) } satisfies EncryptedState)
  }
}
