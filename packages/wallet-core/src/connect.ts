/**
 * SOTTO CONNECT: the `sotto_*` methods through which the official site (sottoprivacy.xyz) uses the PRIVATE wallet (contract
 * with the website team: sotto-connect-api.md; typed client for the site: packages/client/src/sottoConnect.ts).
 *
 * Pure logic over a `ConnectBackend` (approvals, encrypted storage, the private wallet and the perps service are
 * injected), unit-tested without Chrome like provider.ts. The site's params are never trusted:
 *  - only official origins (BRAND.officialDomains; http://localhost / 127.0.0.1 in dev builds only) reach these methods.
 *    Any other https origin gets the dApp tier where the backend has one (the extension): seven methods with their own
 *    code, grants and quotes (connectDapps.ts, connectDappTier.ts); no flow of this file runs for it;
 *  - amounts are parsed here; prices and routes are re-quoted by the wallet; FeeGuard, routeCheck, the perps sanity
 *    checks and the $5k cap run inside the SAME PrivateWallet / PerpsService calls the popup and terminal use (no second
 *    implementation of any trade);
 *  - every trade opens an approval window, or runs inside a user-approved trading session whose kinds, USD spend cap,
 *    expiry and origin are enforced here. Sessions live in worker memory only: they end on lock (incl. auto-lock and
 *    OS lock), on idle, on a worker/browser restart, at expiry, or from the extension's Sites tab.
 * Privacy: nothing here logs; balances and the perps account are returned only to an origin the user allowed to see
 * them ("Show my private balance on this site"); no request goes anywhere the existing flows do not already go.
 */
import { formatUnits, getAddress, isAddress, parseUnits, type Address, type Hex } from 'viem'
import { HYPEREVM_SEND_DEFAULTS, Note, assetOf, randomField, isOutcomeCoin, type ExactSwapOptions, type SottoKeys, type RelayOptions, type SendOptions, type SpendFingerprints, type SpendOutcome, type SwapLimit } from '@sotto/client'
import { ERR, ProviderRpcError, rpcError } from './errors'
import { orderRequest } from './perpsActions'
import { PERPS_PUBLIC_NOTE, type OrderRequest, type OutcomeOrderRequest } from './perps'
import { isSpotCoin } from './hlSpot'
import { MAX_WATCHED_TOKENS, QuoteWatches, WATCH_TTL_MS, parseTag, type ActOptions, type ActionMark, type ActionTiming, type TradePath, type Watcher } from './speed'
import { swapKind, usdOrUndefined, type DoneAction } from './actions'
import { DAPP_EVENTS, dappOriginAllowed } from './connectDapps'
import { DappConnect } from './connectDappTier'

export const CONNECT_VERSION = '1'
export const SESSION_MAX_TTL_SEC = 8 * 3600
export const SESSION_MIN_TTL_SEC = 60
export const SESSION_MAX_SPEND_USD = 100_000
/** a sotto_quote can be executed (once) for this long */
export const QUOTE_TTL_MS = 30_000
/** USD prices used for the session cap are at most this old (tickets reuse them so the click path makes no extra call) */
export const PRICE_TTL_MS = 60_000
export const DEFAULT_SLIPPAGE_BPS = 300
export const MAX_SLIPPAGE_BPS = 1_000
/** the standard ticket sizes (0.1 / 0.5 / 1 / 5 WHYPE, client TICKET_SIZES) */
export const TICKET_SIZES = ['100000000000000000', '500000000000000000', '1000000000000000000', '5000000000000000000'] as const
const SWAP_FEE_BPS = 30n // the vault swap adapter's 0.3 %, already taken off every quote's amountOut
const MAX_QUOTES_PER_ORIGIN = 50

export type SessionKind = 'swap' | 'ticket' | 'perps'
export const SESSION_KINDS: readonly SessionKind[] = ['swap', 'ticket', 'perps']

export interface Session {
  id: string
  origin: string
  kinds: SessionKind[]
  maxSpendUsd: number
  /** USD value (at quote time) of everything the session put into trades so far, incl. trades still running */
  spentUsd: number
  /** optional cap per single action (the site wallet's quick-buy "per trade" limit, enforced here: review-3 L-2) */
  maxPerTradeUsd?: number
  /** ms since epoch */
  expiresAt: number
}

/** per-origin Sotto Connect grant, kept in the keyring's ENCRYPTED state (unreadable while locked) */
export interface ConnectGrant {
  balancesShared: boolean
  grantedAt: number
  lastUsed: number
  /** a third-party site's grant (connectDapps.ts): never accepted on the official path, nor an official one there */
  tier?: 'dapp'
}
export type ConnectGrants = Record<string, ConnectGrant>

export type ConnectAction = 'swap' | 'perpsFund' | 'perpsOrder' | 'perpsCancel' | 'perpsClose' | 'perpsWithdraw' | 'hyperEvmSend'

/** the smallest HyperEVM send (USDC base units): below it the fixed bridge fees eat too much (client hyperEvmSend.ts) */
export const HYPEREVM_MIN_USDC: bigint = HYPEREVM_SEND_DEFAULTS.minAmount
/** what is public about a HyperEVM send (shown by the site and in the approval) */
export const HYPEREVM_PUBLIC_NOTE =
  'The payout on HyperEVM is a public transfer: the recipient and the amount are visible. It comes from a one-time address, not from your address, so it does not show which wallet paid.'
/** what is public about Hyperliquid spot (the one-time account of perps) */
export const HL_SPOT_PUBLIC_NOTE =
  'The one-time Hyperliquid account and its trades are public on Hyperliquid, and its funding visibly comes from the Sotto pool. It is not linked to your wallet.'
/** what is public about outcome (prediction) trades: the same one-time account */
export const HL_OUTCOME_PUBLIC_NOTE =
  'The one-time Hyperliquid account, its outcome shares, orders and payouts are public on Hyperliquid, and its funding visibly comes from the Sotto pool. It is not linked to your wallet.'

/** a token in a third-party site's window: address and symbol as the WALLET read them */
export interface DappTokenView {
  address: Address
  symbol: string
  /** in the wallet's own token list of this network */
  verified: boolean
  /** not verified, but its symbol reads like this known one */
  imitates?: string
}
/** the relayer fee in a third-party site's window; `visible`: paid in the token itself, so the transaction shows the token */
export interface DappFeeView {
  /** the most it can be (enforced), `merges` included */
  amount: string
  symbol: string
  visible: boolean
  /** own notes that are joined first, each in a transaction with a fee */
  merges: number
}

/** a payment or swap of a third-party site, saved before it is handed to the relayer */
export interface DappSpend {
  id: string
  at: number
  origin: string
  what: 'payment' | 'swap'
  chainId: number
  /** e.g. '25 USDC' */
  amount: string
  /** equal payments have the same key */
  key: string
  /** pending: handed to the relayer (or about to be), and nothing on chain says yet what became of it */
  status: 'pending' | 'confirmed' | 'failed'
  hash?: string
  /** its end was not known when the site got its answer: an equal request points it out until the user confirmed one */
  unclear?: true
  /** the fingerprints of every proof that was handed out: the chain tells by them what became of it */
  txs: { nullifiers: Hex[]; commitments: Hex[] }[]
}

/**
 * an equal request of the same site before this one. 'paid': it went through. 'open': it may still go through; this one
 * excludes it, so at most one does. 'other': the same from another account of the wallet, which this one cannot exclude
 */
export type DappRepeat = 'paid' | 'open' | 'other'

/** the spends of one unlocked wallet, encrypted on this device; what `save` writes belongs to the account it was opened for */
export interface DappBook {
  /** `mine`: of that account (only its private wallet can look the outcome up) */
  list(): (DappSpend & { mine: boolean })[]
  /** resolves when it is on disk; fails when the wallet is locked */
  save(x: DappSpend): Promise<void>
}

/**
 * What the extension adds for third-party sites (absent: the wallet is official-only, like the in-site wallet).
 * Only wallet-side facts: nothing here takes a value from the page except its origin and a token address to look up.
 */
export interface ConnectDapps {
  /** on a phishing list */
  blocked(origin: string): Promise<boolean>
  /** fails when the token's decimals cannot be read (never a guess) */
  token(chainId: number, token: Address): Promise<{ symbol: string; decimals: number; verified: boolean }>
  /** symbols an unverified token must not pass for */
  knownSymbols(chainId: number): string[]
  /** the selected account's private address and its payment link (with the post-quantum key) */
  address(): { address: string; link: string }
  /** the site already sees a public account (EIP-1193): the windows say that the two would be linked */
  seesAccount(origin: string): boolean
  /** the records of the selected wallet and account (Activity shows them); later switches do not change where it writes */
  book(): DappBook
  /** tests: the pause between two looks at the chain */
  wait?(ms: number): Promise<void>
}

export interface ConnectApprovalPayloads {
  sottoConnect: { chainId: number; network: string; publicAddress: string; wantBalances: boolean; reconnect: boolean }
  sottoSession: { chainId: number; network: string; kinds: SessionKind[]; maxSpendUsd: number; ttlSec: number }
  /** one trade: the worker builds the rows from checked values; the window renders them as text */
  sottoAction: { chainId: number; network: string; action: ConnectAction; title: string; rows: [string, string][]; note?: string }
  // third-party sites (connectDappTier.ts). Amounts are exact decimal strings; `blocked`: shown, and Confirm stays off. What
  // depends on the private balance (fee, repeat, blocked, a swap's amounts) comes when the window is open (approve's `rest`)
  dappConnect: { chainId: number; network: string; seesAccount: boolean }
  dappAddress: { chainId: number; network: string; address: string; seesAccount: boolean }
  dappPayment: {
    chainId: number; network: string; amount: string; token: DappTokenView; to: { address: string; name?: string }; fee?: DappFeeView
    /** the site's own words */
    label?: string
    blocked?: string
    repeat: DappRepeat[]
  }
  dappSwap: {
    chainId: number; network: string
    /** everything that can leave the balance of tokenIn: the swapped amount and, paid in the same token, the fee */
    pay?: string; tokenIn: DappTokenView; tokenOut: DappTokenView; expected?: string; atLeast?: string; slippageBps: number
    /** `inside`: part of `pay` */
    fee?: DappFeeView & { inside: boolean }
    blocked?: string
    repeat: DappRepeat[]
  }
}
export interface ConnectApprovalResults {
  sottoConnect: { balancesShared: boolean }
  sottoSession: true
  sottoAction: true
  dappConnect: true
  dappAddress: true
  dappPayment: true
  dappSwap: true
}
export type ConnectApprovalKind = keyof ConnectApprovalPayloads

export interface ConnectNetwork {
  chainId: number
  name: string
  whype?: Address
  usdc?: Address
  /** the shielded vault (deposits from another wallet go there) */
  vault?: Address
}

/** the subset of PrivateWallet (integrations/privateWallet.ts) Sotto Connect calls */
export interface ConnectWallet {
  readonly ticketsAvailable: boolean
  balances(): Promise<{ token: Address; symbol: string; decimals: number; balance: bigint }[]>
  /**
   * `amountIn` (when given): what the swap really spends — rounded for privacy (privacy audit #3). `shared`: a display
   * quote (a panel's live quote, a price): the wallet may answer from its background quote stream of the same swap
   * (one stream for every caller of that pair and amount); without it the quote is made now (the click path). `exact`:
   * for amountIn itself, not for what a trade of it would use. `slippageBps`: the numbers to show for a swap: `spent`
   * (the most that leaves the balance), `minOut`, and the `limit` with which swap() and submitPrepared() keep to them
   */
  quote(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { shared?: boolean; exact?: boolean; slippageBps?: number }): Promise<{ amountOut: bigint; route: string; amountIn?: bigint; spent?: bigint; minOut?: bigint; limit?: SwapLimit }>
  /** notes for a deposit paid by ANOTHER wallet into this one (one-time keys, standard gas split) */
  prepareExternalDeposit?(token: Address, amount: bigint, from?: Address): Promise<{ method: 'shield' | 'shieldTwo'; vault: Address; notes: { amount: bigint; notePubkey: bigint; blinding: bigint; encryptedOutput: `0x${string}` }[] }>
  /** the amount a public exit / swap of `amount` really uses (rounded) and its privacy warnings */
  exitPreview?(token: Address, amount: bigint, kind: 'withdraw' | 'swap', recipient?: Address): Promise<{ amount: bigint; requested: bigint; rounded: boolean; leftover: bigint; warnings: { code: string; level: string; message: string }[] }>
  fee(token: Address, kind: 'swap'): Promise<bigint>
  /** results may carry the action's timing (speed.ts); `o.onMark` gets the action's marks as they happen */
  swap(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { slippageBps?: number; limit?: SwapLimit; minOutPer?: { out: bigint; per: bigint } } & ExactSwapOptions & ActOptions & RelayOptions): Promise<{ hash: string; viaTicket: boolean; path?: TradePath } & ActionTiming>
  // third-party payments and swaps (connectDappTier.ts; wallets without them answer 4200 there)
  sendTimed?(token: Address, to: string, amount: bigint, o?: ActOptions & SendOptions): Promise<{ hash: string } & ActionTiming>
  /** the relayer fees of spending `amount`, merges included (client spendPreview) */
  spendPreview?(token: Address, kind: 'transfer' | 'swap', amount: bigint): Promise<{ via: 'gas-note' | 'token'; fee: bigint; feeToken: Address; merges: number; short?: boolean }>
  /** the public amount a swap of at most `amount` uses: a fresh random pick */
  roundExit?(amount: bigint): bigint
  /** what became of a transaction, read from the chain (client spendOutcome) */
  spendOutcome?(a: SpendFingerprints & { hash?: Hex }): Promise<SpendOutcome>
  /** a private address, payment link or @name -> the one address it means now, and a link that pays exactly that */
  resolveRecipient?(to: string): Promise<{ address: string; link: string }>
  /** ticket -> prepared quick buy (quickSet) -> proof at the click; `path` says which ran */
  buyFast(token: Address, amountWhype: bigint, o?: ActOptions): Promise<{ hash: string; viaTicket: boolean; path?: TradePath; reproved?: boolean } & ActionTiming>
  sellFast(token: Address, fractionBps: number, o?: ActOptions): Promise<{ hash: string; viaTicket: boolean; path?: TradePath; reproved?: boolean } & ActionTiming>
  tickets(): Promise<{ kind: 'buy' | 'sell'; tokenIn: Address; amount: bigint; health: string }[]>
  warmTickets(): Promise<void>
  // speed (optional: older wallets answer 4200 for the methods that need them)
  warm?(): Promise<void>
  watchToken?(token: Address): void
  unwatchToken?(token: Address): void
  prepareSwap?(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { slippageBps?: number }): ConnectPreparedInfo
  preparedInfo?(id: string): ConnectPreparedInfo | undefined
  preparedReady?(id: string): Promise<ConnectPreparedInfo>
  /** preparedInfo once its quote is there (the proof may still run) */
  preparedQuoted?(id: string): Promise<ConnectPreparedInfo | undefined>
  submitPrepared?(id: string, o?: ActOptions & { kinds?: ('send' | 'withdraw' | 'swap')[]; limit?: SwapLimit }): Promise<{ hash: string; reproved: boolean; amountIn: bigint; amountOut?: bigint } & ActionTiming>
  cancelPrepared?(id: string): boolean
  // quick trades (prepared quick buy / sell of the token on screen; optional: older wallets answer 4200)
  quickSet?(token: Address, sel: { buy?: bigint | null; sellBps?: number | null; slippageBps?: number }): ConnectQuickStatus
  quickRenew?(token?: Address): number
  quickStop?(token?: Address): void
  quickStatus?(token: Address): ConnectQuickStatus
}

/** a quick side as Sotto Connect sees it (amounts in base units; the proof and the notes stay in the wallet) */
export interface ConnectQuickSide {
  state: 'ready' | 'preparing' | 'waiting'
  amountIn?: bigint
  amountOut?: bigint
  minOut?: bigint
  expiresAt?: number
  note?: string
}
export interface ConnectQuickStatus {
  token: Address
  buy: ConnectQuickSide | null
  sell: ConnectQuickSide | null
}

/** a prepared transaction as Sotto Connect sees it (the proof and the notes stay in the wallet) */
export interface ConnectPreparedInfo {
  id: string
  kind: 'send' | 'withdraw' | 'swap'
  state: string
  amountIn: bigint
  amountOut?: bigint
  /** swaps: the minimum output its proof enforces */
  minOut?: bigint
  /** swaps: the prepared route's description */
  route?: string
  /** swaps: unix ms of the quote behind the prepared route */
  quotedAt?: number
  /** swaps: what leaves the balance at most, and the limits that keep the swap to these numbers */
  spent?: bigint
  limit?: SwapLimit
  expiresAt: number
}

