import { concatBytes } from '@noble/hashes/utils'
import { SottoKeys, ShieldedAddress, pqPubkeyOf, noteKeysOf } from './keys'
import { encryptNote, encryptSelfNote, encryptSelfNoteLong, encryptNoteHybrid, openNote, hybridNoteNoise, selfNoteWritesEnabled, NOISE_X25519_KEY, UNIFORM_NOTES } from './encryption'
import { poseidon, poseidonV2, randomField, bigIntToBytes, bytesToBigInt } from './utils'
import { MAIN_KEY_INDEX } from './constants'

/** vault note commitment, as in the circuit and SottoVault._commitment */
export const vaultCommitment = (amount: bigint, pubkey: bigint, blinding: bigint, asset: bigint): bigint =>
  poseidonV2([amount, pubkey, poseidonV2([blinding, asset])])

/** Note -> remembered commitment / nullifier (see Note.commitment); kept off the object (no extra enumerable field) */
const memos = new WeakMap<object, { c?: { k: string; v: bigint }; n?: { k: string; v: bigint } }>()

const VERSION = 1
/** vault notes (multi-asset): plaintext carries the asset */
const VERSION_VAULT = 2
const PLAIN_V1 = 67
const PLAIN_V2 = 87

/**
 * A UTXO note (Tornado Nova model).
 *  - v1 per-token pools: commitment = Poseidon(amount, pubkey, blinding), nullifier = Poseidon(c, i, Poseidon(k, c, i))
 *  - multi-asset vault (`asset` = token address as a number), hashed with Poseidon2 (P2) like the UltraHonk circuit:
 *    commitment = P2(amount, pubkey, P2(blinding, asset)), nullifier = P2(c, i, P2(k, c, i))
 * pubkey = Poseidon(privkey) in both, so shielded addresses are the same for v1 and the vault.
 * Owned notes carry the keys so nullifiers can be computed; notes for others carry only the address.
 */
export class Note {
  amount: bigint
  blinding: bigint
  pubkey: bigint
  keyIndex: number
  index: number | null
  /** vault notes only: the token address as a field element; undefined for v1 pool notes */
  asset?: bigint
  owner?: SottoKeys
  recipient?: ShieldedAddress
  /** found by the scan as a note someone else sealed to this wallet (hybrid / x25519), not one of its own self-notes */
  received?: boolean

  constructor(opts: {
    amount?: bigint
    blinding?: bigint
    owner?: SottoKeys
    recipient?: ShieldedAddress
    keyIndex?: number
    index?: number | null
    asset?: bigint | string
  } = {}) {
    this.asset = opts.asset === undefined ? undefined : BigInt(opts.asset)
    this.amount = opts.amount ?? 0n
    this.blinding = opts.blinding ?? randomField()
    this.keyIndex = opts.keyIndex ?? MAIN_KEY_INDEX
    this.index = opts.index ?? null
    this.owner = opts.owner
    this.recipient = opts.recipient
    if (opts.owner) this.pubkey = opts.owner.pubkeyFor(this.keyIndex)
    else if (opts.recipient) this.pubkey = opts.recipient.notePubkey
    else {
      // dummy zero note with a throwaway key
      const throwaway = randomField()
      this.pubkey = poseidon([throwaway])
      this._dummyPriv = throwaway
    }
  }

  private _dummyPriv?: bigint

  get privkey(): bigint {
    if (this.owner) return this.owner.privkeyFor(this.keyIndex)
    if (this._dummyPriv !== undefined) return this._dummyPriv
    throw new Error('no private key for this note')
  }

  /**
   * commitment / nullifier are remembered for the fields they were computed from (a wallet asks for them of every note
   * on every sync; each is 2-3 Poseidon hashes of ~0.3 ms in JS). Any field change computes them again.
   */
  private memoKey(): string {
    return `${this.amount}:${this.pubkey}:${this.blinding}:${this.asset ?? '-'}`
  }

  get commitment(): bigint {
    const k = this.memoKey()
    let m = memos.get(this)
    if (!m) memos.set(this, (m = {}))
    if (m.c?.k === k) return m.c.v
    const v = this.asset !== undefined ? vaultCommitment(this.amount, this.pubkey, this.blinding, this.asset) : poseidon([this.amount, this.pubkey, this.blinding])
    m.c = { k, v }
    return v
  }

  get nullifier(): bigint {
    if (this.amount > 0n && this.index === null) throw new Error('note index unknown')
    const idx = BigInt(this.index ?? 0)
    const k = `${this.memoKey()}:${idx}:${this.keyIndex}:${this.owner ? 'o' : this._dummyPriv ?? '-'}`
    let m = memos.get(this)
    if (!m) memos.set(this, (m = {}))
    if (m.n?.k === k) return m.n.v
    const h = this.asset !== undefined ? poseidonV2 : poseidon
    const c = this.commitment
    const signature = h([this.privkey, c, idx])
    const v = h([c, idx, signature])
    m.n = { k, v }
    return v
  }

