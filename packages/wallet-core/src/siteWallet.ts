/**
 * SITE WALLET HOST — the wallet that runs inside sottoprivacy.xyz (a dedicated Web Worker), GMGN-style: several
 * wallets per browser, one account password, optional passkey unlock.
 *
 * Boundary (the reason this class exists): the page talks to it only through `handle({ method, params })` with the
 * methods in SITE_METHODS. Nothing it returns contains key material, with exactly two exceptions the user asked for:
 * the new phrase right after `create` (to write it down) and `reveal` (needs the password again). Private keys,
 * the data key and the stored vaults never cross the boundary.
 *
 * Storage: one `Keyring` per wallet over a prefixed KV (IndexedDB in the browser), so each wallet's vault is the very
 * same format as the extension's (client `encryptVault`: scrypt N=2^17 + XChaCha20-Poly1305) and the same phrase gives
 * the same addresses in both. The wallet index (ids, backup flags) is the only plaintext record; names and addresses
 * live in each keyring's encrypted state.
 *
 * Passkey (optional): the browser's WebAuthn PRF output (32 bytes, obtained on the page — workers cannot call
 * WebAuthn) wraps the account password under HKDF + XChaCha20-Poly1305. Unlocking with the passkey unwraps the
 * password and unlocks normally; removing the passkey deletes the wrapped copy. Review-3 M-1:
 *  - setting a passkey up needs the password (scrypt, throttled) and a WebAuthn assertion over a challenge THIS host
 *    issued (type, origin, rpIdHash, user-present + user-verified flags, credential id); the PRF salt is chosen here,
 *    never by the page;
 *  - the wrap key also mixes in a non-extractable WebCrypto key generated here (`site.passkeyKey.v1`): the wrap bytes
 *    plus a PRF value are not enough to recover the password outside a WebCrypto context of this origin.
 *
 * Passwords (review-3 M-1 / L-10): every method that takes the password checks it with the vault's KDF (scrypt), and
 * every check shares one failure counter with unlock: a pause after 5 misses (doubling up to 5 min), persisted next to
 * the wallets (I-1: a new tab does not reset it); 10 misses in a row while unlocked lock the wallet.
 *
 * Auto-lock (review-3 L-1): only user actions extend it — the methods in USER_METHODS and an explicit `touch` the page
 * sends from real input events. Background calls (status, limits, balances, warm, quotes) never do.
 */
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { encodeAddress, encodePaymentLink, withStoreLock } from '@sotto/client'

import { Keyring, type KeyringOptions } from './keyring'
import type { KV } from './kv'

export const SITE_STORE = {
  index: 'site.wallets.v1',
  selected: 'site.selected.v1',
  passkey: 'site.passkey.v1',
  limits: 'site.limits.v1',
  /** wrong-password counter and pause, shared by every password check (persisted: I-1) */
  throttle: 'site.throttle.v1',
  /** non-extractable WebCrypto HKDF key mixed into the passkey wrap (a CryptoKey, structured clone) */
  passkeyKey: 'site.passkeyKey.v1',
} as const

/** misses before the pause starts, and misses in a row (while unlocked) that lock the wallet */
export const PASSWORD_PAUSE_AFTER = 5
export const PASSWORD_LOCK_AFTER = 10
/** a passkey challenge is good for this long, once */
const CHALLENGE_TTL_MS = 2 * 60_000

const PASSKEY_INFO = 'sotto/site-wallet/passkey-wrap/v1'

export interface SiteWalletRecord {
  id: string
  createdAt: number
  backedUp: boolean
}

/** What the page may know about a wallet (no keys). Names and addresses only while unlocked. */
export interface SiteWalletInfo {
  id: string
  backedUp: boolean
  name: string | null
  publicAddress: string | null
  privateAddress: string | null
  /** the private address with the full ML-KEM key (sotto:<address>?pk=…): pays it without the key directory */
  privateLink: string | null
}

export interface SiteStatus {
  hasWallets: boolean
  locked: boolean
  selected: string | null
  passkey: boolean
  autoLockMinutes: number
  wallets: SiteWalletInfo[]
}

export interface QuickBuyLimits {
  perTradeUsd: number
  dailyUsd: number
}

