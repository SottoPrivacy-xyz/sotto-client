import { MerkleTree } from 'fixed-merkle-tree'
import { MERKLE_TREE_HEIGHT, VAULT_TREE_HEIGHT, ZERO_VALUE } from './constants'
import { poseidonHash2, poseidonV2Hash2 } from './utils'

/** Build the pool tree from commitments ordered by leaf index (NewCommitment events). */
export function buildTree(commitments: (bigint | string)[], levels = MERKLE_TREE_HEIGHT): MerkleTree {
  return new MerkleTree(levels, commitments.map((c) => BigInt(c).toString()), {
    hashFunction: poseidonHash2,
    zeroElement: ZERO_VALUE.toString(),
  })
}

/** Build the multi-asset vault tree (Poseidon2 nodes, see VaultMerkleTree.sol) from its leaves in index order. */
export function buildVaultTree(commitments: (bigint | string)[], levels = VAULT_TREE_HEIGHT): MerkleTree {
  return new MerkleTree(levels, commitments.map((c) => BigInt(c).toString()), {
    hashFunction: poseidonV2Hash2,
    zeroElement: ZERO_VALUE.toString(),
  })
}

/** leaves per stored tree chunk (VaultTreeCache.chunk / restore): the bottom TREE_CHUNK_LEVELS + 1 layers of 1024 leaves */
export const TREE_CHUNK = 1024
export const TREE_CHUNK_LEVELS = 10

type Layers = string[][]
const layersOf = (t: MerkleTree): Layers => (t as unknown as { _layers: Layers })._layers
const zerosOf = (t: MerkleTree): string[] => (t as unknown as { _zeros: string[] })._zeros

/**
 * The vault tree kept up to date incrementally (one Poseidon2 hash costs ~0.3 ms in JS: rebuilding from 1,600 leaves
 * took ~0.5 s for every proof, 100k leaves would take ~30 s). `treeFor(leaves)` returns a tree of exactly these leaves:
 * the kept one, extended by the new leaves (amortised ~1 hash per leaf), or a truncated copy when it is ahead; a
 * different history is rebuilt from scratch. `chunk(c)` / `restore()` persist it in fixed chunks (the leaves and the
 * internal nodes of each 1024-leaf subtree), so a restart rebuilds no hash below level 10.
 * The returned tree is shared: use it synchronously (buildVaultTransaction reads root and paths before it awaits).
 */
export class VaultTreeCache {
  private t?: MerkleTree
  constructor(readonly levels = VAULT_TREE_HEIGHT) {}

  /** leaves in the kept tree */
  get size(): number {
    return this.t ? layersOf(this.t)[0].length : 0
  }

  get root(): string | undefined {
    return this.t ? String(this.t.root) : undefined
  }

  reset() {
    this.t = undefined
  }

  /** the kept leaves (decimal strings; a copy) */
  leaves(): string[] {
    return this.t ? layersOf(this.t)[0].slice() : []
  }

  /** the tree of exactly `leaves` (leaf strings / bigints in index order) */
  treeFor(leaves: (bigint | string)[]): MerkleTree {
    const n = this.size
    const t = this.t
    const same = (i: number) => layersOf(t!)[0][i] === BigInt(leaves[i]).toString()
    if (!t || !n || !same(0) || (n <= leaves.length ? !same(n - 1) : !same(leaves.length - 1))) {
      // nothing kept, or another history (a re-sync): rebuild
      this.t = buildVaultTree(leaves, this.levels)
      return this.t
    }
    if (n > leaves.length) return this.snapshot(leaves.length)
    if (n < leaves.length) t.bulkInsert(leaves.slice(n).map((c) => BigInt(c).toString()))
    return t
  }

  /** extend the kept tree to `leaves` without blocking the thread for long (yields every `step` leaves) */
  async extend(leaves: (bigint | string)[], step = 256): Promise<void> {
    if (!this.t || this.size > leaves.length) {
      if (leaves.length <= step) return void this.treeFor(leaves)
      this.t = buildVaultTree([], this.levels)
    }
    const t = this.t
    if (this.size && layersOf(t)[0][this.size - 1] !== BigInt(leaves[this.size - 1]).toString()) {
      this.t = undefined
      return this.extend(leaves, step)
    }
    while (this.t === t && this.size < leaves.length) {
      const n = this.size
      t.bulkInsert(leaves.slice(n, Math.min(leaves.length, n + step)).map((c) => BigInt(c).toString()))
      if (this.size < leaves.length) await new Promise((r) => setTimeout(r, 0))
    }
  }

