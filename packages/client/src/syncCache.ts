/**
 * The wallet's synced state, kept on the device so a restart only syncs what is new (cold start: the first full
 * download of every leaf and nullifier, the trial decryption of every leaf and the vault tree's hashes took tens of
 * seconds in a browser; each grows with the vault).
 *
 * Stored in the wallet's EncryptedStore (every value encrypted with a key derived from the viewing key, keys namespaced
 * per account; IndexedDB in the site wallet, chrome.storage.local in the extension), in bounded chunks so no value
 * grows with the vault and a save rewrites only what changed:
 *   sync/v1/<vault>/meta       JSON: leaves, nullifiers, tree root, this wallet's notes (amount, blinding, key index,
 *                              asset, leaf index), saved-at
 *   sync/v1/<vault>/tree/<c>   tree chunk c: 1024 leaves (the commitments) + the internal nodes of their subtree
 *                              (VaultTreeCache.chunk; ~87 KB stored per full chunk)
 *   sync/v1/<vault>/null/<c>   1024 nullifiers, 32 bytes each (~44 KB stored per full chunk)
 * 100k leaves + 100k nullifiers are ~13 MB (the extension has unlimitedStorage; IndexedDB has room).
 *
 * Nothing here is sent anywhere. It holds what the wallet already downloads (the same public leaves and nullifiers for
 * every user) plus its own decrypted notes, which only the keys' owner can read back. On load everything is checked:
 * the tree's root against the stored root, every note against its leaf; any failure discards the cache (full sync).
 * The wallet re-checks the cached history against the indexer (overlapping row) and the chain (isKnownRoot) on the
 * first sync after a restart.
 */
import type { EncryptedStore } from './scheduler'
import { Note } from './note'
import type { SottoKeys } from './keys'
import { VaultTreeCache, TREE_CHUNK } from './tree'
import { NOTE_FORMATS } from './encryption'

export const SYNC_CACHE_VERSION = 1
export const NULL_CHUNK = 1024

/** a note of this wallet as stored (hex fields) */
export interface StoredNote {
  /** leaf index */
  i: number
  /** amount, blinding, asset: hex without 0x */
  a: string
  b: string
  s: string
  /** key index */
  k: number
  /** sealed to this wallet by someone else (Note.received); absent in caches saved before 1.0.19 */
  r?: 1
}

export interface SyncMeta {
  v: number
  vault: string
  leaves: number
  nullifiers: number
  root: string
  notes: StoredNote[]
  savedAt: number
  /**
   * note kinds (encryption.ts NOTE_FORMATS) the client that scanned these leaves could decrypt. A cache from a client
   * that could not read a kind the current one reads (absent = release 1.0: x25519 only) may have skipped notes of
   * that kind (e.g. self-notes written by another device of the same seed) and is discarded: one full sync.
   */
  kinds?: string[]
}

export interface RestoredSync {
  tree: VaultTreeCache
  /** commitments in leaf order (decimal strings) */
  leaves: string[]
  /** nullifiers in stream order (lower-case 0x hex) */
  nullifiers: string[]
  notes: Note[]
  meta: SyncMeta
}

type BytesStore = Pick<EncryptedStore, 'get' | 'set' | 'delete' | 'getBytes' | 'setBytes'>

const hex32 = (b: Uint8Array) => {
  let h = '0x'
  for (const x of b) h += x.toString(16).padStart(2, '0')
  return h
}

export class SyncCache {
  private readonly base: string
  /** what the stored chunks hold (a save rewrites from the last partial chunk on) */
  private saved = { leaves: 0, nullifiers: 0 }
  private saving?: Promise<void>

  constructor(private readonly store: BytesStore, vault: string) {
    this.base = `sync/v${SYNC_CACHE_VERSION}/${vault.toLowerCase()}`
  }

  private async meta(): Promise<SyncMeta | null> {
    const v = await this.store.get(`${this.base}/meta`)
    if (!v) return null
    const m = JSON.parse(v) as SyncMeta
    return m && m.v === SYNC_CACHE_VERSION ? m : null
  }