export const DEFAULT_LIMITS: QuickBuyLimits = { perTradeUsd: 50, dailyUsd: 300 }

/** The only methods the page can call. Anything else is refused before it runs. */
export const SITE_METHODS = [
  'status',
  'create',
  'import',
  'confirmBackup',
  'unlock',
  'unlockWithPasskey',
  'lock',
  'touch',
  'select',
  'rename',
  'remove',
  'reveal',
  'setAutoLock',
  'enablePasskey',
  'disablePasskey',
  'passkeyInfo',
  'passkeyBegin',
  'getLimits',
  'setLimits',
] as const
export type SiteMethod = (typeof SITE_METHODS)[number]

/**
 * Methods that are a user action and so extend the auto-lock (review-3 L-1). Everything else — status, limits reads,
 * the passkey challenge — runs without touching the session. `touch` is what the page sends on real input events.
 */
export const USER_METHODS: ReadonlySet<SiteMethod> = new Set<SiteMethod>([
  'create', 'import', 'confirmBackup', 'touch', 'select', 'rename', 'remove', 'reveal', 'setAutoLock', 'enablePasskey',
  'disablePasskey', 'setLimits',
])

/**
 * Whether a call from the page extends the auto-lock (used by the site worker for its own "account" / sotto_*
 * methods too): only `site` user methods. Account actions and sotto_* calls come after a click or a key press, and the
 * page touches the session for those itself (throttled, from input events); background calls (warm, balances,
 * usedToday, quote watch, prepares) must not keep an unattended tab unlocked.
 */
export function touchesSession(kind: 'site' | 'account' | 'sotto', method: string): boolean {
  return kind === 'site' && USER_METHODS.has(method as SiteMethod)
}

export interface SiteRequest {
  method: string
  params?: Record<string, unknown>
}

interface PasskeyWrap {
  credentialId: string
  salt: string
  nonce: string
  ciphertext: string
  /** 2 = the key mixes in the non-extractable key (review-3); v1 wraps (page-chosen PRF salt) are refused */
  v?: number
}

/** a WebAuthn assertion as the page passes it (base64url fields, as the browser gives them) */
export interface PasskeyAssertion {
  credentialId: string
  clientDataJSON: string
  authenticatorData: string
}

interface Throttle {
  failures: number
  blockedUntil: number
}

const b64uToBytes = (s: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url')
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const bin = atob(b64)
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}
export const bytesToB64u = (b: Uint8Array): string =>
  btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * Checks a WebAuthn assertion the page relays (workers cannot call WebAuthn): the challenge is the one this host
 * issued, `webauthn.get`, this origin (not cross-origin), the rpIdHash of this origin's host, user present AND user
 * verified, and the expected credential. The signature is not checked: the PRF output (what the wrap needs) is not
 * covered by it anyway, and the password / the wrap's own AEAD are what protect the secret.
 */
export function checkAssertion(a: PasskeyAssertion, o: { challenge: Uint8Array; origin: string; credentialId: string }) {
  const bad = (why: string) => new Error(`passkey check failed: ${why}`)
  if (a.credentialId !== o.credentialId) throw bad('another credential')
  let cd: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown }
  try {
    cd = JSON.parse(new TextDecoder().decode(b64uToBytes(a.clientDataJSON)))
  } catch {
    throw bad('client data')
  }
  if (cd.type !== 'webauthn.get') throw bad('not an assertion')
  if (typeof cd.challenge !== 'string' || !sameBytes(b64uToBytes(cd.challenge), o.challenge)) throw bad('stale or foreign challenge')
  if (cd.origin !== o.origin || cd.crossOrigin === true) throw bad('origin')
  const ad = b64uToBytes(a.authenticatorData)
  if (ad.length < 37) throw bad('authenticator data')
  const rpId = new URL(o.origin).hostname
  if (!sameBytes(ad.slice(0, 32), sha256(utf8ToBytes(rpId)))) throw bad('relying party')
  const flags = ad[32]
  if (!(flags & 0x01) || !(flags & 0x04)) throw bad('user verification')
}

/** a prefixed view over one KV, so every wallet's keyring keeps the extension's key names */
export const prefixedKV = (kv: KV, prefix: string): KV => ({
  get: (k) => kv.get(prefix + k),
  set: (k, v) => kv.set(prefix + k, v),
  remove: (k) => kv.remove(prefix + k),
})

