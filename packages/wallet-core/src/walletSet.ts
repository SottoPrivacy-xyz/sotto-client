/**
 * Several wallets (seed phrases) in the EXTENSION, like the site wallet: the existing wallet stays where it always
 * was (the KV root, id "main", so nothing migrates), additional ones live under `w/<id>/` with the very same vault
 * format. One password for all: a phrase is added only with the current password, and unlocking opens every wallet
 * (so switching needs no password). The extension keeps using one `Keyring` at a time — `active` — so everything
 * else (private wallet, perps, Sotto Connect, permissions) works unchanged on the selected wallet.
 * The same phrase gives the same wallet here, in the site wallet and in any other Sotto wallet.
 */
import { Keyring, PasswordThrottle, type KeyringOptions } from './keyring'
import type { KV } from './kv'
import { prefixedKV } from './siteWallet'

export const WALLET_SET_STORE = { index: 'ext.wallets.v1', selected: 'ext.selected.v1' } as const
export const MAIN_WALLET = 'main'

export interface WalletEntry {
  id: string
  createdAt: number
}

export interface WalletInfo {
  id: string
  name: string | null
  address: string | null
  selected: boolean
}

export class WalletSet {
  private rings = new Map<string, Keyring>()
  private activeId = MAIN_WALLET
  /** called once when the wallets lock (any of them locking locks all) */
  onLock?: () => void
  private locking = false

  private readonly opts: KeyringOptions & { newId?: () => string }

  constructor(private readonly kv: KV, opts: KeyringOptions & { newId?: () => string } = {}) {
    // one wrong-password counter for every wallet and every check, kept across worker restarts (review-3 L-10)
    this.opts = { ...opts, throttle: opts.throttle ?? new PasswordThrottle(kv, opts.now) }
    this.rings.set(MAIN_WALLET, this.wire(new Keyring(kv, this.opts)))
  }

  private wire(r: Keyring) {
    r.onLock = () => this.lockAll()
    return r
  }

  private ring(id: string): Keyring {
    let r = this.rings.get(id)
    if (!r) {
      r = this.wire(new Keyring(id === MAIN_WALLET ? this.kv : prefixedKV(this.kv, `w/${id}/`), this.opts))
      this.rings.set(id, r)
    }
    return r
  }

  /** the selected wallet's keyring (what the rest of the extension uses) */
  get active(): Keyring {
    return this.ring(this.activeId)
  }

  /** the first wallet: device-wide settings (auto-lock) live in its storage */
  get main(): Keyring {
    return this.ring(MAIN_WALLET)
  }

  async entries(): Promise<WalletEntry[]> {
    const extra = (await this.kv.get<WalletEntry[]>(WALLET_SET_STORE.index)) ?? []
    return [{ id: MAIN_WALLET, createdAt: 0 }, ...extra]
  }

  /** restores the selected wallet after a service-worker restart (no keys involved) */
  async load() {
    const sel = await this.kv.get<string>(WALLET_SET_STORE.selected)
    if (sel && (await this.entries()).some((e) => e.id === sel)) this.activeId = sel
  }

  /** opens every wallet with the one password (the main wallet proves it first) */
  async unlockAll(password: string) {
    await this.load()
    await this.ring(MAIN_WALLET).unlock(password)
    for (const e of await this.entries()) {
      if (e.id === MAIN_WALLET) continue
      const r = this.ring(e.id)
      if (!r.unlocked && (await r.hasVault())) await r.unlock(password).catch(() => undefined)
    }
  }

