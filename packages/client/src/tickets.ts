/**
 * Pre-proved trade tickets.
 *
 * A ticket is a vault swap proved in the background for a STANDARD size (0.1 / 0.5 / 1 / 5 WHYPE). Its proof binds
 * extData.adapterData = abi.encode(Ticket): the output note key + blinding, an expiry, optionally the only token it
 * may buy, and a one-time secp256k1 ORDER KEY. At click time the wallet only signs a TicketOrder (EIP-712) with that
 * key and posts {proof, extData, order, signature} to a relayer, which calls TicketSwapAdapter.execute.
 *
 *   const t = ticketKeysFromNonce(keys, randomTicketNonce())          // order key + output note secrets of a new ticket
 *   const adapterData = encodeTicketData({ orderSigner: t.orderSigner, notePubkey: t.notePubkey, blinding: t.blinding,
 *                                          tokenOut: ZERO_ADDRESS, expiry: quantizeExpiry(nowSec) })
 *   const tx = await buildVaultTransaction({ ...buyTicketTx(...), artifacts })     // background, seconds
 *   // click:
 *   const order = buildTicketOrder({ ticket: ticketIdOf(adapterData), exec, tokenOut, minOut, encryptedOutput, nowSec })
 *   const signature = await signTicketOrder(t.orderKey, ticketDomain(chainId, adapter), order)  // ~2 ms
 *
 * Everything here is pure (no network) except signTicketOrder (async signing, still local).
 * NEEDS THE MERGED PROVER for end-to-end: buyTicketTx/sellTicketTx return arguments for the CURRENT Groth16
 * buildVaultTransaction; after the Noir/UltraHonk merge only that call (and the Proof type) changes.
 */
import {
  decodeAbiParameters, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, keccak256, parseAbi,
  recoverTypedDataAddress, type Address, type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { keccak_256 } from '@noble/hashes/sha3'
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { secp256k1 } from '@noble/curves/secp256k1'
import type { SottoKeys } from './keys'
import { Note } from './note'
import { bigIntToBytes, bytesToBigInt, bytesToHex, hexToBytes } from './utils'
import { assetOf, ZERO_ADDRESS, type VaultExtData, type VaultProofArgs } from './vaultTx'
import { VAULT_PROOF_TUPLE, VAULT_EXT_TUPLE } from './abi'
import { DOMAINS, TICKET_EIP712 } from './domains'

// ---------------------------------------------------------------- constants

const E18 = 10n ** 18n
/** Standard buy sizes in WHYPE wei: 0.1, 0.5, 1, 5. Few sizes = big anonymity sets per size. */
export const TICKET_SIZES = [E18 / 10n, E18 / 2n, E18, 5n * E18] as const
/** Default number of ready buy tickets per size (bounded by balance, see planTicketInventory) */
export const DEFAULT_TICKETS_PER_SIZE: Record<string, number> = {
  [String(E18 / 10n)]: 2,
  [String(E18 / 2n)]: 2,
  [String(E18)]: 2,
  [String(5n * E18)]: 1,
}
/** Sell tickets proved right after a buy lands: 100% and 50% of the position (basis points) */
export const SELL_FRACTIONS_BPS = [10_000, 5_000] as const

export const TICKET_DEFAULTS = {
  /** root history window of the vault: SottoVault.rootHistorySize, 4096 in every deploy script (the desk reads the
   *  real value from the chain; this is only the fallback) */
  rootWindow: 4096,
  /** re-prove in the background once this share of the window is used */
  refreshAtShare: 0.6,
  /** never submit a ticket with fewer roots of headroom than this (roots created during the ~1 s of execution) */
  safetyRoots: 40,
  /** ticket lifetime (proof-bound expiry) and its quantization bucket */
  ttlSec: 24 * 3600,
  expiryBucketSec: 6 * 3600,
  /** re-prove when the ticket expires within this time */
  refreshBeforeExpirySec: 2 * 3600,
  /**
   * order deadline. Short (a failed order should die soon: the ticket is held until it passes, ticketDesk holdUntil),
   * but with room for inclusion: relayers refuse an order with less than 30 s left (services/relayer, review-2 M-4),
   * and it matches the 120 s router deadline the desk puts in the swap calldata.
   */
  orderTtlSec: 120,
  /**
   * a ticket whose relayed order reverted on-chain rests this long (the relayer refuses its notes for 15 min after a
   * first revert, NOTES_COOLDOWN; a refusal names the exact time). The next attempt re-quotes.
   */
  revertCooldownSec: 15 * 60,
  /** at most this share of the private WHYPE balance is pre-split into ticket notes */
  maxReserveBps: 6_000,
  /** ticket notes may carry at most size/10 of extra value (returned as change in the proof) */
  maxChangeShareBps: 1_000,
  /** significant digits kept in sell amounts (an exact "sell 100%" amount links the sell to its buy) */
  sellSigDigits: 3,
} as const

// ---------------------------------------------------------------- key derivation

const SECP_N = secp256k1.CURVE.n

/**
 * Deterministic secp256k1 key `index` under `tag`, from the Sotto spending key:
 *   k = keccak256(utf8(tag) || spendingKey (32 bytes BE) || index (4 bytes BE)) mod (n-1) + 1
 * One-way: a leaked derived key reveals neither the spending key nor other indexes.
 */
export function deriveSecp256k1Key(keys: SottoKeys, tag: string, index: number): Hex {
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) throw new Error('bad key index')
  const h = keccak_256(concatBytes(utf8ToBytes(tag), bigIntToBytes(keys.spendingKey, 32), bigIntToBytes(BigInt(index), 4)))
  const k = (bytesToBigInt(h) % (SECP_N - 1n)) + 1n
  return bytesToHex(bigIntToBytes(k, 32))
}