const str = (v: unknown, what: string, max = 2000): string => {
  if (typeof v !== 'string' || !v || v.length > max) throw new Error(`${what} is required`)
  return v
}

export class SiteWalletHost {
  private rings = new Map<string, Keyring>()
  /** the account password, held only while unlocked (to open wallets created later and to wrap it for a passkey) */
  private password: string | null = null
  private autoLockMs = 15 * 60_000
  private timer: ReturnType<typeof setTimeout> | undefined
  /** wrong passwords in a row, and the pause they earned (also persisted: SITE_STORE.throttle) */
  private failures = 0
  private blockedUntil = 0
  /** the one open passkey challenge (enable or unlock), single use */
  private challenge: { bytes: Uint8Array; purpose: 'enable' | 'unlock'; salt: string; at: number } | null = null
  /** called after every lock (the page drops balances, the terminals show "locked") */
  onLock?: () => void
  private readonly ringOpts: KeyringOptions

  constructor(
    private readonly kv: KV,
    private readonly opts: KeyringOptions & {
      newId?: () => string
      /** this wallet's origin (the worker's self.location.origin): passkey assertions must name it */
      origin?: string
    } = {},
  ) {
    // one auto-lock for every wallet: this host's timer (the rings never lock on their own)
    this.ringOpts = { ...opts, externalLock: true }
  }

  private clock() {
    return this.opts.now?.() ?? Date.now()
  }

  // ---------------------------------------------------------------- the boundary

  async handle(req: SiteRequest): Promise<unknown> {
    if (!(SITE_METHODS as readonly string[]).includes(req.method)) throw new Error(`unknown method ${String(req.method)}`)
    const p = req.params ?? {}
    const m = req.method as SiteMethod
    if (USER_METHODS.has(m) && !this.locked) this.touch()
    switch (m) {
      case 'status':
        return this.status()
      case 'create':
        return this.create(str(p.password, 'password', 512), typeof p.name === 'string' ? p.name : undefined)
      case 'import':
        return this.importPhrase(str(p.phrase, 'phrase'), str(p.password, 'password', 512), typeof p.name === 'string' ? p.name : undefined)
      case 'confirmBackup':
        return this.confirmBackup(str(p.id, 'id', 64), p.words)
      case 'unlock':
        return this.unlock(str(p.password, 'password', 512))
      case 'unlockWithPasskey':
        return this.unlockWithPasskey(this.assertion(p), str(p.prf, 'passkey secret', 128))
      case 'lock':
        this.lock()
        return this.status()
      case 'touch':
        return true
      case 'select':
        return this.select(str(p.id, 'id', 64))
      case 'rename':
        return this.rename(str(p.id, 'id', 64), str(p.name, 'name', 80))
      case 'remove':
        return this.remove(str(p.id, 'id', 64), str(p.password, 'password', 512))
      case 'reveal':
        return this.reveal(str(p.id, 'id', 64), str(p.password, 'password', 512))
      case 'setAutoLock':
        return this.setAutoLock(Number(p.minutes))
      case 'enablePasskey':
        return this.enablePasskey(str(p.password, 'password', 512), this.assertion(p), str(p.prf, 'passkey secret', 128))
      case 'disablePasskey':
        if (this.locked) throw new Error('wallet is locked')
        await this.kv.remove(SITE_STORE.passkey)
        await this.kv.remove(SITE_STORE.passkeyKey)
        return this.status()
      case 'passkeyInfo':
        return this.passkeyCredential()
      case 'passkeyBegin':
        return this.passkeyBegin(p.purpose === 'enable' ? 'enable' : 'unlock')
      case 'getLimits':
        return this.limits()
      case 'setLimits':
        return this.setLimits(str(p.password, 'password', 512), Number(p.perTradeUsd), Number(p.dailyUsd))
    }
  }

  // ---------------------------------------------------------------- state

  get locked() {
    return this.password === null
  }

  /** the auto-lock in minutes (the worker's Orders status says the lock pauses orders) */
  get autoLockMinutes(): number {
    return this.autoLockMs / 60_000
  }