  /** the stored state, verified; null when there is none or it does not hold together (it is then removed) */
  async load(keys: SottoKeys): Promise<RestoredSync | null> {
    let m: SyncMeta | null = null
    try {
      m = await this.meta()
      if (!m || !(m.leaves > 0) || m.nullifiers < 0) return null
      if (!NOTE_FORMATS.every((f) => m!.kinds?.includes(f.kind))) throw new Error('scanned by a client that could not read every note kind')
      const nt = Math.ceil(m.leaves / TREE_CHUNK)
      const nn = Math.ceil(m.nullifiers / NULL_CHUNK)
      const [treeChunks, nullChunks] = await Promise.all([
        Promise.all(Array.from({ length: nt }, (_, c) => this.store.getBytes(`${this.base}/tree/${c}`))),
        Promise.all(Array.from({ length: nn }, (_, c) => this.store.getBytes(`${this.base}/null/${c}`))),
      ])
      if (treeChunks.some((x) => !x) || nullChunks.some((x) => !x)) throw new Error('missing chunk')
      // a chunk saved after the meta (a save interrupted) may hold more: the tree is cut to what the meta says
      const tree = VaultTreeCache.restore(treeChunks as Uint8Array[], { leaves: m.leaves })
      if (tree.size !== m.leaves || tree.root !== m.root) throw new Error('tree does not match its root')
      const nullifiers: string[] = []
      for (const b of nullChunks as Uint8Array[]) {
        if (b.length % 32) throw new Error('bad nullifier chunk')
        for (let o = 0; o < b.length && nullifiers.length < m.nullifiers; o += 32) nullifiers.push(hex32(b.subarray(o, o + 32)))
      }
      if (nullifiers.length !== m.nullifiers) throw new Error('nullifiers missing')
      const leaves = tree.leaves()
      const notes: Note[] = []
      for (const r of m.notes) {
        const n = new Note({ amount: BigInt('0x' + r.a), blinding: BigInt('0x' + r.b), keyIndex: r.k, owner: keys, index: r.i, asset: BigInt('0x' + r.s) })
        if (r.r) n.received = true
        if (!(r.i >= 0 && r.i < leaves.length) || n.commitment.toString() !== leaves[r.i]) throw new Error('note does not match its leaf')
        notes.push(n)
      }
      this.saved = { leaves: m.leaves, nullifiers: m.nullifiers }
      return { tree, leaves, nullifiers, notes, meta: m }
    } catch {
      await this.clear().catch(() => {})
      return null
    }
  }

  /**
   * Store the state: `tree` holds exactly `leaves` leaves, every one of them scanned (`notes` are this wallet's notes
   * among them), `nullifiers` the contiguous stream. Only chunks from the last stored partial one on are written, the
   * meta last. Everything written is taken from the state at one moment (before the first write); when the tree has
   * moved on by then, nothing is written (the next save does it). Saves never overlap.
   */
  async save(s: { tree: VaultTreeCache; leaves: number; nullifiers: string[]; notes: Note[] }): Promise<void> {
    const prev = this.saving
    const run = (async () => {
      await prev?.catch(() => {})
      const leaves = s.leaves
      if (!leaves || s.tree.size !== leaves) return
      const saved = leaves < this.saved.leaves || s.nullifiers.length < this.saved.nullifiers ? { leaves: 0, nullifiers: 0 } : this.saved
      const writes: [string, Uint8Array][] = []
      for (let c = Math.floor(saved.leaves / TREE_CHUNK); c * TREE_CHUNK < leaves; c++) writes.push([`${this.base}/tree/${c}`, s.tree.chunk(c)])
      const n = s.nullifiers.length
      for (let c = Math.floor(saved.nullifiers / NULL_CHUNK); c * NULL_CHUNK < n; c++) {
        const part = s.nullifiers.slice(c * NULL_CHUNK, Math.min(n, (c + 1) * NULL_CHUNK))
        const b = new Uint8Array(part.length * 32)
        part.forEach((x, i) => b.set(bytes32(x), i * 32))
        writes.push([`${this.base}/null/${c}`, b])
      }
      const meta: SyncMeta = {
        v: SYNC_CACHE_VERSION, vault: this.base.split('/')[2], leaves, nullifiers: n, root: s.tree.root!, savedAt: Date.now(),
        kinds: NOTE_FORMATS.map((f) => f.kind),
        notes: s.notes.filter((x) => x.index !== null && x.index < leaves && x.asset !== undefined).map((x) => ({
          i: x.index!, a: x.amount.toString(16), b: x.blinding.toString(16), s: x.asset!.toString(16), k: x.keyIndex, ...(x.received ? { r: 1 as const } : {}),
        })),
      }
      for (const [k, b] of writes) await this.store.setBytes(k, b)
      await this.store.set(`${this.base}/meta`, JSON.stringify(meta))
      this.saved = { leaves, nullifiers: n }
    })()
    this.saving = run
    try {
      await run
    } finally {
      if (this.saving === run) this.saving = undefined
    }
  }

  /** remove everything stored (a re-sync from scratch follows) */
  async clear(): Promise<void> {
    const m = await this.meta().catch(() => null)
    this.saved = { leaves: 0, nullifiers: 0 }
    await this.store.delete(`${this.base}/meta`)
    if (!m) return
    for (let c = 0; c * TREE_CHUNK < m.leaves + TREE_CHUNK; c++) await this.store.delete(`${this.base}/tree/${c}`)
    for (let c = 0; c * NULL_CHUNK < m.nullifiers + NULL_CHUNK; c++) await this.store.delete(`${this.base}/null/${c}`)
  }
}

function bytes32(x: string): Uint8Array {
  const h = BigInt(x).toString(16).padStart(64, '0')
  if (h.length > 64) throw new Error('nullifier out of range')
  const b = new Uint8Array(32)
  for (let i = 0; i < 32; i++) b[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16)
  return b
}