/**
 * LEGACY (v1) keys of ticket `index`. v1 numbered tickets with a device-local counter starting at 0, so a second
 * install of the same seed (or a lost store) re-derived the same order key, note key and blinding, which publicly
 * linked two trades (privacy audit #1). Kept only to read old store records; new tickets use `newTicketKeys`.
 */
export function ticketKeys(keys: SottoKeys, index: number) {
  const orderKey = deriveSecp256k1Key(keys, DOMAINS.ticketOrderKey, index)
  const orderSigner = privateKeyToAccount(orderKey).address
  const h = keccak_256(concatBytes(utf8ToBytes(DOMAINS.ticketOutput), bigIntToBytes(keys.spendingKey, 32), bigIntToBytes(BigInt(index), 4)))
  // one-time note key index: below 0xfffffff0 (never MAIN_KEY_INDEX), same range as the wallet's random ones
  const keyIndex = Number(bytesToBigInt(h.slice(0, 4)) % 0xfffffff0n)
  const blinding = bytesToBigInt(keccak_256(h).slice(0, 31)) /* 31 bytes: fits the note plaintext, < FIELD_SIZE */
  return { index, orderKey, orderSigner, keyIndex, blinding, notePubkey: keys.pubkeyFor(keyIndex) }
}

/** A fresh random ticket nonce (CSPRNG, 32 bytes): never a counter, so two installs never pick the same one */
export const randomTicketNonce = (): Hex => bytesToHex(randomBytes(32))

/**
 * Output note secrets of the ticket whose order signer is `orderSigner` (v2). Deterministic from the seed and the
 * order signer, which becomes public in the ticket's adapterData once it is executed: a restored wallet re-finds its
 * ticket outputs from public data alone (`recognizeTicket`), without knowing the random nonce.
 */
export function ticketOutputSecrets(keys: SottoKeys, orderSigner: Address) {
  const h = keccak_256(concatBytes(utf8ToBytes(DOMAINS.ticketOutputV2), bigIntToBytes(keys.spendingKey, 32), hexToBytes(getAddress(orderSigner))))
  // one-time note key index: below 0xfffffff0 (never MAIN_KEY_INDEX), same range as the wallet's random ones
  const keyIndex = Number(bytesToBigInt(h.slice(0, 4)) % 0xfffffff0n)
  const blinding = bytesToBigInt(keccak_256(h).slice(0, 31)) /* 31 bytes: fits the note plaintext, < FIELD_SIZE */
  return { keyIndex, blinding, notePubkey: keys.pubkeyFor(keyIndex) }
}

/**
 * Everything a v2 ticket needs, from the seed and its random 32-byte `nonce` (privacy audit #1):
 *   orderKey = keccak256(utf8(ticketOrderKeyV2) || spendingKey || nonce) mod (n-1) + 1
 *   keyIndex, blinding = ticketOutputSecrets(keys, address(orderKey))
 * `index` is -1 (no counter). The nonce lives only in the encrypted ticket store; it is needed to sign the order of
 * an unexecuted ticket (a lost store just means re-proving: its input notes stay spendable).
 */
export function ticketKeysFromNonce(keys: SottoKeys, nonce: Hex) {
  const n = hexToBytes(nonce)
  if (n.length !== 32) throw new Error('bad ticket nonce')
  const h = keccak_256(concatBytes(utf8ToBytes(DOMAINS.ticketOrderKeyV2), bigIntToBytes(keys.spendingKey, 32), n))
  const orderKey = bytesToHex(bigIntToBytes((bytesToBigInt(h) % (SECP_N - 1n)) + 1n, 32))
  const orderSigner = privateKeyToAccount(orderKey).address
  return { index: -1, nonce, orderKey, orderSigner, ...ticketOutputSecrets(keys, orderSigner) }
}