  /** the keyring of the selected wallet (for the worker's Sotto Connect backend); throws while locked */
  async selectedRing(): Promise<{ id: string; ring: Keyring }> {
    if (this.locked) throw new Error('wallet is locked')
    const id = await this.selectedId()
    const ring = id ? this.rings.get(id) : undefined
    if (!id || !ring) throw new Error('no wallet selected')
    return { id, ring }
  }

  /** an unlocked wallet's keyring by id (the worker clears that wallet's encrypted device data when it is removed) */
  unlockedRing(id: string): Keyring | null {
    const r = this.locked ? undefined : this.rings.get(id)
    return r?.unlocked ? r : null
  }

  private async index(): Promise<SiteWalletRecord[]> {
    return (await this.kv.get<SiteWalletRecord[]>(SITE_STORE.index)) ?? []
  }

  private async selectedId(): Promise<string | null> {
    const list = await this.index()
    const sel = await this.kv.get<string>(SITE_STORE.selected)
    return list.some((w) => w.id === sel) ? (sel as string) : (list[0]?.id ?? null)
  }

  async status(): Promise<SiteStatus> {
    const list = await this.index()
    const wallets = list.map((w): SiteWalletInfo => {
      const ring = this.rings.get(w.id)
      if (!ring?.unlocked) return { id: w.id, backedUp: w.backedUp, name: null, publicAddress: null, privateAddress: null, privateLink: null }
      return {
        id: w.id, backedUp: w.backedUp, name: ring.state.accounts[0]?.name ?? 'Wallet', publicAddress: ring.selected.address, privateAddress: ring.privateAddress(),
        privateLink: encodePaymentLink(ring.sottoKeys().address, { withKey: true }),
      }
    })
    return {
      hasWallets: list.length > 0,
      locked: this.locked,
      selected: await this.selectedId(),
      passkey: (await this.kv.get<PasskeyWrap>(SITE_STORE.passkey))?.v === 2,
      autoLockMinutes: this.autoLockMs / 60_000,
      wallets,
    }
  }

  // ---------------------------------------------------------------- create / import / backup

  /**
   * One tab at a time changes the list of wallets: a wallet that another tab adds must not drop out of it, and two tabs that
   * each make the first wallet must not end up with two passwords (no password would open both). Only local work runs here
   */
  private listed<T>(fn: () => Promise<T>): Promise<T> {
    return withStoreLock('sotto-site-wallets', fn, Infinity, Infinity)
  }

  private newId() {
    return this.opts.newId?.() ?? bytesToHex(randomBytes(8))
  }

  // ---------------------------------------------------------------- passwords (one throttle for every check)

  private async throttleState(): Promise<Throttle> {
    const saved = (await this.kv.get<Throttle>(SITE_STORE.throttle)) ?? { failures: 0, blockedUntil: 0 }
    // the larger of memory and storage: neither a new tab nor a deleted record resets a pause this host imposed
    this.failures = Math.max(this.failures, Number(saved.failures) || 0)
    this.blockedUntil = Math.max(this.blockedUntil, Number(saved.blockedUntil) || 0)
    return { failures: this.failures, blockedUntil: this.blockedUntil }
  }

  private async guard() {
    const t = await this.throttleState()
    const now = this.clock()
    if (now < t.blockedUntil) throw new Error(`too many attempts, wait ${Math.ceil((t.blockedUntil - now) / 1000)} s`)
  }

  private async failed() {
    this.failures++
    if (this.failures >= PASSWORD_PAUSE_AFTER) this.blockedUntil = this.clock() + Math.min(2 ** (this.failures - PASSWORD_PAUSE_AFTER), 300) * 1000
    await this.kv.set(SITE_STORE.throttle, { failures: this.failures, blockedUntil: this.blockedUntil } satisfies Throttle)
    if (this.failures >= PASSWORD_LOCK_AFTER && !this.locked) this.lock()
  }

  private async succeeded() {
    if (this.failures === 0 && this.blockedUntil === 0) return
    this.failures = 0
    this.blockedUntil = 0
    await this.kv.remove(SITE_STORE.throttle)
  }