/** the subset of PerpsService (integrations/perps.ts) Sotto Connect calls */
export interface ConnectPerps {
  fundingAvailability(): { ok: true } | { ok: false; reason: string }
  status(o: { balances?: boolean }): Promise<any>
  fills(): Promise<any[]>
  mids(dexes?: string[]): Promise<Record<string, string>>
  fundQuote(amountUsdc: string): Promise<{ id: string; newAccount: boolean; expiresAt: number; costs: Record<string, string> }>
  fund(quoteId: string): Promise<{ id: string; stage: string }>
  /** the one-time account in use, and how many other ones are open */
  inUse?(): Promise<{ address: string; others: number } | null>
  /** `account`, here and below: refused (code ACCOUNT_CHANGED) when another account is in use by then */
  order(r: OrderRequest, account?: string): Promise<{ entry: any; coin: string; name: string }>
  /** spot orders with the spot-only checks (sells capped at the free balance); older services: order() */
  spotOrder?(r: OrderRequest, account?: string): Promise<{ entry: any; coin: string; name: string }>
  /** the display name of a market ('@107' -> 'HYPE/USDC'), from the wallet's pinned market list */
  marketName?(coin: string): Promise<string | undefined>
  /**
   * HIP-4 outcome markets (sotto_perpsOrder on a `#…` coin; absent on older services: the capability 'hlOutcomes' is
   * not reported and such orders are refused). Preview = every check, nothing signed; the approval shows its numbers.
   */
  outcomePreview?(r: OutcomeOrderRequest, account?: string): Promise<{ info: { outcome: number; title: string; fullTitle: string; payout: 'binary' | 'scalar'; venue: string | null; eventAt: number | null }; side: { name: string; coin: string }; isBuy: boolean; shares: number; price: string; refPx: number; notional: number }>
  /** `approved.price`: the price the approval showed; the order is never priced worse than it */
  outcomeOrder?(r: OutcomeOrderRequest, account?: string, approved?: { price: string }): Promise<{ entry: any; coin: string; name: string }>
  /** 'title · side' of a `#…` coin from the wallet's own outcome list */
  outcomeName?(coin: string): Promise<string | undefined>
  cancel(coin: string, oid: number): Promise<unknown>
  closePosition(coin: string, size?: number, account?: string): Promise<{ entry: any }>
  returnFunds(o: { amount: string; timing?: 'now' | 'private'; account?: string }): Promise<{ id: string; stage: string }>
  endSession(o: { timing?: 'now' | 'private'; account?: string }): Promise<{ job?: { id: string; stage: string } }>
}

/** the subset of HyperEvmBridge (hyperEvm.ts) Sotto Connect calls: the same quote / send the popup's Swap uses */
export interface ConnectHyperEvm {
  availability(): { ok: true } | { ok: false; reason: string }
  /** payout assets it can quote now ('USDC', 'HYPE'); absent: USDC only */
  assets?(): string[]
  /**
   * plan + checked Relay quote + costs (decimal strings: fees in USDC, expectedArrival / minArrival in `asset`;
   * relayerFee in relayerFeeToken units); nothing is signed
   */
  quote(amountUsdc: string, recipient: Address, o?: { asset?: 'USDC' | 'HYPE' }): Promise<{
    id: string
    recipient: string
    expiresAt: number
    asset?: string
    assetDecimals?: number
    feeVisible?: boolean
    costs: {
      amount: string; vaultOutflow: string; bridgeFee: string; keeperFee: string; relayFee: string; expectedArrival: string; minArrival: string
      total?: string; relayerFee?: string; relayerFeeToken?: string
    }
  }>
  /** keeper job first, then the private vault transaction; a USDC relayer fee only with allowVisibleFee */
  send(quoteId: string, o: { allowVisibleFee?: boolean }): Promise<{ id: string; recipient: string; amount: string; stage: string; vaultTx?: string; createdAt?: number; updatedAt?: number }>
  /** this wallet's sends with the keeper's view (newest first) */
  jobs?(): Promise<{ id: string; recipient: string; amount: string; asset?: string; stage: string; vaultTx?: string; createdAt: number; updatedAt: number; error?: string }[]>
}

export interface ConnectBackend {
  unlocked(): boolean
  /** opens the unlock window when locked; rejects with 4001 if the user closes it */
  ensureUnlocked(origin: string, gone?: AbortSignal): Promise<void>
  /** the grants inside the encrypted state (mutable; persisted by saveGrants); null while locked */
  grants(): ConnectGrants | null
  saveGrants(): Promise<void>
  /**
   * Third-party sites only: `gone`: the page went away; a window still open for it closes and the request fails at once,
   * also while `rest` runs. `rest`: the whole payload; called once the window is open, and until it has answered the window
   * shows `payload` and cannot be confirmed
   */
  approve<K extends ConnectApprovalKind>(
    origin: string, kind: K, payload: ConnectApprovalPayloads[K], gone?: AbortSignal, rest?: () => Promise<ConnectApprovalPayloads[K]>,
  ): Promise<ConnectApprovalResults[K]>
  /** the wallet's selected public account (shown to the site on connect) */
  publicAddress(): string
  /** also lets the site see that account through eth_accounts (it is shown in the connect window) */
  grantAccount(origin: string, address: string): Promise<void>
  revokeAccounts(origin: string): Promise<void>
  /** the network this site uses (per-site chain, like every EIP-1193 call) */
  network(origin: string): Promise<ConnectNetwork>
  /** throws an Error with the reason when private features are unavailable on that network */
  wallet(chainId: number): ConnectWallet
  /** throws an Error with the reason when perps are unavailable on that network */
  perps(chainId: number): ConnectPerps
  /** private sends to HyperEVM (the bridge keeper); absent on wallets without it (the methods answer 4200) */
  hyperEvm?(chainId: number): ConnectHyperEvm
  tokenInfo(chainId: number, token: Address): Promise<{ symbol: string; decimals: number }>
  /** background ticket proving for this network (one proof per round, at most `rounds`) */
  provisionTickets(chainId: number, rounds: number): void
  /** long operations (proofs, relays): keeps the worker alive */
  run<T>(fn: () => Promise<T>): Promise<T>
  emit(origin: string, event: string, data: unknown): void
  /** this wallet's private keys, to prepare a deposit note when the private services are not configured */
  depositKeys?(): SottoKeys | null
  now?(): number
  /**
   * a sotto_* action finished (actions.ts): for listeners in this wallet process only; never sent anywhere. Called
   * after the result is known, off the click path (a USD value may be looked up first, from the wallet's own prices).
   */
  onAction?(origin: string, a: DoneAction): void
  /**
   * add-on sotto_* methods built into this wallet (a feature behind a build flag): same origin gate as every method,
   * and they need the wallet unlocked and the site connected with the private balance shared (like sotto_getBalances)
   */
  extraMethods?: Record<string, (origin: string, p: Record<string, unknown>) => Promise<unknown>>
  /** opens the dApp tier to third-party sites; absent: only official origins are answered */
  dapps?: ConnectDapps
}

// ------------------------------------------------------------------ origin gate

/**
 * Whether `origin` may call sotto_* at all. Official domains are exact host names served over https on the default
 * port (no subdomain wildcard); http://localhost:* and http://127.0.0.1:* only when `dev` (dev builds, never the store
 * build).
 */
export function connectOriginAllowed(origin: string, o: { officialDomains: readonly string[]; dev: boolean }): boolean {
  let u: URL
  try {
    u = new URL(origin)
  } catch {
    return false
  }
  if (u.origin !== origin) return false // canonical origins only (no path, no trailing slash, lower case)
  if (u.protocol === 'https:' && !u.port && o.officialDomains.some((d) => d.toLowerCase() === u.hostname)) return true
  return o.dev && u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
}

// ------------------------------------------------------------------ params

function invalid(msg: string): never {
  throw rpcError(ERR.invalidParams, msg)
}

/** params are one object (`{...}` or `[{...}]`) */
export function paramsObject(p: unknown): Record<string, unknown> {
  const x = Array.isArray(p) ? (p.length <= 1 ? p[0] : invalid('params must be a single object')) : p
  if (x === undefined || x === null) return {}
  if (typeof x !== 'object' || Array.isArray(x)) invalid('params must be an object')
  return x as Record<string, unknown>
}

/** a positive integer amount in base units, as a decimal string */
export function parseAmount(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !/^[0-9]{1,77}$/.test(v)) invalid(`${what} must be a decimal string of base units`)
  const n = BigInt(v)
  if (n <= 0n) invalid(`${what} must be positive`)
  return n
}

export function parseToken(v: unknown, what: string): Address {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) invalid(`${what} must be a token address`)
  return getAddress(v)
}

/** a positive USD amount (number or decimal string) */
export function parseUsd(v: unknown, what: string, max = Number.MAX_SAFE_INTEGER): number {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : ''
  if (!/^(?:\d{1,12})(?:\.\d{1,6})?$/.test(s) && !(typeof v === 'number' && Number.isFinite(v))) invalid(`${what} must be a positive USD amount`)
  const n = Number(s)
  if (!(n > 0) || !Number.isFinite(n)) invalid(`${what} must be a positive USD amount`)
  if (n > max) invalid(`${what} must be at most ${max}`)
  return n
}

export function parseSlippage(v: unknown): number {
  if (v === undefined || v === null) return DEFAULT_SLIPPAGE_BPS
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_SLIPPAGE_BPS) invalid(`slippageBps must be an integer 1..${MAX_SLIPPAGE_BPS}`)
  return v
}

export function parseKinds(v: unknown): SessionKind[] {
  if (!Array.isArray(v) || !v.length) invalid(`kinds must be a non-empty array of ${SESSION_KINDS.join(' / ')}`)
  const out = new Set<SessionKind>()
  for (const k of v) {
    if (!SESSION_KINDS.includes(k as SessionKind)) invalid(`unknown session kind ${String(k).slice(0, 20)}`)
    out.add(k as SessionKind)
  }
  return SESSION_KINDS.filter((k) => out.has(k))
}

export function parseTtl(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < SESSION_MIN_TTL_SEC || v > SESSION_MAX_TTL_SEC) {
    invalid(`ttlSec must be an integer ${SESSION_MIN_TTL_SEC}..${SESSION_MAX_TTL_SEC} (8 h)`)
  }
  return v
}

// '#<encoding>': one side of a HIP-4 outcome market (docs: asset ids, outcomes)
const COIN = /^(?:[A-Za-z0-9:/@._-]{1,40}|#\d{1,12})$/
export function parseCoin(v: unknown): string {
  if (typeof v !== 'string' || !COIN.test(v)) invalid('coin must be a Hyperliquid market id (e.g. BTC, xyz:TSLA, @107, #687360)')
  return v
}

/** a price as a positive decimal string or number (perps limit / TP / SL) */
function parsePx(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : ''
  if (!/^\d{1,12}(?:\.\d{1,12})?$/.test(s) || !(Number(s) > 0)) invalid(`${what} must be a positive price`)
  return s
}

/** a token amount as a positive decimal string (a spot sell sized in tokens) */
function parseTokenSize(v: unknown, what: string): string {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : ''
  if (!/^\d{1,15}(?:\.\d{1,12})?$/.test(s) || !(Number(s) > 0)) invalid(`${what} must be a positive token amount`)
  return s
}

/**
 * sotto_perpsOrder params -> the popup terminal's own OrderRequest (validated again by orderRequest). A spot coin
 * (`@107`, `PURR/USDC`, hlSpot.ts isSpotCoin) is a spot order: leverage 1, no TP / SL / reduce-only; `sizeCoin` (spot
 * only) sizes it in tokens, `sizeUsd` is then the value shown in the approval.
 */
export function parsePerpsOrder(p: Record<string, unknown>): { req: OrderRequest; sizeUsd: number; leverage: number; spot: boolean; outcome?: OutcomeOrderRequest } {
  const coin = parseCoin(p.coin)
  if (isOutcomeCoin(coin)) return parseOutcomeOrder(coin, p)
  const spot = isSpotCoin(coin)
  if (typeof p.isBuy !== 'boolean') invalid('isBuy must be a boolean')
  const sizeUsd = parseUsd(p.sizeUsd, 'sizeUsd', 1_000_000)
  if (typeof p.leverage !== 'number' || !Number.isInteger(p.leverage) || p.leverage < 1 || p.leverage > 100) invalid('leverage must be an integer 1..100')
  if (p.marginMode !== 'cross' && p.marginMode !== 'isolated') invalid("marginMode must be 'cross' or 'isolated'")
  if (p.type !== 'market' && p.type !== 'limit') invalid("type must be 'market' or 'limit'")
  const limitPx = parsePx(p.limitPx, 'limitPx')
  if (p.type === 'limit' && !limitPx) invalid('a limit order needs limitPx')
  if (p.reduceOnly !== undefined && typeof p.reduceOnly !== 'boolean') invalid('reduceOnly must be a boolean')
  const sizeCoin = p.sizeCoin === undefined || p.sizeCoin === null ? undefined : parseTokenSize(p.sizeCoin, 'sizeCoin')
  if (spot) {
    if (p.leverage !== 1) invalid('a spot order has leverage 1')
    if (p.reduceOnly) invalid('reduceOnly is for perps')
    if (parsePx(p.tp, 'tp') || parsePx(p.sl, 'sl')) invalid('tp / sl are for perps')
  } else if (sizeCoin !== undefined) invalid('sizeCoin is for spot orders')
  let req: OrderRequest
  try {
    req = orderRequest({
      coin, side: p.isBuy ? 'buy' : 'sell', type: p.type, size: sizeCoin ?? String(sizeUsd), sizeIn: sizeCoin ? 'coin' : 'usd', price: limitPx,
      ...(spot ? {} : { leverage: p.leverage, marginMode: p.marginMode, tp: parsePx(p.tp, 'tp'), sl: parsePx(p.sl, 'sl'), reduceOnly: !!p.reduceOnly }),
    })
  } catch (e) {
    invalid((e as Error).message)
  }
  return { req, sizeUsd, leverage: p.leverage, spot }
}

/**
 * sotto_perpsOrder on a HIP-4 outcome coin ('#687360' = outcome 68736, side 0): like spot (leverage 1, no TP / SL /
 * reduce-only), sized in WHOLE shares (`sizeCoin`); `sizeUsd` is the value the page shows. `limitPx` is USDC per
 * share inside (0, 1).
 */
function parseOutcomeOrder(coin: string, p: Record<string, unknown>): { req: OrderRequest; sizeUsd: number; leverage: number; spot: boolean; outcome: OutcomeOrderRequest } {
  if (typeof p.isBuy !== 'boolean') invalid('isBuy must be a boolean')
  const sizeUsd = parseUsd(p.sizeUsd, 'sizeUsd', 1_000_000)
  if (p.leverage !== 1) invalid('an outcome order has leverage 1')
  if (p.marginMode !== undefined && p.marginMode !== 'cross') invalid("an outcome order has marginMode 'cross'")
  if (p.type !== 'market' && p.type !== 'limit') invalid("type must be 'market' or 'limit'")
  if (p.reduceOnly) invalid('reduceOnly is for perps')
  if (parsePx(p.tp, 'tp') || parsePx(p.sl, 'sl')) invalid('tp / sl are for perps')
  const sizeCoin = typeof p.sizeCoin === 'number' ? String(p.sizeCoin) : typeof p.sizeCoin === 'string' ? p.sizeCoin.trim() : ''
  if (!/^\d{1,9}$/.test(sizeCoin) || !(Number(sizeCoin) >= 1)) invalid('sizeCoin must be a whole number of shares (outcome markets)')
  const limitPx = parsePx(p.limitPx, 'limitPx')
  if (p.type === 'limit' && !limitPx) invalid('a limit order needs limitPx')
  if (limitPx !== undefined && !(Number(limitPx) > 0 && Number(limitPx) < 1)) invalid('limitPx of an outcome is between 0 and 1')
  const side = p.isBuy ? 'buy' as const : 'sell' as const
  const outcome: OutcomeOrderRequest = { coin, side, type: p.type, shares: Number(sizeCoin), ...(p.type === 'limit' ? { price: limitPx } : {}) }
  return { req: { coin, side, type: p.type, size: sizeCoin, sizeIn: 'coin', ...(limitPx ? { price: limitPx } : {}) }, sizeUsd, leverage: 1, spot: true, outcome }
}

// ------------------------------------------------------------------ sessions

export interface Reservation {
  commit(): void
  release(): void
}

/**
 * Trading sessions, one per origin, in memory only (never stored: a worker restart, i.e. a browser restart or a
 * locked wallet, ends them). `changed` fires on start / spend / end, for `sotto_sessionChanged`.
 */
export class Sessions {
  private readonly m = new Map<string, Session>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly changed: (origin: string, s: Session | null) => void = () => {},
  ) {}

  get(origin: string): Session | null {
    const s = this.m.get(origin)
    if (!s) return null
    if (s.expiresAt <= this.now()) {
      this.end(origin)
      return null
    }
    return { ...s, kinds: [...s.kinds] }
  }

  list(): Session[] {
    return [...this.m.keys()].map((o) => this.get(o)).filter((s): s is Session => !!s)
  }

  start(origin: string, p: { kinds: SessionKind[]; maxSpendUsd: number; ttlSec: number }): Session {
    this.end(origin, false)
    const s: Session = {
      id: crypto.randomUUID(), origin, kinds: [...p.kinds], maxSpendUsd: p.maxSpendUsd, spentUsd: 0,
      expiresAt: this.now() + Math.min(p.ttlSec, SESSION_MAX_TTL_SEC) * 1000,
    }
    this.m.set(origin, s)
    const t = setTimeout(() => { if (this.m.get(origin)?.id === s.id) this.end(origin) }, s.expiresAt - this.now())
    ;(t as any)?.unref?.()
    this.timers.set(origin, t)
    this.changed(origin, this.get(origin))
    return this.get(origin)!
  }

  end(origin: string, notify = true): boolean {
    clearTimeout(this.timers.get(origin))
    this.timers.delete(origin)
    const had = this.m.delete(origin)
    if (had && notify) this.changed(origin, null)
    return had
  }

  endAll() {
    for (const o of [...this.m.keys()]) this.end(o)
  }

  /** caps every single action of session `id` at `usd` (the wallet's own setting; a page cannot raise it) */
  setPerTradeCap(origin: string, id: string, usd: number) {
    const s = this.m.get(origin)
    if (!s || s.id !== id || !(usd >= 0)) return
    s.maxPerTradeUsd = usd
    this.changed(origin, this.get(origin))
  }

  /**
   * Reserves `usd` of the cap for an action of `kind` (before anything runs, so parallel clicks cannot overshoot).
   * Throws 4100 without a session, 5001 when the kind is not allowed or the cap would be exceeded. `release()` gives
   * the amount back (the trade failed); `commit()` keeps it.
   */
  reserve(origin: string, kind: SessionKind, usd: number): Reservation {
    const s = this.get(origin) && this.m.get(origin)!
    if (!s) throw rpcError(ERR.unauthorized, 'No trading session: start one with sotto_startSession')
    if (!s.kinds.includes(kind)) throw rpcError(ERR.limitExceeded, `This trading session does not allow ${kind} actions`)
    if (!(usd >= 0) || !Number.isFinite(usd)) throw rpcError(ERR.serviceUnavailable, 'No USD price to check the session limit')
    if (s.maxPerTradeUsd !== undefined && usd > s.maxPerTradeUsd + 1e-9) {
      throw rpcError(ERR.limitExceeded, `Per-trade limit: $${usd.toFixed(2)} is above $${s.maxPerTradeUsd.toFixed(2)}`,
        { maxPerTradeUsd: s.maxPerTradeUsd, requestedUsd: usd, reason: 'PER_TRADE_LIMIT' })
    }
    if (s.spentUsd + usd > s.maxSpendUsd + 1e-9) {
      throw rpcError(ERR.limitExceeded, `Session limit: $${usd.toFixed(2)} more would exceed $${s.maxSpendUsd.toFixed(2)} ($${s.spentUsd.toFixed(2)} used)`,
        { maxSpendUsd: s.maxSpendUsd, spentUsd: s.spentUsd, requestedUsd: usd })
    }
    s.spentUsd += usd
    let done = false
    if (usd > 0) this.changed(origin, this.get(origin))
    return {
      commit: () => { done = true },
      release: () => {
        if (done) return
        done = true
        if (this.m.get(origin)?.id !== s.id) return
        s.spentUsd = Math.max(0, s.spentUsd - usd)
        if (usd > 0) this.changed(origin, this.get(origin))
      },
    }
  }
}