/** keys of a stored ticket record: v2 (nonce) or legacy v1 (index) */
export const ticketKeysOf = (keys: SottoKeys, t: { index: number; nonce?: Hex }) =>
  t.nonce ? ticketKeysFromNonce(keys, t.nonce) : ticketKeys(keys, t.index)

/**
 * Seed recovery of ticket outputs: given the adapterData of an executed ticket (public: TicketSwapAdapter.execute
 * calldata), is it one of ours? Returns the output note's key index + blinding (its amount is the public Shielded /
 * TicketSwap amountOut) or null. Cost: one keccak per executed ticket on chain, from public data only. Normally the
 * output is found anyway by trial decryption of the order's encryptedOutput; this is the fallback.
 */
export function recognizeTicket(keys: SottoKeys, adapterData: Hex): { keyIndex: number; blinding: bigint; notePubkey: bigint } | null {
  const t = decodeTicketData(adapterData)
  const s = ticketOutputSecrets(keys, t.orderSigner)
  return s.blinding === t.blinding && s.notePubkey === t.notePubkey ? s : null
}

// ---------------------------------------------------------------- proof-bound ticket data

export interface TicketData {
  orderSigner: Address
  notePubkey: bigint
  blinding: bigint
  /** ZERO_ADDRESS = any vault-allowed token (buy); sell tickets fix WHYPE */
  tokenOut: Address
  /** unix seconds */
  expiry: bigint
}

export const TICKET_DATA_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'orderSigner', type: 'address' },
      { name: 'notePubkey', type: 'uint256' },
      { name: 'blinding', type: 'uint256' },
      { name: 'tokenOut', type: 'address' },
      { name: 'expiry', type: 'uint64' },
    ],
  },
] as const

export const encodeTicketData = (t: TicketData): Hex =>
  encodeAbiParameters(TICKET_DATA_ABI, [{ ...t, orderSigner: getAddress(t.orderSigner), tokenOut: getAddress(t.tokenOut) }])

export function decodeTicketData(data: Hex): TicketData {
  const [t] = decodeAbiParameters(TICKET_DATA_ABI, data)
  return { orderSigner: t.orderSigner, notePubkey: t.notePubkey, blinding: t.blinding, tokenOut: t.tokenOut, expiry: t.expiry }
}

/** Ticket id = keccak256(extData.adapterData), what TicketSwapAdapter compares order.ticket with */
export const ticketIdOf = (adapterData: Hex): Hex => keccak256(adapterData)

/** Expiry rounded UP to a bucket, so all tickets proved in the same bucket carry the same expiry (no timing leak) */
export function quantizeExpiry(nowSec: number, ttlSec: number = TICKET_DEFAULTS.ttlSec, bucketSec: number = TICKET_DEFAULTS.expiryBucketSec): bigint {
  return BigInt(Math.ceil((nowSec + ttlSec) / bucketSec) * bucketSec)
}

// ---------------------------------------------------------------- click-time order (EIP-712)

export interface TicketOrder {
  ticket: Hex
  executor: Address // ZERO_ADDRESS = any relayer
  target: Address
  callData: Hex
  nativeIn: boolean
  nativeOut: boolean
  usePermit2: boolean
  tokenOut: Address
  minOut: bigint
  deadline: bigint
  encryptedOutput: Hex
  // leg 2 of a two-leg order: mid = ZERO_ADDRESS for a single-leg order
  mid: Address
  target2: Address
  callData2: Hex
  amountOffset2: bigint
  usePermit2Leg2: boolean
}

export const TICKET_ORDER_TYPES = {
  TicketOrder: [
    { name: 'ticket', type: 'bytes32' },
    { name: 'executor', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'callData', type: 'bytes' },
    { name: 'nativeIn', type: 'bool' },
    { name: 'nativeOut', type: 'bool' },
    { name: 'usePermit2', type: 'bool' },
    { name: 'tokenOut', type: 'address' },
    { name: 'minOut', type: 'uint256' },
    { name: 'deadline', type: 'uint64' },
    { name: 'encryptedOutput', type: 'bytes' },
    { name: 'mid', type: 'address' },
    { name: 'target2', type: 'address' },
    { name: 'callData2', type: 'bytes' },
    { name: 'amountOffset2', type: 'uint256' },
    { name: 'usePermit2Leg2', type: 'bool' },
  ],
} as const

export const ticketDomain = (chainId: number, adapter: Address) =>
  ({ name: TICKET_EIP712.name, version: TICKET_EIP712.version, chainId, verifyingContract: getAddress(adapter) }) as const

