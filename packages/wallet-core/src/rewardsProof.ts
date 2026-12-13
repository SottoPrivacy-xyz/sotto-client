/**
 * REWARDS PROOF — what a wallet shows the site when it claims a rewards station, and the format both sides share
 * (owner decision 2026-12-10, after farmers cycled one deposit through many addresses and claimed with points that only
 * existed in their browser).
 *
 * A station now needs two things the site checks itself (apps/web/src/lib/server/rewards-proof.ts):
 *  1. HELD: the claimant holds at least the station's USD threshold in its private balance AT CLAIM TIME;
 *  2. TASKS: the station's points, recomputed by the site from private actions it can verify on chain.
 *
 * Privacy, accepted by the owner for claims only: claiming shows Sotto which private funds and actions are the
 * wallet's, and links them to the address claimed to. Nothing is sent before the user claims, and only to the site.
 * The PRIVATE KEY never leaves the wallet: what is sent cannot spend anything.
 *
 * WHAT IS DISCLOSED (`RewardDisclosure`):
 *  - `held`: up to MAX_HELD_PROOFS vault proofs that are NEVER sent to the chain. Each one is a JoinSplit moving 1-2
 *    unspent notes of one token into one new note of this wallet (no amount out, no fee), bound to the claimant
 *    (extData.recipient), plus the openings of those notes: amount, note key (pubkey), blinding, token, leaf index and
 *    the nullifier's secret term `P2(privkey, commitment, index)` (SDK Note.nullifier). The site checks the proof with
 *    the vault's own `verifyProof` (eth_call): only the key's owner can make it, and its public nullifiers are the
 *    notes' true nullifiers, so "not spent on chain" really means held. (An opening alone could not show that: the
 *    nullifier of an UNSPENT note is not public, and a made-up secret term would make a spent note look unspent.)
 *  - `actions`: for the private transactions of the wallet the tasks may count (at most MAX_DISCLOSED_ACTIONS, chosen
 *    by what the tasks need: `pickActions`), its hash and ONE note: a note the wallet spent in it, with its nullifier opening (the
 *    published nullifier then shows the wallet made the transaction), or, for a transaction that spent nothing of the
 *    wallet's (a deposit, a perps return), a note it created there (its opening matches a leaf of that transaction).
 *    What the transaction WAS (swap, withdrawal, …) the site reads from the chain, never from the wallet.
 *
 * Every note and transaction disclosed can back the claims of ONE address only (the site remembers them).
 *
 * This module is pure (hashes, format, checks) apart from `buildRewardDisclosure`, which drives the wallet's own
 * `noteHistory` / `proveHolding` (SDK SottoVaultWallet). The site imports only the pure part.
 */
import { encodeAbiParameters, getAddress, isAddress, keccak256, type Address, type Hex } from 'viem'
import { poseidonV2 } from '@sotto/client/src/utils'
import { FIELD_SIZE } from '@sotto/client/src/constants'
import type { VaultExtData, VaultProofArgs } from '@sotto/client/src/vaultTx'
import { DISCLOSURE_WARNING, REWARDS_DISCLOSE_METHOD, REWARD_TASKS, RewardClaimError, heldMessage } from './rewards'
import { swapKind } from './actions'

export const DISCLOSURE_VERSION = 1
/** held proofs per claim (each covers 1-2 notes of one token); a wallet with more, smaller notes shows its largest */
export const MAX_HELD_PROOFS = 6
/** private transactions shown per claim */
export const MAX_DISCLOSED_ACTIONS = 64
/** of those, at most this many transactions that only created notes for the wallet (deposits, perps returns) */
export const MAX_DEPOSIT_ACTIONS = 8
/** the held proofs aim this much above the threshold (the site prices at its own mids, a moment later) */
const HELD_MARGIN = 1.05

// the claim UIs' constants and the refusal live in rewards.ts (no hashing there: the UIs bundle only that module)
export { DISCLOSURE_WARNING, REWARDS_DISCLOSE_METHOD, RewardClaimError, heldMessage }

// ------------------------------------------------------------------ the wire format

/** a note's opening; `nullifierOpening` = P2(privkey, commitment, index), never the key itself */
export interface WireNote {
  index: number
  /** decimal */
  amount: string
  pubkey: Hex
  blinding: Hex
  token: Address
  nullifierOpening?: Hex
}

export interface WireExtData {
  recipient: Address
  extAmount: string
  token: Address
  relayer: Address
  fee: string
  gasToken: Address
  gasFee: string
  encryptedOutput1: Hex
  encryptedOutput2: Hex
  encryptedGasOutput: Hex
  adapterData: Hex
}