// ------------------------------------------------------------------ errors

/** the call handed something to the relayer that may still land (VaultWallet's OUTCOME_UNKNOWN; `repeat`: an EARLIER call did) */
const mayLand = (e: unknown) => (e as { code?: unknown })?.code === 'OUTCOME_UNKNOWN' && (e as { repeat?: unknown }).repeat !== true
/** Hyperliquid gave no readable answer: the order may have reached it (a plain "no" is an answer) */
const noHlAnswer = (e: unknown) =>
  /^hyperliquid exchange [25]\d\d|^unexpected response|fetch failed|failed to fetch|networkerror|timed? ?out|abort|econnreset|socket/i.test(String((e as Error)?.message ?? e)) &&
  !((e as Error)?.name === 'HlActionError' && !/^unexpected response/.test((e as Error).message))

/**
 * No private WHYPE note can pay the relayer fee and the spent token cannot pay it either (client library RelayGuardError
 * RELAYER_FEE_UNPRICEABLE, or the wallet's own "the relayer cannot price this token"): the user has to get some HYPE first
 */
export const noFeeFunds = (e: unknown) =>
  (e as { code?: unknown })?.code === 'RELAYER_FEE_UNPRICEABLE' ||
  /RELAYER_FEE_UNPRICEABLE|relayer cannot price this token|cannot bound a relayer fee/i.test(String((e as Error)?.message ?? ''))