export type TicketDomain = ReturnType<typeof ticketDomain>

export const hashTicketOrder = (domain: TicketDomain, order: TicketOrder): Hex =>
  hashTypedData({ domain, types: TICKET_ORDER_TYPES, primaryType: 'TicketOrder', message: order })

export const signTicketOrder = (orderKey: Hex, domain: TicketDomain, order: TicketOrder): Promise<Hex> =>
  privateKeyToAccount(orderKey).signTypedData({ domain, types: TICKET_ORDER_TYPES, primaryType: 'TicketOrder', message: order })

export const recoverTicketOrderSigner = (domain: TicketDomain, order: TicketOrder, signature: Hex): Promise<Address> =>
  recoverTypedDataAddress({ domain, types: TICKET_ORDER_TYPES, primaryType: 'TicketOrder', message: order, signature })

/** Route execution as produced by uniswap.ts `route.build()` / kyber.ts `kyberBuild()` */
export interface TicketExecution {
  target: Address
  callData: Hex
  nativeIn: boolean
  nativeOut: boolean
  usePermit2: boolean
  /** two-leg orders only (uniswap.ts RouteExecution) */
  mid?: Address
  target2?: Address
  callData2?: Hex
  amountOffset2?: bigint
  usePermit2Leg2?: boolean
}

export function buildTicketOrder(o: {
  ticket: Hex
  exec: TicketExecution
  tokenOut: Address
  minOut: bigint
  encryptedOutput: Hex
  nowSec: number
  ttlSec?: number
  executor?: Address
}): TicketOrder {
  if (o.minOut <= 0n) throw new Error('minOut must be > 0 (it is the only sandwich protection)')
  return {
    ticket: o.ticket,
    executor: o.executor ? getAddress(o.executor) : ZERO_ADDRESS,
    target: getAddress(o.exec.target),
    callData: o.exec.callData,
    nativeIn: o.exec.nativeIn,
    nativeOut: o.exec.nativeOut,
    usePermit2: o.exec.usePermit2,
    tokenOut: getAddress(o.tokenOut),
    minOut: o.minOut,
    deadline: BigInt(o.nowSec + (o.ttlSec ?? TICKET_DEFAULTS.orderTtlSec)),
    encryptedOutput: o.encryptedOutput,
    mid: o.exec.mid ? getAddress(o.exec.mid) : ZERO_ADDRESS,
    target2: o.exec.target2 ? getAddress(o.exec.target2) : ZERO_ADDRESS,
    callData2: o.exec.callData2 ?? '0x',
    amountOffset2: o.exec.amountOffset2 ?? 0n,
    usePermit2Leg2: o.exec.usePermit2Leg2 ?? false,
  }
}

/** Output note ciphertext for a ticket (asset known only at click time; the amount comes from the Shielded event) */
export function ticketOutputCiphertext(keys: SottoKeys, t: { keyIndex: number; blinding: bigint }, tokenOut: Address): Hex {
  return new Note({ owner: keys, keyIndex: t.keyIndex, blinding: t.blinding, amount: 0n, asset: assetOf(tokenOut) }).encrypt()
}

export const minOutFromQuote = (quoteOut: bigint, slippageBps: number) => {
  if (slippageBps < 0 || slippageBps >= 10_000) throw new Error('bad slippage')
  return (quoteOut * BigInt(10_000 - slippageBps)) / 10_000n
}

export const ticketAdapterAbi = parseAbi([
  `function execute(${VAULT_PROOF_TUPLE} p, ${VAULT_EXT_TUPLE} e, (bytes32 ticket, address executor, address target, bytes callData, bool nativeIn, bool nativeOut, bool usePermit2, address tokenOut, uint256 minOut, uint64 deadline, bytes encryptedOutput, address mid, address target2, bytes callData2, uint256 amountOffset2, bool usePermit2Leg2) o, bytes sig) returns (uint256)`,
  'function hashOrder((bytes32 ticket, address executor, address target, bytes callData, bool nativeIn, bool nativeOut, bool usePermit2, address tokenOut, uint256 minOut, uint64 deadline, bytes encryptedOutput, address mid, address target2, bytes callData2, uint256 amountOffset2, bool usePermit2Leg2) o) view returns (bytes32)',
  'function domainSeparator() view returns (bytes32)',
  'event TicketSwap(bytes32 indexed ticket, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 fee)',
])

/** Calldata of TicketSwapAdapter.execute (what the relayer sends) */
export const encodeTicketExecute = (args: VaultProofArgs, extData: VaultExtData, order: TicketOrder, signature: Hex): Hex =>
  encodeFunctionData({ abi: ticketAdapterAbi, functionName: 'execute', args: [args as any, extData as any, order, signature] })

