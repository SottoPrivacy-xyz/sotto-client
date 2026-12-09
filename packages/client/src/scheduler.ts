/**
 * Client-side privacy queue: withdrawals / fundings / later deposit parts waiting for their random send time.
 *
 * The queue lives ONLY on the user's device (extension storage, browser storage, memory), encrypted with a key that
 * is derived from the user's Sotto keys. Nothing of it is ever sent to a Sotto server: a server-side queue would
 * have to know who asked for what and when, which is exactly what the delay is meant to hide.
 *
 *   const q = new PrivacyQueue(new EncryptedStore(chromeStorageStore(chrome.storage.local), keys))
 *   await q.add([{ kind: 'withdraw', token, amount, notBefore }])
 *   await q.list()            // show it in the UI
 *   await q.cancel(id)        // the user changes their mind
 *   await q.runDue(executors) // from a timer / chrome.alarms: sends what is due
 *
 * Works in MV3 service workers (no DOM APIs). Service workers are stopped when idle, so an extension should set a
 * chrome.alarms alarm at `await q.nextDueAt()` and call runDue() from the alarm handler.
 *
 * Several tabs may run the same queue: every change reads it again and writes it in one turn under a lock, and the tab that
 * sends an item holds a lease on it, so no other tab sends it too.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { sha256 } from '@noble/hashes/sha2'
import { randomBytes, utf8ToBytes, concatBytes, bytesToHex, hexToBytes } from '@noble/hashes/utils'
import type { SottoKeys } from './keys'
import { isRelayerCooldown } from './clients'
import { storeLockName, withLease, withStoreLock } from './storeMutex'
import { LOCAL_STORE_LABEL, LOCAL_NS_LABEL, LOCAL_KEY_PREFIX } from './branding'

// ------------------------------------------------------------------ storage

/** minimal async key-value store (chrome.storage, localStorage, IndexedDB wrappers, memory) */
export interface KVStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  /**
   * a name for the place where the values are: the same for every object that reads and writes the same values, another one for
   * every other place. A store that does not answer then holds up only its own place. Without it, all nameless stores of an
   * account count as one place
   */
  readonly id?: string
  /** resolves once everything set so far survives a crash (absent: `set` itself is durable) */
  flush?(): void | Promise<void>
}

export class MemoryStore implements KVStore {
  readonly id = `memory-${bytesToHex(randomBytes(6))}`
  private m = new Map<string, string>()
  async get(k: string) {
    return this.m.get(k) ?? null
  }
  async set(k: string, v: string) {
    this.m.set(k, v)
  }
  async delete(k: string) {
    this.m.delete(k)
  }
}

/** window.localStorage / sessionStorage (pages only; not available in service workers) */
export function webStorageStore(s: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }): KVStore {
  return {
    id: 'web',
    get: async (k) => s.getItem(k),
    set: async (k, v) => s.setItem(k, v),
    delete: async (k) => s.removeItem(k),
  }
}

/** chrome.storage.local / browser.storage.local (MV3 extensions, works in the service worker) */
export function chromeStorageStore(area: {
  get(keys: string | string[]): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
  remove(keys: string | string[]): Promise<void>
}): KVStore {
  return {
    id: 'extension',
    get: async (k) => ((await area.get(k))[k] as string | undefined) ?? null,
    set: (k, v) => area.set({ [k]: v }),
    delete: (k) => area.remove(k),
  }
}

/**
 * Encrypts every value (XChaCha20-Poly1305, key = sha256(LOCAL_STORE_LABEL ‖ viewing key)) and namespaces keys per
 * Sotto account, so a device can hold several accounts and the storage shows neither contents nor which account
 * they belong to.
 */
export class EncryptedStore implements KVStore {
  private readonly key: Uint8Array
  private readonly ns: string

  constructor(private readonly inner: KVStore, keys: Pick<SottoKeys, 'viewingKey'>) {
    this.key = sha256(concatBytes(utf8ToBytes(LOCAL_STORE_LABEL), keys.viewingKey))
    this.ns = LOCAL_KEY_PREFIX + bytesToHex(sha256(concatBytes(utf8ToBytes(LOCAL_NS_LABEL), keys.viewingKey))).slice(0, 16) + ':'
  }

  /** a name for the account that tells nothing about it */
  get scope(): string {
    return this.ns.slice(LOCAL_KEY_PREFIX.length, -1)
  }

  get id(): string | undefined {
    return this.inner.id
  }

  async flush() {
    await this.inner.flush?.()
  }