  /** runs a password check (`check` throws on a wrong password) under the shared counter and pause */
  private async throttled<T>(check: () => Promise<T>): Promise<T> {
    await this.guard()
    let r: T
    try {
      r = await check()
    } catch {
      await this.failed()
      throw new Error('wrong password')
    }
    await this.succeeded()
    return r
  }

  /**
   * every wallet shares the account password: with wallets already present it must be the current one. Always the
   * vault's KDF (scrypt) — never a comparison with the password held in memory — and always counted.
   */
  private async checkPassword(password: string) {
    const list = await this.index()
    if (!list.length) return
    await this.throttled(() => new Keyring(prefixedKV(this.kv, `w/${list[0].id}/`), this.ringOpts).revealMnemonic(password))
  }

  private add(phrase: string, password: string, name: string | undefined, backedUp: boolean) {
    return this.listed(() => this.addNow(phrase, password, name, backedUp))
  }

  private async addNow(phrase: string, password: string, name: string | undefined, backedUp: boolean) {
    await this.checkPassword(password)
    const id = this.newId()
    const ring = new Keyring(prefixedKV(this.kv, `w/${id}/`), this.ringOpts)
    await ring.create(phrase, password)
    const list = await this.index()
    const label = name?.trim().slice(0, 40) || `Wallet ${list.length + 1}`
    await ring.update((s) => {
      if (s.accounts[0]) s.accounts[0].name = label
    })
    await this.kv.set(SITE_STORE.index, [...list, { id, createdAt: Date.now(), backedUp } satisfies SiteWalletRecord])
    await this.kv.set(SITE_STORE.selected, id)
    this.rings.set(id, ring)
    if (this.password === null) {
      // the first wallet (or the first unlock of this session): open the others with the same password
      this.password = password
      await this.openAll(password)
    }
    this.touch()
    return { id, publicAddress: ring.selected.address, privateAddress: ring.privateAddress() }
  }

  /** a new phrase: returned once so the user can write it down; the wallet counts as not backed up until confirmed */
  async create(password: string, name?: string) {
    const phrase = Keyring.generate(128)
    const r = await this.add(phrase, password, name, false)
    return { ...r, phrase }
  }

  async importPhrase(phrase: string, password: string, name?: string) {
    const words = phrase.trim().toLowerCase().split(/\s+/).join(' ')
    return this.add(words, password, name, true) // the user already holds the phrase
  }

  async confirmBackup(id: string, words: unknown) {
    const ring = this.ring(id)
    const pairs = Array.isArray(words) ? words.filter((w): w is { index: number; word: string } => typeof w?.index === 'number' && typeof w?.word === 'string') : []
    // three DIFFERENT words (I-3: the same index three times is not a backup check)
    if (pairs.length < 3 || new Set(pairs.map((w) => w.index)).size !== pairs.length || !ring.verifyWords(pairs)) return { ok: false }
    await this.listed(async () => this.kv.set(SITE_STORE.index, (await this.index()).map((w) => (w.id === id ? { ...w, backedUp: true } : w))))
    return { ok: true }
  }

  // ---------------------------------------------------------------- lock

  private async openAll(password: string) {
    for (const w of await this.index()) {
      if (this.rings.get(w.id)?.unlocked) continue
      const ring = new Keyring(prefixedKV(this.kv, `w/${w.id}/`), this.ringOpts)
      await ring.unlock(password)
      ring.onLock = undefined
      this.rings.set(w.id, ring)
    }
  }

  async unlock(password: string) {
    const list = await this.index()
    if (!list.length) throw new Error('no wallet in this browser')
    await this.guard()
    // the first wallet proves the password (scrypt), then the rest open with it
    if (!this.locked) this.lock()
    try {
      await this.openAll(password)
    } catch (e) {
      for (const r of this.rings.values()) r.lock()
      this.rings.clear()
      await this.failed()
      throw e
    }
    await this.succeeded()
    const first = this.rings.values().next().value
    if (first) this.autoLockMs = (await first.settings()).autoLockMinutes * 60_000
    this.password = password
    this.touch()
    return this.status()
  }

  private assertion(p: Record<string, unknown>): PasskeyAssertion {
    return {
      credentialId: str(p.credentialId, 'credential id', 1024),
      clientDataJSON: str(p.clientDataJSON, 'client data', 4096),
      authenticatorData: str(p.authenticatorData, 'authenticator data', 4096),
    }
  }

