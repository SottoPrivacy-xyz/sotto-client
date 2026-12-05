/**
 * The relayer's only persistent state (RELAY_STATE_DIR/relayer-state.json, written atomically, mode 0600):
 *  - bans: nullifiers of relayed transactions that reverted on-chain, as SALTED hashes only (never a nullifier in the
 *    clear), each with an expiry. Bans escalate per note (`strike`): the 1st on-chain revert refuses the notes for
 *    RELAY_BAN_FIRST_SEC (15 min), a 2nd within RELAY_BAN_STRIKE_WINDOW_SEC (7 days) for RELAY_BAN_SECOND_SEC (24 h),
 *    a 3rd or later until the note is spent, at most RELAY_BAN_MAX_TTL_SEC (30 days). So one honest revert (slippage)
 *    costs a user 15 minutes, while a set of notes that keeps reverting is refused for good. Any ban is dropped the
 *    moment a request shows that the note has been spent on-chain (relayer.ts claim()). The salt is random, created
 *    once and kept in the same file: without it the hashes cannot be matched against nullifiers that later appear.
 *  - strikes: per salted note hash, the times (ms) of its reverts within the strike window (for the escalation).
 *  - reverts: timestamps (ms) of on-chain reverts of relayed transactions per kind, for the circuit breaker. No hashes,
 *    no amounts, nothing about a request.
 * Without a directory everything lives in memory only (local development, tests).
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const STATE_FILE = 'relayer-state.json'

interface StateFileV1 {
  v: 1
  salt: string
  bans: Record<string, number>
  reverts: Record<string, number[]>
  strikes?: Record<string, number[]>
}

/** escalation of note bans: `stepsMs[i]` for the (i+1)-th revert within `windowMs`, then `finalMs` (until spent) */
export interface BanPolicy {
  stepsMs: number[]
  finalMs: number
  windowMs: number
}

const digest = (salt: Buffer, id: string) => createHash('sha256').update(salt).update(id).digest('base64').slice(0, 22)

export class RelayerState {
  readonly file?: string
  private salt: Buffer
  private bans = new Map<string, number>()
  private reverts = new Map<string, number[]>()
  private strikes = new Map<string, number[]>()
  private saveFailed = false

  constructor(dir?: string, now = Date.now()) {
    if (!dir) {
      this.salt = randomBytes(32)
      return
    }
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, STATE_FILE)
    if (!existsSync(this.file)) {
      this.salt = randomBytes(32)
      this.save()
      return
    }
    // a file we cannot read is an error, never a silent "no bans" (the file is only ever replaced atomically)
    let s: StateFileV1
    try {
      s = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch (e) {
      throw new Error(`relayer state ${this.file} is unreadable (${(e as Error).message}); fix or move it away`)
    }
    if (s?.v !== 1 || typeof s.salt !== 'string' || typeof s.bans !== 'object' || s.bans === null) {
      throw new Error(`relayer state ${this.file} has an unknown format; fix or move it away`)
    }
    this.salt = Buffer.from(s.salt, 'base64')
    if (this.salt.length !== 32) throw new Error(`relayer state ${this.file}: bad salt`)
    for (const [k, until] of Object.entries(s.bans)) if (typeof until === 'number' && until > now) this.bans.set(k, until)
    for (const [kind, ts] of Object.entries(s.reverts ?? {})) {
      if (Array.isArray(ts)) this.reverts.set(kind, ts.filter((t) => typeof t === 'number'))
    }
    for (const [k, ts] of Object.entries(s.strikes ?? {})) {
      if (Array.isArray(ts)) this.strikes.set(k, ts.filter((t) => typeof t === 'number'))
    }
  }

  private save() {
    if (!this.file) return
    const s: StateFileV1 = {
      v: 1,
      salt: this.salt.toString('base64'),
      bans: Object.fromEntries(this.bans),
      reverts: Object.fromEntries(this.reverts),
      strikes: Object.fromEntries(this.strikes),
    }
    const tmp = `${this.file}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 })
      renameSync(tmp, this.file)
      this.saveFailed = false
    } catch (e) {
      // the ban still holds in memory; say it once per failure streak (no request data in the message)
      if (!this.saveFailed) console.error(`ALERT relayer: cannot write ${this.file}: ${(e as Error).message}`)
      this.saveFailed = true
    }
  }

  private gc(now: number) {
    for (const [k, until] of this.bans) if (until <= now) this.bans.delete(k)
  }

  /** bans every id (e.g. `n:<nullifier hex>`) for `ttlMs` */
  ban(ids: readonly string[], ttlMs: number, now = Date.now()) {
    if (ttlMs <= 0 || ids.length === 0) return
    this.gc(now)
    for (const id of ids) {
      const k = digest(this.salt, id)
      this.bans.set(k, Math.max(this.bans.get(k) ?? 0, now + ttlMs))
    }
    this.save()
  }

  /**
   * An on-chain revert of a request spending `ids` (its nullifiers): escalating ban of all of them. The level is
   * 1 + the most reverts any of these notes had within the window (a note keeps its history in a new combination).
   * @returns the level (1 = first revert) and the unix ms until which the notes are refused
   */
  strike(ids: readonly string[], p: BanPolicy, now = Date.now()): { level: number; until: number } {
    this.gc(now)
    for (const [k, ts] of this.strikes) {
      const live = ts.filter((t) => now - t < p.windowMs)
      if (live.length) this.strikes.set(k, live)
      else this.strikes.delete(k)
    }
    const keys = ids.map((id) => digest(this.salt, id))
    const level = 1 + Math.max(0, ...keys.map((k) => this.strikes.get(k)?.length ?? 0))
    const ttl = level <= p.stepsMs.length ? p.stepsMs[level - 1] : p.finalMs
    const until = now + ttl
    for (const k of keys) {
      this.strikes.set(k, [...(this.strikes.get(k) ?? []), now])
      this.bans.set(k, Math.max(this.bans.get(k) ?? 0, until))
    }
    this.save()
    return { level, until }
  }

  banned(id: string, now = Date.now()): boolean {
    return this.bannedUntil(id, now) > 0
  }

  /** unix ms until which `id` is refused, or 0 */
  bannedUntil(id: string, now = Date.now()): number {
    const t = this.bans.get(digest(this.salt, id)) ?? 0
    return t > now ? t : 0
  }

  /** the note was spent: its ban and its revert history are moot */
  unban(id: string) {
    const k = digest(this.salt, id)
    const a = this.bans.delete(k)
    const b = this.strikes.delete(k)
    if (a || b) this.save()
  }

  /** records an on-chain revert of `kind`; @returns the reverts of that kind within the last `windowMs` */
  recordRevert(kind: string, windowMs: number, now = Date.now()): number {
    const ts = [...this.revertTimes(kind, windowMs, now), now]
    this.reverts.set(kind, ts)
    this.save()
    return ts.length
  }

  /** revert timestamps of `kind` within the last `windowMs`, oldest first */
  revertTimes(kind: string, windowMs: number, now = Date.now()): number[] {
    return (this.reverts.get(kind) ?? []).filter((t) => now - t < windowMs).sort((a, b) => a - b)
  }

  /** number of live bans (aggregate only) */
  size(now = Date.now()): number {
    let n = 0
    for (const until of this.bans.values()) if (until > now) n++
    return n
  }
}
