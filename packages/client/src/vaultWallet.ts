/**
 * SottoVaultWallet: the wallet for the multi-asset vault (one shielded pool for every token).
 * Same API as SottoWallet (v1 per-token pools):
 *
 *   const w = new SottoVaultWallet({ keys, publicClient, deployment, indexerUrl, relayerUrl,
 *                                    artifacts: vaultArtifactFiles('/circuits') })   // UltraHonk prover files
 *   w.warmup()                                             // load the prover early (trade screen opened)
 *   await w.balances()                                     // every token, from one tree
 *   await w.deposit(walletClient, USDC, 100_000000n)       // public deposit (proofless shield), sent now
 *   await w.send(USDC, '@alice', 40_000000n)               // private: the token is NOT visible on-chain
 *   await w.withdraw(USDC, 10_000000n)                     // to a FRESH one-time address by default
 *   await w.swap(WHYPE, TOKEN, amount)                     // in-vault trade: never delayed, never split
 *
 * Max privacy (default ON) for money that is public when it enters or leaves the vault:
 *   await w.requestWithdrawal(USDC, 1234_000000n)          // standard parts, random delays, fresh addresses
 *   await w.requestDeposit(walletClient, USDC, amount)     // standard parts; later parts scheduled
 *   await w.scheduled(); await w.cancelScheduled(id)       // the client-side queue (never on a server)
 *   await w.runScheduled({ walletClient })                 // send what is due (timer / chrome.alarms)
 *   w.onPrivacy = (warning) => ui.show(warning)            // structured privacy warnings (privacy.ts)
 *
 * Start-up (the browser / extension just started):
 *   w.start()                                              // prover loads; device cache read; only the delta is synced
 *
 * Speed (click -> inclusion):
 *   w.warm()                                               // relayer keep-alive + ticket store + tree counters (~every 2 s)
 *   await w.tickets.watchToken(MEME)                       // background quotes + pre-built calldata (w.quotes, quoteBook.ts)
 *   const r = await w.buyFast(MEME, 10n ** 17n)            // r.timeline: click .. included .. confirmed (timeline.ts)
 *   const p = w.prepareSend(USDC, '@bob', amount)          // prove while the form is edited (cancel() when it changes)
 *   const s = await p.submit()                             // the click only relays; s.reproved if it had to re-prove
 *   await w.sendTimed(...) / w.withdrawTimed(...)          // send / withdraw with their timeline (Hex variants unchanged)
 * Relayer submits are streamed (one request: sent -> included); progress `{ stage: 'included' }` fires at inclusion,
 * the own-RPC receipt is applied right after (mark `confirmed`). Quote reads: constructor option `quoteClient`.
 *
 * Background upkeep (call at random times, see startBackground / nextMaintenanceDelay):
 *   await w.maintain()   // one step: keep a WHYPE gas note, merge notes so one note covers a typical trade
 *
 * Privacy of the data path: the wallet downloads ALL leaves and ALL nullifiers (identical for every user) and checks
 * them locally; token metadata comes from the indexer's full token list; fees from the relayer's shared fee table. It
 * never asks a server about its own notes, nullifiers or tokens. After its own transaction it inserts the new leaves
 * from the receipt logs at once (no wait for the indexer), so a fresh buy can be sold immediately. That receipt comes
 * from the wallet's OWN RPC, never from the relayer: without it nothing is inserted and the indexer fills in later.
 *
 * Relayer fee: paid from a WHYPE "gas note" whenever the wallet has one that is not needed as a main input, so a
 * private transfer reveals nothing about which token moved. Without a free WHYPE note the fee is taken from the
 * main notes and the token of that transaction becomes visible (progress `fee-visible` + warning FEE_VISIBLE).
 */
import { decodeEventLog, encodeFunctionData, getAddress, isAddressEqual, keccak256, concat, parseAbi, toBytes, type Address, type Hex, type PublicClient, type WalletClient, type LocalAccount } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { SottoKeys, decodePaymentLink, encodeAddress, isAddressString, withPqPubkey, NAMES_UNAVAILABLE, type ShieldedAddress } from './keys'
import { PRODUCT_TAG } from './domains'
import { Note } from './note'
import { VaultTreeCache } from './tree'
import { SyncCache } from './syncCache'
import { buildVaultTransaction, assetOf, vaultProver, type VaultArtifacts, type VaultExtData, type VaultProofArgs } from './vaultTx'
import { IndexerClient, RelayerClient, isRelayerCooldown, type ClientOptions, type IndexedCommitment, type RelayerStatus, type StreamUpdate, type SubmitAnswer, type TokenInfo, type VaultKind } from './clients'
import { OpTimeline, retryReasonOf, type EarlierSpend, type MarkEvent, type OpLike, type Timed } from './timeline'
import { QuoteBook, type QuoteBookEntry, type QuoteBookOptions } from './quoteBook'
import { coalescingFetch } from './quoteCache'
import { PriceGuard, type PriceGuardOptions } from './priceGuard'
import { vaultAbi, vaultExitsAbi, erc20Abi } from './abi'
import { ZERO_VALUE } from './constants'
import { randomField, toHex, bigIntToBytes } from './utils'
import { afterAdapterFee } from './montra'
import { encodeVaultOrder } from './vaultOrder'
import { findBestRoute, type Route, type RouteExecution } from './uniswap'
import { kyberRoute, kyberBuild } from './kyber'
import { launchpadVenueRoutes } from './venues/launchpads'
import { v4TwoHopRoutes } from './venues/twoHopV4'
import { v4PairQuotes } from './venues/v4Pairs'
import { batchedReads, type BatchedReadsOptions } from './rpcBatch'
import type { Recipient } from './wallet'
import {
  defaultPrivacyConfig, splitStandard, randomDelayMs, checkWithdrawal, anonymityWarnings, roundExitAmount, exactAmountWarning,
  type PrivacyConfig, type PrivacyWarning, type DepositRecord,
} from './privacy'
import { WITHDRAW_LABEL } from './branding'
import { OpenActions, proofKey, STORE_WAIT, unusable, type ActionId, type ActionRecord, type OpenAction, type ProofEnd } from './openActions'
import { EncryptedStore, MemoryStore, PrivacyQueue, loadJson, saveJson, type KVStore, type ScheduledItem, type Executor } from './scheduler'
import { TicketDesk, type TicketDeskOptions, type TicketTrade } from './ticketDesk'
import { TICKET_SIZES, ticketSizedNote } from './tickets'
import { QuickTrades, type QuickPrepared, type QuickTradeOptions } from './quickTrade'
import { VAULT_GAS } from './relayFees'
import { FeeGuard, trustedRelayer, isRelayGuardError, type FeeCapOptions } from './relayGuard'
import { assertRouteRecipient, deploymentRouters } from './routeCheck'
import { storeLockName, within, withStoreLock } from './storeMutex'
import { waitReceipt } from './receipt'

/** something an action reads or writes in the store before its hand-over: when the store does not answer, nothing is sent */
const answered = <T>(p: Promise<T>): Promise<T> =>
  within(p, STORE_WAIT.ms).catch((e) => {
    throw e?.waited ? unusable(e) : e
  })

const LAUNCHPAD_ABI = parseAbi([
  'function quoteExactIn(address token, bool buy, uint256 amountIn) view returns (uint256)',
  'function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)',
])

export interface VaultDeployment {
  chainId: number
  hub: Address
  registry: Address
  /** SottoRegistryV2 (ML-KEM key hash of each @name). Unset = @names cannot be paid or registered (clear error) */
  registryV2?: Address
  vault: Address
  vaultSwapAdapter: Address
  WHYPE: Address
  USDC: Address
  v3Quoter?: Address
  /** local / test deployments: the TestLaunchpad that stands in for Montra (never set on mainnet) */
  launchpad?: Address
  /** pre-proved trade tickets; without it buyFast / sellFast use the normal private swap */
  ticketSwapAdapter?: Address
  sessionFundingAdapter?: Address
  /**
   * the relayer address the wallet pays (extData.relayer). Without it, the address the relayer reports must be in
   * the wallet's `relayers` allowlist, else every relayed transaction is refused (RELAYER_NOT_TRUSTED).
   */
  relayer?: Address
  [k: string]: unknown
}

export type VaultProgress =
  | { stage: 'syncing' }
  | { stage: 'merging'; token: Address; step: number; of: number }
  | { stage: 'proving'; token: Address }
  | { stage: 'relaying'; hash?: Hex }
  | { stage: 'approving' | 'depositing'; token: Address; hash?: Hex }
  | { stage: 'route'; description: string; rejected?: string }
  | { stage: 'retrying'; reason: string }
  /** no free WHYPE gas note: this transaction pays the relayer in `token`, which makes the token visible */
  | { stage: 'fee-visible'; token: Address }
  /** a withdrawal / deposit part was put into the client-side queue */
  | { stage: 'scheduled'; item: ScheduledItem }
  /** a large withdrawal was queued on-chain by the vault (24 h exit delay) */
  | { stage: 'exit-queued'; id: number; releaseAt: number }
  /** the relayer sends `amount` wei of native HYPE to the fresh recipient right after the withdrawal (for its gas) */
  | { stage: 'gas-drop'; recipient: Address; amount: bigint }
  /** ticket upkeep in the background (prove / reprove / split / drop) */
  | { stage: 'ticket'; action: string; detail?: string }
  /** a point of an action's click-to-inclusion timeline (timeline.ts) */
  | MarkEvent
  /**
   * the relayer reports the transaction included (a UI can show it as done now). The wallet's own state follows from
   * its own RPC receipt right after (mark `confirmed`); a relayer that lied is caught there (the call then throws).
   */
  | { stage: 'included'; hash: Hex; blockNumber: bigint }

export interface VaultBalance {
  token: Address
  symbol: string
  decimals: number
  balance: bigint
  notes: number
}

/** a line of the wallet's local history (kept on the device, encrypted) */
/**
 * One note this wallet ever owned (spent or not) with the transactions that created and spent it (null where the
 * indexer does not say). For the rewards disclosure (wallet-core rewardsProof.ts): nothing here leaves the wallet unless
 * the user claims.
 */
export interface OwnedNoteRecord {
  note: Note
  createdTx: Hex | null
  createdBlock: number | null
  spent: boolean
  spentTx: Hex | null
  spentBlock: number | null
}

export interface LocalHistoryEntry {
  time: number
  type: 'deposit' | 'send' | 'withdraw' | 'swap' | 'merge'
  token: Address
  amount: string
  hash: Hex
  counterparty?: string
  tokenOut?: Address
}

export interface WithdrawOptions extends RelayOptions {
  /** account index of the fresh address (default: the next unused one) */
  freshIndex?: number
  /**
   * ask the relayer to send a little native HYPE to the recipient for its gas (paid inside the relayer fee, kind
   * `withdraw_gas`). Default: on for fresh one-time addresses (they start with no HYPE, and funding them from a
   * wallet of your own would link the two), off for an address you name.
   */
  gasDrop?: boolean
  /** a background spend (an order fill, upkeep): never takes a gas note back from the user's own prepared trades */
  noPreempt?: boolean
}

export interface RequestPlan {
  token: Address
  parts: { amount: bigint; notBefore: number; recipient?: Address; recipientIndex?: number }[]
  /** what could not be standardized (not sent unless `includeRemainder`) */
  remainder: bigint
  /** extra relayer fees because of the split, in `token` units when known (withdrawals) */
  extraRelayerFees?: bigint
  warnings: PrivacyWarning[]
  group: string
}

const registryAbi = parseAbi([
  'function resolve(string name) view returns ((uint256 notePubkey, bytes32 encryptionKey, address controller))',
  'function register(string name, uint256 notePubkey, bytes32 encryptionKey)',
])
const registryV2Abi = parseAbi([
  'function resolve(string name) view returns ((uint256 notePubkey, bytes32 encryptionKey, bytes32 pqKeyHash, address controller))',
  'function setPqKeyHash(string name, bytes32 pqKeyHash)',
])
const whypeAbi = parseAbi(['function deposit() payable'])
const eventsAbi = [...vaultAbi, ...vaultExitsAbi]
/** do these logs of a receipt show that the vault took every one of `nullifiers`? */
const spendsAll = (logs: readonly unknown[], vault: string, nullifiers: readonly string[]) => {
  const seen = new Set<string>()
  for (const l of logs as { address: string; data: Hex; topics: [Hex, ...Hex[]] }[]) {
    if (l.address.toLowerCase() !== vault.toLowerCase()) continue
    try {
      const e = decodeEventLog({ abi: eventsAbi, data: l.data, topics: l.topics }) as any
      if (e.eventName === 'NewNullifier') seen.add(String(e.args.nullifier).toLowerCase())
    } catch {}
  }
  return nullifiers.every((n) => seen.has(n.toLowerCase()))
}
const ZERO = '0x0000000000000000000000000000000000000000' as Address
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const bytesToHex32 = (b: Uint8Array) => ('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')) as Hex
const overCap = (why: string) => Object.assign(new Error(`more than what was confirmed: ${why}. Nothing was sent.`), { code: 'SPEND_OVER_CAP' })
const isStaleRoot = (e: unknown) => /invalid merkle root/i.test((e as Error)?.message ?? '')
const MAX_PROOF_ATTEMPTS = 3
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const byAmountDesc = (a: Note, b: Note) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0)
const oneTimeKey = () => Number(randomField(4) % 0xfffffff0n)
/** a gas note should pay at least this many relayer fees; below it the wallet tops it up when it can */
const GAS_NOTE_FEES = 20n
const GAS_NOTE_LOW = 3n
/**
 * Standard sizes of the gas note split off a WHYPE deposit (shieldTwo): 0.05 / 0.5 / 5 WHYPE. The split is public, so
 * it is one of these fixed sizes for every client and amount (privacy audit #7: a fee-based or amount-based split,
 * 0.14 / 0.06 in one client and 2/3 : 1/3 in another, fingerprinted the client). The smallest size that covers ten
 * transfer fees at the relayer's (bucketed, same for everyone) fee is used.
 */
export const GAS_NOTE_SIZES = [5n * 10n ** 16n, 5n * 10n ** 17n, 5n * 10n ** 18n] as const

/** how the relayer is paid in one transaction */
interface FeePlan {
  gasInput?: Note // WHYPE note paying `gasFee` (asset stays hidden)
  gasFee: bigint
  fee: bigint // from the main notes (reveals the token)
}

/** a proved spend, not relayed yet */
interface BuiltSpend {
  tx: Awaited<ReturnType<typeof buildVaultTransaction>>
  /** every input note (main inputs + gas note) */
  spent: Note[]
  gasDropTo?: Address
  /** the relayer fee the proof pays: `fee` of `feeToken` (WHYPE from a gas note, else the spent token) for `kind` */
  feeToken: Address
  feeKind: VaultKind
  fee: bigint
  /** leaves of the tree the proof's root was built on */
  leaves: number
}

/** the public fingerprints of one private transaction (they are on chain once it lands) */
export interface SpendFingerprints {
  nullifiers: Hex[]
  commitments: Hex[]
  /**
   * a ticket: the hash of the order's output ciphertext, which is on chain with it. All orders of one ticket share the
   * proof, so the other two cannot tell which of them was executed. Keep it with them
   */
  order?: Hex
}

/** what one user action hands to the relayer (SottoVaultWallet.onRelay), once per submission, right before it */
export interface RelayedSpend {
  /** the action's id (timeline.ts); none for upkeep such as merges */
  op?: string
  /** nullifiers of the wallet's own notes in it: whatever hash a relayer names, only a transaction with them is this one */
  nullifiers: Hex[]
  /** a swap: what the wallet's own quote said it brings */
  quotedOut?: bigint
}

export type SpendOutcome = { status: 'landed'; hash: Hex; blockNumber?: number } | { status: 'dead' } | { status: 'open' }

export interface SendOptions {
  /**
   * awaited when the proof is ready and BEFORE anything is submitted, once per submitted proof (again when a stale proof
   * is made anew): store the fingerprints to learn later what became of it (spendOutcome). Throwing calls the send off.
   */
  beforeRelay?: (a: SpendFingerprints) => Promise<void>
  /** awaited right before a merge of own notes that this call needs first is submitted. Throwing calls the whole call off */
  mayRelay?: () => Promise<void>
  /**
   * earlier transactions of the SAME payment that may still land: this one spends at least one note of every one of them,
   * so that the chain accepts at most one of them all (the proofs this call itself submits always count as well).
   * EARLIER_NOTES_BUSY when that is not possible right now (no other one is made). An entry is the nullifiers of one, or the
   * fingerprints `beforeRelay` gave: then the wallet looks itself, leaves out the ones that can never land any more, and
   * returns the hash of one that did land instead of sending.
   */
  conflictWith?: readonly (readonly Hex[] | SpendFingerprints)[]
  /**
   * with `beforeRelay`: stop waiting when the relayer has not said within this time that it sent the transaction (default
   * 60 s). It may still send it. Without `beforeRelay` there is no limit
   */
  answerMs?: number
  /** refuse (FEE_TOKEN_VISIBLE) instead of paying the relayer fee in the token, which would reveal it */
  noVisibleFee?: boolean
  /** upkeep, not a user's action: proofs of clicks go first, no gas note is taken back from a prepared transaction */
  background?: boolean
  /** refuse (SPEND_OVER_CAP) to pay more than this; see SpendCap */
  cap?: SpendCap
  /**
   * when the user asked for this action (unix ms, default: now). Give the time of the first try to every further try of one
   * call: when another tab made the same action since then, this one is not sent (MADE_ELSEWHERE)
   */
  since?: number
}

/** a call whose transactions are put on record, or that continues an earlier one (send, withdraw, swap, buyFast, sellFast) */
export type RelayOptions = Pick<SendOptions, 'beforeRelay' | 'mayRelay' | 'conflictWith' | 'answerMs' | 'since'>

/** the relayer fees a confirm window showed (spendPreview), all transactions of the call together */
export interface SpendCap {
  feeToken: Address
  fee: bigint
  /** at most this many merges of own notes first */
  merges: number
  /** made from the cached fee table a moment ago: no request for a new one at the click */
  cached?: boolean
}
/** what a swap of at most a typed amount does (swapPlan) */
export interface SwapPlan {
  /** the public amount that is swapped (rounded) */
  amountIn: bigint
  /** the most that leaves the balance of tokenIn: amountIn, and the relayer fee when tokenIn pays it */
  spent: bigint
  cap: SpendCap
}
/** the numbers the user was shown: the swap is made within them or not at all (SPEND_OVER_CAP, BEYOND_LEVEL) */
export interface SwapLimit extends Pick<SwapPlan, 'amountIn' | 'cap'> {
  minOut: bigint
}
const exactly = (l: SwapLimit) => ({ exactIn: true, minOutPer: { out: l.minOut, per: l.amountIn }, cap: l.cap })
/** the relayer fee may rise by this much between the numbers shown and the proof */
const feeRoom = (fee: bigint) => (fee * 120n) / 100n

/** a swap of exactly the amount a confirm window showed */
export interface ExactSwapOptions extends Pick<SendOptions, 'noVisibleFee' | 'cap'> {
  /**
   * amountIn is swapped as it is (the caller rounded it: roundExitAmount) and the fee is paid on top of it
   */
  exactIn?: boolean
  /** the amount the user asked for, when amountIn was made from it: the same one again is the same swap, whatever the fee */
  typed?: bigint
}

/** a send / withdrawal result with its timeline (sendTimed, withdrawTimed, prepared submits) */
export interface TimedHash extends Timed {
  hash: Hex
}

/** a swap / fast trade result with its timeline */
export interface SwapResult extends Timed {
  hash: Hex
  route: Route
  amountIn: bigint
}

/** keepTradeReady options (defaults: UPKEEP_DEFAULTS) */
export interface UpkeepOptions {
  /** WHYPE base units of fees per day, at most (default 0.02 WHYPE) */
  maxFeePerDay?: bigint
  /** the two notes merged are worth at least this many fees (default 10) */
  minValueFees?: number
  /** a token counts as split when its two largest notes cover less than this share of it, in bps (default 9000) */
  coverBps?: number
  /** value of `amount` of a token other than WHYPE / USDC in WHYPE base units (null: unknown, the token is left alone) */
  valueInWhype?: (token: Address, amount: bigint) => Promise<bigint | null>
  now?: number
}

export type UpkeepResult =
  | { action: 'none'; reason: 'busy' | 'no fee quote' | 'daily fee limit reached' | 'trade-ready' }
  | { action: 'merge'; token: Address; hash: Hex; fee: bigint; notes: number }

export const UPKEEP_DEFAULTS = { maxFeePerDay: 2n * 10n ** 16n, minValueFees: 10, coverBps: 9_000 } as const

/**
 * how a fast trade ran: a pre-proved ticket, a swap prepared while the token was on screen (QuickTrades), or the
 * normal private swap with a proof at the click
 */
export type FastTradePath = 'ticket' | 'prepared' | 'fallback'

export type FastTradeResult = SwapResult & {
  viaTicket: boolean
  path: FastTradePath
  /** a prepared swap that had to be proved again at the click (path 'fallback' then; retryReason says why) */
  reproved?: boolean
}

export type PreparedKind = 'send' | 'withdraw' | 'swap'
export type PreparedState = 'preparing' | 'ready' | 'failed' | 'submitting' | 'submitted' | 'cancelled' | 'expired'

/**
 * A transaction proved ahead of the click (prepareSend / prepareWithdraw / prepareSwap): everything up to the relay
 * is done in the background (rounding, privacy warnings, note selection incl. merges, fee plan, route + calldata for
 * swaps, the proof), and its input notes are reserved (other spends, merges and ticket upkeep leave them alone; the
 * balance still shows them) until submit / cancel / expiry. One per form: when the form changes, cancel() the old
 * one and prepare again (the wallet does not do that for you).
 */
export interface Prepared<R> {
  readonly id: string
  readonly kind: PreparedKind
  /** the amount that will leave the notes (rounded for public exits); final once `ready` resolved */
  amountIn: bigint
  /** swaps: the quoted output of the prepared route */
  amountOut?: bigint
  /** swaps: the minimum output the proof enforces (the router order's on-chain minimum) */
  readonly minOut?: bigint
  /** swaps: the prepared route's description */
  readonly route?: string
  /** swaps: unix ms of the quote the route came from */
  readonly quotedAt?: number
  /** swaps prepared with `plan`: the amounts and fees the proof keeps to */
  readonly plan?: SwapPlan
  /** unix ms: after this the reservation ends and submit() prepares again (normal path, `reproved: true`) */
  expiresAt: number
  readonly state: PreparedState
  /** why submit() would prove again right now (local checks only, no network), or undefined */
  check(): string | undefined
  /**
   * why a background refresher should prove it again now (check(), plus: the quote moved beyond half the slippage
   * either way, the root is past 60% of the root history, the expiry is near), or undefined
   */
  stale(): string | undefined
  /** resolves when the proof is ready (rejects if preparing failed; submit() then runs the normal path) */
  readonly ready: Promise<void>
  /**
   * relay it (click). No proof at the click unless the prepared one became invalid (inputs spent, root too old, fee
   * changed, swap deadline near or a better quote, relayer rejected it before sending): then it runs the normal
   * method once, transparently, and reports `reproved: true`. Rejects after cancel() or a second submit().
   * `limit` (swaps): a proof outside it is not relayed; the one made instead keeps to it. `since`: see SendOptions.
   */
  submit(limit?: SwapLimit, o?: Pick<SendOptions, 'since'>): Promise<R & { reproved: boolean; retryReason?: string }>
  /** release the reserved notes; submit() afterwards rejects */
  cancel(): void
}

/** a Prepared whose submit continues an action that already started (fast trades: the click's own timeline) */
type PreparedInternal<R> = Prepared<R> & {
  submitWith(op: OpTimeline, limit?: SwapLimit): Promise<R & { reproved: boolean; retryReason?: string }>
  /** the proved spend once ready (internal: persisted quick swaps) */
  readonly built?: BuiltSpend
  /** a quick swap restored from the device: false until a fresh quote confirmed its quote still holds */
  readonly verified?: boolean
  /** restored quick swaps: wait (bounded) for a fresh quote of this swap, then `verified` */
  verify?(): Promise<void>
  /** quick swaps: what the device keeps of it (encrypted store) to relay it right after a restart */
  snapshot?(): PersistedQuickSwap | undefined
}

/**
 * A ready quick swap kept on the device (EncryptedStore, `quick/v1/<token>:<side>`), so a click right after a browser /
 * extension restart only relays (prepared at most its TTL ago). It spends only this wallet's own notes into this
 * wallet's own output note through a route fixed in the proof, and like every prepared proof it leaves the device only
 * at the click. On restore it is used only when its expiry is not near, every input note is known, unspent and not
 * held by anything else, and (before it counts as ready) a fresh quote confirms its quote moved less than half the
 * slippage. The relayer re-checks root, nullifiers, fee and the router call as for any proof.
 */
export interface PersistedQuickSwap {
  v: 1
  tokenIn: Address
  tokenOut: Address
  /** the amount the swap was asked for (before fee / rounding): the click's fallback proves this again */
  requested: string
  includeFee?: boolean
  sellAll?: boolean
  slippageBps: number
  group?: string
  amountIn: string
  amountOut: string
  minOut: string
  quotedAt: number
  expiresAt: number
  route: { venue: string; description: string }
  /** BuiltSpend: the proof, extData, the input notes (commitments), fee and the tree size of its root */
  built: { tx: string; spent: string[]; feeToken: Address; feeKind: VaultKind; fee: string; leaves: number }
}

/** one fixed key for every kept quick swap (key names are not encrypted: no token address in them) */
const QUICK_STORE = 'quick/v1'
type QuickRecord = PersistedQuickSwap & { amount?: string; bps?: number; posKey?: string }
const quickSlot = (token: Address, side: string) => `${getAddress(token)}:${side}`
/** a restored quick swap is used only with at least this much of its life left */
const QUICK_RESTORE_MIN_LEFT_MS = 45_000
/** a restored quick swap waits at most this long at the click for its first fresh quote */
const QUICK_VERIFY_MS = 4_000
/**
 * a restored quick swap quoted at most this long ago counts as confirmed at once (a page reload, a worker restart): an
 * in-memory one is not re-checked more often (its re-preparation on a moved quote is rate limited to 20 s)
 */
const QUICK_FRESH_QUOTE_MS = 60_000
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? { $b: v.toString() } : v)
const unbig = (_k: string, v: unknown) => (v && typeof v === 'object' && typeof (v as { $b?: unknown }).$b === 'string' && Object.keys(v).length === 1 ? BigInt((v as { $b: string }).$b) : v)

const PREPARED_TTL_MS = 5 * 60_000
const PREPARED_SWAP_TTL_MS = 2 * 60_000
/** a prepared proof is re-made when its root is this close to leaving the vault's root history */
const PREPARED_ROOT_MARGIN = 40
/** a swap uses the QuoteBook's pre-built calldata only with at least this much router deadline left (seconds) */
const PREBUILT_MIN_LEFT_SEC = 60
const treeAbi = parseAbi(['function rootHistorySize() view returns (uint32)'])
/** relayer errors before the send that a fresh proof / route may fix */
const isPreSendRejection = (e: unknown) =>
  !isRelayerCooldown(e) && !isRelayGuardError(e) && /relayer 4\d\d|simulat|revert|merkle root|nullifier|fee|already being relayed/i.test((e as Error)?.message ?? '')
/** a refusal about the input NOTES (in flight elsewhere, spent by another device): a retry must use other notes */
const isNoteRefusal = (e: unknown) => /already being relayed|already spent|nullifier/i.test((e as Error)?.message ?? '')
const sendId = (token: Address, to: ShieldedAddress, amount: bigint): ActionId => ({ kind: 'send', token, with: encodeAddress(to), amounts: [amount] })
const swapId = (tokenIn: Address, tokenOut: Address, ...amounts: (bigint | undefined)[]): ActionId => ({ kind: 'swap', token: tokenIn, with: tokenOut, amounts: amounts.filter((a) => a !== undefined) })
/** how long a transaction the relayer called included is taken for one when the own RPC does not know it */
const CLAIM_MS = 30_000
/** does a proof with these nullifiers spend a note of every earlier one? Then at most one of them can land */
const excludesAll = (nullifiers: readonly string[], earlier: readonly EarlierSpend[]) => {
  const mine = new Set(nullifiers.map((n) => n.toLowerCase()))
  return earlier.every((e) => e.nullifiers.some((n) => mine.has(n.toLowerCase())))
}
/** did the relayer say no before it sent anything? A 5xx, a broken connection or a timeout says nothing about that */
const isRefusal = (e: unknown) => {
  const msg = String((e as Error)?.message ?? e)
  return isRelayerCooldown(e) || /^relayer 4\d\d:/.test(msg) || /^relayer: /.test(msg)
}
/** the same action was tried before, with an error, and that try is on chain */
const isEarlierLanded = (e: unknown) => (e as { code?: unknown })?.code === 'EARLIER_LANDED'
/** an earlier transaction of the action is on chain: the action is done */
class LandedEarlier extends Error {
  constructor(readonly hash: Hex, readonly blockNumber?: number) {
    super('an earlier transaction of this action landed')
  }
}
/** the relayer's simulation found an input already spent on-chain (another device of the same seed spent it) */
const isSpentRefusal = (e: unknown) => /already spent/i.test((e as Error)?.message ?? '')
/**
 * a refusal of the ROUTE (the router call reverts in the relayer's simulation: slippage, partial fill, a route that
 * uses more gas than the swap fee covers, a deadline): the same route would be refused again, so it is skipped for a
 * while (other notes or a new proof would not help)
 */