  /**
   * Opens a passkey ceremony: a fresh challenge (single use, 2 min) and the PRF salt — chosen HERE: a new one to set a
   * passkey up, the stored one to unlock. The page runs navigator.credentials.get with exactly these.
   */
  async passkeyBegin(purpose: 'enable' | 'unlock') {
    let salt: string
    let credentialId: string | null = null
    if (purpose === 'enable') {
      if (this.locked) throw new Error('wallet is locked')
      salt = bytesToHex(randomBytes(32))
    } else {
      const w = await this.kv.get<PasskeyWrap>(SITE_STORE.passkey)
      if (!w || w.v !== 2) throw new Error('no passkey set up')
      salt = w.salt
      credentialId = w.credentialId
    }
    const bytes = randomBytes(32)
    this.challenge = { bytes, purpose, salt, at: this.clock() }
    return { challenge: bytesToB64u(bytes), salt, credentialId, rpId: this.origin() ? new URL(this.origin()).hostname : null }
  }

  private origin(): string {
    return this.opts.origin ?? ''
  }

  /** takes the open challenge for `purpose` (once) and checks the assertion against it */
  private consumeChallenge(purpose: 'enable' | 'unlock', a: PasskeyAssertion, credentialId: string) {
    const c = this.challenge
    this.challenge = null
    if (!c || c.purpose !== purpose || this.clock() - c.at > CHALLENGE_TTL_MS) throw new Error('passkey check failed: no open challenge')
    if (!this.origin()) throw new Error('passkey check failed: no origin configured')
    checkAssertion(a, { challenge: c.bytes, origin: this.origin(), credentialId })
    return c
  }