  /** throws VALUE_DAMAGED when there is a value that cannot be decrypted (the store itself is fine) */
  async get(k: string) {
    const v = await this.inner.get(this.ns + k)
    if (v === null) return null
    try {
      const b = hexToBytes(v)
      return new TextDecoder().decode(xchacha20poly1305(this.key, b.slice(0, 24)).decrypt(b.slice(24)))
    } catch (e) {
      throw Object.assign(new Error(`a stored value cannot be decrypted: ${(e as Error).message}`), { code: 'VALUE_DAMAGED', cause: e })
    }
  }

  async set(k: string, v: string) {
    const nonce = randomBytes(24)
    const ct = xchacha20poly1305(this.key, nonce).encrypt(utf8ToBytes(v))
    await this.inner.set(this.ns + k, bytesToHex(concatBytes(nonce, ct)))
  }

  async delete(k: string) {
    await this.inner.delete(this.ns + k)
  }

  /** console.log / util.inspect never show the storage key */
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return 'EncryptedStore { [key hidden] }'
  }

  toJSON() {
    return { store: 'encrypted' }
  }

  /**
   * Binary values (the wallet's sync cache): encrypted like every value, stored as `b64:` + base64 of nonce ‖ ciphertext
   * (a third of hex's overhead; these values are the large ones).
   */
  async setBytes(k: string, v: Uint8Array) {
    const nonce = randomBytes(24)
    const ct = xchacha20poly1305(this.key, nonce).encrypt(v)
    await this.inner.set(this.ns + k, 'b64:' + toBase64(concatBytes(nonce, ct)))
  }

  /** a value written by setBytes, or null (missing). Throws when it cannot be decrypted (another key, corrupted). */
  async getBytes(k: string): Promise<Uint8Array | null> {
    const v = await this.inner.get(this.ns + k)
    if (v === null) return null
    if (!v.startsWith('b64:')) throw new Error('not a binary value')
    const b = fromBase64(v.slice(4))
    return xchacha20poly1305(this.key, b.slice(0, 24)).decrypt(b.slice(24))
  }
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INV = (() => {
  const t = new Int16Array(128).fill(-1)
  for (let i = 0; i < 64; i++) t[B64.charCodeAt(i)] = i
  return t
})()

/** base64 (standard alphabet, padded), without Buffer / btoa (MV3 workers, node, browsers alike) */
export function toBase64(b: Uint8Array): string {
  const out: string[] = []
  let chunk = ''
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0)
    chunk += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < b.length ? B64[n & 63] : '=')
    if (chunk.length >= 8192) {
      out.push(chunk)
      chunk = ''
    }
  }
  out.push(chunk)
  return out.join('')
}

export function fromBase64(s: string): Uint8Array {
  if (s.length % 4) throw new Error('bad base64')
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0
  const out = new Uint8Array((s.length / 4) * 3 - pad)
  let o = 0
  for (let i = 0; i < s.length; i += 4) {
    const c = [0, 1, 2, 3].map((j) => (s[i + j] === '=' ? 0 : B64_INV[s.charCodeAt(i + j)] ?? -1))
    if (c.some((x) => x < 0)) throw new Error('bad base64')
    const n = (c[0] << 18) | (c[1] << 12) | (c[2] << 6) | c[3]
    if (o < out.length) out[o++] = (n >> 16) & 255
    if (o < out.length) out[o++] = (n >> 8) & 255
    if (o < out.length) out[o++] = n & 255
  }
  return out
}

/** JSON helpers over a KVStore (bigints as strings) */
export async function loadJson<T>(s: KVStore, k: string, fallback: T): Promise<T> {
  const v = await s.get(k)
  return v === null ? fallback : (JSON.parse(v) as T)
}
export async function saveJson(s: KVStore, k: string, v: unknown) {
  await s.set(k, JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))
}

// ------------------------------------------------------------------ queue

export type ScheduledStatus = 'scheduled' | 'running' | 'done' | 'failed' | 'cancelled'

export interface ScheduledItem {
  id: string
  /** 'withdraw' | 'deposit' | 'fund' (alias funding) | any kind an executor is registered for */
  kind: string
  token: `0x${string}`
  /** raw token units, as a decimal string */
  amount: string
  /** public recipient (withdrawals / fundings); fresh one-time addresses carry their derivation index */
  recipient?: `0x${string}`
  recipientIndex?: number
  /** the parts of one request share a group id (cancel them together) */
  group?: string
  /** unix ms: not sent before this time */
  notBefore: number
  createdAt: number
  status: ScheduledStatus
  attempts: number
  hash?: string
  error?: string
  /** what was handed to a relayer for this item and may still land (public fingerprints): the next try excludes it */
  relayed?: { nullifiers: `0x${string}`[]; commitments: `0x${string}`[] }[]
  /** free-form data for custom executors (no secrets: it is stored, encrypted, on the device) */
  meta?: Record<string, string | number | boolean>
}