const isRouteRefusal = (e: unknown) => {
  const m = (e as Error)?.message ?? ''
  return /simulat|revert|gas this transaction uses|deadline|calldata|partial fill|slippage/i.test(m) && !/already spent|nullifier|merkle root|already being relayed|cooldown/i.test(m)
}
/** a route the relayer refused is not used for this pair for this long */
const BAD_ROUTE_MS = 10 * 60_000
/** keepTradeReady: store key of the day's upkeep fees, and the quiet time after a user action */
const UPKEEP_KEY = 'upkeep/v1'
const UPKEEP_QUIET_MS = 30_000
/** a screen that calls warm() counts as open for this long after the call */
const WARM_WINDOW_MS = 10_000
/** while a screen is open, warm() syncs in the background at most this often */
const WARM_SYNC_EVERY_MS = 2_000
/** while a screen is open, a click spends from a sync at most this old without syncing first (see allNotes) */
const CLICK_SYNC_FRESH_MS = 3_000
/** notes refused as in flight / spent are avoided for this long (the indexer catches up meanwhile) */
const SUSPECT_NOTE_MS = 60_000
/** inputs the relayer found already spent that the indexer does not show spent yet: avoided this long (a lagging index) */
const SPENT_SUSPECT_MS = 10 * 60_000

/**
 * A fast trade's ticket attempt failed. If the order reached the relayer and may have been SENT (the relayer reported
 * a hash, or the connection broke without a definite answer), the outcome is unknown: the trade may still land, so the
 * same call must NOT fall back to a second trade (that could buy / sell twice). Returns the error to throw then, or
 * null when the attempt certainly spent nothing (failed before the relayer, a relayer refusal, an on-chain revert).
 */
/** fresh one-time address indexes below this are scannable after a restore (see freshAddress) */
export const FRESH_SCAN_SPACE = 1 << 20
/**
 * Fresh indexes live in per-install LANES: index = lane x FRESH_LANE_SIZE + counter. An install picks a random lane
 * (0 .. FRESH_LANES - 1) the first time it needs one and counts up inside it, so two installs of one seed (extension,
 * site, a bot) only meet when they picked the same lane (1 in 256 per pair), never by stepping onto each other's
 * counters (review round 3 R1).
 */
export const FRESH_LANES = 256
export const FRESH_LANE_SIZE = 4096
/** an index handed out but never submitted is handed out again only after this long (another tab may still use it) */
export const FRESH_REUSE_AFTER_MS = 15 * 60_000

export function ticketOutcomeUnknown(op: Pick<OpTimeline, 'timeline' | 'hash'>, fromMark: number, e: unknown): Error | null {
  if (!op.timeline.slice(fromMark).some((x) => x.mark === 'submitted')) return null
  const msg = String((e as Error)?.message ?? e)
  if (/\breverted\b/i.test(msg)) return null // the order reverted as a whole: nothing was spent
  // a refusal: a 4xx answer, or an explicit error in the relayer's stream before 'sent' ("relayer: ..."). A 5xx (a
  // gateway 502 / 504 in front of the relayer) says nothing about whether it sent: unknown (review round 3 R2)
  if (isRefusal(e) && !op.hash) return null // the relayer answered with a refusal before sending anything
  return Object.assign(
    new Error(`the ticket order reached the relayer and its outcome is unknown${op.hash ? ` (${op.hash})` : ''}: check the transaction / balance before trading again (${msg.slice(0, 160)})`),
    { code: 'OUTCOME_UNKNOWN', ...(op.hash ? { hash: op.hash } : {}), cause: e },
  )
}

/**
 * What an action throws when it ends while something it handed to the relayer may still land, whatever stopped it (a
 * refusal, a lost answer, the price, the fee cap). The message never repeats the one of `cause`.
 */
export interface OutcomeUnknownError extends Error {
  code: 'OUTCOME_UNKNOWN'
  /** what may still land */
  open: SpendFingerprints[]
  /** true: the relayer refused every one of them, false: the answer to at least one was lost */
  refused: boolean
  /** this call handed over nothing: `open` is from an earlier try of the same action */
  repeat?: true
  /** the transaction, when it is known */
  hash?: Hex
  /** unix seconds: the relayer refuses its notes until then (it reverted on chain), so the same action fails until then */
  retryAfter?: number
  cause: unknown
}

export class SottoVaultWallet {
  readonly keys: SottoKeys
  readonly client: PublicClient
  readonly dep: VaultDeployment
  readonly indexer: IndexerClient
  readonly relayer: RelayerClient
  readonly artifacts: VaultArtifacts
  /** privacy policy (max privacy ON by default); change fields freely */
  privacy: PrivacyConfig
  /** encrypted, device-local storage: queue, deposit records, history, fresh-address counter */
  readonly store: KVStore
  readonly queue: PrivacyQueue
  onProgress?: (p: VaultProgress) => void
  onPrivacy?: (w: PrivacyWarning) => void
  private readonly openActions: OpenActions
  /** executors for custom scheduled kinds (e.g. 'fund' for alias / perp funding) */
  readonly executors: Record<string, Executor> = {}

  private rows: IndexedCommitment[] = []
  private scanned = 0
  private owned = new Map<number, Note>() // leaf index -> my note (spent or not)
  private pending = new Set<string>() // commitments of notes in flight (submitted, not yet confirmed)
  private tokenList?: { at: number; byAddr: Map<string, TokenInfo> }
  private meta = new Map<string, { symbol: string; decimals: number }>()
  private live?: { close(): void }
  private bg?: ReturnType<typeof setTimeout>
  /** the vault tree, extended incrementally (tree.ts), restored from the device cache at start-up */
  private treeCache = new VaultTreeCache()
  /** the synced state on this device (syncCache.ts): leaves, nullifiers, this wallet's notes, the tree */
  private readonly syncCache: SyncCache
  private restoring?: Promise<void>
  private syncing?: Promise<void>
  private scanning?: Promise<void>
  private started?: Promise<void>
  private saveTimer?: ReturnType<typeof setTimeout>
  /** the state came from the device cache and was not checked against the indexer and the chain yet */
  private fromCache = false
  /** swap quote proxy (privacy audit #4) and the transport hook used for quotes */
  private readonly quoteProxyUrl?: string
  private readonly quoteFetch?: typeof fetch