  /** the non-extractable key mixed into the wrap (created on first use, kept as a CryptoKey) */
  private async innerKey(create: boolean): Promise<CryptoKey | null> {
    const k = await this.kv.get<CryptoKey>(SITE_STORE.passkeyKey)
    if (k || !create) return k ?? null
    const fresh = await crypto.subtle.importKey('raw', randomBytes(32) as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveBits'])
    await this.kv.set(SITE_STORE.passkeyKey, fresh)
    return (await this.kv.get<CryptoKey>(SITE_STORE.passkeyKey)) ?? fresh
  }

  private async wrapKey(inner: CryptoKey, prfHex: string, saltHex: string): Promise<Uint8Array> {
    // HKDF(ikm = the non-extractable key, salt = H(PRF output || salt)) — needs both the passkey and this origin's key
    const salt = sha256(new Uint8Array([...hexToBytes(prfHex), ...hexToBytes(saltHex)]))
    const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt as Uint8Array<ArrayBuffer>, info: utf8ToBytes(PASSKEY_INFO + '/2') as Uint8Array<ArrayBuffer> }, inner, 256)
    return new Uint8Array(bits)
  }

  async unlockWithPasskey(a: PasskeyAssertion, prfHex: string) {
    const wrap = await this.kv.get<PasskeyWrap>(SITE_STORE.passkey)
    if (!wrap || wrap.v !== 2) throw new Error('no passkey set up')
    await this.guard()
    this.consumeChallenge('unlock', a, wrap.credentialId)
    const inner = await this.innerKey(false)
    let password: string
    try {
      if (!inner) throw new Error('no key')
      const key = await this.wrapKey(inner, prfHex, wrap.salt)
      password = new TextDecoder().decode(xchacha20poly1305(key, hexToBytes(wrap.nonce)).decrypt(hexToBytes(wrap.ciphertext)))
    } catch {
      await this.failed()
      throw new Error('this passkey does not unlock this wallet')
    }
    return this.unlock(password)
  }

  /** needs the password (scrypt, counted) and a fresh assertion over this host's challenge; the salt is this host's */
  async enablePasskey(password: string, a: PasskeyAssertion, prfHex: string) {
    if (this.locked) throw new Error('wallet is locked')
    await this.checkPassword(password)
    const c = this.consumeChallenge('enable', a, a.credentialId)
    if (!/^[0-9a-f]{64}$/i.test(prfHex)) throw new Error('passkey secret must be 32 bytes')
    const inner = (await this.innerKey(true))!
    const key = await this.wrapKey(inner, prfHex, c.salt)
    const nonce = randomBytes(24)
    const ct = xchacha20poly1305(key, nonce).encrypt(utf8ToBytes(password))
    await this.kv.set(SITE_STORE.passkey, { credentialId: a.credentialId, salt: c.salt, nonce: bytesToHex(nonce), ciphertext: bytesToHex(ct), v: 2 } satisfies PasskeyWrap)
    this.touch()
    return this.status()
  }

  /** the credential id of the passkey set up (public; no secret); the salt comes with passkeyBegin */
  async passkeyCredential(): Promise<{ credentialId: string } | null> {
    const w = await this.kv.get<PasskeyWrap>(SITE_STORE.passkey)
    return w?.v === 2 ? { credentialId: w.credentialId } : null
  }

  lock() {
    for (const r of this.rings.values()) r.lock()
    this.rings.clear()
    this.password = null
    clearTimeout(this.timer)
    this.onLock?.()
  }

  touch() {
    for (const r of this.rings.values()) r.touch()
    clearTimeout(this.timer)
    if (this.password !== null && this.autoLockMs > 0) {
      this.timer = setTimeout(() => this.lock(), this.autoLockMs)
      ;(this.timer as { unref?: () => void } | undefined)?.unref?.()
    }
  }

  async setAutoLock(minutes: number) {
    if (!(minutes >= 1 && minutes <= 24 * 60)) throw new Error('auto-lock must be 1..1440 minutes')
    this.autoLockMs = minutes * 60_000
    for (const r of this.rings.values()) await r.setAutoLock(minutes)
    this.touch()
    return this.status()
  }

  // ---------------------------------------------------------------- manage

  private ring(id: string): Keyring {
    if (this.locked) throw new Error('wallet is locked')
    const r = this.rings.get(id)
    if (!r) throw new Error('unknown wallet')
    return r
  }

  async select(id: string) {
    if (!(await this.index()).some((w) => w.id === id)) throw new Error('unknown wallet')
    await this.kv.set(SITE_STORE.selected, id)
    return this.status()
  }

  async rename(id: string, name: string) {
    const ring = this.ring(id)
    await ring.update((s) => {
      if (s.accounts[0]) s.accounts[0].name = name.trim().slice(0, 40) || s.accounts[0].name
    })
    return this.status()
  }

  /** forgets a wallet in this browser (the phrase is the only way back); asks for the password */
  async remove(id: string, password: string) {
    await this.checkPassword(password)
    const ring = this.ring(id)
    const left = await this.listed(async () => {
      await ring.reset()
      this.rings.delete(id)
      const list = (await this.index()).filter((w) => w.id !== id)
      await this.kv.set(SITE_STORE.index, list)
      if (!list.length) {
        await this.kv.remove(SITE_STORE.passkey)
        await this.kv.remove(SITE_STORE.passkeyKey)
      }
      return list.length
    })
    if (!left) this.lock()
    return this.status()
  }

  /** export: the password again, every time (scrypt against this wallet's vault, counted) */
  async reveal(id: string, password: string) {
    const ring = this.ring(id)
    const phrase = await this.throttled(() => ring.revealMnemonic(password))
    return { phrase }
  }

  async limits(): Promise<QuickBuyLimits> {
    return { ...DEFAULT_LIMITS, ...((await this.kv.get<QuickBuyLimits>(SITE_STORE.limits)) ?? {}) }
  }

  /** changing the quick-buy limits needs the password (review-3 L-2) */
  async setLimits(password: string, perTradeUsd: number, dailyUsd: number) {
    if (this.locked) throw new Error('wallet is locked')
    if (!(perTradeUsd >= 0 && perTradeUsd <= 100_000) || !(dailyUsd >= perTradeUsd && dailyUsd <= 1_000_000)) throw new Error('limits must be 0 ≤ per trade ≤ per day')
    await this.checkPassword(password)
    const v: QuickBuyLimits = { perTradeUsd, dailyUsd }
    await this.kv.set(SITE_STORE.limits, v)
    return v
  }
}

/** the private address of a wallet as the page shows it (helper for tests and the worker) */
export const privateAddressOf = (ring: Keyring) => encodeAddress(ring.sottoKeys().address)