  /** a copy of the kept tree cut down to its first `m` leaves (the kept tree is not changed) */
  snapshot(m: number): MerkleTree {
    const t = this.t!
    const zeros = zerosOf(t)
    if (m <= 0) return buildVaultTree([], this.levels)
    const L = layersOf(t)
    const layers: Layers = L.map((layer, l) => layer.slice(0, Math.ceil(m / 2 ** l)))
    let i = m - 1
    for (let l = 1; l <= this.levels; l++) {
      i >>= 1
      const below = layers[l - 1]
      layers[l][i] = poseidonV2Hash2(below[2 * i], 2 * i + 1 < below.length ? below[2 * i + 1] : zeros[l - 1])
    }
    return MerkleTree.deserialize({ levels: this.levels, _zeros: zeros, _layers: layers } as never, poseidonV2Hash2)
  }

  /** number of chunks the kept tree spans */
  get chunks(): number {
    return Math.ceil(this.size / TREE_CHUNK)
  }

  /** chunk `c`: its leaf count (2 bytes) and the nodes of levels 0..TREE_CHUNK_LEVELS under it, 32 bytes each */
  chunk(c: number): Uint8Array {
    const L = layersOf(this.t!)
    const start = c * TREE_CHUNK
    const end = Math.min(this.size, start + TREE_CHUNK)
    if (end <= start) throw new Error('no such tree chunk')
    const parts: string[] = []
    for (let l = 0; l <= TREE_CHUNK_LEVELS; l++) parts.push(...L[l].slice(start >> l, Math.ceil(end / 2 ** l)))
    const out = new Uint8Array(2 + parts.length * 32)
    out[0] = (end - start) & 0xff
    out[1] = (end - start) >> 8
    parts.forEach((x, i) => out.set(toBytes32(x), 2 + i * 32))
    return out
  }

  /**
   * The tree from stored chunks (in order; all full but the last), then cut to `leaves` when given. Levels above the
   * chunks are hashed again (one hash per 1024 leaves). Throws on malformed chunks.
   */
  static restore(chunks: Uint8Array[], o: { levels?: number; leaves?: number } = {}): VaultTreeCache {
    const levels = o.levels ?? VAULT_TREE_HEIGHT
    const c = new VaultTreeCache(levels)
    const empty = buildVaultTree([], levels)
    const zeros = zerosOf(empty)
    const layers: Layers = Array.from({ length: levels + 1 }, () => [])
    chunks.forEach((b, ci) => {
      const m = b[0] | (b[1] << 8)
      if (!m || m > TREE_CHUNK || (m < TREE_CHUNK && ci !== chunks.length - 1)) throw new Error('bad tree chunk')
      let off = 2
      for (let l = 0; l <= TREE_CHUNK_LEVELS; l++) {
        const k = Math.ceil(m / 2 ** l)
        if (off + k * 32 > b.length) throw new Error('bad tree chunk')
        for (let j = 0; j < k; j++) layers[l].push(fromBytes32(b.subarray(off + j * 32, off + (j + 1) * 32)))
        off += k * 32
      }
      if (off !== b.length) throw new Error('bad tree chunk')
    })
    for (let l = TREE_CHUNK_LEVELS + 1; l <= levels; l++) {
      const below = layers[l - 1]
      for (let i = 0; 2 * i < below.length; i++) layers[l].push(poseidonV2Hash2(below[2 * i], 2 * i + 1 < below.length ? below[2 * i + 1] : zeros[l - 1]))
    }
    c.t = layers[0].length ? MerkleTree.deserialize({ levels, _zeros: zeros, _layers: layers } as never, poseidonV2Hash2) : undefined
    if (o.leaves !== undefined && o.leaves < c.size) c.t = c.snapshot(o.leaves)
    return c
  }
}

function toBytes32(x: string): Uint8Array {
  const h = BigInt(x).toString(16).padStart(64, '0')
  if (h.length > 64) throw new Error('tree node out of range')
  const b = new Uint8Array(32)
  for (let i = 0; i < 32; i++) b[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16)
  return b
}

function fromBytes32(b: Uint8Array): string {
  let h = ''
  for (const x of b) h += x.toString(16).padStart(2, '0')
  return BigInt('0x' + h).toString()
}