export interface WireProofArgs {
  proof: Hex
  root: Hex
  inputNullifiers: [Hex, Hex, Hex]
  outputCommitments: [Hex, Hex, Hex]
  /** decimal */
  publicAmount: string
  extDataHash: Hex
}

/** an unsent vault proof over the held notes `notes` (each with its nullifier opening) */
export interface HeldProof {
  args: WireProofArgs
  extData: WireExtData
  notes: WireNote[]
}

/** one private transaction of the wallet: a note it spent there (with the opening) or, if none, a note it created there */
export interface DisclosedAction {
  tx: Hex
  spent: WireNote[]
  created: WireNote[]
}

export interface RewardDisclosure {
  v: 1
  chainId: number
  vault: Address
  claimant: Address
  held: HeldProof[]
  actions: DisclosedAction[]
}

// ------------------------------------------------------------------ hashes (same as the circuit and SottoVault)

const big = (h: string) => BigInt(h)
export const hex32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, '0')}` as Hex
export const assetOfToken = (token: Address) => BigInt(getAddress(token))
export const tokenOfAsset = (asset: bigint): Address => getAddress(`0x${asset.toString(16).padStart(40, '0')}`)

/** P2(amount, pubkey, P2(blinding, asset)): SDK vaultCommitment, SottoVault._commitment */
export const noteCommitment = (n: Pick<WireNote, 'amount' | 'pubkey' | 'blinding' | 'token'>): bigint =>
  poseidonV2([BigInt(n.amount), big(n.pubkey), poseidonV2([big(n.blinding), assetOfToken(n.token)])])

/** P2(commitment, index, opening): the nullifier the circuit computes (null without an opening) */
export const noteNullifier = (n: WireNote): bigint | null =>
  n.nullifierOpening === undefined ? null : poseidonV2([noteCommitment(n), BigInt(n.index), big(n.nullifierOpening)])

export const VAULT_EXT_DATA_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'recipient', type: 'address' },
      { name: 'extAmount', type: 'int256' },
      { name: 'token', type: 'address' },
      { name: 'relayer', type: 'address' },
      { name: 'fee', type: 'uint256' },
      { name: 'gasToken', type: 'address' },
      { name: 'gasFee', type: 'uint256' },
      { name: 'encryptedOutput1', type: 'bytes' },
      { name: 'encryptedOutput2', type: 'bytes' },
      { name: 'encryptedGasOutput', type: 'bytes' },
      { name: 'adapterData', type: 'bytes' },
    ],
  },
] as const

export const extDataFromWire = (e: WireExtData): VaultExtData => ({
  recipient: e.recipient, extAmount: BigInt(e.extAmount), token: e.token, relayer: e.relayer, fee: BigInt(e.fee),
  gasToken: e.gasToken, gasFee: BigInt(e.gasFee), encryptedOutput1: e.encryptedOutput1, encryptedOutput2: e.encryptedOutput2,
  encryptedGasOutput: e.encryptedGasOutput, adapterData: e.adapterData,
})
export const argsFromWire = (a: WireProofArgs): VaultProofArgs => ({ ...a, publicAmount: BigInt(a.publicAmount) })

/** SottoVault.hashExtData: keccak256(abi.encode(extData)) % FIELD_SIZE */
export const hashExtData = (e: WireExtData): bigint => BigInt(keccak256(encodeAbiParameters(VAULT_EXT_DATA_ABI, [extDataFromWire(e)]))) % FIELD_SIZE

// ------------------------------------------------------------------ the checks of the format (the site runs them first)

export class DisclosureError extends Error {}

const HEX32 = /^0x[0-9a-fA-F]{64}$/
const MAX_PROOF_BYTES = 16_384
const MAX_NOTE_CIPHERTEXT_BYTES = 4_096
const MAX_AMOUNT = 2n ** 248n

const fail = (m: string): never => {
  throw new DisclosureError(m)
}
const obj = (x: unknown, what: string): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : fail(`${what} is not an object`))
const arr = (x: unknown, what: string, max: number): unknown[] => {
  if (!Array.isArray(x)) fail(`${what} is not a list`)
  if ((x as unknown[]).length > max) fail(`${what} has more than ${max} entries`)
  return x as unknown[]
}
const field = (x: unknown, what: string): Hex => {
  if (typeof x !== 'string' || !HEX32.test(x) || BigInt(x) >= FIELD_SIZE) fail(`${what} is not a field element`)
  return (x as string).toLowerCase() as Hex
}
const word = (x: unknown, what: string): Hex => {
  if (typeof x !== 'string' || !HEX32.test(x)) fail(`${what} is not 32 bytes`)
  return (x as string).toLowerCase() as Hex
}
const decimal = (x: unknown, what: string, o: { signed?: boolean; max?: bigint } = {}): string => {
  if (typeof x !== 'string' || !(o.signed ? /^-?\d{1,80}$/ : /^\d{1,80}$/).test(x)) fail(`${what} is not a decimal amount`)
  const v = BigInt(x as string)
  if ((v < 0n ? -v : v) >= (o.max ?? MAX_AMOUNT)) fail(`${what} is too large`)
  return v.toString()
}
const address = (x: unknown, what: string): Address => (typeof x === 'string' && isAddress(x, { strict: false }) ? getAddress(x) : fail(`${what} is not an address`))
const bytes = (x: unknown, what: string, max: number): Hex => {
  if (typeof x !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(x)) fail(`${what} is not hex bytes`)
  if (((x as string).length - 2) / 2 > max) fail(`${what} is too long`)
  return (x as string).toLowerCase() as Hex
}

function parseNote(x: unknown, what: string, opening: 'required' | 'none'): WireNote {
  const o = obj(x, what)
  const index = o.index
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 2 ** 32) fail(`${what}: bad leaf index`)
  const n: WireNote = {
    index: index as number,
    amount: decimal(o.amount, `${what}: amount`),
    pubkey: field(o.pubkey, `${what}: note key`),
    blinding: field(o.blinding, `${what}: blinding`),
    token: address(o.token, `${what}: token`),
  }
  if (BigInt(n.amount) <= 0n) fail(`${what}: an empty note`)
  if (opening === 'required') n.nullifierOpening = field(o.nullifierOpening, `${what}: nullifier opening`)
  else if (o.nullifierOpening !== undefined) fail(`${what}: a created note carries no nullifier opening`)
  return n
}

function parseHeld(x: unknown, i: number): HeldProof {
  const what = `held proof ${i + 1}`
  const o = obj(x, what)
  const a = obj(o.args, `${what}: proof`)
  const e = obj(o.extData, `${what}: data`)
  const trio = (v: unknown, w: string) => {
    const l = arr(v, w, 3)
    if (l.length !== 3) fail(`${w} must have 3 entries`)
    return l.map((y, k) => field(y, `${w} ${k + 1}`)) as [Hex, Hex, Hex]
  }
  const args: WireProofArgs = {
    proof: bytes(a.proof, `${what}: proof bytes`, MAX_PROOF_BYTES),
    root: field(a.root, `${what}: root`),
    inputNullifiers: trio(a.inputNullifiers, `${what}: nullifiers`),
    outputCommitments: trio(a.outputCommitments, `${what}: commitments`),
    publicAmount: decimal(a.publicAmount, `${what}: public amount`, { max: FIELD_SIZE }),
    extDataHash: field(a.extDataHash, `${what}: data hash`),
  }
  const extData: WireExtData = {
    recipient: address(e.recipient, `${what}: recipient`),
    extAmount: decimal(e.extAmount, `${what}: amount out`, { signed: true }),
    token: address(e.token, `${what}: token`),
    relayer: address(e.relayer, `${what}: relayer`),
    fee: decimal(e.fee, `${what}: fee`),
    gasToken: address(e.gasToken, `${what}: gas token`),
    gasFee: decimal(e.gasFee, `${what}: gas fee`),
    encryptedOutput1: bytes(e.encryptedOutput1, `${what}: note 1`, MAX_NOTE_CIPHERTEXT_BYTES),
    encryptedOutput2: bytes(e.encryptedOutput2, `${what}: note 2`, MAX_NOTE_CIPHERTEXT_BYTES),
    encryptedGasOutput: bytes(e.encryptedGasOutput, `${what}: gas note`, MAX_NOTE_CIPHERTEXT_BYTES),
    adapterData: bytes(e.adapterData, `${what}: adapter data`, 0),
  }
  const notes = arr(o.notes, `${what}: notes`, 3).map((n, k) => parseNote(n, `${what}, note ${k + 1}`, 'required'))
  if (!notes.length) fail(`${what} shows no note`)
  return { args, extData, notes }
}

function parseAction(x: unknown, i: number): DisclosedAction {
  const what = `action ${i + 1}`
  const o = obj(x, what)
  const tx = word(o.tx, `${what}: transaction`)
  const spent = arr(o.spent ?? [], `${what}: spent notes`, 3).map((n, k) => parseNote(n, `${what}, spent note ${k + 1}`, 'required'))
  const created = arr(o.created ?? [], `${what}: created notes`, 4).map((n, k) => parseNote(n, `${what}, created note ${k + 1}`, 'none'))
  if (!spent.length && !created.length) fail(`${what} shows no note`)
  return { tx, spent, created }
}

/** a disclosure from the wire, checked field by field; throws DisclosureError with a plain reason */
export function parseDisclosure(x: unknown): RewardDisclosure {
  const o = obj(x, 'the disclosure')
  if (o.v !== DISCLOSURE_VERSION) fail('the disclosure has an unknown version (update the wallet)')
  const chainId = o.chainId
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) fail('the disclosure names no chain')
  const held = arr(o.held ?? [], 'held proofs', MAX_HELD_PROOFS).map(parseHeld)
  const actions = arr(o.actions ?? [], 'actions', MAX_DISCLOSED_ACTIONS).map(parseAction)
  const txs = new Set<string>()
  for (const a of actions) {
    if (txs.has(a.tx)) fail('a transaction is shown twice')
    txs.add(a.tx)
  }
  return { v: 1, chainId: chainId as number, vault: address(o.vault, 'vault'), claimant: address(o.claimant, 'claimant'), held, actions }
}

// ------------------------------------------------------------------ USD values (the tokens with a robust price only)

/** how a counted token is priced: a fixed USD price, or a Hyperliquid mid */
export type Pricing = { usd: number } | { mid: 'HYPE' | 'BTC' | 'ETH' }

export interface PricedToken {
  symbol: string
  decimals: number
  price: Pricing
}

/**
 * The tokens whose value counts for rewards (lower-case address -> pricing); everything else is worth $0: memes,
 * Elysium tokens and stocks have on-chain prices that can be pushed for one claim.
 */
export function pricedTokens(d: { usdc: Address; whype: Address }): Map<string, PricedToken> {
  return new Map<string, PricedToken>([
    [d.usdc.toLowerCase(), { symbol: 'USDC', decimals: 6, price: { usd: 1 } }],
    ['0x3bde42a1da8f1d95564f2c4a51a0cf73a725674c', { symbol: 'USDT0', decimals: 6, price: { usd: 1 } }],
    [d.whype.toLowerCase(), { symbol: 'WHYPE', decimals: 18, price: { mid: 'HYPE' } }],
    ['0x248888d396a546a69a188f3deb476964e581e9d0', { symbol: 'kHYPE', decimals: 18, price: { mid: 'HYPE' } }],
    ['0xe9c29585eae4b9a55b02a9605aea892b40d972e8', { symbol: 'UBTC', decimals: 8, price: { mid: 'BTC' } }],
    ['0x7a66a75fe41bc26867c17fe1bc7d1c076ebd4ecd', { symbol: 'UETH', decimals: 18, price: { mid: 'ETH' } }],
  ])
}

/**
 * USD cents (not rounded) of `amount` of `token`: 0 for a token without a robust price, null when its mid is needed
 * and missing
 */
export function centsOf(token: Address, amount: bigint, tokens: Map<string, PricedToken>, mids: Record<string, number> | null): number | null {
  const t = tokens.get(token.toLowerCase())
  if (!t || amount <= 0n) return 0
  let usd: number
  if ('usd' in t.price) usd = t.price.usd
  else {
    const m = mids?.[t.price.mid]
    if (!(typeof m === 'number' && m > 0 && Number.isFinite(m))) return null
    usd = m
  }
  return (Number(amount) / 10 ** t.decimals) * usd * 100
}

// ------------------------------------------------------------------ building it (the wallet)

/** the parts of an SDK Note the disclosure reads (the private key stays inside: only P2(privkey, c, i) is computed) */
export interface DisclosureNote {
  amount: bigint
  pubkey: bigint
  blinding: bigint
  asset?: bigint
  index: number | null
  readonly privkey: bigint
  readonly commitment: bigint
}

/** SDK OwnedNoteRecord */
export interface DisclosureRecord {
  note: DisclosureNote
  createdTx: Hex | null
  createdBlock: number | null
  spent: boolean
  spentTx: Hex | null
  spentBlock: number | null
}

/** what the wallet gives the builder: its own note history and holding proofs (SDK SottoVaultWallet) */
export interface DisclosureSource {
  chainId: number
  vault: Address
  usdc: Address
  whype: Address
  noteHistory(): Promise<DisclosureRecord[]>
  proveHolding(notes: DisclosureNote[], bind: Address): Promise<{ args: VaultProofArgs; extData: VaultExtData }>
  /** USD at the wallet's own prices (undefined: unknown); only to pick the largest notes first and the volume shown */
  usd?(token: Address, amount: bigint): Promise<number | undefined>
  /** the wallet's device-local history (SDK localHistory): which transaction was which, to show what the tasks need */
  localHistory?(): Promise<ActionHistoryEntry[]>
  /** the perps bridge (deployment `perpsBridge`): a spend to it is a perps funding or a HyperEVM send */
  perpsBridge?: Address
}


/** the opening of a note (`withNullifier`: also P2(privkey, commitment, index), the nullifier's secret term) */
export function wireNote(n: DisclosureNote, withNullifier: boolean): WireNote {
  if (n.index === null || n.asset === undefined) throw new Error('a vault note with a known leaf index is needed')
  const w: WireNote = { index: n.index, amount: n.amount.toString(), pubkey: hex32(n.pubkey), blinding: hex32(n.blinding), token: tokenOfAsset(n.asset) }
  if (withNullifier) w.nullifierOpening = hex32(poseidonV2([n.privkey, n.commitment, BigInt(n.index)]))
  return w
}

const wireArgs = (a: VaultProofArgs): WireProofArgs => ({ ...a, publicAmount: a.publicAmount.toString() })
const wireExtData = (e: VaultExtData): WireExtData => ({ ...e, extAmount: e.extAmount.toString(), fee: e.fee.toString(), gasFee: e.gasFee.toString() })

export type DisclosureStage = { stage: 'reading' } | { stage: 'proving'; proof: number; of: number }

/**
 * The held notes to prove: unspent notes of the priced tokens, two of one token per proof, the most valuable proofs
 * first, until they are worth the threshold (with a margin) or MAX_HELD_PROOFS. Refuses at once when everything the
 * wallet holds is worth less than the threshold at its own prices, unless `o.check` (a check before claiming: then it
 * proves what there is, so the site can say how much is held and how much is missing).
 */
export async function pickHeld(
  src: Pick<DisclosureSource, 'usdc' | 'whype' | 'usd'>,
  records: DisclosureRecord[],
  requiredCents: number,
  o: { check?: boolean } = {},
): Promise<DisclosureNote[][]> {
  if (requiredCents <= 0) return []
  const tokens = pricedTokens(src)
  const notes = records
    .filter((r) => !r.spent && r.note.index !== null && r.note.asset !== undefined && r.note.amount > 0n && tokens.has(tokenOfAsset(r.note.asset).toLowerCase()))
    .map((r) => r.note)
  let allKnown = true
  const valued: { n: DisclosureNote; token: Address; cents: number }[] = []
  for (const n of notes) {
    const token = tokenOfAsset(n.asset!)
    let cents = centsOf(token, n.amount, tokens, null)
    if (cents === null) {
      const usd = await src.usd?.(token, n.amount).catch(() => undefined)
      cents = usd !== undefined && Number.isFinite(usd) ? usd * 100 : null
    }
    if (cents === null) allKnown = false
    valued.push({ n, token, cents: cents ?? 0 })
  }
  const total = valued.reduce((s, v) => s + v.cents, 0)
  if (allKnown && total < requiredCents && !o.check) throw new RewardClaimError(heldMessage(requiredCents, total))
  const byToken = new Map<string, typeof valued>()
  for (const v of valued) byToken.set(v.token.toLowerCase(), [...(byToken.get(v.token.toLowerCase()) ?? []), v])
  const pairs: { notes: DisclosureNote[]; cents: number }[] = []
  for (const list of byToken.values()) {
    list.sort((a, b) => (b.n.amount > a.n.amount ? 1 : b.n.amount < a.n.amount ? -1 : 0))
    for (let i = 0; i < list.length; i += 2) {
      const two = list.slice(i, i + 2)
      pairs.push({ notes: two.map((v) => v.n), cents: two.reduce((s, v) => s + v.cents, 0) })
    }
  }
  pairs.sort((a, b) => b.cents - a.cents)
  const out: DisclosureNote[][] = []
  let sum = 0
  for (const p of pairs) {
    if (out.length >= MAX_HELD_PROOFS || (allKnown && sum >= requiredCents * HELD_MARGIN)) break
    out.push(p.notes)
    sum += p.cents
  }
  return out
}

/** one entry of the wallet's own device-local history (SDK LocalHistoryEntry): what each transaction was */
export interface ActionHistoryEntry {
  type: string
  hash: string
  token?: string
  tokenOut?: string
  /** decimal, of `token` */
  amount?: string
  /** a withdrawal's recipient (an adapter for a perps funding or a HyperEVM send) */
  counterparty?: string
}

/** what the wallet takes a transaction to be (the site reads what it WAS from the chain; this only picks what to show) */
export type ActionGuess =
  | 'deposit' // made private (local history)
  | 'in' // only created notes, not a known deposit: a perps return, a send from someone else, a deposit made elsewhere
  | 'send'
  | 'swap'
  | 'memeBuy'
  | 'memeSell'
  | 'withdraw' // to an address other than the claimant (fresh or not: the site tells)
  | 'withdrawSelf' // to the claimant: counts for nothing
  | 'bridge' // to the perps bridge: a perps funding or a HyperEVM send
  | 'unknown' // a spend with no local record and no tell-tale notes

/** how the wallet picks what to show (`buildRewardDisclosure` fills it from the source and the claimant) */
export interface PickOptions {
  chainId?: number
  usdc?: Address
  whype?: Address
  perpsBridge?: Address
  claimant?: Address
  /** the wallet's local history (newest last or first: only the hashes matter) */
  history?: ActionHistoryEntry[]
  usd?: DisclosureSource['usd']
}

/** one transaction the chooser may show */
export interface ActionCandidate {
  tx: Hex
  block: number
  spent: DisclosureNote | null
  created: DisclosureNote | null
  guess: ActionGuess
  /** estimated USD cents moved (0: unknown or unpriced) */
  cents: number
}

/** the volume tasks aim this much above their target (the site prices a moment later, at its own mids) */
const VOLUME_MARGIN = 1.25
/** at most this many transactions per volume task before the rest is filled newest-first */
const VOLUME_TXS = 16
/** perps fundings / HyperEVM sends shown for their own sake, each with the first incoming note after it (its return) */
const BRIDGE_ROUNDS = 3
const volumeTarget = (metric: 'swapUsd' | 'memeUsd' | 'withdrawUsd') => (REWARD_TASKS.find((t) => t.metric === metric)?.target ?? 0) * 100 * VOLUME_MARGIN

const ok = (n: DisclosureNote) => n.index !== null && n.asset !== undefined && n.amount > 0n

/** the wallet's transactions, one entry each, with what they look like (local history first, else the notes) */
export async function actionCandidates(records: DisclosureRecord[], o: PickOptions = {}): Promise<ActionCandidate[]> {
  type Row = { tx: Hex; block: number; spent: DisclosureNote | null; created: DisclosureNote | null; out: Map<string, bigint>; made: Map<string, bigint> }
  const txs = new Map<string, Row>()
  const at = (tx: Hex, block: number | null) => {
    const k = tx.toLowerCase()
    let e = txs.get(k)
    if (!e) txs.set(k, (e = { tx: k as Hex, block: block ?? 0, spent: null, created: null, out: new Map(), made: new Map() }))
    if (block && block > e.block) e.block = block
    return e
  }
  const add = (m: Map<string, bigint>, n: DisclosureNote) => {
    const t = tokenOfAsset(n.asset!).toLowerCase()
    m.set(t, (m.get(t) ?? 0n) + n.amount)
  }
  for (const r of records) {
    if (!ok(r.note)) continue
    if (r.spent && r.spentTx && HEX32.test(r.spentTx)) {
      const e = at(r.spentTx, r.spentBlock)
      if (!e.spent) e.spent = r.note
      add(e.out, r.note)
    }
    if (r.createdTx && HEX32.test(r.createdTx)) {
      const e = at(r.createdTx, r.createdBlock)
      if (!e.created) e.created = r.note
      add(e.made, r.note)
    }
  }

  const local = new Map<string, ActionHistoryEntry>()
  for (const h of o.history ?? []) if (typeof h?.hash === 'string' && HEX32.test(h.hash)) local.set(h.hash.toLowerCase(), h)
  const tokens = o.usdc && o.whype ? pricedTokens({ usdc: o.usdc, whype: o.whype }) : null
  const unit = new Map<string, number | null>()
  const cents = async (token: string | undefined, amount: bigint): Promise<number> => {
    if (!tokens || !token || !isAddress(token, { strict: false }) || amount <= 0n) return 0
    const t = tokens.get(token.toLowerCase())
    if (!t) return 0
    const known = centsOf(getAddress(token), amount, tokens, null)
    if (known !== null) return known
    if (!unit.has(token.toLowerCase())) {
      const one = 10n ** BigInt(t.decimals)
      const usd = await o.usd?.(getAddress(token), one).catch(() => undefined)
      unit.set(token.toLowerCase(), usd !== undefined && Number.isFinite(usd) && usd > 0 ? usd : null)
    }
    const u = unit.get(token.toLowerCase())
    return u ? (Number(amount) / 10 ** t.decimals) * u * 100 : 0
  }
  const same = (x: string | undefined, y: string | undefined) => !!x && !!y && x.toLowerCase() === y.toLowerCase()
  const kind = (tin: string, tout: string): ActionGuess => (o.chainId && o.whype ? swapKind(o.chainId, { WHYPE: o.whype, USDC: o.usdc }, tin, tout) : 'swap')

  const out: ActionCandidate[] = []
  for (const e of txs.values()) {
    const h = local.get(e.tx)
    let guess: ActionGuess = 'unknown'
    let value = 0
    if (!e.spent) {
      guess = h?.type === 'deposit' ? 'deposit' : 'in'
      for (const [t, v] of e.made) value += await cents(t, v)
    } else if (h && (h.type === 'send' || h.type === 'merge' || h.type === 'withdraw' || (h.type === 'swap' && h.token && h.tokenOut))) {
      const amount = /^\d+$/.test(h.amount ?? '') ? BigInt(h.amount!) : 0n
      value = await cents(h.token, amount)
      if (h.type === 'swap') {
        guess = kind(h.token!, h.tokenOut!)
        // a meme sell is worth its HYPE side (what the site counts): the WHYPE the wallet got there
        if (!value) value = await cents(h.tokenOut, e.made.get(h.tokenOut!.toLowerCase()) ?? 0n)
      } else if (h.type === 'withdraw') {
        // a spend to an adapter is recorded as a withdrawal to it (the perps bridge: a perps funding or a HyperEVM send)
        guess = same(h.counterparty, o.claimant) ? 'withdrawSelf' : same(h.counterparty, o.perpsBridge) ? 'bridge' : 'withdraw'
      } else guess = 'send'
    } else {
      // no local record (another device, an older version): a spend of one token that made the wallet a note of another
      // was a swap; anything else could be a send, a withdrawal, a bridge transfer, …
      const tin = [...e.out.keys()].find((t) => !e.made.has(t))
      const tout = [...e.made.keys()].find((t) => !e.out.has(t))
      if (tin && tout) {
        guess = kind(tin, tout)
        value = (await cents(tin, e.out.get(tin)!)) || (await cents(tout, e.made.get(tout)!))
      } else {
        for (const [t, v] of e.out) value += await cents(t, v - (e.made.get(t) ?? 0n))
      }
    }
    out.push({ tx: e.tx, block: e.block, spent: e.spent, created: e.created, guess, cents: value })
  }
  return out.sort((a, b) => b.block - a.block)
}

/**
 * The private transactions to show, one note each, chosen by what the tasks need (the site counts only what it is
 * shown, so the newest 64 alone would leave out an old deposit or perps round of a wallet that trades a lot):
 *  1. one of each: the newest deposit (else the wallet's first and newest incoming notes), send, swap, meme buy, meme
 *     sell and withdrawal to another address; the newest perps fundings / HyperEVM sends, each with the first incoming
 *     note after it (a perps return), and the newest incoming notes;
 *  2. volume: swaps, meme trades and withdrawals to other addresses, newest first, until each volume task's target
 *     (with a margin) by the wallet's own prices, at most VOLUME_TXS each;
 *  3. the rest of the budget, newest first, with the transactions that may still add something: of a kind not yet
 *     covered, withdrawals to other addresses (only the site can tell a fresh one), bridge transfers, incoming notes
 *     and spends the wallet cannot tell. Withdrawals to the claimant count for nothing and are never shown.
 * MAX_DISCLOSED_ACTIONS in all, of them at most MAX_DEPOSIT_ACTIONS that only created notes for the wallet.
 */
export async function pickActions(records: DisclosureRecord[], o: PickOptions = {}): Promise<DisclosedAction[]> {
  const all = await actionCandidates(records, o)
  const chosen = new Set<string>()
  const order: ActionCandidate[] = []
  let createdOnly = 0
  const take = (c: ActionCandidate | undefined) => {
    if (!c || chosen.has(c.tx) || order.length >= MAX_DISCLOSED_ACTIONS) return false
    if (!c.spent) {
      if (createdOnly >= MAX_DEPOSIT_ACTIONS) return false
      createdOnly++
    }
    chosen.add(c.tx)
    order.push(c)
    return true
  }
  const of = (...g: ActionGuess[]) => all.filter((c) => g.includes(c.guess))
  const newest = (g: ActionGuess) => all.find((c) => c.guess === g)

  // 1. evidence for each task
  const deposits = of('deposit')
  if (deposits.length) take(deposits[0])
  else {
    const ins = of('in')
    take(ins[ins.length - 1]) // a wallet's first funds are most often its first deposit
    take(ins[0])
  }
  for (const g of ['send', 'swap', 'memeBuy', 'memeSell', 'withdraw'] as const) take(newest(g))
  const ins = of('in')
  for (const out of of('bridge').slice(0, BRIDGE_ROUNDS)) {
    take(out)
    take([...ins].reverse().find((c) => c.block > out.block && !chosen.has(c.tx)))
  }
  for (const c of ins.slice(0, 2)) take(c)

  // 2. volume
  const sum = (g: ActionGuess[]) => order.filter((c) => g.includes(c.guess)).reduce((s, c) => s + c.cents, 0)
  const volumes: [ActionGuess[], number][] = [
    [['swap'], volumeTarget('swapUsd')],
    [['memeBuy', 'memeSell'], volumeTarget('memeUsd')],
    [['withdraw'], volumeTarget('withdrawUsd')],
  ]
  for (const [g, target] of volumes) {
    let n = 0
    for (const c of of(...g)) {
      if (sum(g) >= target || n >= VOLUME_TXS) break
      if (take(c)) n++
    }
  }

  // 3. the rest, newest first, while it may still add something
  const covered = (g: ActionGuess): boolean => {
    switch (g) {
      case 'deposit':
      case 'send':
        return order.some((c) => c.guess === g)
      case 'swap':
        return sum(['swap']) >= volumes[0][1]
      case 'memeBuy':
      case 'memeSell':
        return order.some((c) => c.guess === g) && sum(['memeBuy', 'memeSell']) >= volumes[1][1]
      case 'withdrawSelf':
        return true
      default:
        return false // withdraw, bridge, in, unknown
    }
  }
  for (const c of all) {
    if (order.length >= MAX_DISCLOSED_ACTIONS) break
    if (!covered(c.guess)) take(c)
  }

  return order
    .sort((a, b) => b.block - a.block)
    .map((e) => (e.spent ? { tx: e.tx, spent: [wireNote(e.spent, true)], created: [] } : { tx: e.tx, spent: [], created: [wireNote(e.created!, false)] }))
}

/**
 * Build the disclosure for a claim by `claimant` that needs `requiredCents` held (the pool's `minDepositsCents(level)`).
 * Proves the held notes (a few seconds per proof). Throws RewardClaimError when the wallet can already tell the claim
 * would be refused (too little held), unless `o.check`: a check before claiming (POST /api/rewards/check) proves what
 * there is instead and lets the site say what is missing. The disclosure is the same either way.
 */
export async function buildRewardDisclosure(
  src: DisclosureSource,
  o: { claimant: Address; requiredCents: number; check?: boolean; onStage?: (s: DisclosureStage) => void },
): Promise<RewardDisclosure> {
  const claimant = getAddress(o.claimant)
  o.onStage?.({ stage: 'reading' })
  const records = await src.noteHistory()
  const groups = await pickHeld(src, records, o.requiredCents, { check: o.check })
  const held: HeldProof[] = []
  for (const [i, notes] of groups.entries()) {
    o.onStage?.({ stage: 'proving', proof: i + 1, of: groups.length })
    const p = await src.proveHolding(notes, claimant)
    held.push({ args: wireArgs(p.args), extData: wireExtData(p.extData), notes: notes.map((n) => wireNote(n, true)) })
  }
  const history = (await src.localHistory?.().catch(() => undefined)) ?? []
  const actions = await pickActions(records, { chainId: src.chainId, usdc: src.usdc, whype: src.whype, perpsBridge: src.perpsBridge, claimant, history, usd: src.usd })
  return { v: 1, chainId: src.chainId, vault: getAddress(src.vault), claimant, held, actions }
}

/**
 * The source for `buildRewardDisclosure` from a wallet's SDK vault wallet (`VaultWalletAdapter.core`: its note history
 * and holding proofs) and its network's deployment. Kept here, not on the adapter, so a build without the rewards
 * carries none of it.
 */
export function vaultDisclosureSource(
  core: Pick<DisclosureSource, 'noteHistory' | 'proveHolding'> & { localHistory?(): Promise<ActionHistoryEntry[]> },
  net: { chainId: number; private?: { deployment?: { vault?: unknown; USDC?: unknown; WHYPE?: unknown; perpsBridge?: unknown } } },
  usd?: DisclosureSource['usd'],
): DisclosureSource {
  const d = net.private?.deployment
  const addr = (v: unknown) => (typeof v === 'string' && isAddress(v, { strict: false }) ? getAddress(v) : null)
  const vault = addr(d?.vault), usdc = addr(d?.USDC), whype = addr(d?.WHYPE), perpsBridge = addr(d?.perpsBridge)
  if (!vault || !usdc || !whype) throw new RewardClaimError('Claiming needs the private vault on this network.')
  return {
    chainId: net.chainId,
    vault,
    usdc,
    whype,
    noteHistory: () => core.noteHistory(),
    proveHolding: (notes, bind) => core.proveHolding(notes, bind),
    ...(core.localHistory ? { localHistory: () => core.localHistory!() } : {}),
    ...(perpsBridge ? { perpsBridge } : {}),
    ...(usd ? { usd } : {}),
  }
}

/** a disclosure's size in bytes as JSON (the site refuses very large bodies) */
export const disclosureBytes = (d: RewardDisclosure) => JSON.stringify(d).length