  /** the unlocked phrases by wallet id (walletSession.ts keeps them in chrome.storage.session) */
  sessionSecrets(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [id, r] of this.rings) if (r.unlocked) out[id] = r.sessionSecret()
    return out
  }

  /** after a service-worker restart: re-open the wallets from their phrases (no password); false if none opened */
  async resumeAll(secrets: Record<string, string>): Promise<boolean> {
    await this.load()
    const ids = new Set((await this.entries()).map((e) => e.id))
    if (!secrets[MAIN_WALLET]) return false
    for (const [id, m] of Object.entries(secrets)) {
      if (!ids.has(id)) continue
      const r = this.ring(id)
      if (!r.unlocked) await r.resume(m)
    }
    return this.ring(MAIN_WALLET).unlocked
  }

  lockAll() {
    if (this.locking) return
    this.locking = true
    try {
      for (const r of this.rings.values()) r.lock()
    } finally {
      this.locking = false
    }
    this.onLock?.()
  }

  touchAll() {
    for (const r of this.rings.values()) if (r.unlocked) r.touch()
  }

  async list(): Promise<WalletInfo[]> {
    const out: WalletInfo[] = []
    for (const e of await this.entries()) {
      const r = this.ring(e.id)
      out.push({
        id: e.id,
        name: r.unlocked ? (r.state.walletName ?? (e.id === MAIN_WALLET ? 'Main wallet' : 'Wallet')) : null,
        address: r.unlocked ? r.selected.address : null,
        selected: e.id === this.activeId,
      })
    }
    return out
  }

  /** a new wallet from a phrase (created here or imported, e.g. a site wallet's phrase); needs the current password */
  async add(mnemonic: string, password: string, name?: string): Promise<string> {
    const main = this.ring(MAIN_WALLET)
    if (!(await main.hasVault())) throw new Error('create the first wallet first')
    await main.revealMnemonic(password) // proves the password; every wallet shares it
    const words = mnemonic.trim().toLowerCase().split(/\s+/).join(' ')
    for (const e of await this.entries()) {
      const r = this.ring(e.id)
      if (r.unlocked && r.verifyWords(words.split(' ').map((word, index) => ({ index, word })))) throw new Error('this phrase is already one of your wallets')
    }
    const id = this.opts.newId?.() ?? Math.random().toString(36).slice(2, 10)
    const r = this.ring(id)
    await r.create(words, password)
    if (name?.trim()) await r.update((s) => void (s.walletName = name.trim().slice(0, 40)))
    const extra = (await this.kv.get<WalletEntry[]>(WALLET_SET_STORE.index)) ?? []
    await this.kv.set(WALLET_SET_STORE.index, [...extra, { id, createdAt: Date.now() }])
    await this.select(id)
    return id
  }

  async select(id: string) {
    if (!(await this.entries()).some((e) => e.id === id)) throw new Error('unknown wallet')
    const r = this.ring(id)
    if (!r.unlocked) throw new Error('wallet is locked')
    this.activeId = id
    await this.kv.set(WALLET_SET_STORE.selected, id)
  }

  async rename(id: string, name: string) {
    const r = this.ring(id)
    if (!r.unlocked) throw new Error('wallet is locked')
    await r.update((s) => void (s.walletName = name.trim().slice(0, 40) || s.walletName))
  }

  /** wipes every wallet on this device (Reset / forgot password); only the phrases bring them back */
  async resetAll() {
    for (const e of await this.entries()) {
      const r = this.ring(e.id)
      r.onLock = undefined
      await r.reset()
    }
    this.rings.clear()
    this.rings.set(MAIN_WALLET, this.wire(new Keyring(this.kv, this.opts)))
    this.activeId = MAIN_WALLET
    await this.kv.remove(WALLET_SET_STORE.index)
    await this.kv.remove(WALLET_SET_STORE.selected)
    this.onLock?.()
  }

  /** forgets an added wallet on this device (the main one is removed with "Reset wallet") */
  async remove(id: string, password: string) {
    if (id === MAIN_WALLET) throw new Error('the main wallet is removed with “Reset wallet” in Settings')
    await this.ring(MAIN_WALLET).revealMnemonic(password)
    const r = this.ring(id)
    r.onLock = undefined // forgetting one wallet must not lock the others
    await r.reset()
    this.rings.delete(id)
    const extra = ((await this.kv.get<WalletEntry[]>(WALLET_SET_STORE.index)) ?? []).filter((e) => e.id !== id)
    await this.kv.set(WALLET_SET_STORE.index, extra)
    if (this.activeId === id) await this.select(MAIN_WALLET)
  }
}