  /** true for a note to someone else: it is always hybrid (x25519 + ML-KEM-768), never x25519 alone */
  get needsHybrid(): boolean {
    return !this.owner && !!this.recipient
  }

  /**
   * plaintext: version(1) | amount(31) | blinding(31) | keyIndex(4) [| asset(20) for vault notes]
   * Kind and length (encryption.ts), the same for every output of a transaction:
   *  - `long` (default: UNIFORM_NOTES, or a note to someone else; vaultTx / transaction decide it per transaction):
   *    1224 bytes for a vault note. A note to someone else is hybrid; an own note is a long self-note (symmetric) when
   *    self-note writes are on, else hybrid to the owner's own keys; a dummy is hybrid noise.
   *  - `long: false` (only with UNIFORM_NOTES off, in a transaction that pays nobody): 159 bytes, own notes as
   *    self-notes (or x25519 to the owner), dummies as x25519 noise.
   */
  encrypt(o: { long?: boolean } = {}): `0x${string}` {
    const vault = this.asset !== undefined
    const long = o.long ?? (UNIFORM_NOTES || this.needsHybrid)
    if (!long && this.needsHybrid) throw new Error('a note to someone else is always hybrid (long)')
    const encKey = this.owner?.encryptionPubkey ?? this.recipient?.encryptionPubkey
    // dummy: undecryptable noise of the same length as a real note
    if (!encKey) return long ? hybridNoteNoise(vault ? PLAIN_V2 : PLAIN_V1) : encryptNote(NOISE_X25519_KEY, new Uint8Array(vault ? PLAIN_V2 : PLAIN_V1))
    const parts = [
      Uint8Array.of(vault ? VERSION_VAULT : VERSION),
      bigIntToBytes(this.amount, 31),
      bigIntToBytes(this.blinding, 31),
      bigIntToBytes(BigInt(this.keyIndex), 4),
    ]
    if (vault) parts.push(bigIntToBytes(this.asset!, 20))
    const plain = concatBytes(...parts)
    if (this.owner) {
      const self = selfNoteWritesEnabled() && this.owner.selfNoteKey
      if (long) return self ? encryptSelfNoteLong(this.owner.selfNoteKey, plain) : encryptNoteHybrid({ encryptionPubkey: encKey, pqPubkey: this.owner.pq.publicKey }, plain)
      return self ? encryptSelfNote(this.owner.selfNoteKey, plain) : encryptNote(encKey, plain)
    }
    return encryptNoteHybrid({ encryptionPubkey: encKey, pqPubkey: pqPubkeyOf(this.recipient!) }, plain)
  }

  /** token address of a vault note */
  get token(): `0x${string}` | undefined {
    return this.asset === undefined ? undefined : (('0x' + this.asset.toString(16).padStart(40, '0')) as `0x${string}`)
  }

  /**
   * Try to decrypt an on-chain encrypted output with our keys (any kind, see encryption.ts
   * NOTE_FORMATS). Verifies it matches the commitment.
   * `shieldAmount`: for proofless shields (swap outputs) the encrypted amount is a placeholder because the amount is
   * only known on execution; the real amount is public in the pool's Shielded event and served by the indexer.
   */
  static tryDecrypt(keys: SottoKeys, data: string, commitment: bigint, index: number, shieldAmount?: bigint): Note | null {
    const opened = openNote(noteKeysOf(keys), data)
    if (!opened) return null
    const p = opened.plaintext
    const v1 = p.length === PLAIN_V1 && p[0] === VERSION
    const v2 = p.length === PLAIN_V2 && p[0] === VERSION_VAULT
    if (!v1 && !v2) return null
    const note = new Note({
      amount: bytesToBigInt(p.slice(1, 32)),
      blinding: bytesToBigInt(p.slice(32, 63)),
      keyIndex: Number(bytesToBigInt(p.slice(63, 67))),
      owner: keys,
      index,
      asset: v2 ? bytesToBigInt(p.slice(67, 87)) : undefined,
    })
    // sealed to this wallet's public keys by someone else (not with its own self-note key): a private payment, whose
    // amount was never public (privacy hints must not treat it as one)
    if (opened.kind === 'hybrid' || opened.kind === 'x25519') note.received = true
    if (note.commitment === commitment) return note
    if (shieldAmount !== undefined && shieldAmount > 0n) {
      note.amount = shieldAmount
      if (note.commitment === commitment) return note
    }
    return null
  }
}
