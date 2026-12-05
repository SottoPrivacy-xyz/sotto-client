/**
 * Auto-lock for the MV3 extension: "ask for the password after 5 min / 10 min / 20 min / 1 h / 4 h / when the browser
 * closes" (default 20 min), and no password prompt while that window is open, even after Chrome stops and restarts the
 * service worker (it does so after ~30 s idle).
 *
 *   - The unlocked phrases live in memory (Keyring) and in chrome.storage.session (`session` KV here): kept in RAM by
 *     Chrome, never written to disk, readable only by the extension's own pages and worker (access level
 *     TRUSTED_CONTEXTS, set by the extension), cleared when the browser closes. Never in chrome.storage.local.
 *   - The record also holds the time of the last use. A restarted worker re-opens the wallets from it (`restore`) only
 *     while the window is still open; an expired record is wiped instead.
 *   - Locking (timeout, the Lock button, reset) wipes the record and drops the keys.
 *
 * Time comes from `now` (tests use a fake clock: test/walletSession.test.ts).
 */
import type { KV } from './kv'
import { STORE } from './constants'
import type { WalletSet } from './walletSet'

interface SessionRecord {
  v: 1
  secrets: Record<string, string>
  lastActive: number
  /** 0 = no time limit (only the browser closing ends it) */
  autoLockMs: number
}

export interface WalletSessionOptions {
  now?: () => number
  /** activity is written to the session store at most this often (default 15 s); the lock may come that much early */
  touchWriteMs?: number
}

export class WalletSession {
  private readonly now: () => number
  private readonly writeEvery: number
  private lastActive = 0
  private lastWrite = 0
  private autoLockMs = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  /**
   * lock generation (review-3 L-7): every lock() bumps it. restore() re-opens the wallets only if no lock came since the
   * last password unlock (a lock that arrives before or while a restarted worker restores is never lost).
   */
  private lockGen = 0
  private openGen = 0
  /** called after a lock (the worker tells sites and pages) */
  onLock?: () => void

  constructor(private readonly wallets: WalletSet, private readonly session: KV, o: WalletSessionOptions = {}) {
    this.now = o.now ?? Date.now
    this.writeEvery = o.touchWriteMs ?? 15_000
    const prev = wallets.onLock
    wallets.onLock = () => {
      clearTimeout(this.timer)
      void this.session.remove(STORE.session)
      prev?.()
      this.onLock?.()
    }
  }

  get unlocked() {
    return this.wallets.active.unlocked
  }

  private async readAutoLockMs() {
    return (await this.wallets.main.settings()).autoLockMinutes * 60_000
  }

  /** deadline of the current window (Infinity when only the browser closing ends it) */
  get deadline() {
    return this.autoLockMs > 0 ? this.lastActive + this.autoLockMs : Infinity
  }

  private schedule() {
    clearTimeout(this.timer)
    if (!this.unlocked || this.autoLockMs <= 0) return
    this.timer = setTimeout(() => this.check(), Math.max(0, this.deadline - this.now()) + 50)
    ;(this.timer as { unref?: () => void } | undefined)?.unref?.()
  }

  private async write() {
    if (!this.unlocked) return
    const rec: SessionRecord = { v: 1, secrets: this.wallets.sessionSecrets(), lastActive: this.lastActive, autoLockMs: this.autoLockMs }
    this.lastWrite = this.now()
    await this.session.set(STORE.session, rec)
  }

  /** password unlock: opens every wallet and starts the window */
  async unlock(password: string) {
    await this.wallets.unlockAll(password)
    await this.started()
  }

  /** a wallet was created / added / the settings changed: (re)write the record and restart the window */
  async started() {
    this.openGen = this.lockGen
    this.autoLockMs = await this.readAutoLockMs()
    this.lastActive = this.now()
    await this.write()
    this.schedule()
  }

  /**
   * Worker start: re-open the wallets if the window is still open. Returns true when unlocked afterwards.
   * An expired, broken or foreign record is wiped.
   */
  async restore(): Promise<boolean> {
    if (this.unlocked) return true
    const gen = this.lockGen
    // a lock was asked for since the last unlock (e.g. the screen locked and woke this worker): stay locked
    const lockedMeanwhile = () => this.lockGen !== gen || gen !== this.openGen
    const wipe = async () => {
      this.wallets.lockAll()
      await this.session.remove(STORE.session)
      return false
    }
    if (lockedMeanwhile()) return wipe()
    const rec = await this.session.get<SessionRecord>(STORE.session)
    if (lockedMeanwhile()) return wipe()
    if (!rec || rec.v !== 1 || !rec.secrets) return false
    const expired = rec.autoLockMs > 0 && this.now() - rec.lastActive >= rec.autoLockMs
    if (expired) {
      await this.session.remove(STORE.session)
      return false
    }
    try {
      if (!(await this.wallets.resumeAll(rec.secrets))) throw new Error('no main wallet in the session')
    } catch {
      return wipe()
    }
    if (lockedMeanwhile()) return wipe()
    this.lastActive = rec.lastActive
    this.lastWrite = this.now()
    this.autoLockMs = await this.readAutoLockMs()
    if (lockedMeanwhile()) return wipe()
    this.schedule()
    return true
  }

  /**
   * a REAL user action (input in an extension page, an approval, a value-moving request the user clicked on the
   * official site): extends the window. Never called for reads, polling or keep-alive pings (review-3 M-5).
   */
  touch() {
    if (!this.unlocked) return
    this.wallets.touchAll()
    this.lastActive = this.now()
    if (this.now() - this.lastWrite >= this.writeEvery) void this.write()
    this.schedule()
  }

  /** alarm / timer: lock when the window has passed */
  check() {
    if (this.unlocked && this.now() >= this.deadline) this.lock()
  }

  lock() {
    this.lockGen++
    this.wallets.lockAll() // onLock wipes the record
  }

  /** Settings -> Auto-lock (minutes; 0 = when the browser closes) */
  async setAutoLock(minutes: number) {
    // one device-wide choice, kept with the main wallet (every keyring's own timer follows it)
    for (const r of [this.wallets.main, this.wallets.active]) if (r.unlocked) await r.setAutoLock(minutes)
    this.autoLockMs = minutes * 60_000
    this.lastActive = this.now()
    await this.write()
    this.schedule()
  }
}