// ---------------------------------------------------------------- building ticket proofs (current prover)

/**
 * Arguments for buildVaultTransaction of a BUY ticket: one WHYPE note of size+fee (+ small change) unshields `size`
 * to the adapter. The fee comes from the main note (the token is public anyway), so no gas note is consumed.
 * `relayer` = the adapter address makes an "open" ticket any relayer can execute.
 */
export function buyTicketTx(o: {
  keys: SottoKeys
  whype: Address
  adapter: Address
  input: Note
  size: bigint
  fee: bigint
  relayer: Address
  adapterData: Hex
}) {
  const need = o.size + o.fee
  if (o.input.amount < need) throw new Error('ticket note smaller than size + fee')
  if (o.input.asset !== assetOf(o.whype)) throw new Error('buy tickets spend WHYPE')
  const change = o.input.amount - need
  return {
    token: o.whype,
    inputs: [o.input],
    outputs: change > 0n ? [new Note({ owner: o.keys, amount: change, asset: assetOf(o.whype) })] : [],
    fee: o.fee,
    recipient: o.adapter,
    relayer: o.relayer,
    adapterData: o.adapterData,
    owner: o.keys,
  }
}

/**
 * Arguments for buildVaultTransaction of a SELL ticket: `amount` of the position note unshields to the adapter,
 * the rest stays as change; the relayer is paid from a WHYPE gas note (several sell tickets of one position may
 * share it, they are mutually exclusive through the position's nullifier anyway).
 */
export function sellTicketTx(o: {
  keys: SottoKeys
  token: Address
  adapter: Address
  position: Note
  amount: bigint
  gasNote: Note
  gasFee: bigint
  relayer: Address
  adapterData: Hex
}) {
  if (o.amount <= 0n || o.amount > o.position.amount) throw new Error('bad sell amount')
  if (o.position.asset !== assetOf(o.token)) throw new Error('position note of another token')
  const change = o.position.amount - o.amount
  return {
    token: o.token,
    inputs: [o.position],
    outputs: change > 0n ? [new Note({ owner: o.keys, amount: change, asset: assetOf(o.token) })] : [],
    gasInput: o.gasNote,
    gasFee: o.gasFee,
    owner: o.keys,
    recipient: o.adapter,
    relayer: o.relayer,
    adapterData: o.adapterData,
  }
}

// ---------------------------------------------------------------- bookkeeping (pure)

export type TicketKind = 'buy' | 'sell'
export type TicketStatus = 'ready' | 'submitted' | 'used' | 'dead'
export type TicketHealth = 'ok' | 'refresh' | 'stale' | 'expired' | 'spent'

/** What the wallet stores per ticket (encrypted, client side only) */
export interface TicketRecord {
  id: Hex
  index: number // LEGACY v1 derivation index (order key, output secrets); -1 for v2 tickets
  /** v2: random 32-byte nonce the order key derives from (ticketKeysFromNonce). Records without one are legacy. */
  nonce?: Hex
  kind: TicketKind
  tokenIn: Address
  amount: bigint // unshielded to the adapter (standard size for buys)
  sellFractionBps?: number
  positionCommitment?: Hex // sell tickets: the note being sold
  inputCommitments: Hex[] // notes the ticket spends (the main note + the gas note for sells)
  inputNullifiers: Hex[]
  /** vault.nextIndex of the tree the proof was built on */
  rootNextIndex: number
  /**
   * vault.rootSeq(root) of the proof's root: the vault keeps the last `rootHistorySize` roots, counted by
   * vault.rootCount (one root per transaction or shield, whatever its leaf count). Preferred over rootNextIndex.
   */
  rootSeq?: number
  /** unix ms: do not use before this (an order for this ticket was signed and may still be live until its deadline) */
  holdUntil?: number
  /**
   * unix ms: the last order failed (reverted on-chain, or the relayer refused the notes: NOTES_COOLDOWN); the ticket
   * is not offered before this, and the next attempt re-quotes (never reuses the failed route)
   */
  coolingUntil?: number
  expiry: bigint
  status: TicketStatus
  args: VaultProofArgs
  extData: VaultExtData
}

export interface ChainView {
  nextIndex: number
  /** vault.rootCount (exact root age for tickets that recorded rootSeq) */
  rootCount?: number
  nowSec: number
  spentNullifiers?: ReadonlySet<string>
}

export interface TicketPolicy {
  rootWindow: number
  refreshAtShare: number
  safetyRoots: number
  refreshBeforeExpirySec: number
}