/** `save` stores the item as it is now (an executor puts `relayed` on record before it hands anything over) */
export type Executor = (item: ScheduledItem, save?: () => Promise<void>) => Promise<string | void>

const KEY = 'queue/v1'
const STALE_RUNNING_MS = 15 * 60_000
const newId = () => bytesToHex(randomBytes(8))

export class PrivacyQueue {
  private readonly lock: string

  constructor(readonly store: KVStore = new MemoryStore()) {
    this.lock = storeLockName('queue', (store as { scope?: string }).scope ?? '', store)
  }

  async list(): Promise<ScheduledItem[]> {
    return loadJson<ScheduledItem[]>(this.store, KEY, [])
  }

  /** one change of the queue under its lock; `fn` cannot wait for anything */
  private change<T>(fn: (items: ScheduledItem[]) => T): Promise<T> {
    return withStoreLock(this.lock, async (late) => {
      const items = await this.list()
      const r = fn(items)
      // keep finished items for a week so the UI can show them, then forget them (less to lose if the device leaks)
      const cutoff = Date.now() - 7 * 24 * 3600_000
      if (!late()) {
        await saveJson(this.store, KEY, items.filter((i) => i.status === 'scheduled' || i.status === 'running' || i.createdAt > cutoff))
        await this.store.flush?.()
      }
      return r
    })
  }

  async add(items: Omit<ScheduledItem, 'id' | 'createdAt' | 'status' | 'attempts'>[]): Promise<ScheduledItem[]> {
    const now = Date.now()
    const added = items.map((i) => ({ ...i, id: newId(), createdAt: now, status: 'scheduled' as const, attempts: 0 }))
    await this.change((all) => void all.push(...added))
    return added
  }

  /** cancel one item (by id) or every waiting part of a request (by group). Returns how many were cancelled. */
  cancel(idOrGroup: string): Promise<number> {
    return this.change((items) => {
      const waiting = items.filter((i) => (i.id === idOrGroup || i.group === idOrGroup) && i.status === 'scheduled')
      for (const i of waiting) i.status = 'cancelled'
      return waiting.length
    })
  }

  /** time (unix ms) of the next waiting item, or null */
  async nextDueAt(): Promise<number | null> {
    const t = (await this.list()).filter((i) => i.status === 'scheduled').map((i) => i.notBefore)
    return t.length ? Math.min(...t) : null
  }

  /**
   * Send everything that is due, one by one. A failed item is retried later (random 5-30 min, at most 3 attempts);
   * when the relayer refused its notes for a while (NOTES_COOLDOWN), not before the time it named.
   * Items whose kind has no executor stay scheduled.
   */
  async runDue(executors: Record<string, Executor>, now = Date.now()): Promise<ScheduledItem[]> {
    // 'running' for long, while nobody holds it: the tab that sent it crashed
    const due = (i: ScheduledItem) => !!executors[i.kind] && i.notBefore <= now && (i.status === 'scheduled' || (i.status === 'running' && now - i.notBefore > STALE_RUNNING_MS))
    const done: ScheduledItem[] = []
    for (const { id, kind } of (await this.list()).filter(due).sort((a, b) => a.notBefore - b.notBefore)) {
      const r = await withLease(`${this.lock}-${id}`, () => this.runOne(id, due, executors[kind]), () => undefined)
      if (r) done.push(r)
    }
    return done
  }

  private async runOne(id: string, due: (i: ScheduledItem) => boolean, run: Executor): Promise<ScheduledItem | undefined> {
    const i = await this.change((items) => {
      const x = items.find((y) => y.id === id)
      if (!x || !due(x)) return undefined // sent or cancelled in another tab
      x.status = 'running'
      x.attempts++
      return structuredClone(x)
    })
    if (!i) return undefined
    const save = () =>
      this.change((items) => {
        const n = items.findIndex((y) => y.id === id)
        items.splice(n < 0 ? items.length : n, 1, structuredClone(i))
      })
    try {
      const h = await run(i, save)
      i.status = 'done'
      if (h) i.hash = h
      delete i.error
    } catch (e) {
      i.error = String((e as Error)?.message ?? e).slice(0, 300)
      if (i.attempts >= 3) i.status = 'failed'
      else {
        i.status = 'scheduled'
        const r = new Uint32Array(1)
        globalThis.crypto.getRandomValues(r)
        i.notBefore = Date.now() + 5 * 60_000 + (r[0] % (25 * 60_000))
        const rest = isRelayerCooldown(e) ? e : (e as Error)?.cause
        if (isRelayerCooldown(rest)) i.notBefore = Math.max(i.notBefore, rest.retryAfter * 1000 + 60_000 + (r[0] % (5 * 60_000)))
      }
    }
    await save()
    return i
  }
}