/** any thrown value -> the spec's error codes (messages only: never a stack, never a key) */
export function connectError(e: unknown): ProviderRpcError {
  if (e instanceof ProviderRpcError) return e
  const name = (e as any)?.name
  const msg = String((e as any)?.shortMessage ?? (e as Error)?.message ?? e).split('\n')[0].slice(0, 300)
  if (typeof (e as any)?.code === 'number' && [ERR.userRejected, ERR.unauthorized, ERR.disconnected].includes((e as any).code)) return rpcError((e as any).code, msg)
  // first: whatever stopped the trade, a transaction the relayer has may still go through. Never "get a new quote": the
  // site would trade a second time
  if ((e as any)?.code === 'OUTCOME_UNKNOWN') {
    const { refused, hash, retryAfter } = e as { refused?: unknown; hash?: unknown; retryAfter?: unknown }
    return rpcError(ERR.outcomeUnknown, `${refused === true ? 'The relay service refused the transaction, but it' : 'The relay service gave no clear answer: the transaction'} may still go through. Check the private balance before trying again`,
      { reason: 'OUTCOME_UNKNOWN', sent: 'unknown', refused: refused === true, ...(typeof hash === 'string' ? { hash } : {}), ...(Number(retryAfter) > 0 ? { retryAfter: Number(retryAfter) } : {}) })
  }
  if ((e as any)?.code === 'EARLIER_LANDED') {
    const { hash } = e as { hash?: unknown }
    return rpcError(ERR.outcomeUnknown, 'Your earlier try went through. No second one was made: do it again if you want another', { reason: 'EARLIER_LANDED', sent: false, ...(typeof hash === 'string' ? { hash } : {}) })
  }
  // the relayer rests notes after a failed attempt (client RelayerCooldownError): say until when, so the site can show it
  if ((e as any)?.code === 'NOTES_COOLDOWN' && Number.isFinite(Number((e as any)?.retryAfter))) {
    return rpcError(ERR.serviceUnavailable, msg, { reason: 'NOTES_COOLDOWN', retryAfter: Number((e as any).retryAfter) })
  }
  // the fee would have to be paid in a token the relayer cannot be held to (not WHYPE / USDC) because there is no private
  // WHYPE note to pay it from: nothing was sent, and trying again never helps (it was 5003 "try again in a minute")
  if (noFeeFunds(e)) return rpcError(ERR.invalidParams, msg, { reason: 'NO_FEE_FUNDS' })
  if (name === 'RelayGuardError') return rpcError(ERR.serviceUnavailable, `Relayer refused by the wallet's checks: ${msg}`)
  // a relayer fee that would be paid in the token itself (no free private HYPE): only with the user's explicit yes
  if ((e as any)?.code === 'FEE_TOKEN_VISIBLE' || /No free private HYPE for the relayer fee/i.test(msg)) return rpcError(ERR.invalidParams, msg, { reason: 'FEE_TOKEN_VISIBLE' })
  if (/hyperevm send: at least/i.test(msg)) return rpcError(ERR.invalidParams, msg, { reason: 'BELOW_MINIMUM', minAmount: HYPEREVM_MIN_USDC.toString() })
  if (/^Notional cap|NotionalCap/.test(msg) || name === 'NotionalCapError') return rpcError(ERR.limitExceeded, msg)
  // the numbers shown do not hold any more and nothing was handed over (else OUTCOME_UNKNOWN above): the site asks for a new quote
  if ((e as any)?.code === 'BEYOND_LEVEL') return rpcError(ERR.quoteExpired, 'The price moved beyond the minimum shown: get a new quote')
  if ((e as any)?.code === 'SPEND_OVER_CAP') return rpcError(ERR.quoteExpired, 'The relayer fee changed since the quote: get a new quote')
  // another tab switched the perps account: the page shows the new one first
  if ((e as any)?.code === 'ACCOUNT_CHANGED') return rpcError(ERR.invalidParams, msg, { reason: 'ACCOUNT_CHANGED' })
  if (/quote expired|quote is outdated/i.test(msg)) return rpcError(ERR.quoteExpired, msg)
  if (/^Choose a standard amount|^Enter a valid|^bad |^choose /i.test(msg)) return rpcError(ERR.invalidParams, msg)
  if (/can take .* more \(cap/i.test(msg)) return rpcError(ERR.limitExceeded, msg)
  // network: fetch errors, viem's RPC errors (HttpRequestError "HTTP request failed.", timeouts), our services' 5xx
  if (['HttpRequestError', 'TimeoutError', 'WebSocketRequestError', 'RpcRequestError'].includes(name)) return rpcError(ERR.serviceUnavailable, msg)
  if (/request failed|fetch failed|failed to fetch|networkerror|econnrefused|enotfound|timed? ?out|relayer 5\d\d|indexer|hl-proxy|keeper|http 5\d\d|status 5\d\d|unavailable|not available|Set the /i.test(msg)) {
    return rpcError(ERR.serviceUnavailable, msg)
  }
  return rpcError(ERR.internal, msg)
}

// ------------------------------------------------------------------ USD prices (session cap)

/**
 * USD value of token amounts, for the session cap only. USDC = $1; WHYPE = Hyperliquid's HYPE mid through hl-proxy
 * (the perps flow already reads it), else a WHYPE -> USDC route quote; any other token = a route quote into WHYPE.
 * Quotes go through the wallet's own quoting (the same requests the popup's swap screen makes). Cached per token for
 * PRICE_TTL_MS so a ticket click adds no network call.
 */
export class Pricer {
  private readonly cache = new Map<string, { ppu: number; at: number }>()
  constructor(private readonly now: () => number) {}

  /** cached USD per base unit, or undefined */
  cached(chainId: number, token: Address, maxAgeMs = PRICE_TTL_MS): number | undefined {
    const c = this.cache.get(`${chainId}:${token.toLowerCase()}`)
    return c && this.now() - c.at <= maxAgeMs ? c.ppu : undefined
  }

  private put(chainId: number, token: Address, ppu: number) {
    if (ppu > 0 && Number.isFinite(ppu)) this.cache.set(`${chainId}:${token.toLowerCase()}`, { ppu, at: this.now() })
  }

  async value(net: ConnectNetwork, token: Address, amount: bigint, deps: { wallet: () => ConnectWallet; perps: () => ConnectPerps | null; decimals?: number }): Promise<number> {
    if (net.usdc && eq(token, net.usdc)) return Number(amount) / 1e6
    const c = this.cached(net.chainId, token)
    if (c !== undefined) {
      // refresh in the background once half its life is gone (the next click still pays nothing)
      if (this.cached(net.chainId, token, PRICE_TTL_MS / 2) === undefined) void this.fetch(net, token, amount, deps).catch(() => {})
      return Number(amount) * c
    }
    return Number(amount) * (await this.fetch(net, token, amount, deps))
  }

  private async fetch(net: ConnectNetwork, token: Address, amount: bigint, deps: { wallet: () => ConnectWallet; perps: () => ConnectPerps | null }): Promise<number> {
    let ppu = 0
    if (net.whype && eq(token, net.whype)) {
      const p = deps.perps()
      const mid = p ? Number((await p.mids([]).catch(() => ({} as Record<string, string>)))['HYPE']) : NaN
      if (mid > 0) ppu = mid / 1e18
      else if (net.usdc) {
        const q = await deps.wallet().quote(token, net.usdc, 10n ** 18n, { shared: true })
        ppu = Number(q.amountOut) / 1e6 / 1e18 / (1 - Number(SWAP_FEE_BPS) / 10_000)
      }
    } else if (net.whype) {
      const q = await deps.wallet().quote(token, net.whype, amount, { shared: true })
      const w = await this.value(net, net.whype, q.amountOut, deps)
      ppu = w / Number(q.amountIn ?? amount) / (1 - Number(SWAP_FEE_BPS) / 10_000)
    }
    if (!(ppu > 0) || !Number.isFinite(ppu)) throw rpcError(ERR.serviceUnavailable, 'No USD price for this token right now')
    this.put(net.chainId, token, ppu)
    return ppu
  }
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** a trade's `tag` param (comes back in its `sotto_progress` events) */
function tagOf(v: unknown): string | undefined {
  try {
    return parseTag(v)
  } catch (e) {
    invalid((e as Error).message)
  }
}

/** the wire timing fields of a wallet result (absent on wallets without timelines) */
const timingOf = (r: ActionTiming) => ({
  ...(r.op ? { op: r.op } : {}),
  ...(r.timeline ? { timeline: r.timeline } : {}),
  ...(r.relayer ? { relayer: r.relayer } : {}),
  ...(r.blockNumber !== undefined ? { blockNumber: r.blockNumber } : {}),
  ...(r.retryReason ? { retryReason: r.retryReason } : {}),
})

/** how a fast trade ran (absent on older wallets) */
const pathOf = (r: { path?: TradePath; reproved?: boolean }) => ({ ...(r.path ? { path: r.path } : {}), ...(r.reproved ? { reproved: true } : {}) })
const usd2 = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// ------------------------------------------------------------------ the router

interface StoredQuote {
  id: string
  origin: string
  chainId: number
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  /** "You pay": the most that leaves the balance (rounded for privacy, a relayer fee paid in the token included) */
  spent: bigint
  /** what keeps the swap to these numbers (absent: an older wallet) */
  limit?: SwapLimit
  slippageBps: number
  amountOut: bigint
  minOut: bigint
  route: string
  usd?: number
  expiresAt: number
}

export const SOTTO_METHODS = new Set([
  'sotto_connect', 'sotto_disconnect', 'sotto_getState', 'sotto_getBalances', 'sotto_quote', 'sotto_swap', 'sotto_ticket',
  'sotto_prepareTickets', 'sotto_startSession', 'sotto_endSession', 'sotto_perpsState', 'sotto_perpsFund', 'sotto_perpsOrder',
  'sotto_perpsCancel', 'sotto_perpsClose', 'sotto_perpsWithdraw', 'sotto_exitPreview', 'sotto_prepareDeposit',
  // speed (click -> inclusion): background quotes, warm click path, swaps proved while the form is edited
  'sotto_watchQuotes', 'sotto_unwatchQuotes', 'sotto_warm', 'sotto_prepare', 'sotto_submitPrepared', 'sotto_cancelPrepared',
  // quick trades: a quick buy / sell proved ahead for the token on screen (used by sotto_ticket when no ticket is ready)
  'sotto_quickPrepare', 'sotto_quickStop',
  // HyperEVM: a private send of USDC to an address on HyperEVM (quote with the fees, then send: always a window)
  'sotto_hyperEvmQuote', 'sotto_hyperEvmSend', 'sotto_hyperEvmJobs',
])

/** calls a trade screen repeats on its own (not user activity: they do not extend the extension's auto-lock) */
export const SOTTO_BACKGROUND_METHODS = new Set(['sotto_watchQuotes', 'sotto_unwatchQuotes', 'sotto_warm', 'sotto_cancelPrepared', 'sotto_quickPrepare', 'sotto_quickStop'])

/** quick-trade tokens per site (the same cap as quote watches) */
export const MAX_QUICK_TOKENS = 4
/** a prepared swap's quote is used for the confirm sheet's rows only up to this age (older: quoted again) */
export const PREPARED_QUOTE_MAX_AGE_MS = 30_000

/** at most this many prepared swaps per origin (the oldest is cancelled) */
export const MAX_PREPARED_PER_ORIGIN = 3

/** a swap window confirmed within this time is not re-quoted after the click (see authorizeSwap) */
const REQUOTE_AFTER_MS = 15_000

interface StoredHyperEvmQuote {
  /** the bridge's own quote id (HyperEvmBridge keeps the plan and the checked Relay quote under it) */
  id: string
  origin: string
  chainId: number
  recipient: Address
  /** USDC (base units) that goes into the bridge, after the privacy rounding */
  amount: bigint
  /** USDC (base units) that leaves the private balance in all (a USDC relayer fee included) */
  spend: bigint
  /** what the recipient gets: receive / minReceive are in its base units */
  asset: 'USDC' | 'HYPE'
  assetDecimals: number
  receive: bigint
  minReceive: bigint
  fees: { bridge: bigint; keeper: bigint; relay: bigint }
  relayerFee?: { amount: bigint; token: 'HYPE' | 'USDC'; decimals: number }
  /** no free private HYPE: the relayer fee would be paid in USDC (visible in that transaction) */
  feeVisible: boolean
  expiresAt: number
}

/** a HyperEVM quote is kept for at most this long (the bridge's own quote lives 60 s) */
export const HYPEREVM_QUOTE_TTL_MS = 60_000

interface StoredPrepared {
  id: string
  origin: string
  chainId: number
  tokenIn: Address
  tokenOut: Address
  /** what the site asked to swap (the session's USD count uses it, like sotto_swap) */
  amountIn: bigint
  slippageBps: number
}

/** a site refreshes the quote it shows much more often than this */
const TOLD_MS = 2 * 60_000
const formKey = (x: Pick<StoredPrepared, 'origin' | 'chainId' | 'tokenIn' | 'tokenOut' | 'amountIn' | 'slippageBps'>) =>
  [x.origin, x.chainId, x.tokenIn.toLowerCase(), x.tokenOut.toLowerCase(), x.amountIn, x.slippageBps].join('|')

export const isSottoMethod = (m: unknown): m is string => typeof m === 'string' && m.startsWith('sotto_')

export class SottoConnect {
  readonly sessions: Sessions
  readonly pricer: Pricer
  private readonly quotes = new Map<string, StoredQuote>()
  private readonly pendingConnect = new Map<string, Promise<unknown>>()
  private readonly now: () => number
  /** quote watches per origin (TTL: renewed by sotto_watchQuotes / sotto_warm) */
  readonly watches: QuoteWatches
  private readonly prepared = new Map<string, StoredPrepared>()
  /** the limits of the last sotto_quote per site and swap form: what the site shows when a session opens no window */
  private readonly told = new Map<string, { limit?: SwapLimit; at: number }>()
  /** quick-trade tokens per origin (`chainId:token`): renewed by sotto_warm, stopped with the origin */
  private readonly quick = new Map<string, Set<string>>()
  /** origin -> when it last prepared a deposit from another wallet (memory only; see takeDepositPrepared) */
  private readonly depositsPrepared = new Map<string, number>()
  /** HyperEVM quotes shown to a site (memory only, single use): the send must name one of these */
  private readonly hyperEvmQuotes = new Map<string, StoredHyperEvmQuote>()

  /** third-party sites; null where the backend does not open them (the in-site wallet) */
  private readonly dapps: DappConnect | null

  constructor(private readonly b: ConnectBackend, private readonly gate: { officialDomains: readonly string[]; dev: boolean }) {
    this.now = b.now ?? Date.now
    this.dapps = b.dapps ? new DappConnect(b, b.dapps, this.now, () => this.balancesChanged()) : null
    this.sessions = new Sessions(this.now, (origin, s) => this.emit(origin, 'sotto_sessionChanged', s))
    this.pricer = new Pricer(this.now)
    this.watches = new QuoteWatches(this.now)
  }

  allowed(origin: string) {
    return connectOriginAllowed(origin, this.gate)
  }

  /** a third-party origin of the dApp tier (never an official one) */
  isDapp(origin: string) {
    return !!this.dapps && !this.allowed(origin) && dappOriginAllowed(origin, this.gate)
  }

  /** every event leaves through here: an origin that is not official gets the ones in DAPP_EVENTS only, without data */
  private emit(origin: string, event: string, data: unknown) {
    if (this.allowed(origin)) this.b.emit(origin, event, data)
    else if (DAPP_EVENTS.has(event) && this.isDapp(origin)) this.b.emit(origin, event, null)
  }

  /** the origin's OFFICIAL grant (a dApp grant gives nothing here) */
  private officialGrant(origin: string): ConnectGrant | undefined {
    const g = this.b.grants()?.[origin]
    return g && g.tier === undefined ? g : undefined
  }

  // ---------------------------------------------------------------- lifecycle hooks (background/index.ts)

  /** the wallet locked (auto-lock, OS lock, manual): every session ends, connected official sites hear `sotto_locked` */
  onLock(origins: Iterable<string>) {
    this.sessions.endAll()
    this.quotes.clear()
    this.told.clear()
    this.hyperEvmQuotes.clear()
    this.walletsDropped()
    for (const o of origins) if (this.allowed(o)) this.emit(o, 'sotto_locked', null)
  }

  /**
   * the backend dropped its wallet objects (lock, wallet switch, service URLs changed): their quote watches and
   * prepared proofs went with them, so forget them here without calling the old wallets
   */
  walletsDropped() {
    this.dapps?.dropped()
    this.hyperEvmQuotes.clear()
    this.watches.clear()
    this.prepared.clear()
    this.told.clear()
    this.quick.clear()
  }

  /** third-party payments whose outcome was unknown: looked up on chain (Activity, start of the wallet) */
  async settleSpends(chainId: number) {
    await this.dapps?.settle(chainId)
  }

  /** another wallet is selected: its own list of connected sites */
  walletSwitched() {
    this.dapps?.forgetSites()
  }

  /** the user is away (chrome.idle): sessions end, the wallet stays unlocked */
  onIdle() {
    this.sessions.endAll()
  }

  /** sites that may see balances hear that the private balance changed (no payload) */
  balancesChanged() {
    for (const [o, g] of Object.entries(this.b.grants() ?? {})) if (g.balancesShared && g.tier === undefined) this.emit(o, 'sotto_balancesChanged', null)
  }

  perpsChanged() {
    for (const [o, g] of Object.entries(this.b.grants() ?? {})) if (g.balancesShared && g.tier === undefined) this.emit(o, 'sotto_perpsChanged', null)
  }

  /** for the Sites tab: grants + sessions */
  sites() {
    const g = this.b.grants() ?? {}
    return Object.entries(g).map(([origin, x]) => ({ origin, ...x, session: this.sessions.get(origin) }))
  }

  async setBalancesShared(origin: string, shared: boolean) {
    const g = this.b.grants()?.[origin]
    if (!g) throw new Error('This site is not connected')
    if (g.tier !== undefined) throw new Error('Only the official Sotto site can see the private balance')
    g.balancesShared = shared
    await this.b.saveGrants()
  }

  /** disconnect from the extension (Sites tab) or from the site */
  async revoke(origin: string) {
    this.sessions.end(origin)
    for (const [id, q] of this.quotes) if (q.origin === origin) this.quotes.delete(id)
    for (const k of this.told.keys()) if (k.startsWith(`${origin}|`)) this.told.delete(k)
    for (const [id, q] of this.hyperEvmQuotes) if (q.origin === origin) this.hyperEvmQuotes.delete(id)
    this.watches.unwatch(origin)
    this.stopQuick(origin)
    for (const x of [...this.prepared.values()]) if (x.origin === origin) this.dropPrepared(x)
    this.dapps?.revoked(origin)
    const g = this.b.grants()
    if (g && g[origin]) {
      const dapp = g[origin].tier === 'dapp'
      delete g[origin]
      await this.b.saveGrants()
      if (dapp) this.emit(origin, 'sotto_disconnected', null)
    }
  }

  // ---------------------------------------------------------------- router

  async handle(origin: string, req: { method: unknown; params?: unknown }, gone?: AbortSignal): Promise<unknown> {
    const method = req.method
    if (!isSottoMethod(method)) throw rpcError(ERR.unsupportedMethod, 'not a Sotto method')
    if (this.isDapp(origin)) return this.dapps!.handle(origin, method, req.params, gone)
    if (!this.allowed(origin)) throw rpcError(ERR.unauthorized, 'Sotto Connect is available only on the official Sotto site')
    if (!SOTTO_METHODS.has(method) && !this.extra(method)) throw rpcError(ERR.unsupportedMethod, `Method ${method} is not supported`)
    const p = paramsObject(req.params)
    try {
      return await this.dispatch(origin, method, p)
    } catch (e) {
      throw connectError(e)
    }
  }

  private async dispatch(origin: string, method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'sotto_connect': return this.connect(origin, p)
      case 'sotto_getState': return this.state(origin)
      case 'sotto_endSession': {
        this.sessions.end(origin)
        return true
      }
    }
    if (!this.b.unlocked()) throw rpcError(ERR.disconnected, 'The Sotto wallet is locked')
    switch (method) {
      case 'sotto_disconnect': {
        const had = !!this.officialGrant(origin)
        await this.revoke(origin)
        if (had) await this.b.revokeAccounts(origin)
        return true
      }
      case 'sotto_getBalances': return this.balances(origin)
      case 'sotto_quote': return this.publicQuote(origin, p)
      case 'sotto_swap': return this.swap(origin, p)
      case 'sotto_ticket': return this.ticket(origin, p)
      case 'sotto_prepareTickets': return this.prepareTickets(origin, p)
      case 'sotto_startSession': return this.startSession(origin, p)
      case 'sotto_perpsState': return this.perpsState(origin)
      case 'sotto_perpsFund': return this.perpsFund(origin, p)
      case 'sotto_perpsOrder': return this.perpsOrder(origin, p)
      case 'sotto_perpsCancel': return this.perpsCancel(origin, p)
      case 'sotto_perpsClose': return this.perpsClose(origin, p)
      case 'sotto_perpsWithdraw': return this.perpsWithdraw(origin, p)
      case 'sotto_exitPreview': return this.exitPreview(origin, p)
      case 'sotto_prepareDeposit': return this.prepareDeposit(origin, p)
      case 'sotto_watchQuotes': return this.watchQuotes(origin, p)
      case 'sotto_unwatchQuotes': return this.unwatchQuotes(origin, p)
      case 'sotto_warm': return this.warm(origin)
      case 'sotto_prepare': return this.prepare(origin, p)
      case 'sotto_submitPrepared': return this.submitPrepared(origin, p)
      case 'sotto_cancelPrepared': return this.cancelPrepared(origin, p)
      case 'sotto_quickPrepare': return this.quickPrepare(origin, p)
      case 'sotto_quickStop': return this.quickStopCall(origin, p)
      case 'sotto_hyperEvmQuote': return this.hyperEvmQuote(origin, p)
      case 'sotto_hyperEvmSend': return this.hyperEvmSend(origin, p)
      case 'sotto_hyperEvmJobs': return this.hyperEvmJobs(origin)
    }
    const extra = this.extra(method)
    if (extra) {
      this.sharedGrant(origin)
      return extra(origin, p)
    }
    throw rpcError(ERR.unsupportedMethod, `Method ${method} is not supported`)
  }

  private extra(method: string) {
    const m = this.b.extraMethods
    return m && Object.prototype.hasOwnProperty.call(m, method) ? m[method] : undefined
  }

  /**
   * a finished action for `onAction` listeners: never awaited by the caller, never throws, never on the click path
   * (`a` may be a function that looks the USD value up first)
   */
  private done(origin: string, a: DoneAction | (() => Promise<DoneAction>)) {
    const fn = this.b.onAction
    if (!fn) return
    void (async () => {
      try {
        fn(origin, typeof a === 'function' ? await a() : a)
      } catch {}
    })()
  }

  /** the USD value of `amount` of `token` at the wallet's own prices (cached when possible), or undefined */
  async usdValue(origin: string, token: Address, amount: bigint): Promise<number | undefined> {
    try {
      const net = await this.b.network(origin)
      return usdOrUndefined(await this.value(net, token, amount))
    } catch {
      return undefined
    }
  }

  /** whether `origin` prepared a deposit from another wallet within the last 30 min (taken once: the deposit counts once) */
  takeDepositPrepared(origin: string): boolean {
    const at = this.depositsPrepared.get(origin)
    this.depositsPrepared.delete(origin)
    return at !== undefined && this.now() - at <= 30 * 60_000
  }

  /** connected + unlocked, else 4900 / 4100 */
  private grant(origin: string): ConnectGrant {
    if (!this.b.unlocked()) throw rpcError(ERR.disconnected, 'The Sotto wallet is locked')
    const g = this.officialGrant(origin)
    if (!g) throw rpcError(ERR.unauthorized, 'Not connected: call sotto_connect first')
    g.lastUsed = this.now()
    return g
  }

  private sharedGrant(origin: string) {
    const g = this.grant(origin)
    if (!g.balancesShared) throw rpcError(ERR.unauthorized, 'The user did not allow this site to see the private balance')
    return g
  }

  private wallet(chainId: number): ConnectWallet {
    try {
      return this.b.wallet(chainId)
    } catch (e) {
      throw rpcError(ERR.serviceUnavailable, (e as Error).message)
    }
  }

  private perpsOrNull(chainId: number): ConnectPerps | null {
    try {
      return this.b.perps(chainId)
    } catch {
      return null
    }
  }

  private hyperEvmOrNull(chainId: number): ConnectHyperEvm | null {
    try {
      const h = this.b.hyperEvm?.(chainId)
      return h && h.availability().ok ? h : null
    } catch {
      return null
    }
  }

  private hyperEvm(chainId: number): ConnectHyperEvm {
    if (!this.b.hyperEvm) throw rpcError(ERR.unsupportedMethod, 'This wallet cannot send to HyperEVM: update the Sotto extension')
    let h: ConnectHyperEvm
    try {
      h = this.b.hyperEvm(chainId)
    } catch (e) {
      throw rpcError(ERR.serviceUnavailable, (e as Error).message)
    }
    const a = h.availability()
    if (!a.ok) throw rpcError(ERR.serviceUnavailable, a.reason)
    return h
  }

  private perps(chainId: number): ConnectPerps {
    try {
      return this.b.perps(chainId)
    } catch (e) {
      throw rpcError(ERR.serviceUnavailable, (e as Error).message)
    }
  }

  private value(net: ConnectNetwork, token: Address, amount: bigint) {
    return this.pricer.value(net, token, amount, { wallet: () => this.wallet(net.chainId), perps: () => this.perpsOrNull(net.chainId) })
  }

  private async capabilities(origin: string, g: ConnectGrant) {
    const net = await this.b.network(origin)
    const caps: string[] = []
    try {
      const w = this.b.wallet(net.chainId)
      caps.push('swap')
      if (w.ticketsAvailable) caps.push('tickets')
    } catch {}
    const p = this.perpsOrNull(net.chainId)
    if (p) {
      caps.push('perps')
      if (p.fundingAvailability().ok) caps.push('perpsFunding')
      // spot orders on the perps one-time account (sotto_perpsOrder on a spot coin; wallets before 1.0.10 lack it)
      caps.push('hlSpot')
      // HIP-4 outcome orders (sotto_perpsOrder on a '#…' coin) and their cancels
      if (p.outcomeOrder && p.outcomePreview) caps.push('hlOutcomes')
    }
    const he = this.hyperEvmOrNull(net.chainId)
    if (he) {
      caps.push('hyperevm')
      // sotto_hyperEvmQuote { asset: 'HYPE' }: native HYPE on HyperEVM (wallets before it would ignore `asset`)
      if (he.assets?.().includes('HYPE')) caps.push('hyperevmHype')
    }
    if (g.balancesShared) caps.push('balances')
    return caps
  }

  // ---------------------------------------------------------------- connect / state

  private async connect(origin: string, p: Record<string, unknown>) {
    if (p.wantBalances !== undefined && typeof p.wantBalances !== 'boolean') invalid('wantBalances must be a boolean')
    const want = !!p.wantBalances
    if (this.pendingConnect.has(origin)) throw rpcError(ERR.resourceUnavailable, 'A connection request is already pending: check the Sotto window')
    const run = (async () => {
      await this.b.ensureUnlocked(origin)
      const grants = this.b.grants()
      if (!grants) throw rpcError(ERR.disconnected, 'The Sotto wallet is locked')
      const had = this.officialGrant(origin)
      const address = this.b.publicAddress()
      if (!had || (want && !had.balancesShared)) {
        const net = await this.b.network(origin)
        const r = await this.b.approve(origin, 'sottoConnect', { chainId: net.chainId, network: net.name, publicAddress: address, wantBalances: want, reconnect: !!had })
        const now = this.b.grants()
        if (!now) throw rpcError(ERR.disconnected, 'The Sotto wallet is locked')
        const t = this.now()
        now[origin] = { balancesShared: !!r.balancesShared, grantedAt: this.officialGrant(origin)?.grantedAt ?? t, lastUsed: t }
        await this.b.saveGrants()
        await this.b.grantAccount(origin, address)
        this.done(origin, { kind: 'connect' })
      }
      const g = this.grant(origin)
      return { version: CONNECT_VERSION, publicAddress: address, capabilities: await this.capabilities(origin, g), balancesShared: g.balancesShared }
    })()
    this.pendingConnect.set(origin, run)
    try {
      return await run
    } finally {
      this.pendingConnect.delete(origin)
    }
  }

  /**
   * `version` and `capabilities` (connected sites only) let the site tell what this wallet can do without a window:
   * wallets before extension 1.0.10 send neither, and lack 'hlSpot' / 'hyperevm'
   */
  private async state(origin: string) {
    if (!this.b.unlocked()) return { locked: true, connected: false, balancesShared: false, session: null }
    const g = this.officialGrant(origin)
    const caps = g ? await this.capabilities(origin, g).catch(() => null) : null
    return {
      locked: false, connected: !!g, balancesShared: !!g?.balancesShared, session: g ? this.sessions.get(origin) : null,
      ...(caps ? { version: CONNECT_VERSION, capabilities: caps } : {}),
    }
  }

  private async balances(origin: string) {
    this.sharedGrant(origin)
    const net = await this.b.network(origin)
    const w = this.wallet(net.chainId)
    const list = await this.b.run(() => w.balances())
    return Promise.all(list.filter((x) => x.balance > 0n).map(async (x) => {
      let usd: number | undefined
      const isBase = (net.usdc && eq(x.token, net.usdc)) || (net.whype && eq(x.token, net.whype))
      if (isBase) usd = await this.value(net, x.token, x.balance).catch(() => undefined)
      else {
        const c = this.pricer.cached(net.chainId, x.token)
        if (c !== undefined) usd = Number(x.balance) * c
      }
      return { token: x.token, symbol: x.symbol, decimals: x.decimals, amount: x.balance.toString(), ...(usd !== undefined ? { usd: Math.round(usd * 100) / 100 } : {}) }
    }))
  }

  // ---------------------------------------------------------------- deposit from another wallet

  /**
   * sotto_prepareDeposit { token, amount, from? }: the shield call for a deposit PAID BY ANOTHER WALLET (MetaMask,
   * Rabby…) into this Sotto wallet. Returns the vault, `shield` or `shieldTwo` and the note arguments (owned by this
   * wallet's one-time keys, encrypted to it); the paying wallet signs only approve + that call. Nothing secret leaves:
   * a note's pubkey, blinding and ciphertext are what the chain sees anyway. `from` (the paying address) is
   * remembered like an own deposit, so a later withdrawal back to it is flagged. Connected sites only; no window
   * (nothing is spent from this wallet). Without the private services (indexer / relayer) the wallet still prepares
   * a single note from its keys (no gas-note split).
   */
  private async prepareDeposit(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const net = await this.b.network(origin)
    const token = parseToken(p.token, 'token')
    const amount = parseAmount(p.amount, 'amount')
    const from = p.from === undefined ? undefined : isAddress(String(p.from)) ? getAddress(String(p.from)) : invalid('from must be an address')
    let w: ConnectWallet | null = null
    try {
      w = this.b.wallet(net.chainId)
    } catch {
      w = null
    }
    let r: { method: 'shield' | 'shieldTwo'; vault: Address; notes: { amount: bigint; notePubkey: bigint; blinding: bigint; encryptedOutput: string }[] }
    if (w?.prepareExternalDeposit) r = await w.prepareExternalDeposit(token, amount, from)
    else {
      const keys = this.b.depositKeys?.()
      if (!keys || !net.vault) throw rpcError(ERR.serviceUnavailable, 'Deposits from another wallet are not available on this network')
      const n = new Note({ owner: keys, keyIndex: Number(randomField(4) % 0xfffffff0n), amount, asset: assetOf(token) })
      r = { method: 'shield', vault: net.vault, notes: [{ amount, notePubkey: n.pubkey, blinding: n.blinding, encryptedOutput: n.encrypt() }] }
    }
    this.depositsPrepared.set(origin, this.now())
    return {
      chainId: net.chainId, vault: r.vault, token, amount: amount.toString(), method: r.method,
      notes: r.notes.map((n) => ({ amount: n.amount.toString(), notePubkey: n.notePubkey.toString(), blinding: n.blinding.toString(), encryptedOutput: n.encryptedOutput })),
    }
  }

  // ---------------------------------------------------------------- privacy preview

  /**
   * sotto_exitPreview { token, amount, kind?: 'withdraw' | 'swap', to? }: what a public exit / swap of `amount` really uses
   * (rounded so a public amount does not repeat an exact one — privacy audit #3) and the wallet's privacy warnings
   * (a withdrawal also: amount close to / soon after one of this wallet's deposits, few depositors, `to` deposited).
   * Reads the private balance, so it needs balances shared.
   */
  private async exitPreview(origin: string, p: Record<string, unknown>) {
    this.sharedGrant(origin)
    const net = await this.b.network(origin)
    const w = this.wallet(net.chainId)
    const token = parseToken(p.token, 'token')
    const amount = parseAmount(p.amount, 'amount')
    const kind = p.kind === 'swap' ? 'swap' : 'withdraw'
    const to = p.to === undefined || p.to === null || p.to === '' ? undefined : parseToken(p.to, 'to')
    if (!w.exitPreview) return { amount: amount.toString(), requested: amount.toString(), rounded: false, leftover: '0', warnings: [] }
    const r = await w.exitPreview(token, amount, kind, to)
    return {
      amount: r.amount.toString(), requested: r.requested.toString(), rounded: r.rounded, leftover: r.leftover.toString(),
      warnings: r.warnings.map((x) => ({ code: String(x.code), level: String(x.level), message: String(x.message) })),
    }
  }

  // ---------------------------------------------------------------- swaps

  private async quote(origin: string, net: ConnectNetwork, tokenIn: Address, tokenOut: Address, amountIn: bigint, slippageBps: number, shared = false): Promise<StoredQuote> {
    if (eq(tokenIn, tokenOut)) invalid('tokenIn and tokenOut must differ')
    const w = this.wallet(net.chainId)
    const q = await w.quote(tokenIn, tokenOut, amountIn, { slippageBps, ...(shared ? { shared: true } : {}) })
    if (q.amountOut <= 0n) throw rpcError(ERR.serviceUnavailable, 'No route for this pair', { reason: 'NO_ROUTE' })
    const spent = q.spent ?? q.amountIn ?? amountIn
    const usd = await this.value(net, tokenIn, spent > amountIn ? spent : amountIn).catch(() => undefined)
    const sq: StoredQuote = {
      id: crypto.randomUUID(), origin, chainId: net.chainId, tokenIn, tokenOut, amountIn, spent, slippageBps, amountOut: q.amountOut,
      minOut: q.minOut ?? (q.amountOut * BigInt(10_000 - slippageBps)) / 10_000n, route: q.route, usd, expiresAt: this.now() + QUOTE_TTL_MS,
      ...(q.limit ? { limit: q.limit } : {}),
    }
    return sq
  }

  /** the expected output of `q` now, for exactly what it swaps */
  private requote(w: ConnectWallet, q: StoredQuote) {
    return q.limit ? w.quote(q.tokenIn, q.tokenOut, q.limit.amountIn, { exact: true }) : w.quote(q.tokenIn, q.tokenOut, q.amountIn)
  }

  /** the part of "You pay" that is a relayer fee (none: a private HYPE note pays it) */
  private feeIncluded(q: StoredQuote): bigint {
    return q.limit ? q.spent - q.limit.amountIn : 0n
  }

  private keep(q: StoredQuote) {
    for (const [id, x] of this.quotes) if (x.expiresAt <= this.now()) this.quotes.delete(id)
    const mine = [...this.quotes.values()].filter((x) => x.origin === q.origin)
    if (mine.length >= MAX_QUOTES_PER_ORIGIN) this.quotes.delete(mine[0].id)
    this.quotes.set(q.id, q)
    this.told.delete(formKey(q))
    this.told.set(formKey(q), { limit: q.limit, at: this.now() })
    if (this.told.size > 64) this.told.delete(this.told.keys().next().value as string)
  }

  /** a trade ended with an error: its share of the session limit comes back only when nothing of it can land any more */
  private ended(r: Reservation | null, e: unknown) {
    if (mayLand(e)) r?.commit()
    else r?.release()
    if (mayLand(e) || (e as { code?: unknown })?.code === 'EARLIER_LANDED') this.balancesChanged()
  }

  private async publicQuote(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const net = await this.b.network(origin)
    // a panel's live quote: from the wallet's background quote stream of this swap when it has one (shared with the
    // quick trade's watch and every other panel on the pair); sotto_swap re-quotes at the click either way
    const q = await this.quote(origin, net, parseToken(p.tokenIn, 'tokenIn'), parseToken(p.tokenOut, 'tokenOut'), parseAmount(p.amountIn, 'amountIn'), parseSlippage(p.slippageBps), true)
    // the most the swap pays the relayer from a private HYPE note (the limit it keeps to); else the fee is in amountIn.
    // Not known yet: the fee itself, or why there is none
    // No fee known: either the relayer could not be asked, or nothing can pay it (no private WHYPE note, and a token the
    // relayer fee cannot be taken in). The second is said now (`noFeeFunds`), before the click, instead of a "network fee
    // up to … HYPE" for HYPE the wallet does not have
    const w = this.wallet(net.chainId)
    const unpaid = !!net.whype && !this.feeIncluded(q) && !q.limit?.cap.fee && !!w.spendPreview &&
      (await w.spendPreview(q.tokenIn, 'swap', q.limit?.amountIn ?? q.spent).then(() => false, noFeeFunds))
    const gasFee = net.whype && !this.feeIncluded(q) && !unpaid ? q.limit?.cap.fee || (await w.fee(net.whype, 'swap')) : undefined
    const merges = q.limit?.cap.merges ?? 0
    this.keep(q)
    return {
      quoteId: q.id, amountIn: q.spent.toString(), amountOut: q.amountOut.toString(), minOut: q.minOut.toString(), feeAmount: (((q.limit?.amountIn ?? q.spent) * SWAP_FEE_BPS) / 10_000n).toString(),
      ...(gasFee !== undefined ? { gasFee: gasFee.toString() } : {}), ...(unpaid ? { noFeeFunds: true } : {}), ...(merges ? { transactions: merges + 1 } : {}), route: q.route, expiresAt: q.expiresAt,
      ...(q.usd !== undefined ? { usd: Math.round(q.usd * 100) / 100 } : {}),
    }
  }

  private async swap(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const tag = tagOf(p.tag)
    const net = await this.b.network(origin)
    let q: StoredQuote
    if (p.quoteId !== undefined) {
      if (typeof p.quoteId !== 'string') invalid('quoteId must be a string')
      const x = this.quotes.get(p.quoteId)
      if (!x || x.origin !== origin || x.chainId !== net.chainId || x.expiresAt <= this.now()) throw rpcError(ERR.quoteExpired, 'The quote expired: get a new one')
      this.quotes.delete(x.id) // single use
      // quoted before the wallet knew its notes or the fee: numbers without a fee are no limit to confirm
      if (x.limit && !x.limit.cap.fee && (await this.quote(origin, net, x.tokenIn, x.tokenOut, x.amountIn, x.slippageBps)).limit?.cap.fee) {
        throw rpcError(ERR.quoteExpired, 'The relayer fee is known now: get a new quote')
      }
      // re-quote: the stored numbers came from an earlier moment; the price may have moved since
      const fresh = await this.requote(this.wallet(net.chainId), x)
      if (fresh.amountOut < x.minOut) throw rpcError(ERR.quoteExpired, 'The price moved beyond the quote\'s slippage: get a new quote', { amountOut: fresh.amountOut.toString(), minOut: x.minOut.toString() })
      q = { ...x, amountOut: fresh.amountOut, route: fresh.route }
    } else {
      q = await this.quote(origin, net, parseToken(p.tokenIn, 'tokenIn'), parseToken(p.tokenOut, 'tokenOut'), parseAmount(p.amountIn, 'amountIn'), parseSlippage(p.slippageBps))
    }
    const w = this.wallet(net.chainId)
    const r = await this.authorizeSwap(origin, net, w, q)
    const landing = this.landing(origin, tag)
    const finished = () => {
      r?.commit()
      this.balancesChanged()
      this.done(origin, async () => ({ kind: swapKind(net.chainId, { WHYPE: net.whype, USDC: net.usdc }, q.tokenIn, q.tokenOut), usd: q.usd ?? (await this.usdValue(origin, q.tokenIn, q.spent)) }))
    }
    try {
      const res = await this.b.run(() => w.swap(q.tokenIn, q.tokenOut, q.amountIn, { slippageBps: q.slippageBps, onMark: landing.onMark, ...(q.limit ? { limit: q.limit } : {}) }))
      finished()
      return { hash: res.hash, status: 'included', viaTicket: res.viaTicket, ...pathOf(res), expectedOut: q.amountOut.toString(), ...timingOf(res) }
    } catch (e) {
      const hash = landing.landed(e)
      if (hash) {
        finished()
        return { hash, status: 'included', confirmed: false, viaTicket: false, expectedOut: q.amountOut.toString() }
      }
      this.ended(r, e)
      throw e
    }
  }

  /**
   * The marks of one trade (to the page as `sotto_progress`), watched for its landing. Once the relayer reported the
   * transaction included, the trade is on chain: an error after that (the wallet's own receipt read, a sync, a service
   * that is down for a moment) must not turn it into a failure on the page — it is a success whose balance refreshes
   * later. `landed(e)` is the hash in that case; not when the wallet's own RPC saw the transaction revert.
   */
  private landing(origin: string, tag: string | undefined) {
    const sink = this.marks(origin, tag)
    let hash: string | undefined
    let included = false
    return {
      onMark: (m: ActionMark) => {
        if (m.hash) hash = m.hash
        if (m.mark === 'included' || m.mark === 'confirmed') included = true
        sink(m)
      },
      landed: (e: unknown): string | undefined => {
        if (!included || !hash) return undefined
        const why = [e, (e as { cause?: unknown })?.cause].map((x) => String((x as Error)?.message ?? '')).join(' ')
        return /revert/i.test(why) ? undefined : hash
      },
    }
  }

  /**
   * The approval rule of every swap (sotto_swap and sotto_submitPrepared alike): inside a session that covers swaps,
   * its USD cap is reserved (no window); otherwise the approval window, and afterwards the "at least" the user saw must
   * still hold.
   */
  private async authorizeSwap(origin: string, net: ConnectNetwork, w: ConnectWallet, q: StoredQuote): Promise<Reservation | null> {
    let r: Reservation | null = null
    const s = this.sessions.get(origin)
    if (s?.kinds.includes('swap')) {
      if (q.usd === undefined) throw rpcError(ERR.serviceUnavailable, 'No USD price to check the session limit for this token')
      r = this.sessions.reserve(origin, 'swap', q.usd)
    } else {
      const [ti, to] = await Promise.all([this.b.tokenInfo(net.chainId, q.tokenIn), this.b.tokenInfo(net.chainId, q.tokenOut)])
      const fee = this.feeIncluded(q)
      const cap = q.limit?.cap
      const shownAt = this.now()
      await this.b.approve(origin, 'sottoAction', {
        chainId: net.chainId, network: net.name, action: 'swap', title: 'Private swap',
        rows: [
          ['You pay', `${formatUnits(q.spent, ti.decimals)} ${ti.symbol}`],
          ['You get (expected)', `${formatUnits(q.amountOut, to.decimals)} ${to.symbol}`],
          ['At least', `${formatUnits(q.minOut, to.decimals)} ${to.symbol} (slippage ${(q.slippageBps / 100).toFixed(2)} %)`],
          ['Route', q.route],
          ['Swap fee', fee ? `0.3 % and a relayer fee of up to ${formatUnits(fee, ti.decimals)} ${ti.symbol} (both included above)` : `0.3 % (included above)${!cap ? ' + relayer gas' : cap.fee ? ` and a relayer fee of up to ${formatUnits(cap.fee, 18)} HYPE from your private HYPE` : ''}`],
          ...(cap?.merges ? [['Transactions', `up to ${cap.merges + 1}: parts of your balance are joined first`] as [string, string]] : []),
          ...(q.usd !== undefined ? [['Value', `≈ ${usd2(q.usd)}`] as [string, string]] : []),
        ],
        note: 'From your private balance, through the vault. The result stays in your private balance.',
      })
      // the window may have been open a while: the "at least" the user saw must still hold. A quick confirm (under
      // REQUOTE_AFTER_MS) skips the extra quote (~1 s on the click path): the router order carries its on-chain
      // minimum and the relayer simulates before sending, so a price that moved past it can only make the swap fail
      // before it is sent, never fill below the minimum
      if (this.now() - shownAt >= REQUOTE_AFTER_MS) {
        const now = await this.requote(w, q)
        if (now.amountOut < q.minOut) throw rpcError(ERR.quoteExpired, 'The price moved while the window was open: get a new quote', { amountOut: now.amountOut.toString(), minOut: q.minOut.toString() })
      }
    }
    return r
  }

  /** the `sotto_progress` sink of one action: marks go to the origin that started it, with its tag */
  private marks(origin: string, tag: string | undefined) {
    return (m: ActionMark) => this.emit(origin, 'sotto_progress', tag ? { tag, ...m } : m)
  }

  // ---------------------------------------------------------------- tickets (session only)

  private ticketSession(origin: string) {
    const s = this.sessions.get(origin)
    if (!s) throw rpcError(ERR.unauthorized, 'Fast trades need a trading session: call sotto_startSession')
    if (!s.kinds.includes('ticket')) throw rpcError(ERR.limitExceeded, 'This trading session does not allow ticket trades')
    return s
  }

  private async ticket(origin: string, p: Record<string, unknown>) {
    const t0 = this.now()
    this.grant(origin)
    this.ticketSession(origin)
    const tag = tagOf(p.tag)
    if (p.side !== 'buy' && p.side !== 'sell') invalid("side must be 'buy' or 'sell'")
    const token = parseToken(p.token, 'token')
    const net = await this.b.network(origin)
    if (!net.whype) throw rpcError(ERR.serviceUnavailable, 'No WHYPE on this network')
    if (eq(token, net.whype)) invalid('token must be the meme token, not WHYPE')
    const w = this.wallet(net.chainId)
    if (p.side === 'buy') {
      if (p.sellAll !== undefined || p.fractionBps !== undefined) invalid('a buy takes amountIn only')
      const amountIn = parseAmount(p.amountIn, 'amountIn')
      // spend = WHYPE put into the trade, valued at a cached price (no extra call on the click path)
      const usd = await this.value(net, net.whype, amountIn)
      const r = this.sessions.reserve(origin, 'ticket', usd)
      try {
        const res = await this.b.run(() => w.buyFast(token, amountIn, { onMark: this.marks(origin, tag) }))
        r.commit()
        this.balancesChanged()
        this.done(origin, { kind: 'memeBuy', usd })
        return { hash: res.hash, status: 'included', viaTicket: res.viaTicket, ...pathOf(res), ms: this.now() - t0, ...timingOf(res) }
      } catch (e) {
        this.ended(r, e)
        throw e
      }
    }
    // sells turn a position back into WHYPE inside the private balance: they put nothing new into trades, so they do not
    // count against the spend cap (the session still has to allow tickets)
    let bps: number
    if (p.sellAll === true) {
      if (p.amountIn !== undefined || p.fractionBps !== undefined) invalid('sellAll takes no amount')
      bps = 10_000
    } else if (p.fractionBps !== undefined) {
      if (typeof p.fractionBps !== 'number' || !Number.isInteger(p.fractionBps) || p.fractionBps < 1 || p.fractionBps > 10_000) invalid('fractionBps must be an integer 1..10000')
      bps = p.fractionBps
    } else {
      const amountIn = parseAmount(p.amountIn, 'amountIn')
      const bal = (await this.b.run(() => w.balances())).find((x) => eq(x.token, token))?.balance ?? 0n
      if (bal <= 0n) invalid('nothing to sell')
      if (amountIn > bal) invalid('amountIn is more than the private balance of this token')
      bps = Number((amountIn * 10_000n) / bal)
      if (bps < 1) invalid('amountIn is too small')
    }
    const r = this.sessions.reserve(origin, 'ticket', 0)
    // what the sell is worth (for onAction listeners only): the position before it, read beside the sell, never awaited
    // on the click path
    const before = this.b.onAction ? this.b.run(() => w.balances()).then((l) => l.find((x) => eq(x.token, token))?.balance ?? 0n, () => 0n) : null
    try {
      const res = await this.b.run(() => w.sellFast(token, bps, { onMark: this.marks(origin, tag) }))
      r.commit()
      this.balancesChanged()
      if (before) this.done(origin, async () => ({ kind: 'memeSell', usd: await this.usdValue(origin, token, ((await before) * BigInt(bps)) / 10_000n) }))
      return { hash: res.hash, status: 'included', viaTicket: res.viaTicket, ...pathOf(res), ms: this.now() - t0, ...timingOf(res) }
    } catch (e) {
      this.ended(r, e)
      throw e
    }
  }

  private async prepareTickets(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    this.ticketSession(origin)
    const token = parseToken(p.token, 'token')
    if (!Array.isArray(p.sizes) || !p.sizes.length || p.sizes.length > TICKET_SIZES.length) invalid('sizes must be a non-empty array of standard ticket sizes')
    const sizes = new Set<string>()
    for (const s of p.sizes) {
      if (!TICKET_SIZES.includes(s as any)) invalid(`ticket sizes are ${TICKET_SIZES.join(' / ')} (base units of WHYPE)`)
      sizes.add(s as string)
    }
    const net = await this.b.network(origin)
    const w = this.wallet(net.chainId)
    if (!w.ticketsAvailable) return { ready: 0, available: false }
    // everything below runs in the background: tree counters + ticket store warm, the USD price of WHYPE and of the
    // token cached, and the background prover asked for the missing tickets
    void w.warmTickets().catch(() => {})
    if (net.whype) {
      void this.value(net, net.whype, 10n ** 17n).catch(() => {})
      if (!eq(token, net.whype)) void w.quote(net.whype, token, 10n ** 17n).then((q) => { if (q.amountOut > 0n) void this.value(net, token, q.amountOut).catch(() => {}) }).catch(() => {})
    }
    const stock = await w.tickets()
    const usable = stock.filter((t) => t.kind === 'buy' && sizes.has(t.amount.toString()) && (t.health === 'ok' || t.health === 'refresh'))
    // prove only while a requested size has no usable ticket: an in-worker proof blocks the worker (and so a click) for
    // ~1-2 s, so the rest of the stock is left to the regular background alarm
    if ([...sizes].some((x) => !usable.some((t) => t.amount.toString() === x))) this.b.provisionTickets(net.chainId, 4)
    const ready = usable.length
    return { ready, available: true }
  }

  // ---------------------------------------------------------------- speed: quote watches, warm click path, prepared swaps

  private watcher(chainId: number) {
    return (): Watcher | null => {
      try {
        const w = this.b.wallet(chainId)
        return w.watchToken && w.unwatchToken ? (w as Watcher) : null
      } catch {
        return null
      }
    }
  }

  /**
   * sotto_watchQuotes { tokens }: the wallet keeps fresh quotes and pre-built router calldata for every quick-buy size
   * and every ready sell ticket of these tokens, so a click quotes nothing. Connected sites only; nothing is spent and
   * nothing is returned but the list. A watch ends WATCH_TTL_MS after the last sotto_watchQuotes / sotto_warm (sent every
   * ~2 s while the trade screen is open): a closed tab never leaves the wallet quoting.
   */
  private async watchQuotes(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    if (!Array.isArray(p.tokens) || !p.tokens.length || p.tokens.length > MAX_WATCHED_TOKENS) invalid(`tokens must be an array of 1..${MAX_WATCHED_TOKENS} token addresses`)
    const net = await this.b.network(origin)
    const tokens = p.tokens.map((t, i) => parseToken(t, `tokens[${i}]`)).filter((t) => !net.whype || !eq(t, net.whype))
    const w = this.wallet(net.chainId)
    if (!w.watchToken || !w.unwatchToken) return { watching: [], ttlMs: WATCH_TTL_MS, available: false }
    try {
      this.watches.watch(origin, net.chainId, tokens, this.watcher(net.chainId))
    } catch (e) {
      throw rpcError(ERR.limitExceeded, (e as Error).message)
    }
    // the USD price of WHYPE (the session cap of ticket buys) stays cached: the click makes no price call
    if (net.whype) void this.value(net, net.whype, 10n ** 17n).catch(() => {})
    return { watching: this.watches.of(origin), ttlMs: WATCH_TTL_MS, available: true }
  }

  /** sotto_unwatchQuotes { tokens? }: stop this site's watches (all of them without `tokens`) */
  private async unwatchQuotes(origin: string, p: Record<string, unknown>) {
    if (p.tokens !== undefined && (!Array.isArray(p.tokens) || p.tokens.length > 64)) invalid('tokens must be an array of token addresses')
    const tokens = Array.isArray(p.tokens) ? p.tokens.map((t, i) => parseToken(t, `tokens[${i}]`)) : undefined
    this.watches.unwatch(origin, tokens)
    return true
  }

  /**
   * sotto_warm: keep the click path warm (relayer keep-alive connection, ticket store, vault tree counters, the cached
   * USD price of WHYPE) and renew this site's quote watches. Call every ~2 s while a trade / swap screen is visible.
   */
  private async warm(origin: string) {
    this.grant(origin)
    const net = await this.b.network(origin)
    const w = this.wallet(net.chainId)
    const watching = this.watches.renew(origin)
    const quick = this.renewQuick(origin, net.chainId, w)
    await (w.warm ? w.warm() : w.ticketsAvailable ? w.warmTickets() : Promise.resolve()).catch(() => {})
    if (net.whype) void this.value(net, net.whype, 10n ** 17n).catch(() => {})
    return { warm: true, watching, ...(quick.length ? { quick } : {}) }
  }

  private preparedOut(sp: StoredPrepared, x: ConnectPreparedInfo) {
    return {
      id: sp.id, kind: 'swap' as const, state: x.state, amountIn: (x.spent ?? x.amountIn).toString(), expiresAt: x.expiresAt,
      ...(x.amountOut !== undefined ? { amountOut: x.amountOut.toString(), minOut: (x.minOut ?? (x.amountOut * BigInt(10_000 - sp.slippageBps)) / 10_000n).toString() } : {}),
      ...(x.route ? { route: x.route } : {}),
    }
  }

  private async preparedNumbers(w: ConnectWallet, id: string) {
    return w.preparedQuoted ? w.preparedQuoted(id) : w.preparedInfo?.(id)
  }

  private dropPrepared(sp: StoredPrepared) {
    this.prepared.delete(sp.id)
    try {
      this.b.wallet(sp.chainId).cancelPrepared?.(sp.id)
    } catch {}
  }

  /**
   * sotto_prepare { kind: 'swap', tokenIn, tokenOut, amountIn, slippageBps?, wait? }: prove the swap now (route, router
   * calldata, proof), relay it at the click with sotto_submitPrepared. Nothing is spent and the proof never leaves the
   * wallet; the notes it uses are reserved until it is submitted, cancelled or expires (~2 min). Answers at once with
   * `{ id, state: 'preparing', amountIn, expiresAt }`; event `sotto_prepared` { id, state: 'ready', amountIn, amountOut,
   * minOut, expiresAt } (or state 'failed', error) follows. `wait: true` answers when ready instead. One per form: the
   * site cancels the previous one when the form changes (at most MAX_PREPARED_PER_ORIGIN; the oldest is cancelled).
   * Sends and withdrawals are not Sotto Connect methods (they are approved in the wallet itself), so only swaps.
   */
  private async prepare(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    if (p.kind !== undefined && p.kind !== 'swap') invalid("only swaps can be prepared through Sotto Connect (kind: 'swap')")
    if (p.wait !== undefined && typeof p.wait !== 'boolean') invalid('wait must be a boolean')
    const tokenIn = parseToken(p.tokenIn, 'tokenIn')
    const tokenOut = parseToken(p.tokenOut, 'tokenOut')
    const amountIn = parseAmount(p.amountIn, 'amountIn')
    const slippageBps = parseSlippage(p.slippageBps)
    if (eq(tokenIn, tokenOut)) invalid('tokenIn and tokenOut must differ')
    const net = await this.b.network(origin)
    const w = this.wallet(net.chainId)
    if (!w.prepareSwap || !w.submitPrepared) throw rpcError(ERR.unsupportedMethod, 'This wallet cannot prepare swaps')
    const mine = [...this.prepared.values()].filter((x) => x.origin === origin)
    for (const x of mine.slice(0, Math.max(0, mine.length - MAX_PREPARED_PER_ORIGIN + 1))) this.dropPrepared(x)
    const info = w.prepareSwap(tokenIn, tokenOut, amountIn, { slippageBps })
    const sp: StoredPrepared = { id: info.id, origin, chainId: net.chainId, tokenIn, tokenOut, amountIn, slippageBps }
    this.prepared.set(sp.id, sp)
    const live = () => this.prepared.get(sp.id) === sp
    const ready = (w.preparedReady ? w.preparedReady(sp.id) : Promise.resolve(info)).then(
      (x) => {
        const out = this.preparedOut(sp, x)
        if (live()) this.emit(origin, 'sotto_prepared', out)
        return out
      },
      (e) => {
        if (live()) this.emit(origin, 'sotto_prepared', { id: sp.id, kind: 'swap', state: 'failed', error: connectError(e).message })
        throw e
      },
    )
    // the proof takes seconds: keep the wallet (extension worker) alive meanwhile
    void this.b.run(() => ready).catch(() => {})
    if (p.wait === true) return ready
    return this.preparedOut(sp, info)
  }

  /**
   * sotto_submitPrepared { id, tag? }: relay a prepared swap. Exactly sotto_swap's approval rule: inside a session that
   * covers swaps its USD cap is reserved (no window) and the limits are the last sotto_quote of this form, else the
   * prepared numbers; otherwise the same approval window (the numbers of the proof, and afterwards the "at least" must
   * still hold) BEFORE anything is relayed. The proof is re-made transparently, within the same limits, when it became
   * invalid (`reproved: true`). An unknown / used / expired id is 5002 (prepare again, or use sotto_swap).
   */
  private async submitPrepared(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const tag = tagOf(p.tag)
    if (typeof p.id !== 'string' || !p.id || p.id.length > 80) invalid('id must be the id sotto_prepare returned')
    const net = await this.b.network(origin)
    const sp = this.prepared.get(p.id)
    if (!sp || sp.origin !== origin || sp.chainId !== net.chainId) {
      throw rpcError(ERR.quoteExpired, 'The prepared swap is gone (used, cancelled or expired): prepare it again', { reason: 'PREPARED_GONE' })
    }
    this.prepared.delete(sp.id) // single use
    const w = this.wallet(net.chainId)
    let r: Reservation | null
    let q: StoredQuote
    try {
      if (!w.submitPrepared) throw rpcError(ERR.unsupportedMethod, 'This wallet cannot submit prepared swaps')
      if (this.sessions.get(origin)?.kinds.includes('swap')) {
        // inside a session: no quote on the click path; the prepared router order carries its own minimum
        const info = await this.preparedNumbers(w, sp.id)
        const out = info?.amountOut ?? 0n
        const told = this.told.get(formKey(sp))
        const limit = (told && this.now() - told.at <= TOLD_MS ? told.limit : undefined) ?? info?.limit
        const spent = info?.spent ?? info?.amountIn ?? sp.amountIn
        q = {
          id: sp.id, origin, chainId: net.chainId, tokenIn: sp.tokenIn, tokenOut: sp.tokenOut, amountIn: sp.amountIn, spent,
          slippageBps: sp.slippageBps, amountOut: out, minOut: (out * BigInt(10_000 - sp.slippageBps)) / 10_000n, route: '', ...(limit ? { limit } : {}),
          // I-7: the cap counts what really leaves the notes (the prepared amount after rounding can be the larger one)
          usd: await this.value(net, sp.tokenIn, spent > sp.amountIn ? spent : sp.amountIn).catch(() => undefined),
          expiresAt: info?.expiresAt ?? this.now(),
        }
      } else {
        // the confirm sheet's rows from the prepared swap itself when its quote is fresh (no quote between "Swap
        // privately" and the sheet): what it spends, its expected output, the minimum ITS PROOF enforces, its route.
        // Older than PREPARED_QUOTE_MAX_AGE_MS: only the expected output is quoted again (the proof keeps its amount and
        // minimum), unless the price fell below that minimum or there is no proof: then all of it.
        const info = await this.preparedNumbers(w, sp.id)
        const fresh = (info?.state === 'ready' || (info?.state === 'preparing' && !!info.limit)) && info.amountOut !== undefined && info.minOut !== undefined && info.quotedAt !== undefined &&
          this.now() - info.quotedAt <= PREPARED_QUOTE_MAX_AGE_MS
        const old = !fresh && info?.limit && info.spent !== undefined && ['ready', 'preparing'].includes(info.state) ? info.limit : undefined
        const now = old && (await w.quote(sp.tokenIn, sp.tokenOut, old.amountIn, { exact: true }))
        q = fresh || (old && now && now.amountOut >= old.minOut)
          ? {
              id: sp.id, origin, chainId: net.chainId, tokenIn: sp.tokenIn, tokenOut: sp.tokenOut, amountIn: sp.amountIn, spent: info!.spent ?? info!.amountIn,
              slippageBps: sp.slippageBps, amountOut: now?.amountOut ?? info!.amountOut!, minOut: info!.minOut!, route: info!.route ?? '', ...(info!.limit ? { limit: info!.limit } : {}),
              usd: this.pricer.cached(net.chainId, sp.tokenIn) !== undefined ? await this.value(net, sp.tokenIn, sp.amountIn).catch(() => undefined) : undefined,
              expiresAt: info!.expiresAt,
            }
          : await this.quote(origin, net, sp.tokenIn, sp.tokenOut, sp.amountIn, sp.slippageBps)
      }
      r = await this.authorizeSwap(origin, net, w, q)
    } catch (e) {
      try {
        w.cancelPrepared?.(sp.id) // refused / no route: its notes are free again
      } catch {}
      throw e
    }
    const landing = this.landing(origin, tag)
    const finished = (amountIn: bigint) => {
      r?.commit()
      this.balancesChanged()
      this.done(origin, async () => ({ kind: swapKind(net.chainId, { WHYPE: net.whype, USDC: net.usdc }, sp.tokenIn, sp.tokenOut), usd: q.usd ?? (await this.usdValue(origin, sp.tokenIn, amountIn)) }))
    }
    try {
      const res = await this.b.run(() => w.submitPrepared!(sp.id, { kinds: ['swap'], onMark: landing.onMark, ...(q.limit ? { limit: q.limit } : {}) }))
      finished(res.amountIn)
      return {
        hash: res.hash, status: 'included', viaTicket: false, reproved: res.reproved, path: res.reproved ? 'fallback' : 'prepared',
        expectedOut: (res.amountOut ?? q.amountOut).toString(), amountIn: res.amountIn.toString(), ...timingOf(res),
      }
    } catch (e) {
      const hash = landing.landed(e)
      if (hash) {
        finished(q.spent)
        return { hash, status: 'included', confirmed: false, viaTicket: false, reproved: false, expectedOut: q.amountOut.toString(), amountIn: q.spent.toString() }
      }
      this.ended(r, e)
      throw e
    }
  }

  // ---------------------------------------------------------------- quick trades (option F)

  /** a quick status on the wire (decimal strings) */
  private quickOut(s: ConnectQuickStatus) {
    const side = (x: ConnectQuickSide | null) =>
      x
        ? {
            state: x.state,
            ...(x.amountIn !== undefined ? { amountIn: x.amountIn.toString() } : {}),
            ...(x.amountOut !== undefined ? { amountOut: x.amountOut.toString() } : {}),
            ...(x.minOut !== undefined ? { minOut: x.minOut.toString() } : {}),
            ...(x.expiresAt !== undefined ? { expiresAt: x.expiresAt } : {}),
            ...(x.note ? { note: x.note.slice(0, 160) } : {}),
          }
        : null
    return { token: s.token, buy: side(s.buy), sell: side(s.sell) }
  }

  /** renew this origin's quick tokens (sotto_warm); returns their readiness */
  private renewQuick(origin: string, chainId: number, w: ConnectWallet) {
    const mine = this.quick.get(origin)
    if (!mine?.size || !w.quickRenew || !w.quickStatus) return []
    const out = []
    for (const k of mine) {
      const [c, token] = k.split(':')
      if (Number(c) !== chainId) continue
      w.quickRenew(token as Address)
      out.push(this.quickOut(w.quickStatus(token as Address)))
    }
    return out
  }

  /** stop this origin's quick trades (all, or `tokens`) */
  private stopQuick(origin: string, tokens?: Address[]) {
    const mine = this.quick.get(origin)
    if (!mine) return
    for (const k of [...mine]) {
      const [c, token] = k.split(':')
      if (tokens && !tokens.some((t) => eq(t, token))) continue
      mine.delete(k)
      // another site may still show it: stop only when no origin keeps it
      if ([...this.quick.values()].some((m) => m.has(k))) continue
      try {
        this.b.wallet(Number(c)).quickStop?.(token as Address)
      } catch {}
    }
    if (!mine.size) this.quick.delete(origin)
  }

  /**
   * sotto_quickPrepare { token, buyAmount?, sellBps?, slippageBps? }: while `token` is on screen the wallet keeps ONE
   * swap proved ahead for the quick buy of `buyAmount` WHYPE (base units) and / or the quick sell of `sellBps` of the
   * position (rounded like every sell). sotto_ticket uses it when no ticket is ready (the click only relays: ticket
   * -> prepared -> proof at the click; its result says `path`). Nothing is spent here; the proofs never leave the
   * wallet; their notes are reserved. sotto_warm renews it (every ~2 s while the token is visible), else it stops
   * after ~15 s; call it again when the selected size / share changes, sotto_quickStop when the token is hidden.
   * Connected sites only (spending happens only at a click, under the session rules of sotto_ticket). Returns the
   * readiness: { buy, sell } with state ready / preparing / waiting and the prepared quote.
   */
  private async quickPrepare(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const token = parseToken(p.token, 'token')
    const net = await this.b.network(origin)
    if (net.whype && eq(token, net.whype)) invalid('token must be the meme token, not WHYPE')
    const buy = p.buyAmount === undefined || p.buyAmount === null ? null : parseAmount(p.buyAmount, 'buyAmount')
    let sellBps: number | null = null
    if (p.sellBps !== undefined && p.sellBps !== null) {
      if (typeof p.sellBps !== 'number' || !Number.isInteger(p.sellBps) || p.sellBps < 1 || p.sellBps > 10_000) invalid('sellBps must be an integer 1..10000')
      sellBps = p.sellBps
    }
    const slippageBps = parseSlippage(p.slippageBps)
    const w = this.wallet(net.chainId)
    if (!w.quickSet || !w.quickStatus) return { available: false }
    const k = `${net.chainId}:${token}`
    let mine = this.quick.get(origin)
    if (!mine) this.quick.set(origin, (mine = new Set()))
    if (buy === null && sellBps === null) {
      this.stopQuick(origin, [token])
      return { available: true, token, buy: null, sell: null }
    }
    if (!mine.has(k) && mine.size >= MAX_QUICK_TOKENS) throw rpcError(ERR.limitExceeded, `At most ${MAX_QUICK_TOKENS} tokens with quick trades: stop one first`)
    mine.add(k)
    try {
      return { available: true, ...this.quickOut(w.quickSet(token, { buy, sellBps, slippageBps })) }
    } catch (e) {
      mine.delete(k)
      throw rpcError(ERR.invalidParams, (e as Error).message)
    }
  }

  /** sotto_quickStop { tokens? }: the token(s) left the screen (all of this site's without `tokens`): proofs cancelled */
  private async quickStopCall(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    if (p.tokens !== undefined && (!Array.isArray(p.tokens) || p.tokens.length > 64)) invalid('tokens must be an array of token addresses')
    const tokens = Array.isArray(p.tokens) ? p.tokens.map((t, i) => parseToken(t, `tokens[${i}]`)) : undefined
    this.stopQuick(origin, tokens)
    return true
  }

  /** sotto_cancelPrepared { id }: free a prepared swap's notes (the form changed or closed); false when unknown */
  private async cancelPrepared(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    if (typeof p.id !== 'string' || !p.id || p.id.length > 80) invalid('id must be the id sotto_prepare returned')
    const sp = this.prepared.get(p.id)
    if (!sp || sp.origin !== origin) return false
    this.dropPrepared(sp)
    return true
  }

  private async startSession(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const kinds = parseKinds(p.kinds)
    const maxSpendUsd = parseUsd(p.maxSpendUsd, 'maxSpendUsd', SESSION_MAX_SPEND_USD)
    const ttlSec = parseTtl(p.ttlSec)
    const net = await this.b.network(origin)
    await this.b.approve(origin, 'sottoSession', { chainId: net.chainId, network: net.name, kinds, maxSpendUsd, ttlSec })
    this.grant(origin) // still connected (the window may have been open a while)
    const s = this.sessions.start(origin, { kinds, maxSpendUsd, ttlSec })
    if (net.whype && kinds.includes('ticket')) {
      void this.value(net, net.whype, 10n ** 17n).catch(() => {})
      try {
        const w = this.b.wallet(net.chainId)
        if (w.ticketsAvailable) void w.warmTickets().catch(() => {})
      } catch {}
    }
    return s
  }

  // ---------------------------------------------------------------- HyperEVM (private send through the bridge keeper)

  /**
   * sotto_hyperEvmQuote { amount, to, asset? }: what a private send of `amount` USDC (base units, at least 5 USDC) to
   * `to` on HyperEVM costs. `asset` 'HYPE' (capability `hyperevmHype`): the recipient gets native HYPE instead of USDC
   * (Relay converts; the private balance pays USDC either way; `receive` / `minReceive` are then HYPE wei). The amount is rounded first (privacy audit #3, as the popup's Swap does), then the bridge plans
   * the send and checks Relay's quote; nothing is signed. Returns the quote id (single use, ~60 s), the fees, what
   * arrives, and `feeVisible`: true when there is no free private HYPE for the relayer fee, so it would be paid in USDC
   * (visible in that transaction). Reads the private balance, so it needs balances shared.
   */
  private async hyperEvmQuote(origin: string, p: Record<string, unknown>) {
    this.sharedGrant(origin)
    const requested = parseAmount(p.amount, 'amount')
    if (typeof p.to !== 'string' || !isAddress(p.to, { strict: false })) invalid('to must be a 0x address on HyperEVM')
    const to = getAddress(p.to)
    if (to === '0x0000000000000000000000000000000000000000') invalid('to must be a 0x address on HyperEVM')
    if (p.asset !== undefined && p.asset !== 'USDC' && p.asset !== 'HYPE') invalid("asset must be 'USDC' or 'HYPE'")
    const asset = (p.asset ?? 'USDC') as 'USDC' | 'HYPE'
    const belowMin = () => rpcError(ERR.invalidParams, `The smallest send to HyperEVM is ${formatUnits(HYPEREVM_MIN_USDC, 6)} USDC`, { reason: 'BELOW_MINIMUM', minAmount: HYPEREVM_MIN_USDC.toString() })
    if (requested < HYPEREVM_MIN_USDC) throw belowMin()
    const net = await this.b.network(origin)
    if (!net.usdc) throw rpcError(ERR.serviceUnavailable, 'No USDC on this network')
    const usdc = net.usdc
    const h = this.hyperEvm(net.chainId)
    if (asset !== 'USDC' && !(h.assets?.() ?? ['USDC']).includes(asset)) {
      throw rpcError(ERR.unsupportedMethod, `This wallet cannot pay out ${asset} on HyperEVM: update the Sotto extension`, { reason: 'ASSET_UNSUPPORTED' })
    }
    const w = this.wallet(net.chainId)
    // the public payout must not repeat an exact private amount: the wallet rounds it (the popup does the same)
    const pv = w.exitPreview
      ? await this.b.run(() => w.exitPreview!(usdc, requested, 'withdraw'))
      : { amount: requested, requested, rounded: false, leftover: 0n, warnings: [] as { code: string; level: string; message: string }[] }
    if (pv.amount < HYPEREVM_MIN_USDC) throw belowMin()
    const q = await this.b.run(() => h.quote(formatUnits(pv.amount, 6), to, asset === 'USDC' ? undefined : { asset }))
    if (!isAddress(q.recipient) || getAddress(q.recipient) !== to) throw rpcError(ERR.internal, 'The bridge quote names another recipient')
    if ((q.asset ?? 'USDC') !== asset) throw rpcError(ERR.internal, 'The bridge quote pays out another asset')
    const assetDecimals = asset === 'HYPE' ? 18 : 6
    if ((q.assetDecimals ?? 6) !== assetDecimals) throw rpcError(ERR.internal, 'The bridge quote pays out another asset')
    const c = q.costs
    const u6 = (v: string | undefined) => parseUnits(String(v ?? '0'), 6)
    const feeVisible = q.feeVisible === true
    const relayerFee = c.relayerFee !== undefined
      ? { amount: parseUnits(c.relayerFee, feeVisible ? 6 : 18), token: (feeVisible ? 'USDC' : 'HYPE') as 'USDC' | 'HYPE', decimals: feeVisible ? 6 : 18 }
      : undefined
    const sq: StoredHyperEvmQuote = {
      id: q.id, origin, chainId: net.chainId, recipient: to, amount: pv.amount, spend: u6(c.total ?? c.vaultOutflow),
      asset, assetDecimals, receive: parseUnits(String(c.expectedArrival), assetDecimals), minReceive: parseUnits(String(c.minArrival), assetDecimals),
      fees: { bridge: u6(c.bridgeFee), keeper: u6(c.keeperFee), relay: u6(c.relayFee) }, relayerFee, feeVisible,
      expiresAt: Math.min(q.expiresAt, this.now() + HYPEREVM_QUOTE_TTL_MS),
    }
    for (const [id, x] of this.hyperEvmQuotes) if (x.expiresAt <= this.now()) this.hyperEvmQuotes.delete(id)
    const mine = [...this.hyperEvmQuotes.values()].filter((x) => x.origin === origin)
    if (mine.length >= MAX_QUOTES_PER_ORIGIN) this.hyperEvmQuotes.delete(mine[0].id)
    this.hyperEvmQuotes.set(sq.id, sq)
    const warnings = pv.warnings.map((x) => ({ code: String(x.code), level: String(x.level), message: String(x.message) }))
    if (eq(to, this.b.publicAddress())) {
      warnings.push({ code: 'OWN_ADDRESS', level: 'warn', message: "This is your wallet's public address: the payout on HyperEVM links to it. A new address is more private." })
    }
    if (feeVisible) {
      warnings.push({ code: 'FEE_TOKEN_VISIBLE', level: 'warn', message: 'No free private HYPE for the relayer fee: it would be paid in USDC, which shows that USDC left the pool in this transaction. Add a little private HYPE to keep it hidden.' })
    }
    return {
      quoteId: sq.id, token: usdc, recipient: to, requested: requested.toString(), amount: sq.amount.toString(), rounded: pv.rounded,
      asset, receiveDecimals: assetDecimals,
      spend: sq.spend.toString(), receive: sq.receive.toString(), minReceive: sq.minReceive.toString(),
      fees: { bridge: sq.fees.bridge.toString(), keeper: sq.fees.keeper.toString(), relay: sq.fees.relay.toString() },
      ...(relayerFee ? { relayerFee: { amount: relayerFee.amount.toString(), token: relayerFee.token, decimals: relayerFee.decimals } } : {}),
      feeVisible, minAmount: HYPEREVM_MIN_USDC.toString(), expiresAt: sq.expiresAt, warnings, publicNote: HYPEREVM_PUBLIC_NOTE,
    }
  }

  /**
   * sotto_hyperEvmSend { quoteId, allowVisibleFee?, tag? }: send what sotto_hyperEvmQuote showed. ALWAYS the approval
   * window (money leaves the vault for a public address and cannot be undone; a trading session never covers it),
   * with the full recipient, the fees and what arrives. A quote whose relayer fee would be paid in USDC is refused
   * before any window unless `allowVisibleFee: true` (the user's explicit yes on the site); the window then says so
   * again. A quote is single use: a rejected window needs a new quote.
   */
  private async hyperEvmSend(origin: string, p: Record<string, unknown>) {
    this.sharedGrant(origin)
    if (typeof p.quoteId !== 'string' || !p.quoteId || p.quoteId.length > 80) invalid('quoteId must be the id sotto_hyperEvmQuote returned')
    if (p.allowVisibleFee !== undefined && typeof p.allowVisibleFee !== 'boolean') invalid('allowVisibleFee must be a boolean')
    tagOf(p.tag)
    const net = await this.b.network(origin)
    const x = this.hyperEvmQuotes.get(p.quoteId)
    if (!x || x.origin !== origin || x.chainId !== net.chainId || x.expiresAt <= this.now()) throw rpcError(ERR.quoteExpired, 'The quote expired: get a new one')
    if (x.feeVisible && p.allowVisibleFee !== true) {
      throw rpcError(ERR.invalidParams, 'No free private HYPE for the relayer fee: it would be paid in USDC (visible in that transaction). Ask the user, then send with allowVisibleFee: true, or add a little private HYPE.',
        { reason: 'FEE_TOKEN_VISIBLE', relayerFee: x.relayerFee?.amount.toString() })
    }
    const h = this.hyperEvm(net.chainId)
    this.hyperEvmQuotes.delete(x.id) // single use
    const u = (v: bigint) => `${formatUnits(v, 6)} USDC`
    const a = (v: bigint) => `${formatUnits(v, x.assetDecimals)} ${x.asset}`
    const title = x.asset === 'HYPE' ? 'Send to HyperEVM as HYPE' : 'Send to HyperEVM'
    await this.b.approve(origin, 'sottoAction', {
      chainId: net.chainId, network: net.name, action: 'hyperEvmSend', title: x.feeVisible ? `${title} (fee in USDC)` : title,
      rows: [
        ['Recipient on HyperEVM', x.recipient],
        ['Leaves your private balance', u(x.spend)],
        ['Bridge fee', u(x.fees.bridge)],
        ['Keeper fee', u(x.fees.keeper)],
        ['Relay fee (live quote)', u(x.fees.relay)],
        ...(x.relayerFee
          ? [['Relayer fee', `${formatUnits(x.relayerFee.amount, x.relayerFee.decimals)} ${x.relayerFee.token}${x.feeVisible ? ' (paid in USDC: visible in this transaction)' : ' (private HYPE)'}`] as [string, string]]
          : []),
        ['Arrives', `≈ ${a(x.receive)} (at least ${a(x.minReceive)})`],
        ...(x.asset === 'HYPE' ? [['Conversion', 'Relay pays native HYPE for your USDC at its live price'] as [string, string]] : []),
        ['Bridge', 'Relay, about a minute'],
      ],
      note: `${HYPEREVM_PUBLIC_NOTE} This cannot be undone.`,
    })
    this.sharedGrant(origin) // still connected (the window may have been open a while)
    if (x.expiresAt <= this.now()) throw rpcError(ERR.quoteExpired, 'The quote expired while the window was open: get a new one')
    // the user's yes to a USDC fee counts only when the window showed it (a quote that had private HYPE never pays in USDC)
    const job = await this.b.run(() => h.send(x.id, { allowVisibleFee: x.feeVisible && p.allowVisibleFee === true }))
    if (!isAddress(job.recipient) || getAddress(job.recipient) !== x.recipient) throw rpcError(ERR.internal, 'The bridge sent to an unexpected recipient')
    this.balancesChanged()
    this.done(origin, { kind: 'hyperEvm', usd: usdOrUndefined(Number(x.amount) / 1e6) })
    return { jobId: job.id, stage: job.stage, recipient: x.recipient, amount: x.amount.toString(), asset: x.asset, ...(job.vaultTx ? { vaultTx: job.vaultTx } : {}) }
  }

  /** sotto_hyperEvmJobs: this wallet's HyperEVM sends (newest first) with the keeper's view: sent / forwarded / refunded */
  private async hyperEvmJobs(origin: string) {
    this.sharedGrant(origin)
    const net = await this.b.network(origin)
    const h = this.hyperEvm(net.chainId)
    if (!h.jobs) return []
    const list = await this.b.run(() => h.jobs!())
    return list.slice(0, 50).map((j) => ({
      id: j.id, recipient: j.recipient, amount: j.amount, asset: j.asset ?? 'USDC', stage: j.stage, createdAt: j.createdAt, updatedAt: j.updatedAt,
      ...(j.vaultTx ? { vaultTx: j.vaultTx } : {}), ...(j.error ? { error: String(j.error).slice(0, 300) } : {}),
    }))
  }

  // ---------------------------------------------------------------- perps

  private async perpsState(origin: string) {
    this.sharedGrant(origin)
    const net = await this.b.network(origin)
    const s = this.perps(net.chainId)
    const st = await s.status({ balances: true })
    const sum = st.summary
    const fills = st.active ? await s.fills().catch(() => []) : []
    const main = sum?.perps?.find((x: any) => x.dex === '')
    return {
      account: st.active?.address ?? null,
      accountValue: sum?.accountValueUsd ?? 0,
      withdrawable: main?.withdrawable ?? 0,
      positions: (sum?.perps ?? []).flatMap((x: any) => x.positions ?? []),
      openOrders: sum?.openOrders ?? [],
      // the same account's spot balances (USDC included), for the site's spot panel; amounts in token units
      // outcome shares are spot balances too ('+<encoding>'); entryNtl = what was paid for them (when Hyperliquid sends it)
      spot: (sum?.spot ?? []).map((b: any) => ({
        coin: String(b.coin), total: Number(b.total) || 0, hold: Number(b.hold) || 0, usdValue: Number(b.usdValue) || 0,
        ...(Number.isFinite(Number(b.entryNtl)) && b.entryNtl !== undefined ? { entryNtl: Number(b.entryNtl) } : {}),
      })),
      fills,
      exposureUsd: sum?.exposureUsd ?? 0,
      notionalCapUsd: st.notionalCapUsd,
      funding: st.funding,
      // privacy audit #6: the site shows this next to its perps funding / account
      publicNote: PERPS_PUBLIC_NOTE,
      jobs: (st.jobs ?? []).map((j: any) => ({
        id: j.id, kind: j.kind, amount: j.amount, stage: j.stage, createdAt: j.createdAt, updatedAt: j.updatedAt,
        ...(j.error ? { error: String(j.error) } : {}),
      })),
      ...(st.summaryError ? { error: st.summaryError } : {}),
    }
  }

  /** session(perps) within the cap, else the approval window */
  private async authorizePerps(origin: string, net: ConnectNetwork, usd: number, action: ConnectAction, title: string, rows: [string, string][], note?: string): Promise<Reservation | null> {
    if (this.sessions.get(origin)?.kinds.includes('perps')) return this.sessions.reserve(origin, 'perps', usd)
    await this.b.approve(origin, 'sottoAction', { chainId: net.chainId, network: net.name, action, title, rows, note })
    return null
  }

  /**
   * The one-time account an order, a close or a return is for: the one the page shows (`account`), else the one in use now.
   * Another tab can switch at any time, also while the window is open: it is shown there, and the perps service refuses when
   * another one is in use by then. Only a page that sees the account may name one: for any other, the answer would tell
   * whether an address is the user's.
   */
  private async perpsTarget(origin: string, p: Record<string, unknown>, s: ConnectPerps): Promise<{ account?: string; others: number; rows: [string, string][] }> {
    if (p.account !== undefined) {
      this.sharedGrant(origin)
      if (typeof p.account !== 'string' || !isAddress(p.account, { strict: false })) invalid('account must be the account sotto_perpsState returned')
    }
    const now = await s.inUse?.()
    if (p.account !== undefined && now && !eq(now.address, p.account as string)) {
      this.perpsChanged()
      throw rpcError(ERR.invalidParams, 'Another one-time account is in use now. Nothing was done: look at the account shown, then try again.', { reason: 'ACCOUNT_CHANGED' })
    }
    const account = (p.account as string | undefined) ?? now?.address
    return { others: now?.others ?? 0, ...(account ? { account, rows: [['One-time account', account]] } : { rows: [] }) }
  }

  private async afterPerps<T>(r: Reservation | null, fn: () => Promise<T>): Promise<T> {
    try {
      const x = await this.b.run(fn)
      r?.commit()
      this.perpsChanged()
      return x
    } catch (e) {
      if (noHlAnswer(e)) {
        r?.commit()
        this.perpsChanged()
      } else {
        this.ended(r, e)
        if ((e as { code?: unknown })?.code === 'ACCOUNT_CHANGED') this.perpsChanged()
      }
      throw e
    }
  }

  private async perpsFund(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const amount = parseUsd(p.amountUsd, 'amountUsd', 100_000)
    const net = await this.b.network(origin)
    const s = this.perps(net.chainId)
    const fa = s.fundingAvailability()
    if (!fa.ok) throw rpcError(ERR.serviceUnavailable, fa.reason)
    const q = await s.fundQuote(String(amount)) // standard amounts and the per-account cap are checked here
    const c = q.costs
    const out = Number(c.vaultOutflow)
    const r = await this.authorizePerps(origin, net, out, 'perpsFund', 'Fund perps privately', [
      ['Amount', `${c.amount} USDC`],
      ['Leaves your private balance', `${c.vaultOutflow} USDC`],
      [`Bridge fee (${c.bridgeFeePct} %)`, `${c.bridgeFee} USDC`],
      ['Keeper fee', `${c.keeperFee} USDC`],
      ['Relay fee (live quote)', `${c.relayFee} USDC`],
      ['Credited on Hyperliquid', `≈ ${c.expectedCredit} USDC (at least ${c.minCredit})`],
      ['Account', q.newAccount ? 'a new one-time account' : 'your current one-time account'],
    ], 'Paid from the shared vault, not from a public address of yours. The deposit to the one-time account is public on Hyperliquid.')
    const job = await this.afterPerps(r, () => s.fund(q.id))
    this.balancesChanged()
    this.done(origin, { kind: 'perpsFund', usd: usdOrUndefined(Number(c.vaultOutflow)) ?? amount })
    return { jobId: job.id, status: job.stage }
  }

  private async perpsOrder(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const { req, sizeUsd, leverage, spot, outcome } = parsePerpsOrder(p)
    const net = await this.b.network(origin)
    const s = this.perps(net.chainId)
    const to = await this.perpsTarget(origin, p, s)
    if (outcome) return this.outcomeOrder(origin, net, s, outcome, to)
    if (spot) return this.spotOrder(origin, net, s, req, sizeUsd, to)
    // spend = margin the order commits (reduce-only orders commit none); the $5k notional cap is the trader's own check
    const margin = req.reduceOnly ? 0 : sizeUsd / leverage
    const r = await this.authorizePerps(origin, net, margin, 'perpsOrder', 'Perps order', [
      ['Market', req.coin],
      ['Side', req.side === 'buy' ? 'Long / buy' : 'Short / sell'],
      ['Type', req.type === 'limit' ? `Limit at ${req.price}` : 'Market'],
      ['Size', usd2(sizeUsd)],
      ['Leverage', `${leverage}x ${req.marginMode ?? 'cross'}`],
      ...(req.tp ? [['Take profit', req.tp] as [string, string]] : []),
      ...(req.sl ? [['Stop loss', req.sl] as [string, string]] : []),
      ...(req.reduceOnly ? [['Reduce only', 'yes'] as [string, string]] : []),
      ...to.rows,
    ], 'Placed from your one-time Hyperliquid account (cap $5,000 notional per account).')
    const placed = await this.afterPerps(r, () => s.order(req, to.account))
    const out = orderResult(placed.entry)
    if (out.status === 'filled' || out.status === 'resting' || out.status === 'waiting') this.done(origin, { kind: req.reduceOnly ? 'perpsClose' : 'perpsOpen' })
    return out
  }

  /**
   * A Hyperliquid spot order from the same one-time account (hlSpot.ts). Session spend: a buy's USD; a sell spends
   * nothing new. The approval names the pair as the wallet's own market list does (`@107` -> HYPE/USDC).
   */
  private async spotOrder(origin: string, net: ConnectNetwork, s: ConnectPerps, req: OrderRequest, sizeUsd: number, to: { account?: string; rows: [string, string][] }) {
    const name = (await s.marketName?.(req.coin).catch(() => undefined)) ?? req.coin
    const base = name.includes('/') ? name.split('/')[0] : name
    const size = req.sizeIn === 'coin' ? `${req.size} ${base} (≈ ${usd2(sizeUsd)})` : usd2(sizeUsd)
    const r = await this.authorizePerps(origin, net, req.side === 'buy' ? sizeUsd : 0, 'perpsOrder', 'Hyperliquid spot order', [
      ['Market', name === req.coin ? name : `${name} (${req.coin})`],
      ['Side', req.side === 'buy' ? 'Buy' : 'Sell'],
      ['Type', req.type === 'limit' ? `Limit at ${req.price}` : 'Market (at most 5% from the mid)'],
      ['Size', size],
      ...to.rows,
    ], `Placed from your one-time Hyperliquid account (cap $5,000 per account). A buy uses USDC moved from its perps balance. ${HL_SPOT_PUBLIC_NOTE}`)
    const placed = await this.afterPerps(r, () => (s.spotOrder ? s.spotOrder(req, to.account) : s.order(req, to.account)))
    const out = orderResult(placed.entry)
    if (out.status === 'filled' || out.status === 'resting' || out.status === 'waiting') this.done(origin, { kind: 'perpsOpen' })
    return out
  }

  /**
   * A HIP-4 outcome order from the same one-time account. Every check runs first (outcomePreview: live USDC market of
   * the wallet's own list, whole shares, price vs mark, $10 minimum for buys, free shares for sells); the approval names
   * the market as the WALLET read it, never as the page says. Session spend: a buy's cost at its limit price.
   */
  private async outcomeOrder(origin: string, net: ConnectNetwork, s: ConnectPerps, r: OutcomeOrderRequest, to: { account?: string; rows: [string, string][] }) {
    if (!s.outcomeOrder || !s.outcomePreview) throw rpcError(ERR.unsupportedMethod, 'Outcome markets are not available in this wallet')
    const plan = await s.outcomePreview(r, to.account)
    const cost = plan.shares * Number(plan.price)
    // the exact signed price in cents (0.47123 -> 47.123¢), no rounding
    const px = (n: number) => `${Number((n * 100).toFixed(3))}¢`
    const scalar = plan.info.payout === 'scalar'
    const bound = plan.isBuy ? 'at most' : 'at least'
    const r2 = await this.authorizePerps(origin, net, plan.isBuy ? cost : 0, 'perpsOrder', 'Hyperliquid outcome order', [
      // the question in front ('Arsenal v Chelsea: Arsenal'): bare names like 'Other' or a team repeat across markets
      ['Market', plan.info.fullTitle],
      ['Market no.', String(plan.info.outcome)],
      // the same question can be listed twice with different price sources ('out' and 'fox' both list 'BTC above …')
      ['Listed by', plan.info.venue ?? 'Hyperliquid'],
      ['Side', `${plan.isBuy ? 'Buy' : 'Sell'} ${plan.side.name}`],
      ['Type', r.type === 'limit' ? `Limit at ${px(Number(plan.price))} per share` : `Market (${bound} ${px(Number(plan.price))} per share)`],
      ['Shares', `${plan.shares} (≈ ${usd2(plan.notional)})`],
      ...(plan.isBuy
        ? [(scalar ? ['Pays at most', `${plan.shares} USDC, by the settled value, minus Hyperliquid's settlement fee`] : ['Pays if it wins', `${plan.shares} USDC, minus Hyperliquid's settlement fee`]) as [string, string]]
        : []),
      ...to.rows,
    ], `${scalar
      ? `Each "${plan.side.name}" share pays between 0 and 1 USDC, depending on where the value settles in the market's range (see its rules).`
      : `Each share pays 1 USDC if "${plan.side.name}" wins and nothing if it loses.`} Placed from your one-time Hyperliquid account (cap $5,000 per account). ${HL_OUTCOME_PUBLIC_NOTE}`)
    const placed = await this.afterPerps(r2, () => s.outcomeOrder!(r, to.account, { price: plan.price }))
    return orderResult(placed.entry)
  }

  private async perpsCancel(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const coin = parseCoin(p.coin)
    if (typeof p.oid !== 'number' || !Number.isSafeInteger(p.oid) || p.oid < 0) invalid('oid must be an order id')
    const oid = p.oid
    const net = await this.b.network(origin)
    const s = this.perps(net.chainId)
    const spot = isSpotCoin(coin)
    const outcome = isOutcomeCoin(coin)
    if (outcome && !s.outcomeOrder) throw rpcError(ERR.unsupportedMethod, 'Outcome markets are not available in this wallet')
    const name = outcome ? ((await s.outcomeName?.(coin).catch(() => undefined)) ?? coin) : spot ? ((await s.marketName?.(coin).catch(() => undefined)) ?? coin) : coin
    const r = await this.authorizePerps(origin, net, 0, 'perpsCancel', outcome ? 'Cancel outcome order' : spot ? 'Cancel spot order' : 'Cancel perps order', [['Market', name], ['Order', String(oid)]])
    await this.afterPerps(r, async () => {
      // Hyperliquid answers a refused cancel (already filled / cancelled, unknown oid) with a per-order error status,
      // not an HTTP error: report it instead of `true`
      const st = await s.cancel(coin, oid)
      const bad = Array.isArray(st) ? st.find((x: any) => x?.status === 'error') : undefined
      if (bad) throw rpcError(ERR.internal, `Hyperliquid refused the cancel: ${(bad as any).error ?? 'unknown error'}`)
      return st
    })
    return true
  }

  private async perpsClose(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const coin = parseCoin(p.coin)
    const sizeUsd = p.sizeUsd === undefined ? undefined : parseUsd(p.sizeUsd, 'sizeUsd', 1_000_000)
    const net = await this.b.network(origin)
    const s = this.perps(net.chainId)
    const to = await this.perpsTarget(origin, p, s)
    let size: number | undefined
    if (sizeUsd !== undefined) {
      const dex = coin.includes(':') ? coin.slice(0, coin.indexOf(':')) : ''
      const mid = Number((await s.mids(dex ? [dex] : []))[coin])
      if (!(mid > 0)) throw rpcError(ERR.serviceUnavailable, `No price for ${coin}`)
      size = sizeUsd / mid
    }
    const r = await this.authorizePerps(origin, net, 0, 'perpsClose', 'Close perps position', [['Market', coin], ['Size', sizeUsd === undefined ? 'the whole position' : usd2(sizeUsd)], ...to.rows])
    const placed = await this.afterPerps(r, () => s.closePosition(coin, size, to.account))
    const o = orderResult(placed.entry)
    if (o.status === 'filled' || o.status === 'resting' || o.status === 'waiting') this.done(origin, { kind: 'perpsClose' })
    return { status: o.status, ...(o.avgPx !== undefined ? { avgPx: o.avgPx } : {}) }
  }

  private async perpsWithdraw(origin: string, p: Record<string, unknown>) {
    this.grant(origin)
    const all = p.all === true
    if (all === (p.amountUsd !== undefined)) invalid('pass either amountUsd or all: true')
    if (p.timing !== undefined && p.timing !== 'now' && p.timing !== 'private') invalid("timing must be 'now' or 'private'")
    const timing = p.timing === 'now' ? 'now' : 'private'
    const amount = all ? undefined : parseUsd(p.amountUsd, 'amountUsd', 1_000_000)
    const net = await this.b.network(origin)
    const s = this.perps(net.chainId)
    const to = await this.perpsTarget(origin, p, s)
    // always a window: money leaves Hyperliquid
    await this.b.approve(origin, 'sottoAction', {
      chainId: net.chainId, network: net.name, action: 'perpsWithdraw', title: all ? 'Close everything and return to your private balance' : 'Return USDC to your private balance',
      rows: [
        ['Amount', all ? 'everything (closes all positions and orders first)' : `${amount} USDC`],
        ['Timing', timing === 'now' ? 'now' : 'private: at a random time in the next 5-60 min'],
        ...to.rows,
      ],
      note: !all ? undefined : to.others ? 'Ends the perps session of this account. Your other open one-time account is used next: this does not close it.' : 'Ends the perps session: the next funding uses a new one-time account.',
    })
    const job = await this.afterPerps(null, async () => {
      if (all) {
        const r = await s.endSession({ timing, ...(to.account ? { account: to.account } : {}) })
        return r.job ?? null
      }
      return s.returnFunds({ amount: String(amount), timing, ...(to.account ? { account: to.account } : {}) })
    })
    return job ? { jobId: job.id, status: job.stage } : { jobId: null, status: 'nothing-to-return' }
  }
}

/** HlTrader's OrderStatus -> the spec's order result */
export function orderResult(entry: any): { status: string; oid?: number; filled?: string; avgPx?: string } {
  if (!entry || typeof entry !== 'object') return { status: 'unknown' }
  if (entry.status === 'filled') return { status: 'filled', oid: entry.oid, filled: String(entry.totalSz), avgPx: String(entry.avgPx) }
  if (entry.status === 'resting') return { status: 'resting', oid: entry.oid }
  if (entry.status === 'waiting') return { status: 'waiting' }
  return { status: String(entry.status ?? 'unknown') }
}