const policyOf = (p?: Partial<TicketPolicy>): TicketPolicy => ({
  rootWindow: p?.rootWindow ?? TICKET_DEFAULTS.rootWindow,
  refreshAtShare: p?.refreshAtShare ?? TICKET_DEFAULTS.refreshAtShare,
  safetyRoots: p?.safetyRoots ?? TICKET_DEFAULTS.safetyRoots,
  refreshBeforeExpirySec: p?.refreshBeforeExpirySec ?? TICKET_DEFAULTS.refreshBeforeExpirySec,
})

/**
 * Roots created since the ticket was proved, estimated from leaves: a pair insert adds 2 leaves per root, a vault
 * transaction 4, so (leaves / 2) never underestimates the age. Use rootAgeOf when rootSeq / rootCount are known.
 */
export const rootAge = (t: Pick<TicketRecord, 'rootNextIndex'>, nextIndex: number) => Math.max(0, Math.floor((nextIndex - t.rootNextIndex) / 2))

/** Exact root age (vault.rootCount - rootSeq of the proof's root) when both are known, else the leaf estimate */
export const rootAgeOf = (t: Pick<TicketRecord, 'rootNextIndex' | 'rootSeq'>, v: Pick<ChainView, 'nextIndex' | 'rootCount'>) =>
  t.rootSeq !== undefined && v.rootCount !== undefined ? Math.max(0, v.rootCount - t.rootSeq) : rootAge(t, v.nextIndex)

export function ticketHealth(t: TicketRecord, v: ChainView, p?: Partial<TicketPolicy>): TicketHealth {
  const pol = policyOf(p)
  if (t.status === 'used' || t.status === 'dead') return 'spent'
  if (v.spentNullifiers && t.inputNullifiers.some((n) => v.spentNullifiers!.has(n.toLowerCase()))) return 'spent'
  if (BigInt(v.nowSec) + 30n >= t.expiry) return 'expired'
  const age = rootAgeOf(t, v)
  if (age >= pol.rootWindow - pol.safetyRoots) return 'stale'
  if (age >= pol.rootWindow * pol.refreshAtShare) return 'refresh'
  if (BigInt(v.nowSec + pol.refreshBeforeExpirySec) >= t.expiry) return 'refresh'
  return 'ok'
}

/** Roots left before the vault forgets the ticket's root (what a "fresh enough" check at click time compares) */
export const rootsLeft = (t: TicketRecord, nextIndex: number, rootWindow: number = TICKET_DEFAULTS.rootWindow) =>
  rootWindow - rootAge(t, nextIndex)

/**
 * Ticket to use for a click: a ready ticket of that kind and amount whose health is ok or refresh. Picks the one
 * with the fewest roots left (uses up old tickets first; fresh ones stay in stock).
 */
export function selectTicket(
  tickets: TicketRecord[], want: { kind: TicketKind; amount?: bigint; positionCommitment?: Hex; sellFractionBps?: number },
  v: ChainView, p?: Partial<TicketPolicy>,
): TicketRecord | null {
  const ok = tickets.filter((t) =>
    t.status === 'ready' && t.kind === want.kind &&
    (want.amount === undefined || t.amount === want.amount) &&
    (want.positionCommitment === undefined || t.positionCommitment === want.positionCommitment) &&
    (want.sellFractionBps === undefined || t.sellFractionBps === want.sellFractionBps) &&
    ['ok', 'refresh'].includes(ticketHealth(t, v, p)),
  )
  ok.sort((a, b) => (a.rootSeq ?? a.rootNextIndex / 2) - (b.rootSeq ?? b.rootNextIndex / 2) || (a.index - b.index))
  return ok[0] ?? null
}

/** After any spend (ticket used, or the note spent normally): every ticket sharing an input note is dead */
export function markSpent(tickets: TicketRecord[], spentCommitments: Iterable<string>): TicketRecord[] {
  const s = new Set([...spentCommitments].map((c) => c.toLowerCase()))
  return tickets.map((t) =>
    t.status === 'ready' && t.inputCommitments.some((c) => s.has(c.toLowerCase())) ? { ...t, status: 'dead' as const } : t,
  )
}

/** Notes reserved by ready tickets: the normal spend picker should prefer every other note */
export const reservedCommitments = (tickets: TicketRecord[]) =>
  new Set(tickets.filter((t) => t.status === 'ready' || t.status === 'submitted').flatMap((t) => t.inputCommitments.map((c) => c.toLowerCase())))

/**
 * Note order for a normal spend: notes not backing a ticket first, then ticket notes (spending one is allowed,
 * it only kills its ticket, which planTicketInventory re-provisions).
 */