  constructor(o: {
    keys: SottoKeys
    publicClient: PublicClient
    deployment: VaultDeployment
    indexerUrl: string
    relayerUrl: string
    artifacts: VaultArtifacts
    onProgress?: (p: VaultProgress) => void
    onPrivacy?: (w: PrivacyWarning) => void
    /** partial privacy config merged over the defaults */
    privacy?: Partial<PrivacyConfig>
    /** publish the ML-KEM key to the key directory at start() (default true: otherwise the address cannot be paid) */
    autoPublishPqKey?: boolean
    /** device storage (chrome.storage / localStorage adapter from scheduler.ts); encrypted with the keys */
    store?: KVStore
    /** transport options for indexer + relayer (custom fetch for Tor / OHTTP / proxy) */
    transport?: ClientOptions
    /** pre-proved trade tickets: stock targets, privacy delay, slippage */
    tickets?: TicketDeskOptions
    /**
     * relayer addresses the wallet may pay when the deployment pins none (`deployment.relayer`); the address the
     * relayer reports must be one of them. Ignored (the pinned one is used) when the deployment has `relayer`.
     */
    relayers?: Address[]
    /**
     * independent cap of every relayer fee (relayGuard.ts): own gas price x gas table x `multiplier` (default 2),
     * absolute ceilings `maxWei` (WHYPE, default 0.05) and `perToken` (default: 5 USDC for the deployment's USDC;
     * other tokens never pay a fee). Above it: RELAYER_FEE_TOO_HIGH.
     */
    feeCap?: FeeCapOptions
    /** how long to wait for the own RPC's receipt of a relayed transaction before leaving it to the indexer (default 20 s) */
    receiptTimeoutMs?: number
    /**
     * cross-context lock for everything that changes the fresh indexes (several tabs / workers on one store): the site wallet
     * passes a Web Lock `sotto-fresh-<wallet>`. Default: the lock of this store and account (storeMutex), in every tab
     */
    freshLock?: <T>(fn: () => Promise<T>) => Promise<T>
    /**
     * swap quotes (KyberSwap routes / build, Montra token lookups) through this server (services/bridge-keeper
     * `/v1/swap/*`): the third parties see our server's IP, not the user's, next to amounts that become public in
     * the swap (privacy audit #4). Unset = direct calls (fallback). They use `transport.fetch` when given.
     */
    quoteProxyUrl?: string
    /**
     * client for EVERY on-chain read of route quoting (quoteRoutes: Uniswap / Montra / launchpad / v4 quoters).
     * Default: publicClient. Wallets should pass the keeper's read-only quote RPC, so the user's IP never reaches the
     * public RPC next to the pair and amount of a coming swap:
     *   createPublicClient({ transport: http(quoteRpcUrl(keeperUrl), { batch: true }) })
     * The proxy accepts only eth_chainId / eth_blockNumber / eth_getCode / eth_call with to, data|input, from, gas,
     * value (what viem readContract / simulateContract / multicall send) and NO state override: the one quote that
     * needs an override (montraRoutes.ts quoteMontraVia, Montra launches quoted in KNTQ / MONTRA + direct Ramses v3)
     * is refused there and that venue then yields no route (KyberSwap still covers those pools).
     */
    quoteClient?: PublicClient
    /**
     * independent price check of the route a swap / ticket order is built for (priceGuard.ts, security review 3 M-3):
     * on by default whenever `quoteClient` is not `publicClient` (quotes come through the keeper); its reads go through
     * `publicClient` (the user's own RPC) at fixed reference amounts. false = off.
     */
    priceGuard?: false | Partial<Omit<PriceGuardOptions, 'quote' | 'whype' | 'usdc'>>
    /**
     * the price check's ladder reads, sent as Multicall3 aggregates on `publicClient` (rpcBatch.ts: the public RPC
     * refuses bursts of single calls). Default on; false = one eth_call per read as before.
     */
    priceReadsBatched?: false | BatchedReadsOptions
    /** background quote book (w.quotes): refresh / max age / concurrency / slippage of pre-built executions */
    quoteBook?: QuoteBookOptions
    /** quick trades (w.quick): prepared quick buy / sell per visible token, rate limit, TTL */
    quick?: QuickTradeOptions
  }) {
    if (!o.deployment.vault) throw new Error('deployment has no vault')
    this.keys = o.keys
    this.client = o.publicClient
    this.quoteClient = o.quoteClient ?? o.publicClient
    this.dep = o.deployment
    this.indexer = new IndexerClient(o.indexerUrl, o.transport)
    this.relayer = new RelayerClient(o.relayerUrl, o.transport)
    this.artifacts = o.artifacts
    this.onProgress = o.onProgress
    this.onPrivacy = o.onPrivacy
    this.privacy = { ...defaultPrivacyConfig({ WHYPE: o.deployment.WHYPE, USDC: o.deployment.USDC }), ...(o.privacy ?? {}) }
    this.autoPublishPqKey = o.autoPublishPqKey !== false
    const enc = new EncryptedStore(o.store ?? new MemoryStore(), o.keys)
    this.store = enc
    this.syncCache = new SyncCache(enc, o.deployment.vault)
    this.queue = new PrivacyQueue(this.store)
    this.openActions = new OpenActions(this.store, enc.scope)
    this.listLock = (key) => storeLockName(key, enc.scope, enc)
    this.relayers = o.relayers ?? []
    this.receiptTimeoutMs = o.receiptTimeoutMs ?? 20_000
    this.crossFresh = o.freshLock ?? ((fn) => withStoreLock(this.listLock('fresh'), fn))
    this.quoteProxyUrl = o.quoteProxyUrl || undefined
    // identical quote GETs at the same moment (KyberSwap routes, Montra lookups) share one request (quoteCache.ts)
    const qf = o.transport?.fetch
    this.quoteFetch = coalescingFetch(qf ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a)))
    this.feeGuard = new FeeGuard({
      client: this.client, whype: this.dep.WHYPE, usdc: this.dep.USDC, gas: VAULT_GAS, cap: o.feeCap,
      usdcDecimals: () => (this.usdcDecimals ??= this.client.readContract({ address: this.dep.USDC, abi: erc20Abi, functionName: 'decimals' })
        .then(Number)
        .catch((e) => { this.usdcDecimals = undefined; throw e })),
    })
    if (o.priceGuard !== false && this.quoteClient !== this.client) {
      // the user's own RPC, its simultaneous reads sent as Multicall3 aggregates (rpcBatch.ts); same answers
      const pc = o.priceReadsBatched === false ? this.client : batchedReads(this.client, o.priceReadsBatched || {})
      this.priceGuard = new PriceGuard({
        whype: this.dep.WHYPE, usdc: this.dep.USDC, ...(o.priceGuard ?? {}),
        quote: async (tokenIn, tokenOut, net) => {
          const [rs, v4] = await Promise.all([
            this.onChainRoutes(pc, tokenIn, tokenOut, net, true),
            // plain v4 pools of the pair (often paired with native HYPE: UBTC, stocks, ...) found and quoted on chain;
            // the pools found are kept in the encrypted store, later readings scan only the blocks since (v4Pairs.ts)
            this.dep.chainId === 99901
              ? v4PairQuotes({ client: pc, tokenIn, tokenOut, amountIn: net, whype: this.dep.WHYPE, store: this.store }).catch(() => new Map<string, bigint>())
              : new Map<string, bigint>(),
          ])
          return new Map([...rs.map((r) => [`${r.venue}:${r.description}`, r.amountOut] as [string, bigint]), ...v4])
        },
      })
    }
    this.quotes = new QuoteBook({
      routes: (tokenIn, tokenOut, amountIn, adapter) => {
        // a watched pair: keep its independent price reading warm so the click does not wait for it
        this.priceGuard?.prefetch(tokenIn, tokenOut)
        return this.quoteRoutes(tokenIn, tokenOut, amountIn, adapter)
      },
      execution: (route, minOut, adapter, deadline, slip) => this.routeExecution(route, minOut, adapter, deadline, slip),
      adapter: (kind) => (kind === 'ticket' ? this.dep.ticketSwapAdapter : this.dep.vaultSwapAdapter),
    }, o.quoteBook)
    this.tickets = new TicketDesk({
      keys: this.keys, client: this.client, chainId: this.dep.chainId, vault: this.dep.vault, whype: this.dep.WHYPE,
      adapter: this.dep.ticketSwapAdapter,
      relayer: this.relayer, indexer: this.indexer, artifacts: this.artifacts, store: this.store,
      // notes reserved by a prepared transaction are not offered to ticket upkeep
      allNotes: () => this.allNotes().then((r) => ({ ...r, notes: this.free(r.notes) })),
      fee: (token, kind) => this.fee(token, kind),
      relaySubmit: (submit, commitments, nullifiers, op, proof) => this.relayCore(submit, commitments, nullifiers, op, proof),
      tree: (leaves) => this.treeCache.treeFor(leaves),
      quotes: this.quotes,
      splitNote: (note, first) => this.splitNote(note, first),
      routes: (tokenIn, tokenOut, amountIn, adapter) => this.quoteRoutes(tokenIn, tokenOut, amountIn, adapter),
      execution: (route, minOut, adapter, deadline, slip) => this.routeExecution(route, minOut, adapter, deadline, slip),
      progress: (p) => this.emit(p),
    }, { baseTokens: [this.dep.WHYPE, ...(this.dep.USDC ? [this.dep.USDC] : [])], ...(o.tickets ?? {}) })
    this.quick = new QuickTrades({
      whype: this.dep.WHYPE,
      prepareSwap: (tokenIn, tokenOut, amountIn, x) => this.prepareSwap(tokenIn, tokenOut, amountIn, x) as PreparedInternal<SwapResult>,
      // ready quick swaps are kept on the device: a restart within their TTL starts with them (see PersistedQuickSwap)
      persist: (token, side, p, meta) => {
        const s = (p as PreparedInternal<SwapResult>).snapshot?.()
        if (!s) return
        const rec = { ...s, ...(meta.amount !== undefined ? { amount: meta.amount.toString() } : {}), ...(meta.bps !== undefined ? { bps: meta.bps } : {}), ...(meta.posKey !== undefined ? { posKey: meta.posKey } : {}) }
        void this.quickRecords((m) => void (m[quickSlot(token, side)] = rec))
      },
      forget: (token, side) => void this.quickRecords((m) => void delete m[quickSlot(token, side)]),
      restore: (token, side, want) => this.restoreQuick(token, side, want),
      position: (token) => {
        const ns = this.localNotes(token)
        // leaves downloaded but not decrypted yet may hold a new note of this token: decrypt them for the next look
        if (this.scanned < this.rows.length) void this.scan().catch(() => {})
        return { balance: ns.reduce((s, n) => s + n.amount, 0n), key: ns.map((n) => n.commitment.toString()).sort().join(',') }
      },
      leftoverOnly: async (token, balance) => {
        if (!this.privacy.roundPublicExits) return false
        const dust = await this.leftoverOf(token)
        return dust > 0n && balance <= dust
      },
      watch: (keys) => this.quotes.watch(keys),
      unwatch: (keys) => this.quotes.unwatch(keys),
    }, o.quick)
  }

  /**
   * quick trades (option F): one swap proved ahead per direction for the token on screen, used by buyFast / sellFast
   * when no ticket is ready (quickTrade.ts)
   */
  readonly quick: QuickTrades

  /** pre-proved trade tickets */
  readonly tickets: TicketDesk
  /** background quotes + pre-built router calldata for the click path (quoteBook.ts) */
  readonly quotes: QuoteBook
  /** on-chain reads of route quoting (constructor option `quoteClient`, default publicClient) */
  readonly quoteClient: PublicClient
  /** independent check of quoted routes through publicClient (undefined when quotes already come from it) */
  readonly priceGuard?: PriceGuard
  /** notes reserved by prepared transactions (commitment strings): no other spend uses them */
  private prepReserved = new Set<string>()
  /**
   * who holds each reserved note: `<group>#<id>` of a prepared transaction (group '' = none). Two prepared
   * transactions of the same group (the quick buy and quick sell of one token) may share a note (the WHYPE gas note):
   * only one of them is ever relayed, the other one then sees the note spent and is proved again.
   */
  private prepOwners = new Map<string, Set<string>>()
  /** notes the relayer just refused as in flight / spent (another device, a lagging view): avoided for a minute */
  private suspect = new Map<string, number>()
  /** told of everything right before it is handed to the relayer (the public SDK binds receipts to its trades with it); throwing calls it off */
  onRelay?: (e: RelayedSpend) => void

  /** prepared transactions by owner: a user's action may take back a WHYPE gas note a background preparation holds */
  private prepCancel = new Map<string, () => void>()

  private reserveNotes(keys: string[], owner: string) {
    for (const k of keys) {
      let o = this.prepOwners.get(k)
      if (!o) this.prepOwners.set(k, (o = new Set()))
      o.add(owner)
      this.prepReserved.add(k)
    }
  }

  private releaseNotes(keys: string[], owner: string) {
    for (const k of keys) {
      const o = this.prepOwners.get(k)
      o?.delete(owner)
      if (!o?.size) {
        this.prepOwners.delete(k)
        this.prepReserved.delete(k)
      }
    }
  }

  /** reserved by a prepared transaction outside `group` (a group's own members may share notes) */
  private heldByOthers(k: string, group?: string): boolean {
    if (!this.prepReserved.has(k)) return false
    if (group === undefined) return true
    for (const o of this.prepOwners.get(k) ?? []) if (!o.startsWith(`${group}#`)) return true
    return false
  }
  /** independent relayer fee cap (relayGuard.ts) */
  readonly feeGuard: FeeGuard
  private readonly relayers: Address[]
  private readonly receiptTimeoutMs: number
  private usdcDecimals?: Promise<number>

  /**
   * Load the prover (bb.js WASM, circuit, verification key, SRS) now, so the next send/swap only pays for the
   * proof itself. Call it when a send or trade screen opens; it is shared and loads once.
   */
  async warmup(): Promise<void> {
    const p = await vaultProver(this.artifacts)
    await (p as { warmup?: () => Promise<void> }).warmup?.()
  }

  /**
   * Bring the wallet up right after it is created / unlocked (browser or extension start): the prover starts loading,
   * the synced state is read from the device cache (syncCache.ts) and only what is new since the last run is synced.
   * Resolves when the notes are known (rejects on a sync failure; calling again retries). Idempotent. Background
   * preparations (quick trades, prepared forms) may start from the cached state before it resolves.
   */
  start(o: { warmup?: boolean } = {}): Promise<void> {
    if (!this.started) {
      // `warmup: false`: the caller loads its prover itself (an MV3 worker: bb.js in the worker is loaded at the first
      // proof; the offscreen document is warmed by the extension)
      if (o.warmup !== false) void this.warmup().catch(() => {})
      const s = this.allNotes().then(() => {})
      this.started = s
      // the ML-KEM key into the key directory (once), so the address can be paid; never blocks the start
      if (this.autoPublishPqKey) void this.ensurePqKeyPublished()
      s.catch(() => {
        if (this.started === s) this.started = undefined
      })
    }
    return this.started
  }

  /** the state is ready for background work: restored from the device cache, or synced */
  get stateKnown(): boolean {
    return this.rows.length > 0 && this.scanned === this.rows.length && !this.scanning
  }

  /** read the device cache once (before the first sync); nothing when there is none or it does not check out */
  private restore(): Promise<void> {
    return (this.restoring ??= (async () => {
      if (this.rows.length) return
      const r = await this.syncCache.load(this.keys).catch(() => null)
      if (!r || this.rows.length) return
      this.rows = r.leaves.map((commitment, index) => ({ index, commitment, encryptedOutput: '0x' }))
      this.scanned = this.rows.length
      for (const n of r.notes) this.owned.set(n.index!, n)
      if (!this.indexer.restoreNullifiers(this.vault, r.nullifiers)) {
        // a stream was downloaded meanwhile: the cached rows are left out
        this.resetSync()
        return
      }
      this.treeCache = r.tree
      this.fromCache = true
      this.savedWhat = `${r.leaves.length}:${r.nullifiers.length}:${r.notes.map((x) => x.index).join(',')}`
    })())
  }

  /** write the synced state to the device cache now (also done a few seconds after each sync) */
  async saveSync(): Promise<void> {
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    // a state not yet checked against the indexer / chain is not written back
    if (this.fromCache || this.syncing) return this.scheduleSave()
    await this.scan()
    const n = this.scanned
    if (!n || n !== this.rows.length) return
    const leaves = this.rows.slice(0, n).map((r) => BigInt(r.commitment))
    await this.treeCache.extend(leaves)
    // only notes not spent yet are kept (spent ones never come back; a restart then hashes only the live ones)
    const mine = [...this.owned.values()].filter((x) => x.index !== null && x.index < n)
    const spent = this.indexer.spentLocal(this.vault, mine.map((x) => toHex(x.nullifier)))
    const notes = mine.filter((_, i) => !spent[i])
    const nullifiers = this.indexer.nullifierValues(this.vault)
    // nothing new since the last save: nothing written (a sync runs before most actions)
    const what = `${n}:${nullifiers.length}:${notes.map((x) => x.index).join(',')}`
    if (what === this.savedWhat) return
    await this.syncCache.save({ tree: this.treeCache, leaves: n, nullifiers, notes })
    this.savedWhat = what
  }

  /** what the last save wrote (leaves, nullifiers, live notes) */
  private savedWhat?: string

  private scheduleSave(ms = 3_000) {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.saveSync().catch(() => {})
    }, ms)
    ;(this.saveTimer as { unref?: () => void }).unref?.()
  }

  /** the restored history continues the chain: the root of every leaf known now is a root the vault knows */
  private async checkCachedRoot() {
    try {
      const n = this.rows.length
      const root = this.treeCache.treeFor(this.rows.map((r) => BigInt(r.commitment))).root
      const known = await this.client.readContract({ address: this.vault, abi: vaultAbi, functionName: 'isKnownRoot', args: [toHex(BigInt(root))] })
      if (known === false && this.rows.length >= n) {
        // the cached history is not the chain's: everything again from the indexer
        this.resetSync(true)
        await this.sync()
      }
    } catch {}
  }

  private emit(p: VaultProgress) {
    this.onProgress?.(p)
  }

  private warn(w: PrivacyWarning) {
    this.onPrivacy?.(w)
  }

  /** a new action timeline whose marks go out as progress `{ stage: 'mark' }` */
  private newOp(kind: string): OpTimeline {
    return new OpTimeline(kind, (e) => this.emit(e))
  }

  /** without the notes a prepared transaction reserved (`group`: except the ones only that group holds) */
  private free(notes: Note[], group?: string): Note[] {
    const now = Date.now()
    for (const [k, until] of this.suspect) if (until <= now) this.suspect.delete(k)
    if (!this.prepReserved.size && !this.suspect.size) return notes
    return notes.filter((n) => {
      const k = n.commitment.toString()
      return !this.heldByOthers(k, group) && !this.suspect.has(k)
    })
  }

  /** notes(token) for spending: without notes reserved by prepared transactions */
  private async spendable(token: Address, group?: string, o: { cached?: boolean } = {}): Promise<{ notes: Note[]; all: Note[]; leaves: bigint[] }> {
    const r = await this.notes(token, o)
    return { notes: this.free(r.notes, group), all: this.free(r.all, group), leaves: r.leaves }
  }

  /**
   * this wallet's unspent notes of `token` from what it already knows (no sync, no network): for background checks
   * such as "did the position change since the quick sell was prepared"
   */
  localNotes(token: Address): Note[] {
    const a = assetOf(token)
    return this.localUnspent((n) => n.asset === a)
  }

  private localUnspent(which: (n: Note) => boolean = () => true): Note[] {
    const mine = [...this.owned.values()].filter((n) => which(n) && !this.pending.has(n.commitment.toString()))
    const spent = this.indexer.spentLocal(this.vault, mine.map((n) => toHex(n.nullifier)))
    return mine.filter((_, i) => !spent[i])
  }

  /** the local balance of `token` (localNotes, no network) */
  localBalance(token: Address): bigint {
    return this.localNotes(token).reduce((s, n) => s + n.amount, 0n)
  }

  /**
   * Pairs on screen (a list row, a token page, a swap form's chosen pair): read their independent price ladder now,
   * in the background, so a click on them does not wait for it (priceGuard.ts; one pair at a time, behind quotes
   * and clicks; a reading younger than 30 s is not read again). The reads carry the pair and the fixed ladder, never
   * an amount. Call again while they stay on screen. No price check (priceGuard false): nothing to do.
   */
  watchPrices(pairs: readonly (readonly [Address, Address])[]): void {
    if (!this.priceGuard) return
    for (const [a, b] of pairs.slice(0, 16)) if (!isAddressEqual(a, b)) this.priceGuard.prefetch(a, b, { background: true })
  }

  /**
   * Keep the click path warm: the relayer's keep-alive connection (RelayerClient.warm), the ticket store and the
   * vault tree counters (TicketDesk.warm). Call when a trade / send screen opens and every ~2 s while it is open.
   */
  async warm(): Promise<void> {
    const now = Date.now()
    this.warmUntil = now + WARM_WINDOW_MS
    // the prover is loaded once a trade / send screen is open (not at the click: 0.3-1.1 s in a service worker)
    this.warmedUp ??= this.warmup().catch(() => { this.warmedUp = undefined })
    // leaves + nullifiers kept current in the background while the screen is open: the click does not sync first
    // (one sync = RPC + indexer round trips, 0.6-1.8 s measured from Europe), and the indexer connection stays warm
    if (now - this.lastSyncAt >= WARM_SYNC_EVERY_MS) void this.sync().catch(() => {})
    await this.tickets.warm().catch(() => {})
  }

  /** warm() was called within WARM_WINDOW_MS (a trade / send screen is open) */
  private warmUntil = 0
  /** end of the last complete sync */
  private lastSyncAt = 0
  private warmedUp?: Promise<void>

  get vault() {
    return this.dep.vault
  }

  // ---------------------------------------------------------------- sync (everyone downloads the same data)

  /** keep leaves and nullifiers updated from the indexer's push stream (same stream for every client) */
  startLiveSync(o: { onError?: (e: unknown) => void } = {}) {
    if (this.live) return
    this.live = this.indexer.stream((u: StreamUpdate) => this.applyStream(u), o)
  }

  stopLiveSync() {
    this.live?.close()
    this.live = undefined
  }

  private applyStream(u: StreamUpdate) {
    const v = this.vault.toLowerCase()
    for (const c of u.commitments ?? []) {
      if (c.pool.toLowerCase() === v && c.index === this.rows.length) this.rows.push(c)
    }
    const ns = (u.nullifiers ?? []).filter((n) => n.pool.toLowerCase() === v)
    if (ns.length) this.indexer.addNullifiers(this.vault, ns)
  }

  /**
   * bring leaves (checked against the on-chain count) and nullifiers up to date. Concurrent callers share one sync.
   * After a restart the device cache is read first (only the delta is downloaded; the cached history is checked
   * against the indexer: its last leaf / nullifier is downloaded again and must match).
   */
  sync(): Promise<void> {
    if (!this.syncing) {
      const s = this.syncNow().finally(() => {
        if (this.syncing === s) this.syncing = undefined
      })
      this.syncing = s
    }
    return this.syncing
  }

  private async syncNow(): Promise<void> {
    const nextIndex = async () => Number(await this.client.readContract({ address: this.vault, abi: vaultAbi, functionName: 'nextIndex' }))
    // the on-chain count is read while the device cache is read, and (after a restart) the cached history's last leaf
    // is downloaded again (it must match) while that count is still on its way
    const first = nextIndex()
    first.catch(() => {})
    await this.restore()
    this.emit({ stage: 'syncing' })
    const cached = this.fromCache
    const overlap = cached && this.rows.length ? this.indexer.commitments(this.vault, this.rows.length - 1) : undefined
    overlap?.catch(() => {})
    let onchain = await first
    // leaves inserted from our own receipt (or the stream) can be ahead of a lagging RPC node: wait for it briefly
    for (let i = 0; this.rows.length > onchain && i < 10; i++) {
      await sleep(300)
      onchain = await nextIndex()
    }
    // a cache ahead of the chain is not the chain's history: start over
    if (cached && this.rows.length > onchain) this.resetSync(true)
    let rows = this.rows
    if (cached && this.fromCache && rows.length) {
      const got = await overlap!
      if (got[0] && BigInt(got[0].commitment) === BigInt(rows[rows.length - 1].commitment)) rows = rows.concat(got.slice(1))
      else {
        this.resetSync(true)
        rows = this.rows
      }
    }
    for (let i = 0; rows.length < onchain && i < 60; i++) {
      rows = rows.concat(await this.indexer.commitments(this.vault, rows.length))
      if (rows.length < onchain) await sleep(1000)
    }
    // the indexer answered after the count was read: a leaf that landed in between (any user's transaction, blocks
    // are ~0.1 s) is already in its answer. Read the count again before calling the indexer stale (that used to throw
    // and clear the synced state: balances and quick trades read during the full re-sync were partial); leaves the
    // wallet's RPC node does not show yet (a lagging node) are left for the next sync
    for (let i = 0; rows.length > onchain && i < 10; i++) {
      onchain = await nextIndex()
      if (rows.length > onchain) await sleep(300)
    }
    if (rows.length > onchain && rows.length && BigInt(rows[onchain]?.index ?? -1) === BigInt(onchain)) rows = rows.slice(0, onchain)
    if (rows.length > onchain || (rows.length === onchain && rows.length && BigInt(rows[rows.length - 1].index) !== BigInt(onchain - 1))) {
      this.resetSync()
      throw new Error('indexer data does not match the chain (stale indexer)')
    }
    if (rows.length < onchain) {
      this.rows = rows
      throw new Error(`indexer is behind (${rows.length}/${onchain})`)
    }
    this.rows = rows
    await this.indexer.syncNullifiers(this.vault, { verify: cached && this.fromCache })
    if (cached && this.fromCache) {
      this.fromCache = false
      void this.checkCachedRoot()
    }
    this.scheduleSave()
    this.lastSyncAt = Date.now()
  }

  /** forget the synced state (`all`: also the nullifier stream and the device cache: a full sync follows) */
  private resetSync(all = false) {
    this.lastSyncAt = 0
    this.rows = []
    this.scanned = 0
    this.owned.clear()
    this.treeCache.reset()
    if (all) {
      this.fromCache = false
      this.indexer.resetNullifiers(this.vault)
      void this.syncCache.clear().catch(() => {})
    }
  }

  /** try-decrypt only the leaves not seen yet (yields to the event loop every ~30 ms: a cold start decrypts thousands) */
  private scan(): Promise<void> {
    if (this.scanned >= this.rows.length && !this.scanning) return Promise.resolve()
    this.scanning ??= (async () => {
      let since = Date.now()
      while (this.scanned < this.rows.length) {
        const i = this.scanned
        const r = this.rows[i]
        if (r.encryptedOutput !== '0x' && BigInt(r.commitment) !== ZERO_VALUE) {
          const n = Note.tryDecrypt(this.keys, r.encryptedOutput, BigInt(r.commitment), r.index, r.shieldAmount ? BigInt(r.shieldAmount) : undefined)
          if (n && n.amount > 0n && n.asset !== undefined) this.owned.set(r.index, n)
        }
        this.scanned = i + 1
        if (Date.now() - since > 30) {
          await sleep(0)
          since = Date.now()
        }
      }
    })().finally(() => {
      this.scanning = undefined
    })
    return this.scanning
  }

  /**
   * Sync and return ALL this wallet's unspent notes, every token, largest first. `cached`: background work
   * (preparations) does not wait for a sync that is already running (the start-up delta): it uses what is known (the
   * device cache, the last sync); a proof made on it is checked again before it is relayed (spent inputs, root age).
   */
  async allNotes(o: { cached?: boolean } = {}): Promise<{ notes: Note[]; leaves: bigint[] }> {
    if (o.cached && this.syncing) await this.restore()
    // a screen is open (warm()) and synced it moments ago: no sync on the click path. A note spent elsewhere in the
    // last seconds is refused by the relayer's checks before anything is sent, and the spend is made again after a
    // resync (afterRefusal / resyncSpent); own transactions are applied from their receipts at once
    const fresh = Date.now() < this.warmUntil && Date.now() - this.lastSyncAt < CLICK_SYNC_FRESH_MS && this.rows.length > 0 && !this.syncing
    if (!fresh && !(o.cached && this.syncing && this.rows.length)) await this.sync()
    await this.scan()
    if (this.claimed.size) void this.checkClaimed(CLAIM_MS)
    const mine = [...this.owned.values()].filter((n) => !this.pending.has(n.commitment.toString()))
    const spent = this.indexer.spentLocal(this.vault, mine.map((n) => toHex(n.nullifier))) // synced just above
    const notes = mine.filter((_, i) => !spent[i]).sort(byAmountDesc)
    return { notes, leaves: this.rows.map((r) => BigInt(r.commitment)) }
  }

  /** unspent notes of one token, largest first (`cached`: see allNotes) */
  async notes(token: Address, o: { cached?: boolean } = {}): Promise<{ notes: Note[]; all: Note[]; leaves: bigint[] }> {
    const { notes, leaves } = await this.allNotes(o)
    const a = assetOf(token)
    return { notes: notes.filter((n) => n.asset === a), all: notes, leaves }
  }

  async balance(token: Address): Promise<bigint> {
    return (await this.notes(token)).notes.reduce((s, n) => s + n.amount, 0n)
  }

  /** private balance of every token held, from one sync */
  async balances(): Promise<VaultBalance[]> {
    const { notes } = await this.allNotes()
    const by = new Map<string, { balance: bigint; notes: number }>()
    for (const n of notes) {
      const t = n.token!
      const b = by.get(t) ?? { balance: 0n, notes: 0 }
      b.balance += n.amount
      b.notes++
      by.set(t, b)
    }
    const out: VaultBalance[] = []
    for (const [token, b] of by) out.push({ token: getAddress(token), ...(await this.tokenMeta(token as Address)), ...b })
    return out
  }

  /**
   * Every note this wallet ever owned, spent or not, with where it was created and spent (rewards claims: the wallet
   * shows which of the vault's transactions are its own, wallet-core rewardsProof.ts). Syncs first.
   */
  async noteHistory(): Promise<OwnedNoteRecord[]> {
    await this.allNotes()
    const mine = [...this.owned.values()].filter((n) => n.index !== null && n.asset !== undefined)
    const spends = await this.indexer.nullifierTxs(this.vault, mine.map((n) => toHex(n.nullifier)))
    const missing = mine.filter((n) => !this.rows[n.index!]?.tx).map((n) => n.index!)
    const looked = missing.length ? await this.indexer.commitmentTxs(this.vault, missing) : new Map<number, { block: number | null; tx: string | null }>()
    return mine.map((note, i) => {
      const row = this.rows[note.index!]
      const c = row?.tx ? { tx: row.tx, block: row.block ?? null } : (looked.get(note.index!) ?? { tx: null, block: null })
      const s = spends[i]
      return {
        note,
        createdTx: (c.tx as Hex | null) ?? null,
        createdBlock: c.block ?? null,
        spent: !!s,
        spentTx: (s?.tx as Hex | null | undefined) ?? null,
        spentBlock: s ? s.block || null : null,
      }
    })
  }

  /**
   * A proof that this wallet holds `notes` NOW (1 or 2 unspent notes of one token), bound to `bind` (extData.recipient):
   * a vault JoinSplit that moves them into one new note of this wallet, with no amount leaving and no fee. It is NEVER
   * sent: the rewards attestation checks it with the vault's own `verifyProof` (eth_call), which shows that whoever made
   * it has the notes' key and that the nullifiers it carries (unspent on chain) are theirs. Were it ever sent, it would
   * only merge the notes into one note of this wallet.
   */
  async proveHolding(notes: Note[], bind: Address): Promise<{ args: VaultProofArgs; extData: VaultExtData }> {
    if (notes.length < 1 || notes.length > 2) throw new Error('a holding proof takes 1 or 2 notes')
    const asset = notes[0].asset
    if (asset === undefined || notes.some((n) => n.asset !== asset || n.amount <= 0n)) throw new Error('a holding proof takes notes of one token')
    const token = notes[0].token!
    const { leaves } = await this.allNotes()
    const total = notes.reduce((s, n) => s + n.amount, 0n)
    // the shared incremental tree is read synchronously by buildVaultTransaction: nothing awaited in between
    const tx = await buildVaultTransaction({
      tree: this.treeCache.treeFor(leaves), token, inputs: [...notes],
      outputs: [new Note({ owner: this.keys, amount: total, asset })],
      recipient: bind, owner: this.keys, artifacts: this.artifacts, priority: 'click',
    })
    return { args: tx.args, extData: tx.extData }
  }

  /** the indexer's full token list (same for everyone), refreshed every minute */
  private async tokens(): Promise<Map<string, TokenInfo>> {
    if (!this.tokenList || Date.now() - this.tokenList.at > 60_000) {
      try {
        const list = await this.indexer.tokens()
        this.tokenList = { at: Date.now(), byAddr: new Map(list.map((t) => [t.token.toLowerCase(), t])) }
      } catch {
        this.tokenList ??= { at: 0, byAddr: new Map() }
      }
    }
    return this.tokenList.byAddr
  }

  private async tokenMeta(token: Address) {
    const k = token.toLowerCase()
    const c = this.meta.get(k)
    if (c) return c
    // from the full list first: asking an RPC for the symbol of each token we hold would tell it what we hold
    const t = (await this.tokens()).get(k)
    let m = t && t.symbol !== '?' ? { symbol: t.symbol, decimals: t.decimals } : { symbol: '?', decimals: 18 }
    if (!t) {
      try {
        const [symbol, decimals] = await Promise.all([
          this.client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
          this.client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
        ])
        m = { symbol: symbol as string, decimals: Number(decimals) }
      } catch {}
    }
    this.meta.set(k, m)
    return m
  }

  /**
   * '@name', a `sotto1…` address (or payment link) or a decoded address -> the recipient, with its ML-KEM key: from
   * the address / link itself, else from the key directory, always checked against the address's key hash.
   */
  async resolve(to: Recipient): Promise<ShieldedAddress> {
    return withPqPubkey(await this.resolveName(to), (h) => this.indexer.pqKey(h))
  }

  private async resolveName(to: Recipient): Promise<ShieldedAddress> {
    if (typeof to !== 'string') return to
    const t = to.trim()
    if (isAddressString(t) || t.startsWith(`${PRODUCT_TAG}:`)) return decodePaymentLink(t)
    const name = t.replace(/^@/, '').toLowerCase()
    // SottoRegistry (bytes32 x25519 key) cannot carry the ML-KEM key hash; without SottoRegistryV2 a name cannot be
    // paid at all (never x25519 only)
    if (!this.dep.registryV2) throw new Error(NAMES_UNAVAILABLE)
    const r = (await this.client.readContract({ address: this.dep.registryV2, abi: registryV2Abi, functionName: 'resolve', args: [name] })) as {
      notePubkey: bigint; encryptionKey: Hex; pqKeyHash: Hex; controller: Address
    }
    if (r.controller === ZERO) throw new Error(`@${name} is not registered`)
    // 0: never set, or set for keys the name no longer has
    if (BigInt(r.pqKeyHash) === 0n) throw new Error(`@${name} has no post-quantum key yet: its owner must open their wallet and update the name`)
    return { notePubkey: r.notePubkey, encryptionPubkey: toBytes(r.encryptionKey), pqKeyHash: toBytes(r.pqKeyHash) }
  }

  /**
   * Attach this wallet's ML-KEM key hash to @name (SottoRegistryV2), so it can be paid. Sent from the name's controller
   * (already publicly linked to the name); the wallet publishes the key itself at start (publishPqKey).
   */
  async setPqKeyHash(wallet: WalletClient, name: string): Promise<Hex> {
    const account = wallet.account
    if (!account) throw new Error('wallet has no account')
    if (!this.dep.registryV2) throw new Error(NAMES_UNAVAILABLE)
    const h = await wallet.writeContract({
      account, chain: wallet.chain, address: this.dep.registryV2, abi: registryV2Abi, functionName: 'setPqKeyHash',
      args: [name.replace(/^@/, '').toLowerCase(), bytesToHex32(this.keys.pq.keyHash)],
    })
    const r = await waitReceipt(this.client, h)
    if (r.status !== 'success') throw new Error(`setPqKeyHash reverted (not the name's controller?): ${h}`)
    return h
  }

  /**
   * Publish this wallet's ML-KEM-768 key to the key directory (an HTTP request to the indexer through the wallet's
   * transport, not a transaction: no public wallet is linked). start() does it once by itself.
   */
  async publishPqKey(): Promise<{ hash: string; added: boolean }> {
    return this.indexer.publishPqKey(this.keys.pq.publicKey)
  }

  /** true if the key directory serves this wallet's ML-KEM key (i.e. the address can be paid without a payment link) */
  async pqKeyPublished(): Promise<boolean> {
    try {
      await this.indexer.pqKey(this.keys.pq.keyHash)
      return true
    } catch {
      return false
    }
  }

  /**
   * Make sure the key directory serves this wallet's ML-KEM key (once per indexer, remembered in the store): a lookup
   * (bucketed, like any sender's), and a publish only if it is missing. Run by start(); errors are kept for the UI
   * (`pqKeyStatus`) and retried at the next start.
   */
  ensurePqKeyPublished(): Promise<boolean> {
    return (this.pqPublishing ??= (async () => {
      const k = `pqKeyPublished:${this.indexer.url}`
      try {
        if (await loadJson<boolean>(this.store, k, false)) return (this.pqKeyStatus = 'published') === 'published'
        if (!(await this.pqKeyPublished())) await this.publishPqKey()
        await saveJson(this.store, k, true)
        this.pqKeyStatus = 'published'
        return true
      } catch (e) {
        this.pqKeyStatus = `not published: ${(e as Error).message}`
        this.pqPublishing = undefined
        return false
      }
    })())
  }

  private pqPublishing?: Promise<boolean>
  private readonly autoPublishPqKey: boolean
  /** 'published', 'unknown' (not checked yet) or 'not published: <reason>' */
  pqKeyStatus = 'unknown'

  /**
   * Register @name: SottoRegistry (the name, publicly linked to `wallet` as its controller) and SottoRegistryV2 (the
   * ML-KEM key hash, so the name can be paid). Two transactions from `wallet`. Throws while SottoRegistryV2 is missing.
   */
  async register(wallet: WalletClient, name: string): Promise<Hex> {
    const account = wallet.account
    if (!account) throw new Error('wallet has no account')
    if (!this.dep.registryV2) throw new Error(NAMES_UNAVAILABLE)
    const n = name.replace(/^@/, '').toLowerCase()
    const h = await wallet.writeContract({
      account, chain: wallet.chain, address: this.dep.registry, abi: registryAbi, functionName: 'register',
      args: [n, this.keys.notePubkey, bytesToHex32(this.keys.encryptionPubkey)],
    })
    const r = await waitReceipt(this.client, h)
    if (r.status !== 'success') throw new Error(`register reverted (name taken or invalid?): ${h}`)
    await this.setPqKeyHash(wallet, n)
    return h
  }

  /**
   * Relayer fee for `kind`, in units of `token` (WHYPE / USDC from the shared fee table), checked against the
   * wallet's own cap (relayGuard.ts): throws RELAYER_FEE_TOO_HIGH above it, RELAYER_FEE_UNPRICEABLE for a token the
   * wallet cannot bound (then it is not even asked for: asking names the token to the relayer).
   */
  async fee(token: Address, kind: VaultKind): Promise<bigint> {
    await this.feeGuard.requirePriceable(token, kind)
    try {
      return await this.feeGuard.check(token, kind, BigInt((await this.relayer.quoteVault(token, kind)).fee))
    } catch (e) {
      if (!isRelayGuardError(e, 'RELAYER_FEE_TOO_HIGH')) throw e
      // the cached table may predate a gas price drop: ask once more before refusing
      this.relayer.dropFeeCache()
      return this.feeGuard.check(token, kind, BigInt((await this.relayer.quoteVault(token, kind)).fee))
    }
  }

  /**
   * What a gas drop costs and delivers, for the UI before a withdrawal: `drop` = wei of native HYPE the relayer sends
   * the fresh recipient (the same for everybody; 0 when the relayer does not say), `withDrop` / `without` = the
   * relayer fee in `token` units for the withdrawal with / without it (both checked against the wallet's fee cap).
   */
  async gasDropQuote(token: Address): Promise<{ drop: bigint; withDrop: bigint; without: bigint }> {
    const [withDrop, without, table] = await Promise.all([
      this.fee(token, 'withdraw_gas'), this.fee(token, 'withdraw'), this.relayer.fees().catch(() => null),
    ])
    return { drop: BigInt(table?.gasDrop ?? 0), withDrop, without }
  }

  // ---------------------------------------------------------------- fresh one-time withdrawal addresses

  /**
   * One-time EVM account #i for withdrawals, derived from the Sotto spending key (recoverable from the seed):
   * key = keccak256(WITHDRAW_LABEL ‖ spendingKey ‖ i) mod n. Each withdrawal goes to a new one by default.
   */
  withdrawAccount(index: number): LocalAccount {
    let k = BigInt(keccak256(concat([toBytes(WITHDRAW_LABEL), bigIntToBytes(this.keys.spendingKey, 32), bigIntToBytes(BigInt(index), 4)])))
    while (k === 0n || k >= SECP256K1_N) k = BigInt(keccak256(bigIntToBytes(k, 32)))
    return privateKeyToAccount(toHex(k) as Hex)
  }

  /**
   * A new fresh address (reserves it), from THIS DEVICE'S STORE ONLY: no chain read happens here (review client-1 N3: a
   * probe of the next address before every withdrawal told the RPC which addresses are coming).
   *  - serialised in this process (N4) and across tabs (round 3 R4);
   *  - an index handed out earlier that never went into a submitted withdrawal, and is older than
   *    FRESH_REUSE_AFTER_MS, is handed out again (N5);
   *  - otherwise the next index of this install's LANE (a random lane, see FRESH_LANES): highest index in the lane
   *    + 1 + a random gap of 0-7 (R1: installs of one seed never step onto each other's indexes).
   * `scanFreshAccounts` finds them again after a restore (the only place that reads the chain for them).
   */
  freshAddress(): Promise<{ address: Address; index: number }> {
    const run = this.freshLock.then(() => this.crossFresh(() => this.freshAddressNow()))
    this.freshLock = run.then(() => {}, () => {})
    return answered(run)
  }

  private freshLock: Promise<void> = Promise.resolve()
  private readonly crossFresh: <T>(fn: () => Promise<T>) => Promise<T>
  /** fresh indexes handed out in this process and not yet in a submitted withdrawal */
  private freshInProcess = new Set<number>()
  /** this wallet instance (a tab, the extension worker, a bot process): who handed an index out */
  private readonly freshCtx = randomField(8).toString(36)
  /** a random integer below n (CSPRNG; tests may replace it to simulate many installs) */
  protected freshRand(n: number): number {
    return Number(randomField(4) % BigInt(n))
  }

  private async freshAddressNow(): Promise<{ address: Address; index: number }> {
    const used = await loadJson<number[]>(this.store, 'withdrawIndexes', [])
    const sent = new Set(await loadJson<number[]>(this.store, 'freshSent', []))
    // index -> when and by which context (this wallet instance) it was handed out
    const handed = await loadJson<Record<string, number | { at: number; ctx: string }>>(this.store, 'freshHandedAt', {})
    const mine = (i: number) => {
      const h = handed[String(i)]
      return typeof h === 'object' && h !== null && h.ctx === this.freshCtx
    }
    const handedAt = (i: number) => {
      const h = handed[String(i)]
      return typeof h === 'number' ? h : h?.at ?? 0
    }
    const legacy = await loadJson<number>(this.store, 'withdrawIndex', 0) // v1 counter: everything below it was used
    const now = Date.now()
    // a reserved, never-submitted index first: old enough that no other tab is still about to use it
    const again = used
      // this context's own refused index at once (a retry right after a refusal must not leave a gap: review round 4
      // Q3); one handed out by ANOTHER context (a tab, the extension) only after the delay
      .filter((i) => i < FRESH_SCAN_SPACE && i >= legacy && !sent.has(i) && !this.freshInProcess.has(i) && (mine(i) || now - handedAt(i) > FRESH_REUSE_AFTER_MS))
      .sort((x, y) => x - y)[0]
    let i: number
    if (again !== undefined) i = again
    else {
      // `freshLane`: this install's lane; `freshLanesTaken`: every lane it used or a restore scan found in use
      const lanes = await loadJson<number[]>(this.store, 'freshLanesTaken', [])
      const pick = () => {
        const taken = new Set(lanes)
        let l = this.freshRand(FRESH_LANES)
        for (let n = 0; taken.has(l) && n < FRESH_LANES; n++) l = (l + 1) % FRESH_LANES
        return l
      }
      let lane = await loadJson<number>(this.store, 'freshLane', -1)
      if (lane < 0) lanes.push((lane = pick()))
      const inLane = (l: number) => used.filter((x) => x >= l * FRESH_LANE_SIZE && x < (l + 1) * FRESH_LANE_SIZE)
      const top = inLane(lane)
      i = (top.length ? Math.max(...top) : lane * FRESH_LANE_SIZE - 1) + 1 + this.freshRand(8)
      if (i >= (lane + 1) * FRESH_LANE_SIZE) {
        // this lane is full: a new random lane
        lanes.push((lane = pick()))
        i = lane * FRESH_LANE_SIZE + this.freshRand(8)
      }
      while (used.includes(i) || this.freshInProcess.has(i)) i++
      await saveJson(this.store, 'freshLane', lane)
      await saveJson(this.store, 'freshLanesTaken', [...new Set(lanes)])
      await saveJson(this.store, 'withdrawIndexes', [...used, i])
    }
    handed[String(i)] = { at: now, ctx: this.freshCtx }
    await saveJson(this.store, 'freshHandedAt', handed)
    this.freshInProcess.add(i)
    return { address: this.withdrawAccount(i).address, index: i }
  }

  /** the handed-out fresh index of `to`, if it is one */
  private async freshIndexOf(to: Address): Promise<number | undefined> {
    const used = await loadJson<number[]>(this.store, 'withdrawIndexes', [])
    for (const i of [...this.freshInProcess, ...used]) if (isAddressEqual(this.withdrawAccount(i).address, to)) return i
    return undefined
  }

  /** a withdrawal to fresh address `to` is being submitted: from now on its index is never handed out again */
  private freshSubmitting(to: Address): Promise<number | undefined> {
    return answered(this.crossFresh(() => this.freshSubmittingNow(to)))
  }

  private async freshSubmittingNow(to: Address): Promise<number | undefined> {
    const i = await this.freshIndexOf(to)
    if (i === undefined) return undefined
    const sent = await loadJson<number[]>(this.store, 'freshSent', [])
    if (this.freshInProcess.has(i)) {
      // handed out here for a payment that comes only now. After FRESH_REUSE_AFTER_MS another tab may have got it as well
      const h = (await loadJson<Record<string, number | { ctx: string }>>(this.store, 'freshHandedAt', {}))[String(i)]
      if (sent.includes(i) || (typeof h === 'object' && h.ctx !== this.freshCtx)) {
        throw Object.assign(new Error('Another tab has taken this one-time address meanwhile. Nothing was sent: use a new one.'), { code: 'FRESH_TAKEN' })
      }
    }
    if (!sent.includes(i)) await saveJson(this.store, 'freshSent', [...sent, i])
    this.freshInProcess.delete(i)
    return i
  }

  /** the withdrawal was never handed to the relayer: its index may be handed out again (if the store fails, it stays used) */
  private async freshNotSent(i: number | undefined) {
    if (i === undefined) return
    const write = async () => {
      const sent = await loadJson<number[]>(this.store, 'freshSent', [])
      if (sent.includes(i)) await saveJson(this.store, 'freshSent', sent.filter((x) => x !== i))
    }
    await within(this.crossFresh(write), STORE_WAIT.ms).catch(() => {})
  }

  /** the fresh one-time addresses this device handed out (index + address), in the order they were first handed out */
  async freshAccounts(): Promise<{ index: number; address: Address }[]> {
    const read = () => loadJson<number[]>(this.store, 'withdrawIndexes', [])
    // in the lock, because only then it is certain that this tab sees what another one just wrote
    const used = await this.crossFresh(read).catch((e) => ((e as { waited?: unknown })?.waited ? read() : Promise.reject(e)))
    return used.map((index) => ({ index, address: this.withdrawAccount(index).address }))
  }

  /**
   * RESTORE ONLY (a seed restored without this device's store): find every fresh address with on-chain history (a
   * nonce, or HYPE / WHYPE / USDC) and record them, and their lanes, so new withdrawals never reuse them. It walks the
   * start of EVERY lane (`laneProbe` indexes, default 32: a lane's first index is below 8, and a refused attempt is
   * retried on the same index by the same context; room for a few unfunded attempts by other contexts) and, in a lane
   * where something is found, on until `gapLimit` (default 128) empty indexes in a row. If addresses are missing, run
   * it again with a larger `laneProbe`. Cost: 256 lanes x 32 = 8,192 addresses for an empty seed, about 4 reads each
   * (32,768 reads, batched by the client), plus up to 128 more addresses per used lane. It is the only place the client library reads the chain for fresh
   * addresses, and it reads them ALL from one place: pass `client` (your own RPC, or a proxy) to choose who sees that
   * list. Older random 31-bit indexes (before 2026-12-02) are only in the old store.
   */
  async scanFreshAccounts(o: { gapLimit?: number; laneProbe?: number; lanes?: number[]; client?: PublicClient; record?: boolean } = {}): Promise<{ index: number; address: Address }[]> {
    const c = (o.client ?? this.client) as Partial<PublicClient> & PublicClient
    const gap = o.gapLimit ?? 128
    const probe = o.laneProbe ?? 32
    const used = async (address: Address) => {
      try {
        const [nonce, bal, ...tok] = await Promise.all([
          c.getTransactionCount({ address }),
          c.getBalance({ address }),
          ...[this.dep.WHYPE, this.dep.USDC].filter(Boolean).map((t) => c.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [address] }).catch(() => 0n)),
        ])
        return nonce > 0 || bal > 0n || tok.some((x) => (x as bigint) > 0n)
      } catch {
        return false
      }
    }
    const out: { index: number; address: Address }[] = []
    const lanesFound: number[] = []
    for (const lane of o.lanes ?? Array.from({ length: FRESH_LANES }, (_, i) => i)) {
      let last = -1
      for (let k = 0; k < FRESH_LANE_SIZE && (last < 0 ? k < probe : k - last <= gap); k++) {
        const index = lane * FRESH_LANE_SIZE + k
        const address = this.withdrawAccount(index).address
        if (await used(address)) {
          out.push({ index, address })
          last = k
        }
      }
      if (last >= 0) lanesFound.push(lane)
    }
    if (o.record !== false && out.length) {
      await this.crossFresh(async () => {
        const have = await loadJson<number[]>(this.store, 'withdrawIndexes', [])
        const sent = await loadJson<number[]>(this.store, 'freshSent', [])
        const lanes = await loadJson<number[]>(this.store, 'freshLanesTaken', [])
        await saveJson(this.store, 'withdrawIndexes', [...new Set([...have, ...out.map((x) => x.index)])])
        await saveJson(this.store, 'freshSent', [...new Set([...sent, ...out.map((x) => x.index)])])
        // lanes in use elsewhere: this install never picks one of them for itself (it keeps or picks its own)
        await saveJson(this.store, 'freshLanesTaken', [...new Set([...lanes, ...lanesFound])])
      })
    }
    return out
  }

  /** public addresses this wallet deposited from (device-local record) */
  async depositRecords(): Promise<DepositRecord[]> {
    return loadJson<DepositRecord[]>(this.store, 'deposits', [])
  }

  async localHistory(): Promise<LocalHistoryEntry[]> {
    return within(loadJson<LocalHistoryEntry[]>(this.store, 'history', []), STORE_WAIT.ms)
  }

  private readonly listLock: (key: string) => string

  /** change one value of the store: read, changed and written in one turn, whatever other tabs do */
  private update<T>(key: string, fallback: T, fn: (x: T) => T): Promise<void> {
    return withStoreLock(this.listLock(key), async (late) => {
      const x = fn(await loadJson<T>(this.store, key, fallback))
      if (!late()) await saveJson(this.store, key, x)
    })
  }

  private recordDeposit(d: DepositRecord) {
    return this.update<DepositRecord[]>('deposits', [], (recs) => [...recs, d].slice(-1000))
  }

  /** the transaction is done: a store that cannot be written, or hangs, does not turn it into a failure or hold it up */
  private async record(e: LocalHistoryEntry) {
    await within(this.update<LocalHistoryEntry[]>('history', [], (h) => [...h, e].slice(-5000)), STORE_WAIT.ms).catch(() => {})
  }

  // ---------------------------------------------------------------- privacy checks

  /** public deposits of `token` in the vault (anonymity hint from the shared token list) */
  async publicDeposits(token: Address): Promise<number | undefined> {
    return (await this.tokens()).get(token.toLowerCase())?.deposits
  }

  /** warnings for a withdrawal before the user confirms it (UI: show them; nothing is sent) */
  async privacyCheck(x: { token: Address; amount: bigint; recipient?: Address; when?: number }): Promise<PrivacyWarning[]> {
    const out = checkWithdrawal(this.privacy, { ...x, deposits: await this.depositRecords(), publicDeposits: await this.publicDeposits(x.token) })
    const { notes } = await this.notes(this.dep.WHYPE).catch(() => ({ notes: [] as Note[] }))
    if (!notes.length) out.push({ code: 'NO_GAS_NOTE', level: 'warn', message: 'No private HYPE for relayer fees: transfers will reveal their token. Deposit a little HYPE.' })
    return out
  }

  // ---------------------------------------------------------------- deposit (public by nature)

  /**
   * Deposit `amount` of `token` now (WHYPE: native HYPE is wrapped automatically) with the proofless shield.
   * WHYPE deposits split off a gas note (about 20 relayer fees, at most a third) when the wallet has no gas note
   * left, so later private transactions can pay the relayer without revealing their token.
   * For max privacy use requestDeposit (standard amounts).
   */
  async deposit(wallet: WalletClient, token: Address, amount: bigint): Promise<Hex> {
    const account = wallet.account
    if (!account) throw new Error('wallet has no account')
    const need = amount // deposits into the vault are free (fees only on exits)
    const chain = wallet.chain
    // both at once: wrapping does not change the allowance
    const [bal, allowance] = (await Promise.all([
      this.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
      this.client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [account.address, this.vault] }),
    ])) as [bigint, bigint]
    if (bal < need) {
      if (!isAddressEqual(token, this.dep.WHYPE)) throw new Error('not enough tokens')
      const h = await wallet.writeContract({ account, chain, address: token, abi: whypeAbi, functionName: 'deposit', value: need - bal })
      await waitReceipt(this.client, h)
    }
    if (allowance < need) {
      const h = await wallet.writeContract({ account, chain, address: token, abi: erc20Abi, functionName: 'approve', args: [this.vault, need] })
      this.emit({ stage: 'approving', token, hash: h })
      await waitReceipt(this.client, h)
    }
    const asset = assetOf(token)
    const gasPart = isAddressEqual(token, this.dep.WHYPE) ? await this.gasReserve(amount) : 0n
    let h: Hex
    if (gasPart > 0n) {
      const main = new Note({ owner: this.keys, keyIndex: oneTimeKey(), amount: amount - gasPart, asset })
      const gas = new Note({ owner: this.keys, keyIndex: oneTimeKey(), amount: gasPart, asset })
      const sn = (n: Note) => ({ amount: n.amount, notePubkey: n.pubkey, blinding: n.blinding, encryptedOutput: n.encrypt() })
      h = await wallet.writeContract({
        account, chain, address: this.vault, abi: vaultAbi, functionName: 'shieldTwo', args: [getAddress(token), sn(main), sn(gas)],
      })
    } else {
      const note = new Note({ owner: this.keys, keyIndex: oneTimeKey(), amount, asset })
      h = await wallet.writeContract({
        account, chain, address: this.vault, abi: vaultAbi, functionName: 'shield',
        args: [getAddress(token), amount, note.pubkey, note.blinding, note.encrypt()],
      })
    }
    this.emit({ stage: 'depositing', token, hash: h })
    const r = await waitReceipt(this.client, h)
    if (r.status !== 'success') throw new Error(`deposit reverted: ${h}`)
    this.applyLogs(r.logs as any, h, Number(r.blockNumber))
    await within(this.recordDeposit({ token: getAddress(token), amount: amount.toString(), from: account.address, time: Date.now(), hash: h }), STORE_WAIT.ms).catch(() => {}) // it is made, see record
    await this.record({ time: Date.now(), type: 'deposit', token: getAddress(token), amount: amount.toString(), hash: h, counterparty: account.address })
    if (!isAddressEqual(token, this.dep.WHYPE) && !(await this.hasGasNote())) {
      this.warn({ code: 'NO_GAS_NOTE', level: 'warn', token, message: 'No private HYPE for relayer fees: transfers of this token would reveal it. Deposit a little HYPE too.' })
    }
    return h
  }

  /** size of the gas note to split off a WHYPE deposit (0 = the wallet already has a healthy one) */
  /**
   * A deposit made by ANOTHER wallet into this one (MetaMask / Rabby paying, this wallet receiving): the notes to put
   * in `shield` / `shieldTwo`, owned by this wallet's one-time keys (so the public calldata never carries a reused
   * key), with the same standard gas-note split as `deposit`. Only the external wallet signs (approve + the vault
   * call). `from` is recorded like an own deposit, so a later withdrawal back to it is flagged.
   */
  async prepareExternalDeposit(token: Address, amount: bigint, from?: Address): Promise<{ method: 'shield' | 'shieldTwo'; vault: Address; notes: { amount: bigint; notePubkey: bigint; blinding: bigint; encryptedOutput: Hex }[] }> {
    if (!(amount > 0n)) throw new Error('Enter a valid amount')
    const asset = assetOf(token)
    const gasPart = isAddressEqual(token, this.dep.WHYPE) ? await this.gasReserve(amount) : 0n
    const parts = gasPart > 0n ? [amount - gasPart, gasPart] : [amount]
    const notes = parts.map((a) => new Note({ owner: this.keys, keyIndex: oneTimeKey(), amount: a, asset }))
    if (from) await this.recordDeposit({ token: getAddress(token), amount: amount.toString(), from: getAddress(from), time: Date.now() })
    return {
      method: notes.length === 2 ? 'shieldTwo' : 'shield',
      vault: this.vault,
      notes: notes.map((n) => ({ amount: n.amount, notePubkey: n.pubkey, blinding: n.blinding, encryptedOutput: n.encrypt() })),
    }
  }

  private async gasReserve(amount: bigint): Promise<bigint> {
    const fee = await this.fee(this.dep.WHYPE, 'transfer').catch(() => amount / 100n)
    try {
      if (await this.hasGasNote(fee * GAS_NOTE_LOW)) return 0n
    } catch {}
    const size = GAS_NOTE_SIZES.find((x) => x >= fee * 10n) ?? GAS_NOTE_SIZES[GAS_NOTE_SIZES.length - 1]
    // the deposit must stay at least as big as the gas note it carries; smaller deposits are not split
    return amount >= 2n * size ? size : 0n
  }

  private async hasGasNote(min = 1n): Promise<boolean> {
    const { notes } = await this.notes(this.dep.WHYPE)
    return notes.some((n) => n.amount >= min) && notes.length >= 1
  }

  /**
   * Max-privacy deposit: the amount is split into standard parts. The first part is sent now; the others are put in
   * the client-side queue at random times (they need `runScheduled({ walletClient })` later, i.e. the user leaves
   * the funds with the wallet / extension). The remainder is reported and only sent with `includeRemainder`.
   */
  async requestDeposit(wallet: WalletClient, token: Address, amount: bigint, o: { includeRemainder?: boolean; now?: number } = {}): Promise<RequestPlan & { hash?: Hex }> {
    const now = o.now ?? Date.now()
    const group = toHex(randomField(8), 8)
    const split = this.privacy.maxPrivacy ? splitStandard(this.privacy, token, amount) : { parts: [], remainder: amount, standardized: false }
    const amounts = split.standardized ? [...split.parts] : [amount]
    if (split.standardized && o.includeRemainder && split.remainder > 0n) amounts.push(split.remainder)
    const warnings: PrivacyWarning[] = [...anonymityWarnings(this.privacy, getAddress(token), await this.publicDeposits(token))]
    if (split.standardized && split.remainder > 0n) {
      warnings.push({ code: 'NON_STANDARD_AMOUNT', level: 'info', token, message: 'Part of the amount is not a standard denomination.', data: { remainder: split.remainder.toString() } })
    }
    const parts: RequestPlan['parts'] = []
    let t = now
    for (const [i, a] of amounts.entries()) {
      if (i > 0 && this.privacy.maxPrivacy) t += randomDelayMs(this.privacy.delay, t)
      parts.push({ amount: a, notBefore: i === 0 ? now : t })
    }
    const plan: RequestPlan = { token: getAddress(token), parts, remainder: split.standardized && !o.includeRemainder ? split.remainder : 0n, warnings, group }
    for (const w of warnings) this.warn(w)
    if (!parts.length) return plan
    const hash = await this.deposit(wallet, token, parts[0].amount)
    const later = await this.queue.add(parts.slice(1).map((p) => ({ kind: 'deposit', token: getAddress(token), amount: p.amount.toString(), notBefore: p.notBefore, group })))
    for (const item of later) this.emit({ stage: 'scheduled', item })
    return { ...plan, hash }
  }

  // ---------------------------------------------------------------- private actions (via the relayer)

  /**
   * Private transfer: `amount` arrives in full, the relayer fee is paid on top (from the gas note if possible).
   * One call pays at most once: proofs it makes again exclude the ones before. When it ends with an error although the
   * relayer has one of them, it throws OUTCOME_UNKNOWN (OutcomeUnknownError), and the same payment again (recipient, token,
   * exact amount) excludes it too (EARLIER_LANDED, once, when it landed). Each proof is on record before it is handed over, so
   * that also holds after a crash. It needs this device's store. To tell equal payments apart keep the fingerprints yourself
   * (`beforeRelay`) and pass them to the next try (`conflictWith`).
   */
  async send(token: Address, to: Recipient, amount: bigint): Promise<Hex> {
    return (await this.sendTimed(token, to, amount)).hash
  }

  /** send() that also returns the action's timeline (marks click ... confirmed, relayer timings, block) */
  async sendTimed(token: Address, to: Recipient, amount: bigint, o: SendOptions = {}): Promise<TimedHash> {
    const op = this.newOp('send')
    op.mark('click')
    const recipient = await this.resolve(to)
    return this.action(op, sendId(token, recipient, amount), o, () => this.sendWith(op, token, to, amount, o, recipient))
  }

  /**
   * Run one action of the user. `id` tells whether a later one is the same: then that one excludes what this one leaves
   * open. Callers that keep the fingerprints themselves (`beforeRelay`, `conflictWith`) decide that on their own.
   * How an earlier one ended is judged at the latest block, not at a final one (that would hold up every repeat for minutes):
   * if the chain is reorganised after that, a transaction taken for dead can land after all.
   */
  private async action<T>(op: OpTimeline, id: ActionId | undefined, o: RelayOptions, run: () => Promise<T>): Promise<T> {
    this.userInFlight++
    try {
      return await this.actionNow(op, id, o, run)
    } finally {
      this.userInFlight--
      this.lastUserActionAt = Date.now()
    }
  }

  /** user actions running now (keepTradeReady waits for none) and when the last one ended */
  private userInFlight = 0
  private lastUserActionAt = 0

  private async actionNow<T>(op: OpTimeline, id: ActionId | undefined, o: RelayOptions, run: () => Promise<T>): Promise<T> {
    this.startAction(op, o)
    // put on record by the caller, or nothing that could be repeated by mistake
    if (!id || o.beforeRelay || o.conflictWith) {
      try {
        return await run()
      } catch (e) {
        throw await this.actionFailed(op, undefined, e)
      }
    }
    const rec = await this.openActions.begin(op.id, id, (xs) => this.entryEnds(xs), Math.min(o.since ?? Infinity, op.timeline[0]?.at ?? Date.now()))
    /** it did not land as far as the wallet knows */
    const still = (a: OpenAction) => a.open.every((x) => op.earlier.some((y) => proofKey(y) === proofKey(x)))
    op.keep = async (p) => {
      await rec.add(p, op.earlier, op.freshIndex)
      return () => rec.drop(p)
    }
    let r: T
    try {
      for (const a of rec.tried) {
        for (const { at, ...x } of a.open) op.earlier.push({ ...x, triedAt: at })
      }
      // those that can never land any more are left out (only looked up when a note of them is known to be spent)
      if (rec.tried.length) await this.judgeEarlier(op)
      op.freshIndex = rec.tried.find((a) => a.fresh && still(a))?.fresh?.at(-1)
      r = await run()
    } catch (e) {
      throw await this.actionFailed(op, rec, e)
    }
    if (op.receipt) {
      // it is on chain and spends a note of each of them: they never land, and their one-time addresses get nothing
      for (const i of rec.tried.filter(still).flatMap((a) => a.fresh ?? [])) if (i !== op.freshIndex) await this.freshNotSent(i)
      await rec.end({ done: true })
    } else {
      // only the relayer says so: it stays on record until the own RPC has the receipt (checkClaimed)
      const last = op.earlier.filter((x) => x.mine).at(-1)
      if (last) last.told = true
      await rec.end({ open: op.earlier, done: true })
    }
    return r
  }

  private async actionFailed(op: OpTimeline, rec: ActionRecord | undefined, e: unknown): Promise<unknown> {
    let hash = op.hash
    let landed = false
    if (!isEarlierLanded(e)) {
      try {
        await this.judgeEarlier(op)
      } catch (x) {
        if (isEarlierLanded(x)) e = x
        else {
          // its answer was lost and it is on chain already
          landed = true
          hash = (x as { hash?: Hex }).hash ?? hash
        }
      }
    }
    if (isEarlierLanded(e)) {
      await rec?.end({ done: true })
      return e
    }
    const left = op.earlier.filter((x) => x.mine || x.triedAt !== undefined)
    // whatever stopped it: whoever repeats it by himself must not do so when another tab made the same action meanwhile
    const other = left.length ? undefined : await rec?.madeElsewhere()
    await rec?.end({ open: op.earlier, elsewhere: !!other })
    if (!left.length) return other ? Object.assign(other, { cause: e }) : e
    const mine = left.some((x) => x.mine)
    const open = left.map((x) => ({ nullifiers: [...x.nullifiers], commitments: [...(x.commitments ?? [])], ...(x.order ? { order: x.order } : {}) }))
    const refused = !landed && left.every((x) => x.refused)
    const inner = (e as { code?: unknown })?.code === 'OUTCOME_UNKNOWN' ? (e as { cause?: unknown }).cause : undefined
    const cause = inner instanceof Error ? inner : e
    const rest = [cause, (cause as Error)?.cause].find(isRelayerCooldown)?.retryAfter
    return Object.assign(
      new Error(`${refused ? 'the relayer refused the transaction, but has it: it' : 'the relayer gave no clear answer: the transaction'} may still go through${hash ? ` (${hash})` : ''}${rec ? '. The same action with the same amount again excludes it, so that at most one of them happens' : ''}${rest ? `. The relayer takes its notes again after ${new Date(rest * 1000).toLocaleTimeString()}` : ''}`),
      { code: 'OUTCOME_UNKNOWN' as const, open, refused, ...(mine ? {} : { repeat: true as const }), ...(hash ? { hash } : {}), ...(rest ? { retryAfter: rest } : {}), cause },
    ) satisfies OutcomeUnknownError
  }

  /** what became of each transaction of these entries of the record */
  private async entryEnds(xs: readonly OpenAction[]): Promise<ProofEnd[][]> {
    await this.indexer.syncNullifiers(this.vault).catch(() => {})
    const look = this.outcomes()
    const ends: ProofEnd[][] = []
    for (const { open } of xs) {
      const of: ProofEnd[] = []
      for (const p of open) {
        const x = this.indexer.spentLocal(this.vault, p.nullifiers).some(Boolean) ? await look(p).catch(() => null) : null
        of.push(x?.status === 'landed' && p.told ? 'told' : x?.status ?? 'open')
      }
      ends.push(of)
    }
    return ends
  }

  /**
   * RECORD_DAMAGED: start a new record of open transactions. Only after the user checked which of the last payments arrived:
   * one that the old record knew can still land next to a new one. False: the record is fine, nothing was changed
   */
  resetOpenRecord(): Promise<boolean> {
    return this.openActions.reset()
  }

  /** the exactly-once options of a call, kept with its action: they hold on every way it may take */
  private startAction(op: OpTimeline, o: RelayOptions) {
    if (o.beforeRelay) {
      op.beforeRelay = o.beforeRelay
      op.answerMs = o.answerMs ?? this.relayAnswerMs
    }
    if (o.mayRelay) {
      op.mayRelay = async () => {
        try {
          await o.mayRelay!()
        } catch (e) {
          op.calledOff = true
          throw e
        }
      }
    }
    for (const x of o.conflictWith ?? []) op.earlier.push('nullifiers' in x ? { nullifiers: [...x.nullifiers], commitments: [...x.commitments], ...(x.order ? { order: x.order } : {}) } : { nullifiers: [...x] })
  }

  /**
   * What became of a transaction that was submitted without a clear answer (SendOptions.beforeRelay gave its
   * fingerprints). 'landed' and 'dead' are read from a receipt of the wallet's OWN RPC, so a lying indexer or relayer
   * cannot cause either: 'landed' = it is on chain; 'dead' = another transaction spent one of its notes, it can never
   * land. 'open' = none of its notes is spent: it may still land (a reverted one too: anyone can submit it again).
   * Throws when a service needed to tell is not available.
   */
  async spendOutcome(a: SpendFingerprints & { hash?: Hex }): Promise<SpendOutcome> {
    return this.outcomes()(a)
  }

  /** spendOutcome for several transactions: what they have in common is looked up once */
  private outcomes(): (a: SpendFingerprints & { hash?: Hex }) => Promise<SpendOutcome> {
    const once = <T>(fn: (k: string) => Promise<T>) => {
      const m = new Map<string, Promise<T>>()
      return (k: string) => m.get(k) ?? (m.set(k, fn(k)), m.get(k)!)
    }
    const read = once(async (hash) => {
      const r = await this.client.getTransactionReceipt({ hash: hash as Hex })
      const [nulls, outs, orders] = [new Set<string>(), new Set<string>(), new Set<string>()]
      if (r.status === 'success') {
        for (const l of r.logs) {
          if (l.address.toLowerCase() !== this.vault.toLowerCase()) continue
          try {
            const e = decodeEventLog({ abi: eventsAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as any
            if (e.eventName === 'NewNullifier') nulls.add(String(e.args.nullifier).toLowerCase())
            else if (e.eventName === 'NewCommitment') {
              outs.add(String(e.args.commitment).toLowerCase())
              orders.add(keccak256(e.args.encryptedOutput))
            }
          } catch {}
        }
      }
      return { nulls, outs, orders, blockNumber: Number(r.blockNumber) }
    })
    const spentBy = once(async (nullifiers) => {
      const ns = nullifiers.split(',') as Hex[]
      await this.checkClaimed(0, ns)
      return this.indexer.spentBy(this.vault, ns)
    })
    return async (a) => {
      const spender = spentBy(a.nullifiers.join())
      spender.catch(() => {})
      const ours = (r: Awaited<ReturnType<typeof read>>) => a.commitments.some((c) => r.outs.has(c.toLowerCase())) && (!a.order || r.orders.has(a.order.toLowerCase() as Hex))
      if (a.hash) {
        const r = await read(a.hash).catch(() => null)
        if (r && ours(r)) return { status: 'landed', hash: a.hash, blockNumber: r.blockNumber }
      }
      const s = await spender
      if (!s) return { status: 'open' }
      if (!s.tx) throw new Error('the indexer is not available: it does not name the transaction that spent a note')
      const r = await read(s.tx)
      if (!r.nulls.has(s.nullifier.toLowerCase())) throw new Error('the indexer names a transaction that did not spend this note: not available')
      return ours(r) ? { status: 'landed', hash: s.tx as Hex, blockNumber: r.blockNumber } : { status: 'dead' }
    }
  }

  private async sendWith(op: OpTimeline, token: Address, to: Recipient, amount: bigint, o: SendOptions = {}, recipient?: ShieldedAddress): Promise<TimedHash> {
    recipient ??= await this.resolve(to)
    const asset = assetOf(token)
    const cap = o.cap && this.startCap(o.cap)
    const h = await this.spend(token, amount, 'transfer', (change) => [new Note({ recipient: recipient!, amount, asset }), ...change], { noVisibleFee: o.noVisibleFee, background: o.background, cap, noPreempt: !!o.background }, op)
    await this.recordSend(token, to, amount, h)
    return { hash: h, ...op.result() }
  }

  private recordSend(token: Address, to: Recipient, amount: bigint, hash: Hex) {
    return this.record({ time: Date.now(), type: 'send', token: getAddress(token), amount: amount.toString(), hash, counterparty: typeof to === 'string' ? to : undefined })
  }

  /**
   * Withdraw NOW to a public address. The recipient gets `amount` minus the protocol fee (0.3%). Without
   * `recipient` the money goes to a fresh one-time address (withdrawAccount(i)); withdrawing to an address that
   * deposited from this wallet raises the WITHDRAW_TO_DEPOSITOR warning. A withdrawal above the token's exit
   * threshold is queued by the vault for 24 h (progress `exit-queued`). For max privacy use requestWithdrawal.
   */
  async withdraw(token: Address, amount: bigint, recipient?: Address, o: WithdrawOptions = {}): Promise<Hex> {
    return (await this.withdrawTimed(token, amount, recipient, o)).hash
  }

  /** withdraw() that also returns the action's timeline (marks click ... confirmed, relayer timings, block) */
  async withdrawTimed(token: Address, amount: bigint, recipient?: Address, o: WithdrawOptions = {}): Promise<TimedHash> {
    const op = this.newOp('withdraw')
    op.mark('click')
    return this.action(op, await this.withdrawId(token, [amount], recipient), o, () => this.withdrawWith(op, token, amount, recipient, o))
  }

  /** any new one-time address is the same recipient: a repeat gets another one */
  private async withdrawId(token: Address, amounts: bigint[], recipient?: Address): Promise<ActionId> {
    const index = recipient && (await answered(this.freshIndexOf(recipient)))
    return { kind: 'withdraw', token, with: !recipient || index !== undefined ? 'fresh' : recipient, amounts }
  }

  private async withdrawWith(op: OpTimeline, token: Address, amount: bigint, recipient?: Address, o: WithdrawOptions = {}): Promise<TimedHash> {
    // an earlier try of this withdrawal may still land: the same one-time address, only one of the two can pay it
    const w = await this.withdrawPlan(token, amount, recipient, recipient || o.freshIndex !== undefined || op.freshIndex === undefined ? o : { ...o, freshIndex: op.freshIndex })
    // a fresh address is "used" from the moment its withdrawal may be sent; it is free again only when nothing that pays
    // it was handed over (a refused withdrawal may still land)
    const fi = (op.freshIndex = await this.freshSubmitting(w.to))
    let h: Hex
    try {
      h = await this.spend(token, w.amount, w.kind, (change) => change, { recipient: w.to, gasDrop: w.gasDrop, noPreempt: !!o.noPreempt }, op)
    } catch (e) {
      // an earlier try of it landed, or still can: that one pays this address
      if (!op.hash && !op.earlier.length && !op.timeline.some((x) => x.mark === 'submitted')) await this.freshNotSent(fi)
      throw e
    }
    await this.recordWithdraw(token, w.amount, w.to, h)
    return { hash: h, ...op.result() }
  }

  /**
   * Withdraw EVERYTHING of `token` to the public `recipient` (leaving the system, e.g. emptying a test wallet): the two
   * largest notes per transaction, the relayer fee taken from them, no change, exact amounts (not rounded: rounding
   * would leave change behind). Stops when the next pair cannot pay its own fee; that rest is `left` (dust in `dust`
   * notes). No merges: a merge costs a fee and gains nothing here. Not a private exit: use withdraw / requestWithdrawal.
   * (2026-12-03 mainnet: "withdraw balance - fee" could not empty a wallet: the fee for the merges it needed first was
   * not counted, and a merge of two dust notes asked for a negative note: "value does not fit".)
   */
  async withdrawAll(token: Address, recipient: Address, o: { maxTx?: number } = {}): Promise<{ hashes: Hex[]; withdrawn: bigint; left: bigint; dust: number }> {
    const hashes: Hex[] = []
    let withdrawn = 0n
    for (let i = 0; i < (o.maxTx ?? 20); i++) {
      const { notes } = await this.spendable(token)
      const free = notes.filter((n) => !this.pending.has(n.commitment.toString())).sort(byAmountDesc)
      const pair = free.slice(0, 2)
      const sum = pair.reduce((s, n) => s + n.amount, 0n)
      const fee = await this.fee(token, 'withdraw')
      if (!pair.length || sum <= fee) break
      const op = this.newOp('withdraw')
      op.mark('click')
      const h = await this.action(op, undefined, {}, () => this.spend(token, sum - fee, 'withdraw', (change) => change, { recipient, inputs: pair, noPreempt: true }, op))
      await this.recordWithdraw(token, sum - fee, recipient, h)
      hashes.push(h)
      withdrawn += sum - fee
    }
    const { notes } = await this.spendable(token)
    return { hashes, withdrawn, left: notes.reduce((s, n) => s + n.amount, 0n), dust: notes.length }
  }

  /** everything a withdrawal decides before the proof: rounded amount, recipient (fresh address), warnings, fee kind */
  private async withdrawPlan(token: Address, amount: bigint, recipient?: Address, o: WithdrawOptions = {}) {
    amount = this.exitAmount(token, amount) // public: rounded unless already round (privacy audit #3)
    let to = recipient
    let freshIndex: number | undefined
    if (!to) {
      if (o.freshIndex !== undefined) freshIndex = o.freshIndex
      else freshIndex = (await this.freshAddress()).index
      to = this.withdrawAccount(freshIndex).address
    }
    for (const w of checkWithdrawal(this.privacy, { token, amount, recipient: to, deposits: await this.depositRecords(), publicDeposits: await this.publicDeposits(token) })) {
      if (w.code !== 'NON_STANDARD_AMOUNT' && w.code !== 'MAX_PRIVACY_OFF') this.warn(w)
    }
    const gasDrop = o.gasDrop ?? (!recipient || o.freshIndex !== undefined)
    return { amount, to, freshIndex, gasDrop, kind: (gasDrop ? 'withdraw_gas' : 'withdraw') as VaultKind }
  }

  private recordWithdraw(token: Address, amount: bigint, to: Address, hash: Hex) {
    return this.record({ time: Date.now(), type: 'withdraw', token: getAddress(token), amount: amount.toString(), hash, counterparty: to })
  }

  private exitChoices = new Map<string, { amount: bigint; at: number }>()

  /**
   * The amount a public exit of `amount` of `token` uses under the rounding policy (`privacy.roundPublicExits`,
   * default on). The random pick is remembered for 15 minutes, so a quote / preview and the trade that follows use
   * the same amount.
   */
  exitAmount(token: Address, amount: bigint): bigint {
    if (!this.privacy.roundPublicExits) return amount
    const key = `${getAddress(token)}:${amount}`
    const now = Date.now()
    for (const [k, v] of this.exitChoices) if (now - v.at > 15 * 60_000) this.exitChoices.delete(k)
    const hit = this.exitChoices.get(key)
    if (hit) return hit.amount
    const r = roundExitAmount(amount)
    this.exitChoices.set(key, { amount: r, at: now })
    return r
  }

  /**
   * What a swap of at most `amount` of tokenIn does now, so that a screen can show it and the swap keep to it. The cap is
   * the fee now, merges included, with room for a rise. When a private WHYPE note pays it: the rounded amount, and the fee
   * beside it (part of `spent` when tokenIn is WHYPE itself). Else tokenIn pays it, and the fee comes off BEFORE the
   * rounding, so "all" stays payable; only a WHYPE buy keeps its amount
   * (tickets and quick buys are made for it) and has the fee on top, as long as the balance covers both.
   * From the notes known locally; `waitMs` bounds the wait for a first sync. `own`: for a preparation, which cannot use
   * notes another one holds.
   */
  async swapPlan(tokenIn: Address, amount: bigint, o: { own?: boolean; group?: string; waitMs?: number } = {}): Promise<SwapPlan> {
    const token = getAddress(tokenIn)
    const first = this.exitAmount(token, amount)
    const whype = getAddress(this.dep.WHYPE)
    /** a WHYPE note pays. Without `p` (nothing known) no fee is within the cap: the swap itself says what is missing */
    const byGasNote = (amountIn: bigint, held: bigint, p?: { fee: bigint; merges: number }): SwapPlan => {
      const own = token === whype
      const room = p ? feeRoom(p.fee) : 0n
      const fee = own && p && room > held - amountIn ? held - amountIn : room
      return { amountIn, spent: own ? amountIn + fee : amountIn, cap: { feeToken: whype, fee, merges: p?.merges ?? 0, cached: true } }
    }
    if (!this.stateKnown) {
      const synced = this.allNotes({ cached: true }).catch(() => {})
      await (o.waitMs === undefined ? synced : Promise.race([synced, sleep(o.waitMs)]))
    }
    const held = this.localBalance(token)
    // more than there is: the swap itself says so
    if (held < first) return byGasNote(first, held)
    const top = amount < held ? amount : held
    // unknown fee (relayer unreachable, a token it cannot price): the swap itself says so
    const preview = async (x: bigint) => {
      const p = await this.spendPreview(token, 'swap', x, { local: o.own ? 'free' : 'gas', group: o.group }).catch(() => undefined)
      // the notes may be in a prepared swap of the same form (the click relays or releases it) or in an open try (a repeat spends them)
      return (!p || p.short) && !o.own ? this.spendPreview(token, 'swap', x, { local: 'all' }).catch(() => undefined) : p
    }
    let amountIn = first
    let p = await preview(first)
    for (let i = 0; p && i < 4; i++) {
      if (p.via === 'gas-note' && !p.short) return byGasNote(amountIn, held, p)
      const cap: SpendCap = { feeToken: token, fee: feeRoom(p.fee), merges: p.merges, cached: true }
      if (!i && !p.short && isAddressEqual(token, this.dep.WHYPE) && first + cap.fee <= held) return { amountIn, spent: first + cap.fee, cap }
      if (cap.fee >= top) throw new Error('amount is smaller than the relayer fee')
      amountIn = first + cap.fee <= top ? first : this.exitBelow(token, amount, top - cap.fee)
      const q = await preview(amountIn)
      if (q?.via === 'token' && !q.short && q.fee <= p.fee && q.merges <= p.merges) return { amountIn, spent: amountIn + cap.fee, cap }
      p = q
    }
    return byGasNote(first, held)
  }

  /** exitAmount for a swap of `amount` that may use at most `max` (its fee comes off): one pick per `amount` while it fits */
  private exitBelow(token: Address, amount: bigint, max: bigint): bigint {
    if (!this.privacy.roundPublicExits) return max
    const key = `${token}:${amount}:fee`
    const hit = this.exitChoices.get(key)
    if (hit && Date.now() - hit.at <= 15 * 60_000 && hit.amount <= max && hit.amount * 100n >= max * 96n) return hit.amount
    const r = roundExitAmount(max)
    this.exitChoices.set(key, { amount: r, at: Date.now() })
    return r
  }

  /**
   * amounts of `token` this wallet already made public: its own notes' amounts (deposits, swap outputs, returns) + its
   * public history. Not: notes others sent privately (mainnet 2026-12-10: a received 1 wNVDAx was flagged "already
   * public"), private sends and merges.
   */
  private async publicAmounts(token: Address): Promise<bigint[]> {
    const t = getAddress(token)
    const out: bigint[] = []
    try {
      for (const n of (await this.notes(t)).notes) if (!n.received) out.push(n.amount)
    } catch {}
    for (const h of await this.localHistory()) if (h.token && h.type !== 'send' && h.type !== 'merge' && isAddressEqual(h.token as Address, t)) out.push(BigInt(h.amount))
    for (const d of await this.depositRecords()) if (isAddressEqual(d.token, t)) out.push(BigInt(d.amount))
    return out
  }

  /**
   * What a public exit of `amount` of `token` would really use, before anything is signed (show it in the UI):
   * `amount` is rounded under the policy (the same call with the returned amount keeps it: rounding is idempotent),
   * plus a warning when the typed amount equals one of this wallet's public amounts, and LEFTOVER_ONLY for a sell
   * of nothing but an earlier sale's rounding leftover. A withdrawal (`kind` 'withdraw', the default) also gets the
   * deposit checks (`withdrawalWarnings`): an amount close to one of this wallet's deposits, a withdrawal soon after
   * one, a token few people deposited, and `recipient` being an address this wallet deposited from.
   */
  async exitPreview(token: Address, amount: bigint, o: { kind?: 'withdraw' | 'swap'; recipient?: Address } = {}): Promise<{ amount: bigint; requested: bigint; rounded: boolean; leftover: bigint; warnings: PrivacyWarning[] }> {
    const t = getAddress(token)
    const final = this.exitAmount(t, amount)
    const warnings: PrivacyWarning[] = []
    const exact = exactAmountWarning(t, amount, await this.publicAmounts(t), final)
    if (exact) warnings.push(exact)
    if (final !== amount) {
      warnings.push({ code: 'ROUNDED_EXIT', level: 'info', token: t, message: 'Rounded so this public amount does not repeat an exact one; the rest stays in your private balance.', data: { requested: amount.toString(), amount: final.toString() } })
    }
    if (o.kind === 'swap') {
      const dust = await this.leftoverOf(t)
      if (dust > 0n && (await this.balance(t)) <= dust) warnings.push(this.leftoverWarning(t, dust))
    } else {
      for (const w of await this.withdrawalWarnings(t, final, o.recipient)) {
        // the exact-amount warning already says it, more precisely
        if (w.code === 'AMOUNT_MATCHES_DEPOSIT' && exact) continue
        warnings.push(w)
      }
    }
    return { amount: final, requested: amount, rounded: final !== amount, leftover: amount - final, warnings }
  }

  /**
   * The deposit checks of a withdrawal of `amount` (the public, rounded amount) of `token`, for the confirm screen:
   * WITHDRAW_TO_DEPOSITOR, AMOUNT_MATCHES_DEPOSIT (within 1%), TIMING_NEAR_DEPOSIT (inside `timingWindowMs`) and
   * LOW_ANONYMITY. LOW_ANONYMITY only when this wallet deposited the token itself: a token bought inside the pool
   * has no deposit of the user's to be traced back to. The standard-amount hints stay with requestWithdrawal.
   * Deposit records are device-local: a wallet restored on a new device starts without them.
   */
  async withdrawalWarnings(token: Address, amount: bigint, recipient?: Address): Promise<PrivacyWarning[]> {
    const t = getAddress(token)
    const deposits = await this.depositRecords()
    const ownDeposit = deposits.some((d) => isAddressEqual(d.token, t))
    const publicDeposits = ownDeposit ? await this.publicDeposits(t) : undefined
    return checkWithdrawal(this.privacy, { token: t, amount, recipient, deposits, publicDeposits })
      .filter((w) => w.code !== 'NON_STANDARD_AMOUNT' && w.code !== 'MAX_PRIVACY_OFF')
  }

  /** rounding leftover of the last sale of `token` (device-local; cleared when the token is bought again) */
  private async leftoverOf(token: Address): Promise<bigint> {
    const m = await loadJson<Record<string, string>>(this.store, 'exitLeftovers', {})
    return BigInt(m[getAddress(token).toLowerCase()] ?? '0')
  }

  private async setLeftover(token: Address, amount: bigint) {
    const write = this.update<Record<string, string>>('exitLeftovers', {}, (m) => {
      const { [getAddress(token).toLowerCase()]: _, ...rest } = m
      return amount > 0n ? { ...rest, [getAddress(token).toLowerCase()]: amount.toString() } : rest
    })
    await within(write, STORE_WAIT.ms)
  }

  private leftoverWarning(token: Address, dust: bigint): PrivacyWarning {
    return {
      code: 'LEFTOVER_ONLY', level: 'danger', token,
      message: 'This is only the rounding leftover of an earlier sale. Its size follows from public amounts, so selling it alone links the two trades. Keep it private, or sell it together with your next buy of this token.',
      data: { leftover: dust.toString() },
    }
  }

  /**
   * After a trade: a "sell all" leaves its rounding leftover on record (selling only that later is refused unless
   * asked for), a buy of the token clears it (privacy audit #3). A partial sale records nothing: the rest is a real
   * position, its later sale is rounded like any other.
   */
  private async afterTrade(tokenIn: Address, tokenOut: Address, sellAll = false) {
    if (sellAll) await this.setLeftover(tokenIn, await this.balance(tokenIn).catch(() => 0n))
    await this.setLeftover(tokenOut, 0n)
  }

  /**
   * Max-privacy withdrawal: standard parts, each to its own fresh address (or all to `recipient`), each sent at a
   * random time inside the delay window and never sooner than `minAfterDeposit` after this wallet's last deposit of
   * the token. Everything waits in the client-side queue; run `runScheduled()` from a timer. With max privacy off
   * it withdraws now. Returns the plan (show parts, remainder and extra fees to the user).
   */
  async requestWithdrawal(token: Address, amount: bigint, o: { recipient?: Address; includeRemainder?: boolean; now?: number } = {}): Promise<RequestPlan & { hash?: Hex }> {
    const now = o.now ?? Date.now()
    const group = toHex(randomField(8), 8)
    const warnings = await this.privacyCheck({ token, amount, recipient: o.recipient, when: now })
    if (!this.privacy.maxPrivacy) {
      for (const w of warnings) this.warn(w)
      const hash = await this.withdraw(token, amount, o.recipient)
      return { token: getAddress(token), parts: [{ amount, notBefore: now, recipient: o.recipient }], remainder: 0n, warnings, group, hash }
    }
    const split = splitStandard(this.privacy, token, amount)
    const amounts = split.standardized ? [...split.parts] : [amount]
    if (split.standardized && o.includeRemainder && split.remainder > 0n) amounts.push(split.remainder)
    const lastDeposit = (await this.depositRecords()).filter((d) => isAddressEqual(d.token, token)).reduce((m, d) => Math.max(m, d.time), 0)
    const notBefore = lastDeposit ? lastDeposit + this.privacy.minAfterDeposit : 0
    const parts: RequestPlan['parts'] = []
    for (const a of amounts) {
      const fresh = o.recipient ? undefined : await this.freshAddress()
      parts.push({ amount: a, notBefore: now + randomDelayMs(this.privacy.delay, now, notBefore), recipient: o.recipient ?? fresh!.address, recipientIndex: fresh?.index })
    }
    parts.sort((a, b) => a.notBefore - b.notBefore)
    const fee = await this.fee(token, o.recipient ? 'withdraw' : 'withdraw_gas').catch(() => undefined)
    const plan: RequestPlan = {
      token: getAddress(token), parts, remainder: split.standardized && !o.includeRemainder ? split.remainder : 0n,
      extraRelayerFees: fee !== undefined ? fee * BigInt(Math.max(0, parts.length - 1)) : undefined,
      warnings: warnings.filter((w) => w.code !== 'NON_STANDARD_AMOUNT' || !split.standardized),
      group,
    }
    if (split.standardized && split.remainder > 0n) {
      plan.warnings.push({ code: 'NON_STANDARD_AMOUNT', level: 'info', token, message: 'Part of the amount is not a standard denomination.', data: { remainder: split.remainder.toString(), included: !!o.includeRemainder } })
    }
    for (const w of plan.warnings) this.warn(w)
    const items = await this.queue.add(parts.map((p) => ({
      kind: 'withdraw', token: getAddress(token), amount: p.amount.toString(), recipient: p.recipient, recipientIndex: p.recipientIndex, notBefore: p.notBefore, group,
    })))
    for (const item of items) this.emit({ stage: 'scheduled', item })
    return plan
  }

  /** the client-side queue (for the UI) */
  async scheduled(): Promise<ScheduledItem[]> {
    return this.queue.list()
  }

  /** cancel one scheduled item, or every waiting part of a request (by its group id) */
  async cancelScheduled(idOrGroup: string): Promise<number> {
    return this.queue.cancel(idOrGroup)
  }

  /** send what is due. Deposits need `walletClient` (the depositing account); custom kinds use `executors`. */
  async runScheduled(o: { walletClient?: WalletClient; now?: number } = {}): Promise<ScheduledItem[]> {
    const ex: Record<string, Executor> = {
      ...this.executors,
      // the item keeps what was handed to a relayer: a later try of it excludes that, or finds that it landed
      withdraw: async (i, save) =>
        this.withdraw(i.token, BigInt(i.amount), i.recipient, {
          freshIndex: i.recipientIndex,
          conflictWith: i.relayed ?? [],
          beforeRelay: async (a) => {
            i.relayed = [...(i.relayed ?? []), { nullifiers: [...a.nullifiers], commitments: [...a.commitments] }]
            await save?.()
          },
        }),
    }
    if (o.walletClient) ex.deposit = async (i) => this.deposit(o.walletClient!, i.token, BigInt(i.amount))
    return this.queue.runDue(ex, o.now)
  }

  /** Merge notes of `token` down to at most `maxNotes`. Dust (worth no more than a relayer fee) is left alone. */
  async consolidate(token: Address, maxNotes = 2): Promise<Hex[]> {
    const out: Hex[] = []
    const feeT = await this.fee(token, 'transfer').catch(() => 0n)
    for (;;) {
      const { notes, all, leaves } = await this.spendable(token)
      const useful = this.mainNotes(token, notes, all).filter((n) => n.amount > feeT).reverse() // smallest first
      if (useful.length <= maxNotes) return out
      out.push(await this.merge(token, useful[0], useful[1], all, leaves))
    }
  }

  // ---------------------------------------------------------------- background upkeep (random times)

  /**
   * ONE maintenance step (call it at random times, never right before a spend): keeps a WHYPE gas note and makes
   * every token "trade-ready" (one note covers the balance, so a trade never waits for a merge). Does at most one
   * transaction per call, so the upkeep of one user is spread over time. Returns what it did.
   */
  async maintain(): Promise<{ action: 'none' | 'merge' | 'gas-split'; token?: Address; hash?: Hex; skipped?: string }> {
    try {
      return await this.maintainOnce()
    } catch (e) {
      // a fee above the wallet's cap or an untrusted relayer: upkeep waits (it never pays such a fee)
      if (isRelayGuardError(e)) return { action: 'none', skipped: e.message }
      throw e
    }
  }

  private async maintainOnce(): Promise<{ action: 'none' | 'merge' | 'gas-split'; token?: Address; hash?: Hex }> {
    await this.tickets.load()
    const notes = this.free((await this.allNotes()).notes).filter((n) => !this.isReserved(n)) // ticket notes stay as they are
    const whype = assetOf(this.dep.WHYPE)
    const gasFee = await this.fee(this.dep.WHYPE, 'transfer').catch((e) => {
      if (isRelayGuardError(e)) throw e
      return 0n
    })
    // 1. no usable gas note but a WHYPE note that can give one: split it (self-transfer, change + gas note)
    const w = notes.filter((n) => n.asset === whype)
    if (gasFee > 0n && !w.some((n) => n.amount >= gasFee * GAS_NOTE_LOW && n.amount <= gasFee * GAS_NOTE_FEES * 2n) && w.length) {
      const big = w[0]
      if (big.amount > gasFee * GAS_NOTE_FEES * 3n) {
        const hash = await this.splitGas(big, gasFee)
        return { action: 'gas-split', token: this.dep.WHYPE, hash }
      }
    }
    // 2. merge the two smallest useful notes of the token with the most notes
    const byToken = new Map<string, Note[]>()
    for (const n of notes) byToken.set(n.token!, [...(byToken.get(n.token!) ?? []), n])
    let target: { token: Address; notes: Note[] } | null = null
    for (const [t, ns] of byToken) {
      const main = this.mainNotes(t as Address, ns, notes).filter((n) => n.amount > gasFee)
      if (main.length > 1 && (!target || main.length > target.notes.length)) target = { token: getAddress(t), notes: main }
    }
    if (!target) return { action: 'none' }
    const s = [...target.notes].reverse()
    const { all, leaves } = await this.spendable(target.token)
    const hash = await this.merge(target.token, s[0], s[1], all, leaves)
    return { action: 'merge', token: target.token, hash }
  }

  /**
   * Bounded background upkeep that keeps the balance TRADE-READY: when a token's private balance is split so that its
   * two largest notes cover less than `coverBps` of it (a trade of most of the balance would have to merge notes at the
   * click: one proof + one relayed transaction per merge, 2-3 s each, measured), ONE merge (a private self-transfer of
   * two notes into one) is made. At most one transaction per call. Rules (owner, 2026-12-11):
   *   - never while a user action is in flight or a trade / send screen is open (warm()), nor within 30 s after a user
   *     action; never on notes a ready ticket, a split-off ticket note or a prepared transaction holds
   *   - the fee always comes from a private WHYPE gas note (the token never shows); WHYPE notes pay their own way
   *   - never dust: the two notes merged are worth at least `minValueFees` x the fee (WHYPE / USDC from the relayer's
   *     shared fee table; other tokens only through `valueInWhype`, else they are left alone)
   *   - at most `maxFeePerDay` WHYPE of fees per day (kept in the encrypted store)
   * Returns what it did; `fee` (WHYPE base units) is for the wallet's activity list.
   */
  async keepTradeReady(o: UpkeepOptions = {}): Promise<UpkeepResult> {
    const now = o.now ?? Date.now()
    if (this.userInFlight > 0 || this.pending.size > 0) return { action: 'none', reason: 'busy' }
    if (now < this.warmUntil || now - this.lastUserActionAt < UPKEEP_QUIET_MS) return { action: 'none', reason: 'busy' }
    const maxFee = o.maxFeePerDay ?? UPKEEP_DEFAULTS.maxFeePerDay
    const minValueFees = BigInt(o.minValueFees ?? UPKEEP_DEFAULTS.minValueFees)
    const coverBps = BigInt(o.coverBps ?? UPKEEP_DEFAULTS.coverBps)
    const day = new Date(now).toISOString().slice(0, 10)
    const budget = await this.store.get(UPKEEP_KEY).then((v) => (v ? (JSON.parse(v) as { day: string; fees: string }) : null)).catch(() => null)
    const spentToday = budget?.day === day ? BigInt(budget.fees) : 0n
    const fee = await this.fee(this.dep.WHYPE, 'transfer').catch((e) => {
      if (isRelayGuardError(e)) throw e
      return null
    })
    if (fee === null || fee <= 0n) return { action: 'none', reason: 'no fee quote' }
    if (spentToday + fee > maxFee) return { action: 'none', reason: 'daily fee limit reached' }
    await this.tickets.load()
    const { notes: known } = await this.allNotes()
    // held notes stay as they are: tickets (and the notes split off for them), prepared transactions, notes in flight
    const all = this.free(known).filter((n) => !this.pending.has(n.commitment.toString()))
    const free = all.filter((n) => !this.isReserved(n))
    const whype = assetOf(this.dep.WHYPE)
    const gasNote = this.gasNoteOf(all, fee)
    const usdcFee = this.dep.USDC ? await this.fee(this.dep.USDC, 'transfer').catch(() => null) : null
    const byToken = new Map<string, Note[]>()
    for (const n of free) if (n.token) byToken.set(getAddress(n.token), [...(byToken.get(getAddress(n.token)) ?? []), n])
    for (const [t, ns] of byToken) {
      const token = t as Address
      const isW = ns[0].asset === whype
      // WHYPE: the gas note and ticket-sized notes (a ticket desk, also on another device, waits on them) stay
      const main = (isW ? this.mainNotes(token, ns, all).filter((n) => !ticketSizedNote(n.amount)) : ns).sort(byAmountDesc)
      if (main.length < 3) continue
      const total = main.reduce((x, n) => x + n.amount, 0n)
      if ((main[0].amount + main[1].amount) * 10_000n >= total * coverBps) continue
      // the merge is worth it: the two notes together are worth at least minValueFees fees
      const worth = async (amount: bigint): Promise<boolean> => {
        if (isW) return amount >= fee * minValueFees
        if (this.dep.USDC && isAddressEqual(token, this.dep.USDC)) return usdcFee !== null && amount >= usdcFee * minValueFees
        const v = o.valueInWhype ? await o.valueInWhype(token, amount).catch(() => null) : null
        return v !== null && v >= fee * minValueFees
      }
      // smallest first; dust below the rule is never merged
      const asc = [...main].reverse()
      let pair: [Note, Note] | null = null
      for (let i = 0; i + 1 < asc.length && !pair; i++) if (await worth(asc[i].amount + asc[i + 1].amount)) pair = [asc[i], asc[i + 1]]
      if (!pair) continue
      // the fee never names the token: a non-WHYPE merge needs a free gas note
      if (!isW && !gasNote) continue
      const { leaves } = await this.spendable(token)
      const hash = await this.merge(token, pair[0], pair[1], all, leaves, 'background', !isW)
      await this.store.set(UPKEEP_KEY, JSON.stringify({ day, fees: (spentToday + fee).toString() })).catch(() => {})
      return { action: 'merge', token, hash, fee, notes: main.length }
    }
    return { action: 'none', reason: 'trade-ready' }
  }

  /** random wait before the next maintenance step (default 10-60 min) */
  nextMaintenanceDelay(span = { minMs: 10 * 60_000, maxMs: 60 * 60_000 }) {
    return randomDelayMs(span)
  }

  /**
   * Pages: run maintain() + the privacy queue at random times while the page is open. Extensions should use
   * chrome.alarms with nextMaintenanceDelay() / queue.nextDueAt() instead (service workers stop when idle).
   */
  startBackground(o: { walletClient?: WalletClient; span?: { minMs: number; maxMs: number }; onError?: (e: unknown) => void } = {}) {
    if (this.bg) return
    const tick = async () => {
      try {
        await this.runScheduled({ walletClient: o.walletClient })
        await this.maintain()
        if (this.tickets.available) await this.tickets.provision()
      } catch (e) {
        o.onError?.(e)
      }
      this.bg = setTimeout(tick, this.nextMaintenanceDelay(o.span))
    }
    this.bg = setTimeout(tick, this.nextMaintenanceDelay(o.span))
  }

  stopBackground() {
    if (this.bg) clearTimeout(this.bg)
    this.bg = undefined
  }

  // ---------------------------------------------------------------- swaps (never delayed, never split)

  /**
   * The routes a private swap would try now, best first (without those the relayer refused in the last minutes). `amountIn`
   * leaves your notes (adapter fee 0.3% included).
   */
  async quoteSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<Route[]> {
    return this.usableRoutes(tokenIn, tokenOut, await this.quoteRoutes(tokenIn, tokenOut, amountIn, this.dep.vaultSwapAdapter))
  }

  /**
   * quoteSwap for DISPLAY (a panel's live quote, a price): answered from the QuoteBook's background stream of exactly
   * this swap (QuoteBook.shared), which every caller of the same pair and amount shares (other panels / tabs / sites
   * on the wallet, the quick trade's own watch); the key stays watched ~20 s after the last call. A click quotes with
   * quoteSwap (or the swap's own path) as before. [] when there is no route right now.
   */
  async quoteShared(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<Route[]> {
    const e = await this.quotes.shared({ tokenIn, tokenOut, amountIn, adapter: 'swap' })
    return e ? this.usableRoutes(tokenIn, tokenOut, e.routes) : []
  }

  /** routes for `amountIn` swapped by `adapter` (its 0.3% fee comes off first), best first */
  private async quoteRoutes(tokenIn: Address, tokenOut: Address, amountIn: bigint, adapter: Address): Promise<Route[]> {
    // a quote is what the user looks at before a click: the pair's independent price reading is read now, beside the
    // quote, so the click finds it (cached 30 s, at most one read per pair at a time; it never carries the amount)
    this.priceGuard?.prefetch(tokenIn, tokenOut)
    const net = afterAdapterFee(amountIn)
    // every on-chain quote read goes through the quote client (the keeper's read-only RPC proxy in wallets)
    const [onChain, k] = await Promise.all([
      this.onChainRoutes(this.quoteClient, tokenIn, tokenOut, net),
      kyberRoute({ tokenIn, tokenOut, amountIn: net, adapter, quoteProxyUrl: this.quoteProxyUrl, fetchImpl: this.quoteFetch }).catch(() => null),
    ])
    return [...onChain, ...(k ? [k] : [])].sort((a, b) => (a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0))
  }

  /**
   * the on-chain venues of a pair at `net` (already net of the adapter fee), read through `client`. `independent`:
   * the price guard's reads through the wallet's own RPC (no HTTP lookups through the keeper, security review 3 M-3)
   */
  private async onChainRoutes(client: PublicClient, tokenIn: Address, tokenOut: Address, net: bigint, independent = false): Promise<Route[]> {
    const qc = client as any
    const [direct, lp, pads, twoHop] = await Promise.all([
      findBestRoute({
        client: qc, tokenIn, tokenOut, amountIn: net, v3Quoter: this.dep.v3Quoter, whype: this.dep.WHYPE, quoteProxyUrl: this.quoteProxyUrl, fetchImpl: this.quoteFetch,
        // as before: on when the wallet's client is on Elysium mainnet (a proxy client usually has no `chain`)
        montraTwoHop: ((this.client as Partial<PublicClient> | undefined)?.chain ?? qc?.chain)?.id === 99901,
        ...(independent ? { montraApi: false } : {}),
      }).catch(() => [] as Route[]),
      this.dep.launchpad ? this.launchpadRoute(client, tokenIn, tokenOut, net).catch(() => null) : null,
      // other Elysium launchpads (Ascend, Clanker, Volta): v4 launch pools via the Universal Router
      // (+ PENDING_ALLOWLIST_LAUNCHPADS once their target is allowlisted on both adapters, read on chain)
      this.dep.chainId === 99901 ? launchpadVenueRoutes({ client: qc, tokenIn, tokenOut, amountIn: net, whype: this.dep.WHYPE, adapters: [this.dep.vaultSwapAdapter, ...(this.dep.ticketSwapAdapter ? [this.dep.ticketSwapAdapter] : [])] }).catch(() => [] as Route[]) : [],
      // their launches paired with KNTQ / VOLTA, from WHYPE in one transaction
      this.dep.chainId === 99901 ? v4TwoHopRoutes({ client: qc, tokenIn, tokenOut, amountIn: net, whype: this.dep.WHYPE }).catch(() => [] as Route[]) : [],
    ])
    return [...direct, ...(lp ? [lp] : []), ...pads, ...twoHop]
  }

  /** local / test deployments only: the TestLaunchpad stand-in for Montra (`deployment.launchpad`) */
  private async launchpadRoute(client: PublicClient, tokenIn: Address, tokenOut: Address, net: bigint): Promise<Route | null> {
    const lp = this.dep.launchpad!
    const buy = isAddressEqual(tokenIn, this.dep.WHYPE)
    if (!buy && !isAddressEqual(tokenOut, this.dep.WHYPE)) return null
    const token = buy ? tokenOut : tokenIn
    const amountOut = (await client.readContract({ address: lp, abi: LAUNCHPAD_ABI, functionName: 'quoteExactIn', args: [token, buy, net] })) as bigint
    if (amountOut <= 0n) return null
    return {
      venue: 'montra' as Route['venue'], description: `test launchpad ${buy ? 'buy' : 'sell'}`, tokenIn, tokenOut, amountIn: net, amountOut,
      build: (minOut: bigint, recipient: Address, deadline: bigint) => ({
        target: lp,
        callData: encodeFunctionData({ abi: LAUNCHPAD_ABI, functionName: 'swapExactIn', args: [token, buy, net, minOut, recipient, deadline] }),
        nativeIn: buy, nativeOut: !buy, usePermit2: false,
      }),
    } as Route
  }

  /**
   * Private swap: `amountIn` of tokenIn from your notes -> tokenOut, shielded straight back into the vault.
   * Tries routes best-first; if the relayer's simulation rejects one, re-proves with the next (which spends a note of all
   * earlier ones: the chain accepts at most one).
   * `includeFee`: when the fee would come out of tokenIn (no gas note), take it out of amountIn ("sell all").
   */
  async swap(
    tokenIn: Address, tokenOut: Address, amountIn: bigint,
    o: { slippageBps?: number; routes?: Route[]; includeFee?: boolean; sellAll?: boolean; minOutPer?: { out: bigint; per: bigint }; noPreempt?: boolean } & RelayOptions & ExactSwapOptions = {},
  ): Promise<SwapResult> {
    const op = this.newOp('swap')
    op.mark('click')
    return this.action(op, swapId(tokenIn, tokenOut, amountIn, o.typed), o, () => this.swapWith(op, tokenIn, tokenOut, amountIn, o))
  }

  /** the swap's amountIn after `includeFee` and the public-exit rounding (what leaves the notes, public) */
  private async swapAmount(tokenIn: Address, amountIn: bigint, includeFee?: boolean, group?: string, cached = false): Promise<{ amount: bigint; unrounded: bigint }> {
    if (includeFee) {
      const { all } = await this.spendable(tokenIn, group, { cached })
      // null = no free gas note; a failure (relayer unreachable, fee check) is the real error and must surface: swallowed,
      // it fell through to a fee in tokenIn and showed RELAYER_FEE_UNPRICEABLE for a meme sell (mainnet 2026-12-01)
      // a user's swap (not a preparation: `cached`) may take a WHYPE note a ticket holds, as its spend does (buildSpend);
      // without it a stock sell asked for a fee in the stock (RELAYER_FEE_UNPRICEABLE) while ticket WHYPE could pay
      const gas = await this.gasPlan(tokenIn, 'swap', [], all, !cached)
      if (!gas?.gasInput) {
        const f = await this.fee(tokenIn, 'swap')
        if (f >= amountIn) throw new Error('amount is smaller than the relayer fee')
        amountIn -= f
      }
    }
    // the swap's amountIn is public: rounded unless already round (privacy audit #3)
    return { amount: this.exitAmount(tokenIn, amountIn), unrounded: amountIn }
  }

  /** routes of a swap: the caller's, else a fresh QuoteBook entry, else quoted now (the book entry is returned too) */
  private async swapRoutes(tokenIn: Address, tokenOut: Address, amountIn: bigint, given?: Route[]): Promise<{ routes: Route[]; entry?: QuoteBookEntry }> {
    if (given) return { routes: this.usableRoutes(tokenIn, tokenOut, given) }
    const entry = this.quotes.get(tokenIn, tokenOut, amountIn, 'swap')
    if (entry) return { routes: this.usableRoutes(tokenIn, tokenOut, entry.routes), entry }
    return { routes: await this.quoteSwap(tokenIn, tokenOut, amountIn) }
  }

  /** routes the relayer refused recently (key: pair + venue + description) -> until, reason */
  private badRoutes = new Map<string, { until: number; reason: string }>()

  private routeKey(tokenIn: Address, tokenOut: Address, r: Route) {
    return `${getAddress(tokenIn)}:${getAddress(tokenOut)}:${r.venue}:${r.description}`
  }

  /** the relayer refused `route` in its simulation: do not use it for this pair for BAD_ROUTE_MS */
  private markBadRoute(tokenIn: Address, tokenOut: Address, route: Route, reason: string) {
    this.badRoutes.set(this.routeKey(tokenIn, tokenOut, route), { until: Date.now() + BAD_ROUTE_MS, reason })
  }

  /** `routes` without the ones refused recently (all of them when every route was refused: the best is tried again) */
  private usableRoutes(tokenIn: Address, tokenOut: Address, routes: Route[]): Route[] {
    if (!this.badRoutes.size) return routes
    const now = Date.now()
    for (const [k, v] of this.badRoutes) if (v.until <= now) this.badRoutes.delete(k)
    const ok = routes.filter((r) => !this.badRoutes.has(this.routeKey(tokenIn, tokenOut, r)))
    return ok.length ? ok : routes
  }

  /**
   * After a refusal BEFORE the send: the relayer's fee table is fetched again (a stale cached bucket would be refused
   * again), notes refused as in flight / spent are avoided for a minute (another device, a lagging view), and a
   * route the simulation refused is skipped for this pair for a while.
   */
  private async afterRefusal(e: unknown, spent: Note[], swap?: { tokenIn: Address; tokenOut: Address; route: Route }) {
    this.relayer.dropFeeCache()
    if (isNoteRefusal(e)) for (const n of spent) this.suspect.set(n.commitment.toString(), Date.now() + SUSPECT_NOTE_MS)
    if (swap && isRouteRefusal(e)) this.markBadRoute(swap.tokenIn, swap.tokenOut, swap.route, retryReasonOf(e))
    if (isSpentRefusal(e)) await this.resyncSpent(spent).catch(() => {})
  }

  /**
   * The relayer's simulation says an input is already spent (the same seed on another device spent it): before
   * re-proving, the spent set is synced again (everyone's nullifiers from the indexer: nothing about ours is sent),
   * every reservation of a note now known spent is released (prepared transactions holding it re-prove at their
   * submit) and the refused inputs the indexer does not show spent yet stay avoided until it does (a lagging index).
   */
  private async resyncSpent(refused: Note[]) {
    await this.indexer.syncNullifiers(this.vault)
    const reserved = new Map<string, Note>()
    for (const n of this.owned.values()) if (this.prepReserved.has(n.commitment.toString())) reserved.set(n.commitment.toString(), n)
    const check = [...refused, ...reserved.values()]
    const flags = this.indexer.spentLocal(this.vault, check.map((n) => toHex(n.nullifier)))
    check.forEach((n, i) => {
      const k = n.commitment.toString()
      if (flags[i]) {
        this.prepReserved.delete(k)
        this.prepOwners.delete(k)
        this.suspect.delete(k) // spent for good: notes() no longer offers it at all
      } else if (refused.includes(n)) this.suspect.set(k, Date.now() + SPENT_SUSPECT_MS)
    })
  }

  /** router calldata + adapterData of a swap through `route` (pre-built by the QuoteBook when it fits) */
  private async swapOrder(route: Route, tokenOut: Address, slip: bigint, entry?: QuoteBookEntry, floor?: bigint, op?: OpLike) {
    const adapter = this.dep.vaultSwapAdapter
    const own = (route.amountOut * (10_000n - slip)) / 10_000n
    let minOut = own
    // a caller's level (an order's limit / take-profit): the proof never accepts less, whatever the slippage
    if (floor !== undefined && floor > minOut) {
      if (route.amountOut < floor) throw Object.assign(new Error('slippage: the price is beyond the order level'), { code: 'BEYOND_LEVEL' })
      minOut = floor
    }
    // the order's own minOut is what the adapter enforces: router calldata built for a lower one still serves
    const pre = this.quotes.prebuilt(entry, route, own, Number(slip), PREBUILT_MIN_LEFT_SEC)
    const deadline = pre?.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 900)
    // a click (op): the price check may finish while the proof is made; the relay waits for it (op.gate)
    const ex = pre?.exec ?? (await this.routeExecution(route, minOut, adapter, deadline, Number(slip), op ? { gate: (p) => void (op.gate = p) } : {}))
    const out = new Note({ owner: this.keys, keyIndex: oneTimeKey(), amount: 0n, asset: assetOf(tokenOut) })
    const adapterData = encodeVaultOrder({ ...ex, tokenOut, minOut, notePubkey: out.pubkey, blinding: out.blinding, encryptedOutput: out.encrypt() })
    return { adapter, adapterData, deadline, minOut }
  }

  private async afterSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint, hash: Hex, sellAll?: boolean) {
    await this.record({ time: Date.now(), type: 'swap', token: getAddress(tokenIn), tokenOut: getAddress(tokenOut), amount: amountIn.toString(), hash })
    await this.afterTrade(tokenIn, tokenOut, !!sellAll).catch(() => {})
  }

  private async swapWith(
    op: OpTimeline, tokenIn: Address, tokenOut: Address, amountIn: bigint,
    o: { slippageBps?: number; routes?: Route[]; includeFee?: boolean; sellAll?: boolean; minOutPer?: { out: bigint; per: bigint }; noPreempt?: boolean } & ExactSwapOptions = {},
  ): Promise<SwapResult> {
    const slip = BigInt(o.slippageBps ?? 300)
    // routes quoted for another amount than the rounded one are re-quoted
    const a = o.exactIn ? { amount: amountIn, unrounded: amountIn } : await this.swapAmount(tokenIn, amountIn, o.includeFee)
    const exact = {
      ...(o.noVisibleFee ? { noVisibleFee: true } : {}), ...(o.cap ? { cap: this.startCap(o.cap) } : {}),
    }
    amountIn = a.amount
    if (amountIn !== a.unrounded && o.routes) o = { ...o, routes: undefined }
    const { routes, entry } = await this.swapRoutes(tokenIn, tokenOut, amountIn, o.routes)
    op.mark('quote-ready')
    if (!routes.length) throw new Error('no route for this pair')
    let lastErr: unknown
    for (const route of routes) {
      // a route refused while this swap ran (an earlier route of the loop failed for the same reason) is skipped
      if (route !== routes[0] && this.badRoutes.has(this.routeKey(tokenIn, tokenOut, route))) continue
      this.emit({ stage: 'route', description: route.description })
      const floor = o.minOutPer && o.minOutPer.per > 0n ? (amountIn * o.minOutPer.out) / o.minOutPer.per : undefined
      op.gate = undefined
      const { adapter, adapterData } = await this.swapOrder(route, tokenOut, slip, entry, floor, op)
      op.mark('exec-ready')
      try {
        const hash = await this.spend(tokenIn, amountIn, 'swap', (change) => change, { recipient: adapter, adapterData, noPreempt: !!o.noPreempt, ...exact }, op, { tokenIn, tokenOut, route })
        await this.afterSwap(tokenIn, tokenOut, amountIn, hash, o.sellAll)
        return { hash, route, amountIn, ...op.result() }
      } catch (e) {
        lastErr = e
        const msg = (e as Error).message
        if (op.hash || op.calledOff || !/relayer 4\d\d|simulat|revert|already being relayed/i.test(msg)) throw e
        op.retry(`route ${route.description}: ${msg}`)
        this.emit({ stage: 'route', description: route.description, rejected: msg.slice(0, 200) })
      }
    }
    throw lastErr
  }

  /**
   * calldata for `route`, paying out to `adapter`. Decoded and checked before anything is proved or signed: the
   * router must pay the output to `adapter` (routeCheck.ts; swaps and ticket orders both come through here).
   */
  private async routeExecution(route: Route, minOut: bigint, adapter: Address, deadline: bigint, slippageBps: number, o: { gate?: (p: Promise<unknown>) => void } = {}): Promise<RouteExecution> {
    // the quote came through the keeper: its amountOut (hence minOut) is checked against the user's own RPC. The check
    // runs beside the calldata build; with `gate` (a click) it may also run on beside the proof: the caller awaits it
    // before anything is relayed (a cold check reads a price ladder on the RPC: 7-9 s measured on mainnet)
    const check = this.priceGuard?.check(route, slippageBps)
    check?.catch(() => {})
    let ex: RouteExecution
    if (route.venue === 'kyberswap') {
      const { amountOut: _, ...rest } = await kyberBuild(route, { adapter, slippageBps, deadline, quoteProxyUrl: this.quoteProxyUrl, fetchImpl: this.quoteFetch })
      ex = rest
    } else ex = route.build(minOut, adapter, deadline)
    assertRouteRecipient(ex, { adapter, tokenIn: route.tokenIn, tokenOut: route.tokenOut, ...deploymentRouters(this.dep) })
    if (check) {
      if (o.gate) o.gate(check)
      else await check
    }
    return ex
  }

  // ---------------------------------------------------------------- fast trades (pre-proved tickets)

  /**
   * Private buy in about a second. Click order: a ready ticket of exactly `amountIn` WHYPE (0.1 / 0.5 / 1 / 5: the
   * click only signs an order), else a swap prepared for this token and size while it was on screen (QuickTrades,
   * `w.quick.set(token, { buy })`: the click only relays), else a normal private swap with a proof at the click.
   * `path` says which ran; `retryReason` why an earlier way was left (a ticket order refused, a prepared proof that
   * became invalid or was refused). `limit`: the numbers shown for this buy; a ticket or a prepared swap outside them
   * is not used.
   */
  async buyFast(tokenOut: Address, amountIn: bigint, o: { slippageBps?: number; routes?: Route[]; noPreempt?: boolean; limit?: SwapLimit } & RelayOptions = {}): Promise<FastTradeResult> {
    const op = this.newOp('buy')
    op.mark('click')
    return this.action(op, swapId(this.dep.WHYPE, tokenOut, amountIn, o.limit?.amountIn), o, () => this.buyWith(op, tokenOut, amountIn, o))
  }

  private async buyWith(op: OpTimeline, tokenOut: Address, amountIn: bigint, { limit, ...o }: NonNullable<Parameters<SottoVaultWallet['buyFast']>[2]>): Promise<FastTradeResult> {
    if (!op.earlier.length && this.tickets.available && (TICKET_SIZES as readonly bigint[]).includes(amountIn) && (!limit || limit.amountIn === amountIn)) {
      const from = op.timeline.length
      try {
        const r = await this.tickets.buy(tokenOut, amountIn, { ...o, op, ...(limit ? { minOut: limit.minOut, maxFee: limit.cap.fee } : {}) })
        if (r) return await this.fastDone(r, this.dep.WHYPE, tokenOut, false, op)
      } catch (e) {
        await this.ticketFailed(op, from, e)
        op.retry(`ticket: ${(e as Error).message}`)
        this.emit({ stage: 'route', description: 'ticket', rejected: (e as Error).message.slice(0, 200) })
      }
    }
    const p = this.quick.take(tokenOut, 'buy', { amount: amountIn, slippageBps: o.slippageBps })
    if (p) return this.fastPrepared(p, op, limit)
    const r = await this.swapWith(op, this.dep.WHYPE, tokenOut, limit?.amountIn ?? amountIn, { ...o, ...(limit ? exactly(limit) : {}) })
    return { ...r, viaTicket: false, path: 'fallback' }
  }

  /**
   * Private sell of `fractionBps` (100% / 50% / 25%) of a position. Click order: its sell ticket when one is ready (no
   * proof at the click), else the sell prepared for this share while the token was on screen (QuickTrades), else a
   * normal private swap of that share of the whole balance (rounded like every public exit).
   */
  async sellFast(token: Address, fractionBps = 10_000, o: { slippageBps?: number; routes?: Route[]; allowLeftover?: boolean; noPreempt?: boolean } & RelayOptions = {}): Promise<FastTradeResult> {
    const op = this.newOp('sell')
    op.mark('click')
    // the leaves already downloaded are decrypted first (local, usually nothing): the ticket and the prepared sell are
    // checked against the position as it is now, so a buy that landed since is never left out of the sale
    await this.scan()
    const amount = (this.localBalance(token) * BigInt(fractionBps)) / 10_000n
    return this.action(op, { ...swapId(token, this.dep.WHYPE, amount), share: fractionBps }, o, () => this.sellWith(op, token, fractionBps, o))
  }

  private async sellWith(op: OpTimeline, token: Address, fractionBps: number, o: NonNullable<Parameters<SottoVaultWallet['sellFast']>[2]>): Promise<FastTradeResult> {
    // nothing but an earlier sale's rounding leftover: refused on EVERY path (ticket, prepared, fallback), not only the
    // fallback (mainnet 2026-12-02: the extension's "Sell all" sold 713, 2.7, 0.014 and 0.0001 MONDESKS of leftovers
    // through prepared / ticket sells, each linkable to the sale before and each paying a relayer fee)
    if (this.privacy.roundPublicExits && !o.allowLeftover) {
      const dust = await this.leftoverOf(token)
      const local = this.localBalance(token)
      if (dust > 0n && local > 0n && local <= dust) {
        const w = this.leftoverWarning(getAddress(token), dust)
        this.warn(w)
        throw Object.assign(new Error(w.message), { code: 'LEFTOVER_ONLY' })
      }
    }
    if (!op.earlier.length && this.tickets.available) {
      const from = op.timeline.length
      try {
        const position = this.localNotes(token).map((n) => n.commitment)
        const r = await this.tickets.sell(token, fractionBps, { ...o, op, position })
        if (r) return await this.fastDone(r, token, this.dep.WHYPE, fractionBps === 10_000, op)
      } catch (e) {
        await this.ticketFailed(op, from, e)
        op.retry(`ticket: ${(e as Error).message}`)
        this.emit({ stage: 'route', description: 'ticket', rejected: (e as Error).message.slice(0, 200) })
      }
    }
    // a prepared sell of this share of the SAME position (QuickTrades checks the position did not change)
    const p = this.quick.take(token, 'sell', { fractionBps, slippageBps: o.slippageBps })
    if (p) return this.fastPrepared(p, op)
    const bal = await this.balance(token)
    const amount = (bal * BigInt(fractionBps)) / 10_000n
    if (amount <= 0n) throw new Error('nothing to sell')
    const dust = this.privacy.roundPublicExits ? await this.leftoverOf(token) : 0n
    if (dust > 0n && bal <= dust && !o.allowLeftover) {
      const w = this.leftoverWarning(getAddress(token), dust)
      this.warn(w)
      throw Object.assign(new Error(w.message), { code: 'LEFTOVER_ONLY' })
    }
    const r = await this.swapWith(op, token, this.dep.WHYPE, amount, { ...o, includeFee: true, sellAll: fractionBps === 10_000 })
    return { ...r, viaTicket: false, path: 'fallback' }
  }

  /**
   * May a normal trade follow a ticket order that did not go through? Returns when it may (it then excludes the order).
   * Not when the outcome is unknown, and not when the relayer lets the order's notes rest (it reverted on chain): the
   * relayer would refuse a trade that excludes the order, and one with other notes could be executed next to it.
   */
  private async ticketFailed(op: OpTimeline, from: number, e: unknown): Promise<void> {
    const unknown = op.calledOff ? (e as Error) : ticketOutcomeUnknown(op, from, e)
    if (unknown) throw unknown
    if (!op.earlier.length || !(op.hash || isRelayerCooldown(e))) return
    await this.indexer.syncNullifiers(this.vault).catch(() => {})
    try {
      await this.judgeEarlier(op)
    } catch (x) {
      if (!(x instanceof LandedEarlier)) throw x
      throw Object.assign(new Error(`the order was executed although the relayer reported a failure (${x.hash}): check the balance before trading again`), { code: 'OUTCOME_UNKNOWN', hash: x.hash, cause: e })
    }
    if (op.earlier.length) {
      throw Object.assign(new Error(`the order did not go through, and it stays valid for up to two minutes: no second trade was made. Try again after that (${(e as Error).message.slice(0, 160)})`), { code: 'ORDER_STILL_VALID', cause: e })
    }
  }

  /** a quick buy / sell through its prepared swap: the click's timeline continues in the prepared submit */
  private async fastPrepared(p: QuickPrepared, op: OpTimeline, limit?: SwapLimit): Promise<FastTradeResult> {
    // a swap restored after a restart: its quote is confirmed first (bounded wait); moved -> proved again (fallback)
    await (p as PreparedInternal<SwapResult>).verify?.()
    const r = (await p.submitWith(op, limit)) as SwapResult & { reproved: boolean }
    return { ...r, viaTicket: false, path: r.reproved ? 'fallback' : 'prepared', reproved: r.reproved }
  }

  private async fastDone(r: TicketTrade, tokenIn: Address, tokenOut: Address, sellAll: boolean, op: OpTimeline): Promise<FastTradeResult> {
    await this.record({ time: Date.now(), type: 'swap', token: getAddress(tokenIn), tokenOut: getAddress(tokenOut), amount: r.amountIn.toString(), hash: r.hash })
    await this.afterTrade(tokenIn, tokenOut, sellAll).catch(() => {})
    return { hash: r.hash, viaTicket: true, path: 'ticket', route: r.route, amountIn: r.amountIn, ...op.result() }
  }

  /**
   * Spend `amount` of `token` from private notes to an adapter with proof-bound instructions (e.g. funding a one-time
   * Hyperliquid account: `spendToAdapter(plan.out.token, plan.vaultAmount, plan.elysiumBridge, plan.adapterData)`,
   * see perpsFunding.ts). The relayer handles it as an adapter call (kind `swap`). `repeatOf`: what this one is for (its
   * final recipient). One for something else is never taken for a second try; `adapterData` is new with every plan.
   */
  async spendToAdapter(token: Address, amount: bigint, adapter: Address, adapterData: Hex, o: { allowVisibleFee?: boolean; repeatOf?: string; since?: number } = {}): Promise<Hex> {
    const op = this.newOp('adapter')
    op.mark('click')
    // a bridge / funding plan was shown with its fee: never switch the fee to the token without the user's yes
    const h = await this.action(op, { kind: 'adapter', token, with: `${adapter}:${o.repeatOf ?? ''}`, amounts: [amount] }, { since: o.since }, () =>
      this.spend(token, amount, 'swap', (change) => change, { recipient: adapter, adapterData, noVisibleFee: !o.allowVisibleFee }, op))
    await this.record({ time: Date.now(), type: 'withdraw', token: getAddress(token), amount: amount.toString(), hash: h, counterparty: adapter })
    return h
  }

  // ---------------------------------------------------------------- prepared transactions (prove while the form is edited)

  /**
   * Prove a private send now, relay it at the click (`submit()`): the click then costs only the relay. See Prepared.
   * Notes for it are reserved until submit / cancel / expiry (default `ttlMs` 5 min).
   */
  prepareSend(token: Address, to: Recipient, amount: bigint, o: { ttlMs?: number } = {}): Prepared<TimedHash> {
    let who: ShieldedAddress | undefined
    return this.prepared<TimedHash>('send', amount, o.ttlMs ?? PREPARED_TTL_MS, async (_h, owner) => {
      const recipient = (who = await this.resolve(to))
      const asset = assetOf(token)
      const built = await this.buildSpend(token, amount, 'transfer', (change) => [new Note({ recipient, amount, asset }), ...change], { reserve: owner })
      return {
        built,
        finish: async (hash, op) => {
          await this.recordSend(token, to, amount, hash)
          return { hash, ...op.result() }
        },
      }
    }, (op) => this.sendWith(op, token, to, amount, {}, who), async () => sendId(token, (who ??= await this.resolve(to)), amount))
  }

  /**
   * Prove a withdrawal now (amount rounded like withdraw(), privacy warnings now, fresh one-time address reserved
   * now), relay it at the click. Same options as withdraw() plus `ttlMs` (default 5 min). See Prepared.
   */
  prepareWithdraw(token: Address, amount: bigint, recipient?: Address, o: WithdrawOptions & { ttlMs?: number } = {}): Prepared<TimedHash> {
    let plan: Awaited<ReturnType<SottoVaultWallet['withdrawPlan']>> | undefined
    return this.prepared<TimedHash>('withdraw', this.exitAmount(token, amount), o.ttlMs ?? PREPARED_TTL_MS, async (h, owner) => {
      plan = await this.withdrawPlan(token, amount, recipient, o)
      await this.freshSubmitting(plan.to) // a prepared withdrawal may be sent at any click: its fresh index is taken
      h.amountIn = plan.amount
      const p = plan
      const built = await this.buildSpend(token, p.amount, p.kind, (change) => change, { recipient: p.to, gasDrop: p.gasDrop, reserve: owner })
      return {
        built,
        finish: async (hash, op) => {
          await this.recordWithdraw(token, p.amount, p.to, hash)
          return { hash, ...op.result() }
        },
      }
    }, (op) => (plan
      // the same rounded amount and the same (fresh) recipient as prepared
      ? this.withdrawWith(op, token, plan.amount, recipient, recipient ? o : { ...o, freshIndex: plan.freshIndex, gasDrop: plan.gasDrop })
      : this.withdrawWith(op, token, amount, recipient, o)), (used) => this.withdrawId(token, [amount, used], recipient))
  }

  /**
   * Prove a private swap now: amount rounding (and `includeFee`), route (the QuoteBook's when fresh, else quoted),
   * router calldata with a 900 s deadline, adapterData, proof. At the click only the relay is left. It is re-made
   * (normal swap path, all routes) when the relayer rejects it before the send (the refused route is then skipped),
   * its deadline is within 60 s, or (unless `requoteOnBetter: false`) the QuoteBook has a quote for the same swap
   * better by more than half the slippage. Default `ttlMs` 2 min. `group`: prepared swaps of one group may share the
   * WHYPE gas note (QuickTrades: the quick buy and the quick sell of one token). `plan`: amount and fees of swapPlan
   * (instead of `includeFee`). `atLeast`: the minimum a screen shows for that amount; the proof takes it over while the
   * price allows it.
   */
  prepareSwap(
    tokenIn: Address, tokenOut: Address, amountIn: bigint,
    o: { slippageBps?: number; routes?: Route[]; includeFee?: boolean; sellAll?: boolean; ttlMs?: number; group?: string; requoteOnBetter?: boolean; plan?: boolean; atLeast?: { amountIn: bigint; minOut: bigint } } = {},
  ): Prepared<SwapResult> {
    const first = o.includeFee ? amountIn : this.exitAmount(tokenIn, amountIn)
    let persist: { route: Route; quotedAt: number; requested: bigint } | undefined
    const p = this.prepared<SwapResult>('swap', first, o.ttlMs ?? PREPARED_SWAP_TTL_MS, async (h, owner) => {
      const slip = BigInt(o.slippageBps ?? 300)
      const plan = o.plan ? await this.swapPlan(tokenIn, amountIn, { own: true, group: o.group }) : undefined
      const a = plan ? { amount: plan.amountIn, unrounded: amountIn } : await this.swapAmount(tokenIn, amountIn, o.includeFee, o.group, true)
      h.amountIn = a.amount
      h.plan = plan
      const { routes, entry } = await this.swapRoutes(tokenIn, tokenOut, a.amount, a.amount !== a.unrounded ? undefined : o.routes)
      const route = routes[0]
      if (!route) throw new Error('no route for this pair')
      h.amountOut = route.amountOut
      h.route = route.description
      h.quotedAt = entry?.at ?? Date.now()
      this.emit({ stage: 'route', description: route.description })
      // calldata built now with a full deadline (a book-prebuilt one may be about to expire)
      const floor = o.atLeast?.amountIn === a.amount && route.amountOut >= o.atLeast.minOut ? o.atLeast.minOut : undefined
      const { adapter, adapterData, deadline, minOut } = await this.swapOrder(route, tokenOut, slip, undefined, floor)
      h.minOut = minOut
      const built = await this.buildSpend(tokenIn, a.amount, 'swap', (change) => change, { recipient: adapter, adapterData, reserve: owner, group: o.group, ...(plan ? { cap: this.startCap(plan.cap) } : {}) })
      /** the book's current best quote for this swap moved by more than half the slippage (+1: better, -1: worse) */
      const moved = (): number => {
        const e = this.quotes.get(tokenIn, tokenOut, a.amount, 'swap')
        if (!e) return 0
        const now = e.routes[0].amountOut * 10_000n
        if (now > route.amountOut * (10_000n + slip / 2n)) return 1
        if (now < route.amountOut * (10_000n - slip / 2n)) return -1
        return 0
      }
      persist = { route, quotedAt: h.quotedAt, requested: amountIn }
      return {
        built,
        swap: { tokenIn, tokenOut, route },
        expiresAt: Number(deadline) * 1000 - PREBUILT_MIN_LEFT_SEC * 1000,
        check: () => (o.requoteOnBetter !== false && moved() > 0 ? 'a better quote arrived' : undefined),
        stale: () => {
          const m = moved()
          return m > 0 ? 'the quote moved up beyond half the slippage' : m < 0 ? 'the quote moved down beyond half the slippage' : undefined
        },
        finish: async (hash, op) => {
          await this.afterSwap(tokenIn, tokenOut, a.amount, hash, o.sellAll)
          return { hash, route, amountIn: a.amount, ...op.result() }
        },
      }
    }, (op, limit) => (limit
      ? this.swapWith(op, tokenIn, tokenOut, limit.amountIn, { slippageBps: o.slippageBps, sellAll: o.sellAll, ...exactly(limit) })
      : this.swapWith(op, tokenIn, tokenOut, amountIn, { ...o, ...(o.plan ? { includeFee: !isAddressEqual(tokenIn, this.dep.WHYPE) } : {}), routes: undefined })), (used, limit) => swapId(tokenIn, tokenOut, amountIn, used, limit?.amountIn), { group: o.group })
    const slippageBps = o.slippageBps ?? 300
    return Object.assign(p, {
      snapshot: (): PersistedQuickSwap | undefined => {
        const b = p.built
        if (!b || !persist || p.state !== 'ready') return undefined
        return {
          v: 1, tokenIn: getAddress(tokenIn), tokenOut: getAddress(tokenOut), requested: persist.requested.toString(),
          ...(o.includeFee ? { includeFee: true } : {}), ...(o.sellAll ? { sellAll: true } : {}), slippageBps, ...(o.group ? { group: o.group } : {}),
          amountIn: p.amountIn.toString(), amountOut: String(p.amountOut ?? 0n), minOut: String(p.minOut ?? 0n), quotedAt: persist.quotedAt,
          expiresAt: p.expiresAt, route: { venue: persist.route.venue, description: persist.route.description },
          built: { tx: JSON.stringify({ args: b.tx.args, extData: b.tx.extData }, big), spent: b.spent.map((n) => n.commitment.toString()), feeToken: b.feeToken, feeKind: b.feeKind, fee: b.fee.toString(), leaves: b.leaves },
        }
      },
    }) as Prepared<SwapResult>
  }

  private rootWindow?: number

  /** why a prepared proof cannot be relayed as it is (checked locally, no network), or undefined */
  private preparedInvalid(b: BuiltSpend): string | undefined {
    if (this.indexer.spentLocal(this.vault, b.spent.map((n) => toHex(n.nullifier))).some(Boolean)) return 'an input note was spent'
    // another transaction of this wallet is relaying one of its notes right now: the relayer would refuse it
    // ("these notes are already being relayed"), and once that one lands the note is spent
    if (b.spent.some((n) => this.pending.has(n.commitment.toString()))) return 'an input note is in another transaction'
    // roots per insert: at most one per 2 leaves, so this never underestimates the root's age
    const age = Math.floor((this.rows.length - b.leaves) / 2)
    if (age >= (this.rootWindow ?? 4096) - PREPARED_ROOT_MARGIN) return 'its root is about to leave the root history'
    const t = this.relayer.cachedFees()
    const row = t?.fees[b.feeKind]
    const hit = row && Object.entries(row).find(([k]) => k.toLowerCase() === b.feeToken.toLowerCase())
    // fees are bucketed (the same for everyone): an outdated fee would also stand out
    if (hit && BigInt(hit[1]) !== b.fee) return 'the relayer fee changed'
    return undefined
  }

  /** the root of a prepared proof is past this share of the root history: a background refresher proves it again */
  private preparedRootOld(b: BuiltSpend): boolean {
    return Math.floor((this.rows.length - b.leaves) / 2) >= Math.floor((this.rootWindow ?? 4096) * 0.6)
  }

  private prepared<R extends { hash: Hex }>(
    kind: PreparedKind, amountIn: bigint, ttlMs: number,
    prepare: (h: { amountIn: bigint; amountOut?: bigint; minOut?: bigint; route?: string; quotedAt?: number; plan?: SwapPlan }, owner: string) => Promise<{
      built: BuiltSpend
      finish(hash: Hex, op: OpTimeline): Promise<R>
      check?(): string | undefined
      stale?(): string | undefined
      expiresAt?: number
      /** swaps: the route (a refusal of it marks it bad for this pair) */
      swap?: { tokenIn: Address; tokenOut: Address; route: Route }
    }>,
    normal: (op: OpTimeline, limit?: SwapLimit) => Promise<R>,
    /** what a later action has to be for it to count as this one again */
    idOf: (amountIn: bigint, limit?: SwapLimit) => ActionId | Promise<ActionId>,
    po: { group?: string } = {},
  ): PreparedInternal<R> {
    let state: PreparedState = 'preparing'
    let timer: ReturnType<typeof setTimeout> | undefined
    let built: BuiltSpend | undefined
    let ready_: Awaited<ReturnType<typeof prepare>> | undefined
    const h: { id: string; kind: PreparedKind; amountIn: bigint; amountOut?: bigint; minOut?: bigint; route?: string; quotedAt?: number; plan?: SwapPlan; expiresAt: number } = {
      id: new OpTimeline(`prepared-${kind}`).id, kind, amountIn, expiresAt: Date.now() + ttlMs,
    }
    const owner = `${po.group ?? ''}#${h.id}`
    const release = () => {
      this.prepCancel.delete(owner)
      if (built) this.releaseNotes(built.spent.map((n) => n.commitment.toString()), owner)
    }
    this.prepCancel.set(owner, () => {
      if (state === 'preparing' || state === 'ready') {
        state = 'cancelled'
        if (timer) clearTimeout(timer)
        release()
      }
    })
    const run = (async () => {
      // the vault's root history size, once (in parallel with the preparation)
      const rootWin = this.rootWindow === undefined
        ? Promise.resolve()
          .then(() => this.client.readContract({ address: this.vault, abi: treeAbi, functionName: 'rootHistorySize' }) as Promise<number | bigint>)
          .then((x) => { this.rootWindow ??= Number(x) || undefined }, () => {})
        : undefined
      const r = await prepare(h, owner)
      await rootWin
      built = r.built
      // it ended while the proof was made (cancelled, or its submit() stopped before it needed the proof): notes are free
      if ((state as PreparedState) !== 'preparing' && (state as PreparedState) !== 'submitting') {
        release()
        throw new Error('cancelled')
      }
      if (r.expiresAt !== undefined) h.expiresAt = Math.min(h.expiresAt, r.expiresAt)
      ready_ = r
      if (state === 'preparing') {
        state = 'ready'
        timer = setTimeout(() => {
          if (state !== 'ready') return
          state = 'expired'
          release()
        }, Math.max(0, h.expiresAt - Date.now()))
        ;(timer as { unref?: () => void }).unref?.()
      }
      return r
    })()
    run.catch(() => {
      if (state === 'preparing') state = 'failed'
    })
    const ready = run.then(() => {})
    ready.catch(() => {})
    const self = this
    const check = (): string | undefined => {
      if (state !== 'ready' || !ready_) return state === 'expired' ? 'it expired' : state === 'failed' ? 'preparing failed' : state !== 'preparing' ? state : undefined
      if (Date.now() >= h.expiresAt) return 'it expired'
      return self.preparedInvalid(ready_.built) ?? ready_.check?.()
    }
    /** why this proof is outside what the user was shown, or undefined */
    const outside = (r: Awaited<ReturnType<typeof prepare>>, l?: SwapLimit): string | undefined => {
      if (!l || !r.swap) return undefined
      const feeOf = (token: Address, fee: bigint) => (isAddressEqual(token, r.swap!.tokenIn) ? fee : 0n)
      const { fee, feeToken } = r.built
      if (!isAddressEqual(feeToken, r.swap.tokenIn) && (fee > l.cap.fee || !isAddressEqual(feeToken, l.cap.feeToken))) return 'its fee is not within what was shown'
      if (h.amountIn + feeOf(r.built.feeToken, r.built.fee) > l.amountIn + feeOf(l.cap.feeToken, l.cap.fee)) return 'it takes more than what was shown'
      return (h.minOut ?? 0n) < l.minOut ? 'its minimum is below what was shown' : undefined
    }
    /** take it for the click, at once (from here on nobody can cancel it); true when it had expired */
    const begin = (): boolean => {
      if (state === 'cancelled') throw new Error('this prepared transaction was cancelled')
      if (state === 'submitting' || state === 'submitted') throw new Error('this prepared transaction was already submitted')
      const expired = state === 'expired'
      state = 'submitting'
      if (timer) clearTimeout(timer)
      return expired
    }
    const submitWith = async (op: OpTimeline, limit?: SwapLimit, expired = begin()): Promise<R & { reproved: boolean; retryReason?: string }> => {
      const again = async (reason: string) => {
        release()
        op.retry(`prepared ${kind}: ${reason}`)
        self.emit({ stage: 'retrying', reason: `prepared ${kind}: ${reason}; proving again` })
        return { ...(await normal(op, limit)), reproved: true }
      }
      try {
        let r: Awaited<typeof run> | undefined
        try {
          r = await run
        } catch {}
        const reason = !r ? 'preparing failed' : expired || Date.now() >= h.expiresAt ? 'it expired' : self.preparedInvalid(r.built) ?? (excludesAll(r.built.tx.args.inputNullifiers, op.earlier) ? r.check?.() ?? outside(r, limit) : 'it could land next to the order refused before')
        if (!r || reason) return await again(reason ?? 'invalid')
        op.mark('proof-ready')
        op.quotedOut = r.swap?.route.amountOut
        let hash: Hex
        try {
          hash = await self.relay(r.built.tx, r.built.spent, r.built.gasDropTo, op)
        } catch (e) {
          // refused before the send (simulation, stale root, fee, notes in flight): one fresh try on the normal path,
          // with a fresh fee table, without the refused route. The relayer has this proof, so the new one excludes it
          // (op.earlier), unless the notes turn out to be spent by somebody else: then it uses others
          if (op.hash || op.calledOff || !isPreSendRejection(e)) throw e
          await self.afterRefusal(e, r.built.spent, r.swap)
          return await again(`the relayer refused it: ${retryReasonOf(e)}`)
        } finally {
          release()
        }
        return { ...(await r.finish(hash, op)), reproved: false }
      } finally {
        state = 'submitted'
        release()
      }
    }
    return {
      id: h.id,
      kind,
      get amountIn() {
        return h.amountIn
      },
      set amountIn(v: bigint) {
        h.amountIn = v
      },
      get amountOut() {
        return h.amountOut
      },
      set amountOut(v: bigint | undefined) {
        h.amountOut = v
      },
      get minOut() {
        return h.minOut
      },
      get route() {
        return h.route
      },
      get quotedAt() {
        return h.quotedAt
      },
      get plan() {
        return h.plan
      },
      get expiresAt() {
        return h.expiresAt
      },
      set expiresAt(v: number) {
        h.expiresAt = v
      },
      get state() {
        return state
      },
      ready,
      check,
      stale() {
        const c = check()
        if (c || state !== 'ready' || !ready_) return c
        if (self.preparedRootOld(ready_.built)) return 'its root is getting old'
        if (h.expiresAt - Date.now() < 30_000) return 'it expires soon'
        return ready_.stale?.()
      },
      cancel() {
        if (state === 'submitting' || state === 'submitted') return
        state = 'cancelled'
        if (timer) clearTimeout(timer)
        release()
      },
      async submit(limit, o = {}) {
        const op = self.newOp(kind)
        op.mark('click')
        const expired = begin()
        try {
          return await self.action(op, await idOf(h.amountIn, limit), { since: o.since }, () => submitWith(op, limit, expired))
        } finally {
          state = 'submitted'
          release()
        }
      },
      submitWith,
      get built() {
        return state === 'ready' ? ready_?.built : undefined
      },
    }
  }

  /**
   * The quick swap kept on the device for `token` / `side` as a ready prepared swap, if it is still usable for exactly
   * `want` (see PersistedQuickSwap); undefined otherwise (it is then removed).
   */
  private quickRecs?: Promise<Record<string, QuickRecord>>
  private quickWrite: Promise<unknown> = Promise.resolve()

  /** the kept quick swaps (one store value); with `change`: changed (expired ones dropped) and written back */
  private quickRecords(change?: (m: Record<string, QuickRecord>) => void): Promise<Record<string, QuickRecord>> {
    this.quickRecs ??= this.store.get(QUICK_STORE).then((v) => (v ? (JSON.parse(v) as Record<string, QuickRecord>) : {})).catch(() => ({}))
    if (!change) return this.quickRecs
    const run = this.quickRecs.then(async (m) => {
      change(m)
      for (const [k, r] of Object.entries(m)) if (!(r?.expiresAt > Date.now())) delete m[k]
      await (Object.keys(m).length ? this.store.set(QUICK_STORE, JSON.stringify(m)) : this.store.delete(QUICK_STORE))
      return m
    })
    this.quickWrite = this.quickWrite.then(() => run, () => run).catch(() => {})
    return run.catch(() => ({}))
  }

  /** the key of this wallet's local position in `token` (its unspent notes), as QuickTrades compares it */
  private positionKey(token: Address): string {
    return this.localNotes(token).map((n) => n.commitment.toString()).sort().join(',')
  }

  private async restoreQuick(token: Address, side: 'buy' | 'sell', want: { amount?: bigint; bps?: number; slippageBps?: number; posKey?: string; group: string }): Promise<QuickPrepared | undefined> {
    const k = quickSlot(token, side)
    const rec = (await this.quickRecords())[k]
    if (!rec) return undefined
    const drop = () => void this.quickRecords((m) => void (m[k] === rec && delete m[k]))
    if (rec?.v !== 1 || rec.expiresAt - Date.now() < QUICK_RESTORE_MIN_LEFT_MS) return void drop()
    // the notes it spends must be known: the device cache (or, without one, the first sync); leaves synced since the
    // restart are decrypted first, so a buy that landed meanwhile changes the position (final mainnet run 2026-12-02:
    // a kept "sell all" made before a buy was taken back and sold only the old position)
    await this.allNotes({ cached: true }).catch(() => {})
    await this.scan().catch(() => {})
    const posNow = side === 'sell' ? this.positionKey(token) : undefined
    const same = side === 'buy' ? rec.amount === want.amount?.toString() : rec.bps === want.bps && rec.posKey === want.posKey && rec.posKey === posNow
    if (!same || rec.slippageBps !== (want.slippageBps ?? 300) || (rec.group ?? '') !== want.group) return undefined
    const byC = new Map([...this.owned.values()].map((n) => [n.commitment.toString(), n]))
    const spent = rec.built.spent.map((c) => byC.get(c))
    if (spent.some((n) => !n)) return void drop()
    const notes = spent as Note[]
    if (this.indexer.spentLocal(this.vault, notes.map((n) => toHex(n.nullifier))).some(Boolean)) return void drop()
    let tx: BuiltSpend['tx']
    try {
      tx = JSON.parse(rec.built.tx, unbig)
    } catch {
      return void drop()
    }
    if (this.relayerAddr && !isAddressEqual(tx.extData.relayer, this.relayerAddr)) return void drop()
    const built: BuiltSpend = { tx, spent: notes, feeToken: rec.built.feeToken, feeKind: rec.built.feeKind, fee: BigInt(rec.built.fee), leaves: rec.built.leaves }
    const tokenIn = getAddress(rec.tokenIn)
    const tokenOut = getAddress(rec.tokenOut)
    const amountIn = BigInt(rec.amountIn)
    const slip = BigInt(rec.slippageBps)
    const route = {
      venue: rec.route.venue, description: rec.route.description, tokenIn, tokenOut, amountIn, amountOut: BigInt(rec.amountOut),
      build: () => {
        throw new Error('a restored prepared swap has no route builder')
      },
    } as unknown as Route
    const key = { tokenIn, tokenOut, amountIn, adapter: 'swap' as const }
    /** the book's current quote moved by more than half the slippage (either way) */
    const moved = () => {
      const e = this.quotes.get(tokenIn, tokenOut, amountIn, 'swap')
      if (!e) return false
      const now = e.routes[0].amountOut * 10_000n
      return now > route.amountOut * (10_000n + slip / 2n) || now < route.amountOut * (10_000n - slip / 2n)
    }
    let verified = Date.now() - rec.quotedAt <= QUICK_FRESH_QUOTE_MS
    const p = this.prepared<SwapResult>('swap', amountIn, Math.max(0, rec.expiresAt - Date.now()), async (h, owner) => {
      h.amountIn = amountIn
      h.amountOut = route.amountOut
      h.minOut = BigInt(rec.minOut)
      h.route = route.description
      h.quotedAt = rec.quotedAt
      const keys = notes.map((n) => n.commitment.toString())
      if (keys.some((c) => this.heldByOthers(c, want.group) || this.pending.has(c))) throw new Error('its notes are used by another transaction')
      this.reserveNotes(keys, owner)
      return {
        built,
        swap: { tokenIn, tokenOut, route },
        expiresAt: rec.expiresAt,
        check: () => (verified && moved() ? 'the quote moved beyond half the slippage since it was prepared' : undefined),
        stale: () => (moved() ? 'the quote moved beyond half the slippage' : undefined),
        finish: async (hash, op) => {
          await this.afterSwap(tokenIn, tokenOut, amountIn, hash, rec.sellAll)
          return { hash, route, amountIn, ...op.result() }
        },
      }
    }, (op, limit) => this.swapWith(op, tokenIn, tokenOut, limit?.amountIn ?? BigInt(rec.requested), { slippageBps: rec.slippageBps, sellAll: rec.sellAll, ...(limit ? exactly(limit) : { includeFee: rec.includeFee }) }), (used, limit) => swapId(tokenIn, tokenOut, BigInt(rec.requested), used, limit?.amountIn), { group: rec.group })
    try {
      await p.ready
    } catch {
      return undefined
    }
    if (p.state !== 'ready') return undefined
    const self = this
    let verifying: Promise<void> | undefined
    Object.defineProperty(p, 'verified', { get: () => verified })
    return Object.assign(p, {
      verify(): Promise<void> {
        if (verified) return Promise.resolve()
        verifying ??= (async () => {
          await Promise.race([self.quotes.shared(key, { leaseMs: 20_000 }).catch(() => undefined), sleep(QUICK_VERIFY_MS)])
          // with a quote: check() now compares against it (moved -> proved again at the click); none in time: the
          // proof's own minimum still holds on chain
          verified = true
        })()
        return verifying
      },
    }) as unknown as QuickPrepared
  }

  /** background ticket upkeep: at most `maxProofs` proofs (default 1) per call. Run it from a timer / alarm. */
  async provisionTickets(o: { maxProofs?: number } = {}): Promise<string[]> {
    return this.tickets.provision(o)
  }

  /**
   * split `note` into [first, rest] with a private self-transfer (fee from a gas note, else from the rest). Returns the
   * hash and the commitment of the `first` output (the ticket desk holds that note for its future ticket).
   */
  private async splitNote(note: Note, first: bigint): Promise<{ hash: Hex; first: bigint }> {
    const token = getAddress(note.token as Address)
    const { all, leaves } = await this.spendable(token)
    const plan = (await this.gasPlan(token, 'transfer', [note], all)) ?? { gasFee: 0n, fee: await this.fee(token, 'transfer') }
    if (note.amount < first + plan.fee) throw new Error('note too small to split')
    const asset = assetOf(token)
    const rest = note.amount - first - plan.fee
    const out = new Note({ owner: this.keys, amount: first, asset })
    const inputs = [note, ...(plan.gasInput ? [plan.gasInput] : [])]
    const hash = await this.holding(inputs, async () => {
      this.emit({ stage: 'proving', token })
      // the shared incremental tree is read synchronously by buildVaultTransaction: nothing awaited in between
      const relayer = await this.relayerAddress()
      const tx = await buildVaultTransaction({
        tree: this.treeCache.treeFor(leaves), token, inputs: [note],
        outputs: [out, ...(rest > 0n ? [new Note({ owner: this.keys, amount: rest, asset })] : [])],
        fee: plan.fee, gasInput: plan.gasInput, gasFee: plan.gasFee, owner: this.keys,
        relayer, artifacts: this.artifacts, priority: 'background',
      })
      return this.relay(tx, inputs)
    })
    return { hash, first: out.commitment }
  }

  /**
   * Background upkeep (split / merge / gas split) holds its input notes while it proves (a prepared transaction or a
   * click picking the same note would be refused by the relayer as "already being relayed" or spent). Refuses notes a
   * prepared transaction holds: the upkeep then waits for its next round.
   */
  private async holding<T>(notes: Note[], fn: () => Promise<T>): Promise<T> {
    const keys = notes.map((n) => n.commitment.toString())
    if (keys.some((k) => this.prepReserved.has(k) || this.pending.has(k))) throw new Error('upkeep: its notes are in use right now; next round')
    const owner = `bg#${randomField(4).toString(16)}`
    this.reserveNotes(keys, owner)
    try {
      return await fn()
    } finally {
      this.releaseNotes(keys, owner)
    }
  }

  /** notes backing ready tickets are left alone by merges, gas-note picks and (when possible) normal spends */
  private isReserved(n: Note) {
    return this.tickets.reserved().has(('0x' + n.commitment.toString(16).padStart(64, '0')).toLowerCase())
  }

  // ---------------------------------------------------------------- internals

  /** the WHYPE note kept as gas note: the smallest WHYPE note that pays at least a few relayer fees */
  private gasNoteOf(all: Note[], gasFee: bigint, exclude = new Set<string>(), takeTicket = false): Note | undefined {
    const w = assetOf(this.dep.WHYPE)
    const ok = all.filter((n) => n.asset === w && n.amount >= gasFee && !exclude.has(n.commitment.toString()) && !this.pending.has(n.commitment.toString()))
    const free = ok.filter((n) => !this.isReserved(n)).sort(byAmountDesc).reverse()[0]
    // a user's action may take a note a ready ticket holds (the ticket dies, upkeep drops it): the fee stays hidden
    // instead of failing for a token the relayer cannot price (mainnet 2026-12-10: 0.147 private WHYPE sat in quick-buy
    // tickets, a wNVDAx send was refused "the relay cannot take its fee in this token")
    return free ?? (takeTicket ? ok.sort(byAmountDesc).reverse()[0] : undefined)
  }

  /** main notes of a token: for WHYPE, without the reserved gas note (when there is more than one note) */
  private mainNotes(token: Address, notes: Note[], all: Note[]): Note[] {
    if (!isAddressEqual(token, this.dep.WHYPE) || notes.length < 2) return notes
    const gasFee = this.lastGasFee ?? 0n
    const g = this.gasNoteOf(all, gasFee)
    return g ? notes.filter((n) => n.commitment !== g.commitment) : notes
  }

  private lastGasFee?: bigint

  /**
   * Relayer payment: a WHYPE gas note that is not one of `mainInputs` (asset stays hidden), or null when there is
   * none and the fee has to come from the main notes.
   */
  private async gasPlan(_token: Address, kind: VaultKind, mainInputs: Note[], all: Note[], takeTicket = false): Promise<FeePlan | null> {
    const gasFee = await this.fee(this.dep.WHYPE, kind)
    this.lastGasFee = gasFee
    const g = this.gasNoteOf(all, gasFee, new Set(mainInputs.map((n) => n.commitment.toString())), takeTicket)
    return g ? { gasInput: g, gasFee, fee: 0n } : null
  }

  /** split a big WHYPE note into [rest, gas note] (self-transfer; fee from a gas note if any, else from itself) */
  private async splitGas(big: Note, gasFee: bigint): Promise<Hex> {
    const { all, leaves } = await this.spendable(this.dep.WHYPE)
    const plan = (await this.gasPlan(this.dep.WHYPE, 'transfer', [big], all)) ?? { gasFee: 0n, fee: await this.fee(this.dep.WHYPE, 'transfer') }
    const asset = assetOf(this.dep.WHYPE)
    const gasPart = gasFee * GAS_NOTE_FEES
    const inputs = [big, ...(plan.gasInput ? [plan.gasInput] : [])]
    return this.holding(inputs, async () => {
      this.emit({ stage: 'proving', token: this.dep.WHYPE })
      // the shared incremental tree is read synchronously by buildVaultTransaction: nothing awaited in between
      const relayer = await this.relayerAddress()
      const tx = await buildVaultTransaction({
        tree: this.treeCache.treeFor(leaves), token: this.dep.WHYPE, inputs: [big],
        outputs: [new Note({ owner: this.keys, amount: big.amount - gasPart - plan.fee, asset }), new Note({ owner: this.keys, amount: gasPart, asset })],
        fee: plan.fee, gasInput: plan.gasInput, gasFee: plan.gasFee, owner: this.keys,
        relayer, artifacts: this.artifacts, priority: 'background',
      })
      return this.relay(tx, inputs)
    })
  }

  private async merge(token: Address, a: Note, b: Note, all: Note[], leaves: bigint[], priority: 'click' | 'background' = 'background', noVisibleFee = false, answerMs?: number, cap?: SpendCap, mayRelay?: () => Promise<void>, takeTicket = false): Promise<Hex> {
    // every try spends a and b: at most one can land
    for (let attempt = 1; ; attempt++) {
      try {
        const { hash: h, fee } = await this.mergeOnce(token, a, b, all, leaves, priority, noVisibleFee, answerMs, cap, mayRelay, takeTicket)
        // one of the tries went through: one fee
        if (cap) cap.fee -= fee
        await this.record({ time: Date.now(), type: 'merge', token: getAddress(token), amount: (a.amount + b.amount).toString(), hash: h })
        return h
      } catch (e) {
        if (!isStaleRoot(e) || attempt >= MAX_PROOF_ATTEMPTS) throw e
        this.emit({ stage: 'retrying', reason: 'the proof expired (busy vault): building a fresh one' })
        ;({ all, leaves } = await this.spendable(token))
      }
    }
  }

  private async mergeOnce(token: Address, a: Note, b: Note, all: Note[], leaves: bigint[], priority: 'click' | 'background' = 'background', noVisibleFee = false, answerMs?: number, cap?: SpendCap, mayRelay?: () => Promise<void>, takeTicket = false): Promise<{ hash: Hex; fee: bigint }> {
    // `takeTicket`: the merge right before a user's spend may take a WHYPE note a ticket holds, like the spend itself
    // (fork 2026-12-11: wNVDAx received in three notes, private WHYPE only in quick-buy tickets -> the merge asked for a
    // fee in wNVDAx and the swap failed RELAYER_FEE_UNPRICEABLE)
    const gas = cap && !isAddressEqual(cap.feeToken, this.dep.WHYPE) ? null : await this.gasPlan(token, 'transfer', [a, b], all, takeTicket)
    if (!gas && noVisibleFee) throw Object.assign(new Error('No free private HYPE for the relayer fee of merging notes'), { code: 'FEE_TOKEN_VISIBLE' })
    const plan = gas ?? { gasFee: 0n, fee: await this.fee(token, 'transfer') }
    const fee = cap ? this.withinCap(cap, token, plan) : 0n
    if (plan.fee > 0n) this.feeVisible(token)
    // the fee comes out of the two notes when there is no separate gas note: they must be worth more than it
    if (a.amount + b.amount <= plan.fee) throw new Error('these notes are together worth less than the relayer fee: merging them would lose money')
    const inputs = [a, b, ...(plan.gasInput ? [plan.gasInput] : [])]
    const run = async () => {
      this.emit({ stage: 'proving', token })
      // the shared incremental tree is read synchronously by buildVaultTransaction: nothing awaited in between
      const relayer = await this.relayerAddress()
      const tx = await buildVaultTransaction({
        tree: this.treeCache.treeFor(leaves), token, inputs: [a, b],
        outputs: [new Note({ owner: this.keys, amount: a.amount + b.amount - plan.fee, asset: assetOf(token) })],
        fee: plan.fee, gasInput: plan.gasInput, gasFee: plan.gasFee, owner: this.keys,
        relayer, artifacts: this.artifacts, priority,
      })
      return this.relay(tx, inputs, undefined, mayRelay && { mark() {}, beforeRelay: mayRelay }, answerMs)
    }
    // a merge right before a spend (the click path) is not upkeep: it runs as it is
    return { hash: await (priority === 'background' ? this.holding(inputs, run) : run()), fee }
  }

  private feeVisible(token: Address) {
    this.emit({ stage: 'fee-visible', token })
    this.warn({ code: 'FEE_VISIBLE', level: 'warn', token, message: 'No free private HYPE for the relayer fee: this transaction reveals its token. Keep a little HYPE in your private balance.' })
  }

  /** Spend `amount` (+ relayer fee) of `token`. Picks 1-2 notes, merging first if two are not enough. */
  private async spend(
    token: Address, amount: bigint, kind: VaultKind, outputs: (change: Note[]) => Note[],
    o: { recipient?: Address; adapterData?: Hex; gasDrop?: boolean; avoid?: Set<string>; noVisibleFee?: boolean; noPreempt?: boolean; inputs?: Note[]; background?: boolean; cap?: SpendCap },
    // without a timeline the action still has to remember what it handed out
    op: OpLike = new OpTimeline('spend'),
    swap?: { tokenIn: Address; tokenOut: Address; route: Route },
  ): Promise<Hex> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.spendOnce(token, amount, kind, outputs, o, op, swap)
      } catch (e) {
        if (e instanceof LandedEarlier) {
          const blockNumber = BigInt(e.blockNumber ?? 0)
          op.receipt = true
          op.mark('included', { hash: e.hash, ...(blockNumber ? { blockNumber } : {}) })
          this.emit({ stage: 'included', hash: e.hash, blockNumber })
          return e.hash
        }
        if (!isStaleRoot(e) || attempt >= MAX_PROOF_ATTEMPTS || op.hash || op.calledOff) throw e
        op.retry?.(e)
        this.emit({ stage: 'retrying', reason: 'the proof expired (busy vault): building a fresh one' })
      }
    }
  }

  private async spendOnce(
    token: Address, amount: bigint, kind: VaultKind, outputs: (change: Note[]) => Note[],
    o: { recipient?: Address; adapterData?: Hex; gasDrop?: boolean; avoid?: Set<string>; inputs?: Note[]; background?: boolean; cap?: SpendCap },
    op: OpLike,
    swap?: { tokenIn: Address; tokenOut: Address; route: Route },
  ): Promise<Hex> {
    const b = await this.buildSpend(token, amount, kind, outputs, { ...o, op })
    op.mark('proof-ready')
    if (swap) op.quotedOut = swap.route.amountOut
    try {
      return await this.relay(b.tx, b.spent, b.gasDropTo, op)
    } catch (e) {
      if (!op.hash && !op.calledOff && isPreSendRejection(e)) await this.afterRefusal(e, b.spent, swap)
      throw e
    }
  }

  /**
   * Everything of a spend before the relay: note choice (merging first if two notes are not enough), fee plan,
   * proof. `reserve` (owner key `<group>#<id>`): the chosen inputs are reserved for a prepared transaction right
   * after the choice (before the proof; atomically: a note another preparation took meanwhile is never shared, the
   * choice is made again), released again if building fails. `group`: notes held only by prepared transactions of
   * this group may be used (the quick buy / sell of one token share the gas note). `avoid`: commitments not to use
   * (notes the relayer just refused).
   *
   * Note order (privacy-neutral, no network): notes that back nothing first; then notes held for tickets by this
   * device (ready tickets, split-off ticket notes) or ticket-sized WHYPE notes (ticketSizedNote: what a ticket desk,
   * also another device of the same seed, splits off and waits on); any note last (spending a ticket note only
   * kills that ticket).
   */
  /**
   * What became of the transactions this action handed out before? Only asked about one whose note is spent as far as the
   * indexer knows (so a refused route costs no request); decided by a receipt of the own RPC. Dead ones are forgotten;
   * throws LandedEarlier when one is on chain, EARLIER_LANDED (once, whatever its age) when that one is from an earlier
   * try of the user.
   */
  private async judgeEarlier(op: OpLike): Promise<void> {
    const look = this.outcomes()
    for (const e of [...(op.earlier ?? [])]) {
      if (!e.commitments || !this.indexer.spentLocal(this.vault, e.nullifiers).some(Boolean)) continue
      const x = await look({ nullifiers: e.nullifiers, commitments: e.commitments, ...(e.order ? { order: e.order } : {}) }).catch(() => null)
      // one that its own action reported as done is no news: the same action again is a new one
      if (x?.status === 'landed' && !e.told) {
        if (e.triedAt === undefined) throw new LandedEarlier(x.hash, x.blockNumber)
        throw Object.assign(new Error(`your earlier try went through (${x.hash}): no second one was made. Do it again if you want another one`), { code: 'EARLIER_LANDED', hash: x.hash })
      }
      if (x && x.status !== 'open') op.earlier = op.earlier!.filter((y) => y !== e)
    }
  }

  /** how long an action waits, once, for a transaction of another device that holds its notes */
  private earlierWaitMs = 15_000

  /**
   * Cancel the background preparations that hold the smallest WHYPE note able to pay a `kind` fee (never a ticket's
   * note, never one in flight). True when such a note was freed.
   */
  private async preemptGasNote(kind: VaultKind): Promise<boolean> {
    const gasFee = await this.fee(this.dep.WHYPE, kind).catch(() => undefined)
    if (gasFee === undefined) return false
    const w = assetOf(this.dep.WHYPE)
    const { notes } = await this.allNotes({ cached: true })
    const cand = notes
      .filter((n) => n.asset === w && n.amount >= gasFee && !this.isReserved(n) && !this.pending.has(n.commitment.toString()) && this.prepReserved.has(n.commitment.toString()))
      .sort(byAmountDesc).reverse()[0]
    if (!cand) return false
    for (const owner of [...(this.prepOwners.get(cand.commitment.toString()) ?? [])]) this.prepCancel.get(owner)?.()
    return !this.prepReserved.has(cand.commitment.toString())
  }

  /**
   * How a `kind` transaction of `token` would pay its relayer fee now: from a private WHYPE gas note (the token stays
   * hidden; notes held by background preparations count, a user's action takes them back), or from the token itself
   * (visible). `fee` is in `feeToken` base units. Local + the relayer's fee table; nothing about the user is sent.
   */
  async feePreview(token: Address, kind: VaultKind): Promise<{ via: 'gas-note' | 'token'; fee: bigint; feeToken: Address }> {
    const gasFee = await this.fee(this.dep.WHYPE, kind)
    const w = assetOf(this.dep.WHYPE)
    const { notes } = await this.allNotes({ cached: true })
    // a ticket's note counts: a user's action takes it back (gasNoteOf takeTicket)
    const ok = notes.some((n) => n.asset === w && n.amount >= gasFee && !this.pending.has(n.commitment.toString()))
    if (ok) return { via: 'gas-note', fee: gasFee, feeToken: getAddress(this.dep.WHYPE) }
    return { via: 'token', fee: await this.fee(token, kind), feeToken: getAddress(token) }
  }

  /**
   * feePreview for spending `amount`, with the merges it needs first (one transaction spends at most two notes): `fee` is
   * all of them together. `short`: the notes cannot pay it. Counted on the local notes; SendOptions.cap enforces it.
   * `local`: no sync first; 'free' = without any note a prepared transaction holds, 'gas' = only WHYPE notes for the fee
   * may be held by one (the default), 'all' = any note may be,
   * and refused ones count too: the repeat of an open action spends them.
   */
  async spendPreview(token: Address, kind: VaultKind, amount: bigint, o: { local?: 'free' | 'gas' | 'all'; group?: string } = {}): Promise<{ via: 'gas-note' | 'token'; fee: bigint; feeToken: Address; merges: number; short?: boolean }> {
    const whype = getAddress(this.dep.WHYPE)
    const isW = isAddressEqual(token, whype)
    const local = () => {
      const every = this.localUnspent().sort(byAmountDesc)
      const all = o.local === 'all' ? every : this.free(every, o.group)
      return { notes: all.filter((n) => n.asset === assetOf(token)), all, known: o.local === 'free' ? all : every }
    }
    const [gasFee, gasMerge, { notes, all, known }] = await Promise.all([
      this.fee(whype, kind), this.fee(whype, 'transfer'),
      o.local ? local() : Promise.all([this.spendable(token), this.allNotes({ cached: true })]).then(([s, k]) => ({ notes: s.notes, all: s.all, known: k.notes })),
    ])
    type N = { amount: bigint }
    const desc = (ns: N[]) => [...ns].sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0))
    const least = (ns: N[], need: bigint, not: N[] = []) => desc(ns).reverse().find((n) => n.amount >= need && !not.includes(n))
    const pick = (ns: N[], need: bigint) => {
      const one = least(ns, need)
      return one ? [one] : ns.length >= 2 && ns[0].amount + ns[1].amount >= need ? [ns[0], ns[1]] : null
    }
    /** how many merges until it can be paid; null = never. With a gas note each fee comes out of one */
    const merges = (byGasNote: boolean, fee: bigint, mergeFee: bigint): number | null => {
      let ns: N[] = desc(notes)
      // a gas note a background preparation holds is taken back for a user's action; a ticket's note only when no other
      const usable = known.filter((n) => n.asset === assetOf(whype) && !this.pending.has(n.commitment.toString()))
      const unticketed = usable.filter((n) => !this.isReserved(n))
      const gasNotes = byGasNote && !unticketed.some((n) => n.amount >= fee) ? usable : unticketed
      let gas: N[] = isW ? ns : gasNotes
      for (let m = 0; m <= notes.length; m++) {
        if (!byGasNote) {
          if (pick(ns, amount + fee)) return m
        } else {
          const keep = isW && ns.length > 1 ? least(gas, fee) : undefined
          for (const c of keep ? [ns.filter((n) => n !== keep), ns] : [ns]) {
            const ins = pick(c, amount)
            if (ins && least(gas, fee, ins)) return m
          }
        }
        if (ns.length < 3) return null
        const [, b, c] = ns
        const payer = byGasNote ? least(gas, mergeFee, [b, c]) : undefined
        const one: N = { amount: b.amount + c.amount - (byGasNote ? 0n : mergeFee) }
        if ((byGasNote && !payer) || one.amount <= 0n) return null
        const rest: N = { amount: payer ? payer.amount - mergeFee : 0n }
        const paid = (xs: N[]) => xs.map((n) => (n === payer ? rest : n))
        ns = desc([...paid(ns.filter((n) => n !== b && n !== c)), one])
        gas = isW ? ns : paid(gas)
      }
      return null
    }
    const g = merges(true, gasFee, gasMerge)
    if (g !== null) return { via: 'gas-note', fee: gasFee + BigInt(g) * gasMerge, feeToken: whype, merges: g }
    const p = await this.feePreview(token, kind)
    if (all.length === 0) return { ...p, merges: 0, short: true }
    const [fee, mergeFee] = await Promise.all([this.fee(token, kind), this.fee(token, 'transfer')])
    const t = merges(false, fee, mergeFee)
    const via = { via: 'token' as const, feeToken: getAddress(token) }
    return t === null ? { ...via, fee, merges: 0, short: true } : { ...via, fee: fee + BigInt(t) * mergeFee, merges: t }
  }

  /** the call's own copy of the cap (its merges are taken off it), and a fresh fee table: a stale one would be refused */
  private startCap(cap: SpendCap): SpendCap {
    if (!cap.cached) this.relayer.dropFeeCache()
    return { ...cap }
  }

  /** the fee of `plan`, or SPEND_OVER_CAP before anything is proved */
  private withinCap(cap: SpendCap, token: Address, plan: FeePlan): bigint {
    const [fee, paidIn] = plan.gasInput ? [plan.gasFee, this.dep.WHYPE] : [plan.fee, token]
    if (fee > cap.fee || !isAddressEqual(paidIn, cap.feeToken)) throw overCap('the relayer fee is higher or paid in another token')
    return fee
  }

  private async buildSpend(
    token: Address, amount: bigint, kind: VaultKind, outputs: (change: Note[]) => Note[],
    o: { recipient?: Address; adapterData?: Hex; gasDrop?: boolean; reserve?: string; group?: string; avoid?: Set<string>; noVisibleFee?: boolean; noPreempt?: boolean; inputs?: Note[]; background?: boolean; op?: OpLike; cap?: SpendCap },
  ): Promise<BuiltSpend> {
    const avoid = o.avoid ?? new Set<string>()
    const notAvoided = (ns: Note[]) => (avoid.size ? ns.filter((n) => !avoid.has(n.commitment.toString())) : ns)
    // a background preparation does not wait for a sync in flight (start-up): see allNotes({ cached })
    let { notes, all, leaves } = await this.spendable(token, o.group, { cached: !!o.reserve })
    if (o.op?.earlier?.length) {
      const op = o.op
      const busy = () => op.earlier!.some((e) => e.busy)
      const until = busy() && !op.waited ? Date.now() + this.earlierWaitMs : 0
      if (until) op.waited = true
      const open = op.earlier!.length
      await this.judgeEarlier(op)
      // refused because another device of this wallet spends these notes: once that landed, the proof the relayer has is
      // dead and other notes are safe. Until then other notes could pay a second time
      if (busy() && Date.now() < until) this.emit({ stage: 'retrying', reason: 'these notes are in another transaction: waiting for it' })
      for (let ms = 150; busy() && Date.now() < until; ms = Math.min(1_000, ms * 1.5)) {
        await sleep(Math.min(ms, until - Date.now()))
        await this.indexer.syncNullifiers(this.vault).catch(() => {})
        await this.judgeEarlier(op)
      }
      if (until || op.earlier!.length < open) ({ notes, all, leaves } = await this.spendable(token, o.group))
    }
    const earlier = o.op?.earlier ?? []
    notes = notAvoided(notes)
    all = notAvoided(all)
    const isW = isAddressEqual(token, this.dep.WHYPE)
    // the fee in this token is only asked for when no gas note can pay (asking names the token to the relayer)
    let mainFee: bigint | null | undefined
    let mainFeeErr: unknown
    const mainFeeOf = async () => {
      if (mainFee !== undefined) return mainFee
      return (mainFee = await this.fee(token, kind).catch((e) => {
        // above the cap / untrusted relayer: never fall back to anything, stop here
        if (isRelayGuardError(e, 'RELAYER_FEE_TOO_HIGH') || isRelayGuardError(e, 'RELAYER_NOT_TRUSTED')) throw e
        mainFeeErr = e
        return null
      }))
    }
    await this.tickets.load()
    const ticketish = (n: Note) => this.isReserved(n) || (isW && ticketSizedNote(n.amount))
    const pick = (cands: Note[], need: bigint) => {
      for (const c of [cands.filter((n) => !ticketish(n)), cands.filter((n) => !this.isReserved(n)), cands]) {
        const single = [...c].reverse().find((n) => n.amount >= need)
        if (single) return [single]
        if (c.length >= 2 && c[0].amount + c[1].amount >= need) return [c[0], c[1]]
      }
      return null
    }
    let preempted = false
    // the confirmed fee is in the token itself (no gas note can pay all of it): then all of it is
    const capInToken = !!o.cap && !isAddressEqual(o.cap.feeToken, this.dep.WHYPE)
    const choose = async (): Promise<{ ins: Note[]; plan: FeePlan } | null> => {
      // WHYPE: keep the gas note out of the main inputs when the others are enough (hardening: the gas note survives)
      const cands = isW ? this.mainNotes(token, notes, all) : notes
      for (const c of isW && cands.length !== notes.length ? [cands, notes] : [notes]) {
        const ins = pick(c, amount)
        if (!ins) continue
        const plan = capInToken ? null : await this.gasPlan(token, kind, ins, all)
        if (plan) return { ins, plan }
      }
      // a user's action (not a background preparation): a WHYPE gas note held only by a background preparation (a
      // prepared quick trade / form) is taken back for it, instead of revealing the token (mainnet 2026-12-02: a
      // HyperEVM send paid its fee in USDC while 0.13 private WHYPE sat in a prepared quick buy)
      if (!o.reserve && !o.noPreempt && !preempted && !capInToken) {
        preempted = true
        if (await this.preemptGasNote(kind)) {
          ;({ notes, all, leaves } = await this.spendable(token, o.group))
          notes = notAvoided(notes)
          all = notAvoided(all)
          return choose()
        }
      }
      // still none: a user's action takes a WHYPE note a ticket holds rather than reveal the token or fail
      if (!o.reserve && !o.background && !o.noPreempt && !capInToken) {
        const ins = pick(notes, amount)
        const plan = ins && (await this.gasPlan(token, kind, ins, all, true))
        if (ins && plan) return { ins, plan }
      }
      // no free gas note: the fee would come from the main notes and reveal the token
      if (o.noVisibleFee) {
        // upkeep whose amount is in three or more notes: merged first (below), the fee of that from a gas note as well
        if ((o.background || o.cap) && !pick(notes, amount)) return null
        throw Object.assign(new Error('No free private HYPE for the relayer fee: paying it in this token would make the token visible. Add a little private HYPE, or confirm paying the fee in this token.'), { code: 'FEE_TOKEN_VISIBLE' })
      }
      const f = await mainFeeOf()
      if (f === null) {
        if (!pick(notes, amount)) return null
        if (isRelayGuardError(mainFeeErr)) throw mainFeeErr // the wallet cannot bound a fee in this token
        throw new Error('the relayer cannot price this token: keep some private WHYPE for fees')
      }
      const ins = pick(notes, amount + f)
      return ins ? { ins, plan: { gasFee: 0n, fee: f } } : null
    }
    /** a chosen note another preparation / upkeep / relay took while choose() awaited (fee table) */
    const taken = (c: { ins: Note[]; plan: FeePlan }) =>
      [...c.ins, ...(c.plan.gasInput ? [c.plan.gasInput] : [])].some((n) => {
        const k = n.commitment.toString()
        return this.heldByOthers(k, o.group) || this.pending.has(k)
      })
    // given inputs (withdrawAll): exactly these notes, the fee from them, no gas note
    const given = !!o.inputs && excludesAll(o.inputs.map((n) => toHex(n.nullifier)), earlier)
    let c = earlier.length && !given
      ? await this.chooseConflicting(token, amount, kind, earlier, { all, pick, noVisibleFee: !!o.noVisibleFee, takeBack: !o.noPreempt, mainFeeOf, feeInToken: capInToken })
      : o.inputs
      ? await (async () => {
          const f = await mainFeeOf()
          if (f === null) throw (mainFeeErr ?? new Error('the relayer cannot price this token'))
          return { ins: o.inputs!, plan: { gasFee: 0n, fee: f } as FeePlan }
        })()
      : await choose()
    for (let again = 0; c && taken(c) && again < 3 && !earlier.length; again++) {
      notes = this.free(notes, o.group).filter((n) => !this.pending.has(n.commitment.toString()))
      all = this.free(all, o.group).filter((n) => !this.pending.has(n.commitment.toString()))
      c = await choose()
    }
    if (c && taken(c)) throw new Error('these notes are being used by another transaction right now: try again')
    for (let step = 1; !c; step++) {
      if (notes.length < 3) throw new Error('insufficient private balance')
      if (notes.reduce((s, n) => s + n.amount, 0n) < amount) throw new Error('insufficient private balance')
      // two notes worth less than a transfer fee together cannot be merged (the merged note would be negative):
      // what is left is dust (withdrawAll empties a wallet down to it). The fee of THIS token: notes and fee in the same
      // units (comparing USDC notes with the WHYPE fee in wei refused every USDC merge: mainnet 2026-12-04)
      if (notes[1].amount + notes[2].amount <= (await this.fee(token, 'transfer').catch(() => 0n))) {
        throw new Error('insufficient private balance (the rest is in notes smaller than a relayer fee: use withdrawAll to empty the wallet)')
      }
      if (o.cap && --o.cap.merges < 0) throw overCap('more notes have to be merged first')
      if (step === 1) this.warn({ code: 'MERGE_AT_SPEND', level: 'info', token, message: 'Notes were merged right before this spend: run the background upkeep (maintain) so trades never wait.' })
      this.emit({ stage: 'merging', token, step, of: Math.max(step, notes.length - 2) })
      await this.merge(token, notes[1], notes[2], all, leaves, o.reserve || o.background ? 'background' : 'click', (o.background || !!o.cap) && o.noVisibleFee, o.op?.answerMs, o.cap, o.op?.mayRelay, !o.reserve && !o.background && !o.noPreempt)
      ;({ notes, all, leaves } = await this.spendable(token, o.group))
      notes = notAvoided(notes)
      all = notAvoided(all)
      c = await choose()
      if (c && taken(c)) c = null
    }
    const { ins, plan } = c
    if (o.cap) this.withinCap(o.cap, token, plan)
    if (plan.fee > 0n) this.feeVisible(token)
    const need = amount + plan.fee
    const have = ins.reduce((s, n) => s + n.amount, 0n)
    if (have < need) throw new Error('insufficient private balance')
    const asset = assetOf(token)
    let change = have > need ? [new Note({ owner: this.keys, amount: have - need, asset })] : []
    // WHYPE change with a free output slot and a weak gas note: split a new gas note off the change
    if (isW && change.length === 1 && outputs([]).length === 0) {
      const gasFee = plan.gasFee || this.lastGasFee || 0n
      const used = new Set(ins.map((n) => n.commitment.toString()))
      const left = this.gasNoteOf(all, gasFee, used)
      const leftAfter = left ? (plan.gasInput && left.commitment === plan.gasInput.commitment ? left.amount - plan.gasFee : left.amount) : 0n
      const top = gasFee * GAS_NOTE_FEES
      if (gasFee > 0n && leftAfter < gasFee * GAS_NOTE_LOW && change[0].amount > top * 3n) {
        change = [new Note({ owner: this.keys, amount: change[0].amount - top, asset }), new Note({ owner: this.keys, amount: top, asset })]
      }
    }
    const spent = [...ins, ...(plan.gasInput ? [plan.gasInput] : [])]
    const keys = spent.map((n) => n.commitment.toString())
    if (o.reserve) this.reserveNotes(keys, o.reserve)
    try {
      this.emit({ stage: 'proving', token })
      // the shared incremental tree is read synchronously by buildVaultTransaction: nothing awaited in between
      const relayer = await this.relayerAddress()
      const tx = await buildVaultTransaction({
        tree: this.treeCache.treeFor(leaves), token, inputs: ins, outputs: outputs(change),
        fee: plan.fee, gasInput: plan.gasInput, gasFee: plan.gasFee, owner: this.keys,
        relayer, recipient: o.recipient, adapterData: o.adapterData, artifacts: this.artifacts,
        priority: o.reserve || o.background ? 'background' : 'click',
      })
      return {
        tx, spent, gasDropTo: o.gasDrop && o.recipient ? o.recipient : undefined,
        feeToken: plan.gasInput ? this.dep.WHYPE : getAddress(token), feeKind: kind, fee: plan.gasInput ? plan.gasFee : plan.fee,
        leaves: leaves.length,
      }
    } catch (e) {
      if (o.reserve) this.releaseNotes(keys, o.reserve)
      throw e
    }
  }

  /**
   * The notes of a retry: one note that EVERY earlier transaction of this payment spends (each retry is chosen like this,
   * so there is one as long as none of them landed) plus what else the amount needs. It is used although the relayer
   * refused it a moment ago; a background preparation that holds it gives it back.
   */
  private async chooseConflicting(
    token: Address, amount: bigint, kind: VaultKind, earlier: readonly EarlierSpend[],
    x: { all: Note[]; pick(c: Note[], need: bigint): Note[] | null; noVisibleFee: boolean; takeBack: boolean; mainFeeOf(): Promise<bigint | null>; /** the confirmed fee is in the token: no gas note */ feeInToken: boolean },
  ): Promise<{ ins: Note[]; plan: FeePlan }> {
    const sets = earlier.map((e) => new Set(e.nullifiers.map((n) => n.toLowerCase())))
    const { notes: known } = await this.allNotes({ cached: true })
    const common = known.filter((n) => sets.every((s) => s.has(toHex(n.nullifier).toLowerCase())))
    const asset = assetOf(token)
    const w = assetOf(this.dep.WHYPE)
    const key = (n: Note) => n.commitment.toString()
    // what the earlier ones used (the relayer may have refused it a moment ago) next to what is free anyway
    const used = known.filter((n) => sets.some((s) => s.has(toHex(n.nullifier).toLowerCase())))
    const add = (free: Note[]) => [...free, ...used.filter((u) => !free.some((f) => f.commitment === u.commitment) && !this.prepReserved.has(key(u)) && !this.pending.has(key(u)))].sort(byAmountDesc)
    for (const n of [...common.filter((c) => c.asset === asset), ...common.filter((c) => c.asset !== asset)]) {
      if (x.takeBack) for (const owner of [...(this.prepOwners.get(key(n)) ?? [])]) this.prepCancel.get(owner)?.()
      if (this.prepReserved.has(key(n)) || this.pending.has(key(n))) continue
      const all = add(x.all)
      const others = all.filter((o) => o.asset === asset && o.commitment !== n.commitment)
      // a second note that covers the rest: one of the earlier ones, else the smallest (a ticket's note last)
      const withNote = (need: bigint): Note[] | null => {
        if (n.amount >= need) return [n]
        const asc = [...others].reverse()
        const rest = [asc.filter((o) => used.includes(o)), asc.filter((o) => !this.isReserved(o)), asc]
        const second = rest.map((c) => c.find((o) => n.amount + o.amount >= need)).find((o) => o)
        return second ? [n, second] : null
      }
      if (n.asset === asset) {
        const ins = withNote(amount)
        const plan = ins && !x.feeInToken && (await this.gasPlan(token, kind, ins, all, x.takeBack))
        if (ins && plan) return { ins, plan }
        if (ins && !x.noVisibleFee) {
          const f = await x.mainFeeOf()
          const paying = f === null ? null : withNote(amount + f)
          if (f !== null && paying) return { ins: paying, plan: { gasFee: 0n, fee: f } }
        }
      }
      if (n.asset === w && !x.feeInToken) {
        // the earlier ones share their gas note: it pays this one too
        const ins = x.pick(others, amount)
        const gasFee = await this.fee(this.dep.WHYPE, kind)
        if (ins && n.amount >= gasFee) return { ins, plan: { gasInput: n, gasFee, fee: 0n } }
      }
    }
    throw Object.assign(new Error('an earlier transaction of this payment may still land and its notes are not free right now: no other one was made, try again in a moment'), { code: 'EARLIER_NOTES_BUSY' })
  }

  private relayerAddr?: Address
  /**
   * extData.relayer: `deployment.relayer` when set (and the relayer must report the same address), else the reported
   * address if it is in the `relayers` allowlist. Anything else throws RELAYER_NOT_TRUSTED before a proof is built.
   */
  async relayerAddress(): Promise<Address> {
    if (this.relayerAddr) return this.relayerAddr
    const pinned = this.dep.relayer
    let reported: string | undefined = (await this.relayer.fees().catch(() => null))?.relayer
    if (!reported) {
      try {
        reported = (await this.relayer.info()).relayer
      } catch (e) {
        if (!pinned) throw e
      }
    }
    return (this.relayerAddr = trustedRelayer(reported, { pinned, allow: this.relayers }))
  }

  /** insert our own transaction's leaves / nullifiers from its logs (no wait for the indexer) */
  private applyLogs(logs: RelayerStatus['logs'], hash: Hex, block: number) {
    if (!logs) return
    const v = this.vault.toLowerCase()
    const spent: string[] = []
    const ordered = [...logs].sort((a, b) => Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0))
    // as in the indexer: a Shielded event carries the real amount of the NewCommitment that follows it (swap outputs
    // are shielded with a placeholder amount in the encrypted note)
    let shieldAmount: string | undefined
    for (const l of ordered) {
      if (l.address.toLowerCase() !== v) continue
      try {
        const e = decodeEventLog({ abi: eventsAbi, data: l.data as Hex, topics: l.topics as [Hex, ...Hex[]] }) as any
        if (e.eventName === 'Shielded') shieldAmount = e.args.amount.toString()
        else if (e.eventName === 'NewCommitment') {
          const index = Number(e.args.index)
          // contiguous only: if we are missing earlier leaves, the next sync fetches them from the indexer
          if (index === this.rows.length) this.rows.push({ index, commitment: e.args.commitment, encryptedOutput: e.args.encryptedOutput, shieldAmount, block, tx: hash })
          shieldAmount = undefined
        } else if (e.eventName === 'NewNullifier') spent.push(e.args.nullifier)
        else if (e.eventName === 'ExitQueued') this.emit({ stage: 'exit-queued', id: Number(e.args.id), releaseAt: Number(e.args.releaseAt) })
      } catch {}
    }
    if (spent.length) this.indexer.markSpentLocally(this.vault, spent, block, hash)
  }

  /** submit, wait for inclusion, then apply the receipt locally (the next trade can use the new notes at once) */
  private async relay(tx: Awaited<ReturnType<typeof buildVaultTransaction>>, spentNotes: Note[], gasDropTo?: Address, op?: OpLike, answerMs = op?.answerMs): Promise<Hex> {
    return this.relayCore(async () => {
      // streamed: the relayer answers when it has sent the transaction and again at inclusion, on this one request
      const r = await this.relayer.submitVaultStream(tx.args, tx.extData, { gasDrop: !!gasDropTo, ...(answerMs ? { timeoutMs: answerMs } : {}) })
      if (gasDropTo && r.gasDrop) this.emit({ stage: 'gas-drop', recipient: gasDropTo, amount: BigInt(r.gasDrop) })
      return r
    }, spentNotes.map((n) => n.commitment), spentNotes.map((n) => toHex(n.nullifier)), op, { nullifiers: [...tx.args.inputNullifiers], commitments: [...tx.args.outputCommitments] })
  }

  /**
   * submit through the relayer, wait, then mark the inputs spent and insert the new leaves from the receipt.
   * The relayer's status / logs are only a "done" signal: leaves and nullifiers are inserted from the receipt of the
   * wallet's own RPC. Without that receipt (no RPC, timeout) nothing from the transaction is inserted (the next sync
   * takes it from the indexer); only this wallet's own input nullifiers are marked spent locally.
   *
   * Inclusion comes from the relayer's streamed answer when it streams (no status round trip), else from its long
   * poll. At that moment progress `{ stage: 'included' }` + mark `included` fire (the UI can show the trade); the own
   * receipt is then read at once (it should exist: the relayer just saw the block) with the same bounded polling
   * (`receiptTimeoutMs`), and mark `confirmed` follows once it is applied.
   *
   * `proof`: the fingerprints of the transaction. From the moment it is handed over it stays with the action
   * (`op.earlier`): a relayer that refuses a proof may keep it and submit it later.
   */
  private async relayCore(submit: () => Promise<SubmitAnswer>, commitments: bigint[], nullifiers: Hex[], op?: OpLike, proof: SpendFingerprints = { nullifiers, commitments: [] }): Promise<Hex> {
    const keys = commitments.map((c) => c.toString())
    for (const k of keys) this.pending.add(k)
    let undo: (() => Promise<void>) | undefined
    try {
      // a check that ran beside the proof (price check): nothing is handed over before it passed
      if (op?.gate) await op.gate
      try {
        const copy = { nullifiers: [...proof.nullifiers], commitments: [...proof.commitments], ...(proof.order ? { order: proof.order } : {}) }
        await op?.beforeRelay?.(copy)
        undo = await op?.keep?.(copy)
        this.onRelay?.({ ...(op?.id ? { op: op.id } : {}), nullifiers, ...(op?.quotedOut !== undefined ? { quotedOut: op.quotedOut } : {}) })
      } catch (e) {
        if (op) op.calledOff = true
        await undo?.()
        throw e
      }
      const mine: EarlierSpend = { ...proof, mine: true }
      op?.earlier?.push(mine)
      op?.mark('submitted')
      const sub = await submit().catch((e) => {
        mine.busy = isNoteRefusal(e)
        mine.refused = isRefusal(e)
        throw e
      })
      const hash = sub.hash
      op?.mark('relayer-sent', { hash, ...(sub.timings ? { timings: sub.timings } : {}) })
      this.emit({ stage: 'relaying', hash })
      const s: RelayerStatus & { timings?: SubmitAnswer['timings'] } = sub.inclusion ? await sub.inclusion(180_000) : await this.relayer.wait(hash, 180_000)
      if (s.status !== 'success') {
        mine.refused = s.status === 'reverted'
        throw new Error(`transaction ${hash} ${s.status}`)
      }
      const blockNumber = s.blockNumber !== undefined && /^\d+$/.test(String(s.blockNumber)) ? BigInt(s.blockNumber) : undefined
      op?.mark('included', { ...(blockNumber !== undefined ? { blockNumber } : {}), ...(s.timings ? { timings: s.timings } : {}) })
      this.emit({ stage: 'included', hash, blockNumber: blockNumber ?? 0n })
      const r = await this.ownReceipt(hash)
      if (r && r.status !== 'success') {
        mine.refused = true
        throw new Error(`transaction ${hash} reverted (own RPC)`)
      }
      if (op && r && spendsAll(r.logs, this.vault, nullifiers)) op.receipt = true
      this.indexer.markSpentLocally(this.vault, nullifiers, r ? Number(r.blockNumber) : 0, hash)
      if (r) this.applyLogs(r.logs as RelayerStatus['logs'], hash, Number(r.blockNumber))
      // only the relayer says so: checked again later (checkClaimed), the click does not wait for it
      if (!r || !spendsAll(r.logs, this.vault, nullifiers)) this.claimed.set(hash, { nullifiers, proof, at: Date.now() })
      op?.mark('confirmed', r ? { blockNumber: BigInt(r.blockNumber) } : {})
      return hash
    } finally {
      for (const k of keys) this.pending.delete(k)
    }
  }

  /** default of SendOptions.answerMs */
  private relayAnswerMs = 60_000
  /** transactions the relayer called included, without a receipt of the own RPC that spends their notes */
  private readonly claimed = new Map<Hex, { nullifiers: Hex[]; proof: SpendFingerprints; at: number }>()

  /**
   * Notes marked as spent on the relayer's word alone are free again when the own RPC does not know the transaction (or it
   * spent other notes). `nullifiers`: only claims about these. An RPC that cannot be reached decides nothing.
   */
  private async checkClaimed(minAgeMs: number, nullifiers?: readonly string[]) {
    const ask = new Set(nullifiers?.map((n) => n.toLowerCase()))
    for (const [hash, c] of [...this.claimed]) {
      if (Date.now() - c.at < minAgeMs || (nullifiers && !c.nullifiers.some((n) => ask.has(n.toLowerCase())))) continue
      let r: { status: string; logs: unknown[] } | null = null
      try {
        r = await this.client.getTransactionReceipt({ hash })
      } catch (e) {
        if ((e as Error)?.name !== 'TransactionReceiptNotFoundError' && !/could not be found/i.test((e as Error)?.message ?? '')) continue
      }
      if (this.claimed.get(hash) !== c) continue
      this.claimed.delete(hash)
      if (r?.status !== 'success' || !spendsAll(r.logs, this.vault, c.nullifiers)) this.indexer.unmarkSpentLocally(this.vault, c.nullifiers, hash)
      else void this.openActions.confirmed(c.nullifiers, c.proof).catch(() => {})
    }
  }

  /**
   * receipt from the wallet's own RPC, or null. Called once the relayer saw the transaction included: the first read
   * usually hits; a lagging node is polled again quickly at first (50 / 100 / 150 ms), then every 200 ms, at most
   * `receiptTimeoutMs` in total.
   */
  private async ownReceipt(hash: Hex): Promise<{ status: string; blockNumber: bigint; logs: unknown[] } | null> {
    const c = this.client as Partial<PublicClient> | undefined
    if (!c?.getTransactionReceipt) return null
    const t0 = Date.now()
    for (let i = 1; ; i++) {
      try {
        const r = await c.getTransactionReceipt({ hash })
        if (r) return r as { status: string; blockNumber: bigint; logs: unknown[] }
      } catch {}
      const left = this.receiptTimeoutMs - (Date.now() - t0)
      if (left <= 0) return null
      await sleep(Math.min(left, Math.min(200, 50 * i)))
    }
  }
}