export function spendOrder<N extends { commitment: bigint }>(notes: N[], tickets: TicketRecord[]): N[] {
  const r = reservedCommitments(tickets)
  const key = (n: N) => ('0x' + n.commitment.toString(16).padStart(64, '0')).toLowerCase()
  return [...notes.filter((n) => !r.has(key(n))), ...notes.filter((n) => r.has(key(n)))]
}

/** upper bound of a ticket's relayer fee used to recognise ticket-sized notes without asking for the fee (0.01 WHYPE) */
export const TICKET_FEE_BOUND = 10n ** 16n

/**
 * Whether a WHYPE note of `amount` looks like a note that backs (or will back) a buy ticket: exactly a ticket size,
 * or what planTicketInventory proves a ticket on / splits off for one (size + fee, with at most size/10 of change).
 * Used to steer ordinary spends away from such notes when another note fits, also for notes another device of the
 * same seed split off (its reservation lives in that device's store only): no network, no record needed.
 */
export function ticketSizedNote(amount: bigint, sizes: readonly bigint[] = TICKET_SIZES, feeBound = TICKET_FEE_BOUND): boolean {
  return sizes.some((s) => amount >= s && amount <= s + (s * BigInt(TICKET_DEFAULTS.maxChangeShareBps)) / 10_000n + feeBound)
}

export interface FreeNote {
  commitment: Hex
  amount: bigint
}

export type InventoryAction =
  | { type: 'drop'; id: Hex; reason: TicketHealth }
  | { type: 'reprove'; id: Hex; reason: 'refresh' | 'stale' }
  | { type: 'prove'; size: bigint; note: Hex }
  | { type: 'split'; note: Hex; outputs: bigint[] }

/**
 * Background inventory plan for BUY tickets. Inputs: current tickets, the wallet's WHYPE notes that are not
 * reserved, the ticket fee per size (relayer's ticket fee table) and targets. Returns actions; the wallet runs them
 * (one proof at a time, idle CPU) and plans again when notes change.
 *  - expired / spent tickets are dropped; stale or due tickets are re-proved on the SAME note (new root)
 *  - a free note of exactly size+fee (up to size/10 change) becomes a new ticket
 *  - otherwise the largest free note is split by a private transfer into two ticket notes (or one + change)
 *  - never more than maxReserveBps of the WHYPE balance in tickets, and `keepFreeNotes` notes stay untouched (gas)
 */
export function planTicketInventory(o: {
  tickets: TicketRecord[]
  freeWhype: FreeNote[]
  feeOf: (size: bigint) => bigint
  view: ChainView
  targets?: Record<string, number>
  sizes?: readonly bigint[]
  maxReserveBps?: number
  maxChangeShareBps?: number
  keepFreeNotes?: number
  policy?: Partial<TicketPolicy>
}): InventoryAction[] {
  const sizes = o.sizes ?? TICKET_SIZES
  const targets = o.targets ?? DEFAULT_TICKETS_PER_SIZE
  const maxChange = BigInt(o.maxChangeShareBps ?? TICKET_DEFAULTS.maxChangeShareBps)
  const keep = o.keepFreeNotes ?? 1
  const actions: InventoryAction[] = []
  const live: TicketRecord[] = []
  for (const t of o.tickets.filter((x) => x.kind === 'buy' && x.status === 'ready')) {
    const h = ticketHealth(t, o.view, o.policy)
    if (h === 'expired' || h === 'spent') actions.push({ type: 'drop', id: t.id, reason: h })
    else {
      if (h === 'refresh' || h === 'stale') actions.push({ type: 'reprove', id: t.id, reason: h })
      live.push(t)
    }
  }
  const reservedValue = live.reduce((s, t) => s + t.amount, 0n)
  const freeValue = o.freeWhype.reduce((s, n) => s + n.amount, 0n)
  let budget = ((reservedValue + freeValue) * BigInt(o.maxReserveBps ?? TICKET_DEFAULTS.maxReserveBps)) / 10_000n - reservedValue
  // missing tickets, small sizes first (most used, cheapest)
  const missing: bigint[] = []
  for (const size of [...sizes].sort((a, b) => (a < b ? -1 : 1))) {
    const have = live.filter((t) => t.amount === size).length
    for (let i = have; i < (targets[String(size)] ?? 0); i++) missing.push(size)
  }
  let free = [...o.freeWhype].sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0)) // smallest first
  const stillMissing: bigint[] = []
  for (const size of missing) {
    const need = size + o.feeOf(size)
    if (need > budget) continue
    const fit = free.find((n) => n.amount >= need && n.amount - need <= (size * maxChange) / 10_000n)
    if (fit && free.length > keep) {
      actions.push({ type: 'prove', size, note: fit.commitment })
      free = free.filter((n) => n !== fit)
      budget -= need
    } else stillMissing.push(size)
  }
  // splits: a private transfer has 2 outputs -> [ticket note, change]; the change is split again next round
  // (it only exists once the transfer lands). One split per free note per round, largest notes first.
  for (const size of stillMissing) {
    if (free.length <= keep) break
    const big = free[free.length - 1]
    const need = size + o.feeOf(size)
    if (need > budget || big.amount < need) continue
    actions.push({ type: 'split', note: big.commitment, outputs: big.amount > need ? [need, big.amount - need] : [need] })
    budget -= need
    free = free.slice(0, -1)
  }
  return actions
}

/** Round DOWN to `digits` significant digits (12_345_678 -> 12_300_000): sell amounts that do not repeat the buy */
export function roundDownSignificant(x: bigint, digits: number = TICKET_DEFAULTS.sellSigDigits): bigint {
  if (x <= 0n) return 0n
  const len = x.toString().length
  if (len <= digits) return x
  const p = 10n ** BigInt(len - digits)
  return (x / p) * p
}

/**
 * Sell tickets to prove after a buy lands (100% and 50% by default), amounts rounded so they do not equal the buy.
 * `round` picks the rounded amount: default floor to `sigDigits`; the desk passes `roundExitAmount` (privacy.ts), a
 * random pick among nearby round values, because a fixed floor3 of a public buy amount can be predicted and matched.
 */
export function planSellTickets(positionAmount: bigint, fractionsBps: readonly number[] = SELL_FRACTIONS_BPS, sigDigits?: number, round?: (x: bigint) => bigint) {
  const out: { fractionBps: number; amount: bigint; change: bigint }[] = []
  for (const f of fractionsBps) {
    if (f <= 0 || f > 10_000) throw new Error('bad fraction')
    const share = (positionAmount * BigInt(f)) / 10_000n
    const amount = round ? round(share) : roundDownSignificant(share, sigDigits)
    if (amount > 0n) out.push({ fractionBps: f, amount, change: positionAmount - amount })
  }
  return out
}

/**
 * Root-age privacy rule: a ticket proved on a root created right after one of its input
 * notes links the two (e.g. a sell ticket proved right after its buy). Prove only once at least `minInserts` vault
 * inserts happened after the newest input leaf (each insert = 2 leaves); add a random delay on top (UI side).
 */
export function readyToProve(inputLeafIndexes: number[], nextIndex: number, minInserts = 30, leavesPerInsert = 2): boolean {
  const newest = Math.max(...inputLeafIndexes)
  // leaves after the insert that created the newest input; `leavesPerInsert` = the most leaves one insert adds
  // (a vault transaction adds 4), so the count of inserts is never overestimated
  const end = newest - (newest % leavesPerInsert) + leavesPerInsert
  return Math.floor((nextIndex - end) / leavesPerInsert) >= minInserts
}

/** Gas notes the wallet should hold: one per open position with sell tickets, plus `free` for normal transfers */
export const gasNotesNeeded = (openPositions: number, free = 2) => openPositions + free

// ---------------------------------------------------------------- encrypted store (client side only)

const storeKey = (keys: SottoKeys, tag: string) => keccak_256(concatBytes(utf8ToBytes(tag), bigIntToBytes(keys.spendingKey, 32)))

const ser = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? { $n: v.toString() } : v))
const de = <T>(s: string): T => JSON.parse(s, (_, v) => (v && typeof v === 'object' && typeof v.$n === 'string' && Object.keys(v).length === 1 ? BigInt(v.$n) : v))

/** XChaCha20-Poly1305 with a key derived from the spending key (`tag` from DOMAINS). Output: nonce(24) || ct, hex. */
export function encryptStore(keys: SottoKeys, tag: string, value: unknown): Hex {
  const nonce = randomBytes(24)
  const ct = xchacha20poly1305(storeKey(keys, tag), nonce).encrypt(utf8ToBytes(ser(value)))
  return bytesToHex(concatBytes(nonce, ct))
}

export function decryptStore<T>(keys: SottoKeys, tag: string, blob: Hex): T {
  const b = hexToBytes(blob)
  const pt = xchacha20poly1305(storeKey(keys, tag), b.slice(0, 24)).decrypt(b.slice(24))
  return de<T>(new TextDecoder().decode(pt))
}

export const encryptTicketStore = (keys: SottoKeys, tickets: TicketRecord[]) => encryptStore(keys, DOMAINS.ticketStore, { v: 1, tickets })
export const decryptTicketStore = (keys: SottoKeys, blob: Hex): TicketRecord[] =>
  decryptStore<{ v: number; tickets: TicketRecord[] }>(keys, DOMAINS.ticketStore, blob).tickets
