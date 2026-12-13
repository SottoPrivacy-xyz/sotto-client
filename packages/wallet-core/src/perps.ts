/**
 * PERPS INTEGRATION POINT: Hyperliquid trading from one-time accounts funded privately from the vault ("variant A").
 * Runs in the background service worker only: the one-time account keys and
 * every transfer key are derived here from the private keys (client `perpsAccount`, `perpsTransferKeys`) and never leave
 * this context. The popup only sees addresses, balances and job states.
 *
 *   FUND    quote (Relay via the keeper's quote proxy, checked by the client library) -> keeper job -> vault tx (spendToAdapter)
 *           -> keeper forwards the Out forwarder -> Relay credits the one-time account on HyperCore -> setup()
 *   TRADE   HlTrader through services/hl-proxy (orders carry our builder code, notional cap checked before signing)
 *   RETURN  closeEverything / partial -> (random delay) -> Relay quote -> keeper In job -> signed nonce mapping +
 *           sendAsset -> Relay pays the In forwarder -> keeper `complete` shields it into a one-time note
 *   RECOVER refund / complete / rescueIn from the transfer's seed-derived helper, gas from a gas drop
 *
 * Rotation (owner decision): one account per SESSION. Ending the session closes everything, returns the USDC and the
 * next funding goes to a fresh account. State (account book, transfer counters, jobs) lives in the wallet's
 * encrypted store; it holds addresses, indexes and amounts, never keys.
 *
 * Tabs: every tab of the site runs its own service on ONE store. So nothing of the state is kept in memory between two steps:
 *  - every change reads the store again, changes it and writes it in one turn under a lock (`change`). Such a turn never waits
 *    for a network, so it never holds another tab up;
 *  - what a step found out on the network is stored only if the transfer did not change meanwhile (`settle`);
 *  - work that moves money holds a lease (sdk storeMutex `withLease`): the other tab does not wait, it leaves that work alone.
 *    The lease ends with the tab, which is how an interrupted transfer is told from one that is under way elsewhere.
 *
 * Everything outside the device is injected (`PerpsDeps`), so tests run it against a simulated Hyperliquid, Relay,
 * keeper, vault and chain (test/fakes/perpsBackend.ts).
 */
import { formatUnits, getAddress, parseUnits, type Address, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import {
  HyperliquidClient, HlAccountBook, HlTrader, NotionalCapError, HL_TRADING, loadMarkets, filterLiquid, closeEverything,
  withLease, withStoreLock, storeLockName, EncryptedStore, usdAmount, lotSize, PERPS_FUNDING_DEFAULTS, planPerpsFunding, planPerpsReturn, planGasDrop, perpsFundingQuoteRequest,
  perpsReturnQuoteRequest, gasDropQuoteRequest, fetchPerpsQuote, checkPerpsFundingQuote, checkPerpsReturnQuote,
  checkGasDropQuote, signPerpsFunding, perpsFundingKeeperJob, perpsReturnKeeperJob, signHyperCoreDeposit,
  submitHyperCoreDeposit, perpsFundingCosts, perpsRefundCall, perpsCompleteCall, perpsRescueInCall, perpsAccountBalance,
  hyperCoreInfo, isHlBusy, schedulePerpsReturn, randomDelaySec, perpsAccount, perpsTransferKeys, parseOut, parseIn, HYPERCORE,
  type SottoKeys, type KVStore, type HlMarkets, type HlMarket, type HlAccountBookState, type HlAccountRecord, type HlAccountSummary, type PerpsEnds,
  type PerpsFundingPlan, type PerpsReturnPlan, type CheckedFundingQuote, type PerpsFundingConfig, type Tif,
  loadOutcomeCatalog, planOutcomeOrder, placeOutcomeOrder, cancelOutcomeOrder, freeOutcomeShares, outcomeLabel, outcomePositions,
  type OutcomeCatalog, type OutcomeOrderPlan, type OutcomePosition,
} from '@sotto/client'
import { checkSpotOrder, spotView, type HlSpotView } from './hlSpot'

/**
 * What is and is not private about a perps session, said plainly in every UI that funds or shows one (privacy audit
 * 2026-12-01 #6: the funding is traceable through Relay's public ledger, and positions, sizes and PnL are public).
 */
export const PERPS_PUBLIC_NOTE = "This account and its trades are public on Hyperliquid and visibly funded from the Sotto pool. It isn't linked to your wallet."

// ------------------------------------------------------------------ dependencies

/** the private balance (vault), when it is available on this network */
export interface PerpsVault {
  /** `repeatOf`: the account it pays. One for another account is never taken for a second try */
  spendToAdapter(token: Address, amount: bigint, adapter: Address, adapterData: Hex, o?: { repeatOf?: string; since?: number }): Promise<Hex>
  /** relayer fee of a vault transaction, in `token` units */
  fee(token: Address, kind: 'swap' | 'withdraw_gas'): Promise<bigint>
  /** private -> public with the relayer's gas drop (helper gas for self-service calls) */
  unshield(token: Address, amount: bigint, to: Address, gasDrop: boolean): Promise<Hex>
}

/** Elysium reads and the helper's own transactions */
export interface PerpsChain {
  erc20Balance(token: Address, holder: Address): Promise<bigint>
  nativeBalance(holder: Address): Promise<bigint>
  isForwarded(bridge: Address, forwarder: Address): Promise<boolean>
  forwarderCodeHash(bridge: Address): Promise<Hex>
  feeBps(bridge: Address): Promise<bigint>
  /** send a call from a seed-derived helper (it pays its own gas) and wait for it */
  send(from: PrivateKeyAccount, to: Address, data: Hex): Promise<Hex>
}

export interface PerpsDeps {
  keys: SottoKeys
  /** encrypted device store (the client library's EncryptedStore over chrome.storage.local in the extension) */
  store: KVStore
  chainId: number
  /** services/hl-proxy base URL (the Hyperliquid API base for the client library) */
  hlApi: string
  /** services/bridge-keeper base URL */
  keeperUrl?: string
  /** our builder code address; null = orders carry no fee */
  builder: Address | null
  /** deployment file of the network (`perpsBridge`, `USDC`, `WHYPE`) */
  deployment?: Record<string, unknown>
  vault?: PerpsVault
  /** why the vault is not available (shown instead of the funding form) */
  vaultReason?: string
  chain?: PerpsChain
  fetch?: typeof fetch
  now?: () => number
  /**
   * false: this page cannot keep another tab off the store (a browser without Web Locks). Nothing new is funded then; what is
   * out there can still be traded, closed, returned and recovered
   */
  exclusive?: boolean
  /** something changed (job stage, account): open pages refresh */
  onUpdate?: () => void
  notionalCapUsd?: number
  /**
   * funding overrides. `nominals` may only name the standard sizes (100 / 500 / 1,000 / 5,000 USDC): a test value
   * such as 12.5 would make every funding of that build stand out (privacy audit #6). Tests set `allowTestNominals`.
   */
  funding?: Partial<PerpsFundingConfig>
  allowTestNominals?: boolean
  /** private timing of returns (default PERPS_FUNDING_DEFAULTS.returnDelay: 5 min - 1 h) */
  returnDelay?: { minMs: number; maxMs: number }
  /** tests: see SCAN_PACE */
  scanPace?: Partial<typeof SCAN_PACE>
}

// ------------------------------------------------------------------ jobs

/** GET /v1/jobs/:id of services/bridge-keeper (the observation booleans are absent on older keepers) */
interface KeeperView {
  id: string
  state: string
  funded?: boolean
  forwarded?: boolean
  refunded?: boolean
  arrived?: boolean
  completed?: boolean
  rescued?: boolean
}

export type FundStage = 'submitting' | 'vault-error' | 'vault-sent' | 'relaying' | 'credited' | 'ready' | 'refunded' | 'stuck' | 'failed'
export type ReturnStage = 'scheduled' | 'sending' | 'sent' | 'arrived' | 'done' | 'retry' | 'stuck' | 'rescued'
export type JobAction = 'sendNow' | 'cancel' | 'retry' | 'refund' | 'complete' | 'rescueIn' | 'gasDropVault' | 'gasDropAccount' | 'dismiss'

export interface PerpsJob {
  id: string
  kind: 'fund' | 'return'
  accountIndex: number
  account: Address
  transferIndex: number
  /** USDC, 6 decimals */
  amount: string
  stage: FundStage | ReturnStage
  createdAt: number
  updatedAt: number
  /** plan time (unix s) */
  plannedAt?: number
  /**
   * the forwarder's parameters (BridgeOut / BridgeIn as strings) and its sink data: what self-service refund / complete /
   * rescue calls need (the sink note's ciphertext is randomized, so a plan cannot be rebuilt from the indexes alone)
   */
  struct?: Record<string, string>
  sinkData?: Hex
  /** Out forwarder (fund) / In forwarder (return) on Elysium */
  forwarder?: Address
  /** Out deadline / In openUntil (unix s) */
  deadline?: number
  helper?: Address
  fallback?: Address
  /** least USDC (6 decimals) expected to arrive */
  minArrival?: string
  expected?: string
  /** fund: account value before the funding (credit detection) */
  baseline?: string
  vaultTx?: Hex
  notBefore?: number
  sentAt?: number
  keeperState?: string
  costs?: Record<string, string>
  error?: string
  /** stuck: why */
  reason?: string
  /**
   * return: the sendAsset was handed to Hyperliquid (an attempt that ended in 'retry' may still have moved the USDC). false: it
   * certainly was not. Versions before this one left it out while sending
   */
  submitted?: boolean
  /** return: the nonce of that sendAsset, by which Hyperliquid's ledger tells whether it went through */
  nonce?: number
  /** return: Hyperliquid answered with a refusal */
  refused?: boolean
  /** return: tries that failed before anything was handed over, and when the next one is due */
  tries?: number
  retryAt?: number
  /** return: this attempt was retried as job `supersededBy`; its record (In forwarder) is kept until that one is through */
  supersededBy?: string
  /** return: a later attempt that replaced this one went through (the record may be removed) */
  retired?: boolean
}

/** the state as it is in the store at one moment; good for one step only, see `read` and `change` */
interface View {
  s: PerpsState
  book: HlAccountBook
}

interface PerpsState {
  v: 1
  book: HlAccountBookState
  /**
   * LEGACY: next transfer index per account. Transfer indexes are random now (privacy audit #1: a counter restarted
   * at 0 on a second install of the same seed and re-derived the same forwarder signer / helper / note key); the
   * field is only read from old stores.
   */
  transfers?: Record<string, number>
  /** USDC (6 decimals) this path put into each account (the 5,000 cap) */
  funded: Record<string, string>
  /** accounts that exist on HyperCore (a funding was credited, or found by recovery): top-ups pay no new-account fee */
  live?: Record<string, boolean>
  jobs: PerpsJob[]
  /** which open account is used first (account indexes); the others follow by index */
  order?: number[]
  /** what an account held when it was last read (USD): the list of other accounts shows it without asking again */
  worth?: Record<string, { usd: number; at: number }>
  /** a search for accounts that did not get to its end: the next one goes on there */
  scan?: Scan
}

interface Scan {
  at: number
  gap: number
  /** the next index to look at, and how many unused ones came right before it */
  next: number
  misses: number
  /** the account the user has in use, and the one that was in use after the last step (another one: the user switched) */
  used?: number
  lead?: number
  seen: number[]
  added: number[]
  reopened: number[]
  on: Record<string, Pick<Holdings, 'funds' | 'trading' | 'usd'>>
}

/** what an account holds, on every dex the app can trade on */
interface Holdings {
  /** more than the dust a finished session leaves behind */
  funds: boolean
  /** open positions or orders */
  trading: boolean
  usd: number
  dexes: string[]
}

const TERMINAL = new Set(['ready', 'refunded', 'failed', 'done', 'rescued'])
const U = 1_000_000n
const MIN = 60_000
const QUOTE_TTL_MS = 90_000
/** a return still 'sending' (a funding still 'submitting') this long, while nobody is at it, was interrupted */
const SENDING_STALE_MS = 2 * 60_000
/** a return that was not sent is tried again after 1, 2, 4 … minutes, at most this long */
const RETRY_MAX_MS = 60 * MIN
/** the account is still traded on: a return that could not be sent for this long waits for the user */
const RETRY_OPEN_MS = 60 * MIN
/** after a failed market load, the next attempt waits this long (the last good list is used meanwhile) */
const MARKETS_RETRY_MS = 15_000
/** the outcome market list (outcomeMeta + outcomeTemplates, weight 40 at hl-proxy): new markets appear daily */
const OUTCOMES_TTL_MS = 60_000
/** a request to the keeper or to Hyperliquid without an answer is given up: it must not hold a transfer up for ever */
const REQUEST_MS = 60_000
/**
 * An open page asks for the account every few seconds. The balances (clearinghouseState, spotClearinghouseState: weight 2
 * at hl-proxy) are read every time; open orders and fills (weight 20 each, per dex) at most this often, sooner after an
 * action of this wallet or when a position or a balance moved (a resting order filled, a trigger fired). Live 2026-12-10:
 * re-reading everything every 5 s cost one page ~530 of the 800 weight a minute hl-proxy has for ALL users.
 */
const ORDERS_TTL_MS = 30_000
const FILLS_TTL_MS = 60_000
/** what a refused read (hl-proxy busy / rate limit) turns into when it stops an action: nothing was done */
const busyText = (what: string) => `Hyperliquid is busy right now, so nothing was ${what}. Try again in a few seconds.`
/** an order confirmation (market, price, size as shown) is valid this long */
const ORDER_PREVIEW_TTL_MS = 30_000
/** what the vault sends a helper so the relayer drops gas on it (0.001 WHYPE + the drop inside the fee) */
const GAS_DROP_WHYPE = 10n ** 15n
/** a helper call costs ~0.00004 HYPE on Elysium */
const HELPER_MIN_GAS = 5n * 10n ** 13n
/** a forwarder is read from this device's RPC only when the keeper cannot say, at most this often per transfer */
const CHAIN_FALLBACK_MS = 10 * MIN
/** a "new" one-time account index is checked on Hyperliquid (through hl-proxy) before it is funded; at most this many */
const FRESH_ACCOUNT_PROBES = 20
/**
 * hl-proxy gives all users together 800 request weight a minute for reads. A search for accounts (recover) takes at most
 * `weight` of it, waits `busyMs` when the proxy is busy, and gives up when that lasts `patienceMs`
 */
const SCAN_PACE = { weight: 500, windowMs: MIN, busyMs: 5_000, patienceMs: 2 * MIN }
/** what loading the markets costs there, all dexes */
const MARKETS_WEIGHT = 260
/** what a read costs there (services/hl-proxy INFO_TYPES); every other one of the search: 20 */
const READ_WEIGHT: Record<string, number> = { clearinghouseState: 2, spotClearinghouseState: 2, allMids: 2 }
/** a search that stopped is continued within this time; later it begins again */
const SCAN_KEEP_MS = 30 * MIN
const pause = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms))
const busyProxy = (e: unknown) => /proxy busy|slow down/i.test(errMsg(e))
const usd6 = (x: bigint) => formatUnits(x, 6)
const sum = (js: PerpsJob[]) => js.reduce((a, j) => a + BigInt(j.amount), 0n)
const errMsg = (e: unknown) => String((e as any)?.shortMessage ?? (e as Error)?.message ?? e).split('\n')[0].slice(0, 300)
const jsonStruct = (o: object): Record<string, string> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]))
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')

export interface MarketRow {
  coin: string
  name: string
  kind: 'perp' | 'spot'
  /** 'perp' = Hyperliquid's own perps, 'hip3' = builder-deployed dex (stocks, commodities…), 'spot' */
  category: 'perp' | 'hip3' | 'spot'
  dex: string
  collateral: string
  markPx: number
  midPx: number | null
  changePct: number | null
  dayVolumeUsd: number
  openInterestUsd: number
  funding: number
  maxLeverage: number
  isolatedOnly: boolean
  szDecimals: number
  pxDecimals: number
  base?: string
  baseTokenId?: string
  growthMode?: boolean
}

export interface OrderRequest {
  coin: string
  side: 'buy' | 'sell'
  type: 'market' | 'limit'
  /** amount as typed, in USD (notional) or in coin units */
  size: string
  sizeIn: 'usd' | 'coin'
  price?: string
  tif?: Tif
  reduceOnly?: boolean
  leverage?: number
  marginMode?: 'cross' | 'isolated'
  /** trigger prices of market TP / SL children */
  tp?: string
  sl?: string
  slippage?: number
}

/** a HIP-4 outcome order (Sotto Connect sotto_perpsOrder on a `#…` coin; hlOutcomes.ts in the SDK) */
export interface OutcomeOrderRequest {
  /** '#<encoding>': the side bought or sold */
  coin: string
  side: 'buy' | 'sell'
  type: 'market' | 'limit'
  /** whole shares */
  shares: number
  /** limit orders: USDC per share, 0..1 */
  price?: string
}

const outcomeInput = (r: OutcomeOrderRequest) => ({
  coin: r.coin, side: r.side, shares: r.shares, type: r.type,
  ...(r.type === 'limit' ? { price: positiveNumber(r.price, 'limit price') } : {}),
})

/** what the order confirmation shows; `confirmOrder(id)` signs exactly this (market, size, reference price) */
export interface OrderPreview {
  id: string
  expiresAt: number
  /** Hyperliquid coin id, display name and the asset id the order is signed for (checked against the pinned ids) */
  coin: string
  name: string
  kind: 'perp' | 'spot'
  dex: string
  assetId: number
  side: 'buy' | 'sell'
  type: 'market' | 'limit'
  reduceOnly: boolean
  /** market: the checked mid the order is priced from; limit: the limit price */
  price: number
  /** market: the worst fill price (mid ± slippage); limit: the limit price */
  worstPrice: number
  slippage: number | null
  /** Hyperliquid's mark / oracle price (fresh metaAndAssetCtxs); oracle is null for spot */
  markPx: number
  oraclePx: number | null
  /** base units as signed (rounded down to the lot) */
  size: string
  notional: number
  leverage?: number
  marginMode?: 'cross' | 'isolated'
  tp?: string
  sl?: string
}

/** one fill of the active account, newest first (`fills()`) */
export interface PerpsFill {
  coin: string
  name: string
  side: 'buy' | 'sell'
  px: number
  sz: number
  time: number
  fee: number
  builderFee: number
  closedPnl: number
  dir: string
}

/** positions and balances in short: when it changes, orders and fills may have changed too */
const shapeOf = (x: Pick<HlAccountSummary, 'perps' | 'spot'>) =>
  JSON.stringify([x.perps.map((p) => [p.dex, p.positions.map((q) => [q.coin, q.szi])]), x.spot.map((b) => [b.coin, b.total, b.hold])])

const row = (m: HlMarket): MarketRow => ({
  coin: m.coin, name: m.name, kind: m.kind, category: m.kind === 'spot' ? 'spot' : m.dex ? 'hip3' : 'perp', dex: m.dex,
  collateral: m.collateral, markPx: m.markPx, midPx: m.midPx,
  changePct: m.prevDayPx > 0 ? ((m.midPx ?? m.markPx) / m.prevDayPx - 1) * 100 : null,
  dayVolumeUsd: m.dayVolumeUsd, openInterestUsd: m.openInterestUsd, funding: m.funding, maxLeverage: m.maxLeverage,
  isolatedOnly: m.isolatedOnly, szDecimals: m.szDecimals, pxDecimals: m.pxDecimals,
  ...(m.base ? { base: m.base, baseTokenId: m.baseTokenId } : {}), ...(m.growthMode !== undefined ? { growthMode: m.growthMode } : {}),
})

function positiveNumber(s: unknown, what: string): number {
  const n = Number(String(s ?? '').trim().replace(/,/g, ''))
  if (!(n > 0) || !Number.isFinite(n)) throw new Error(`Enter a valid ${what}`)
  return n
}

// ------------------------------------------------------------------ the service

export class PerpsService {
  readonly client: HyperliquidClient
  private readonly f: typeof fetch
  private readonly now: () => number
  /** the lock of this account's state, see `change` */
  private readonly lock: string
  private marketCache?: { at: number; m: HlMarkets }
  private marketLoad?: Promise<HlMarkets>
  private marketFailAt = 0
  private marketErr?: Error
  private traders = new Map<number, HlTrader>()
  private setupDone = new Set<number>()
  private quotes = new Map<string, { plan: PerpsFundingPlan; q: CheckedFundingQuote; at: number; isNew: boolean; costs: Record<string, string> }>()
  private previews = new Map<string, { r: OrderRequest; p: OrderPreview; index: number; at: number }>()
  private endsCache?: { ends: PerpsEnds; feeBps: bigint }
  private lastTick = 0
  /** what the last step of a transfer failed with (shown, not stored) */
  private stepErrors = new Map<string, string>()
  private ticking?: Promise<void>
  /** last chain fallback read per transfer (see CHAIN_FALLBACK_MS) */
  private chainReadAt = new Map<string, number>()
  /** accounts of ended sessions that could not be read: not again before */
  private lookAgainAt = new Map<number, number>()
  /** what account an open page showed last, by index */
  private lastWorth = new Map<number, { usd: number; at: number }>()
  /** [time, weight] of the last minute's reads of the search for accounts */
  private scanned: [number, number][] = []
  /** the last account summary read, by index: shown (marked stale) while a read fails, never zeros instead */
  private lastSummary = new Map<number, { summary: HlAccountSummary; at: number }>()
  /** open orders / fills read less often than the balances (ORDERS_TTL_MS), and what the balances looked like then */
  private slow = new Map<number, { orders?: { list: HlAccountSummary['openOrders']; at: number }; fills?: { list: PerpsFill[]; at: number }; shape?: string }>()
  /** bumped by every action: what was read before it is not stored any more */
  private slowGen = 0
  /** the last fills read, by index (returned when a read fails) */
  private lastFills = new Map<number, PerpsFill[]>()
  /** HIP-4 outcome markets (outcomes.ts in this file's terms: outcomeCatalog), read at most every OUTCOMES_TTL_MS */
  private outcomeCache?: { at: number; cat: OutcomeCatalog }
  private outcomeLoad?: Promise<OutcomeCatalog>

  constructor(private readonly d: PerpsDeps) {
    const std = new Set(PERPS_FUNDING_DEFAULTS.nominals.map(String))
    if (!d.allowTestNominals && d.funding?.nominals?.some((x) => !std.has(String(x)))) {
      throw new Error('perps: only the standard funding sizes (100 / 500 / 1,000 / 5,000 USDC) are allowed')
    }
    const base = d.fetch ?? fetch
    // never call fetch as a method of another object
    this.f = ((url: Parameters<typeof fetch>[0], init?: RequestInit) => base(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(REQUEST_MS) })) as typeof fetch
    this.lock = storeLockName(`perps-${d.chainId}`, new EncryptedStore(d.store, d.keys).scope, d.store)
    this.now = d.now ?? Date.now
    this.client = new HyperliquidClient({ api: d.hlApi.replace(/\/+$/, ''), fetch: this.f })
  }

  get storeKey() {
    return `perps.v1.${this.d.chainId}`
  }
  private get cap() {
    return this.d.notionalCapUsd ?? HL_TRADING.notionalCapUsd
  }
  private get fundCfg(): PerpsFundingConfig {
    return { ...PERPS_FUNDING_DEFAULTS, ...(this.d.funding ?? {}), ...(this.endsCache ? { bridgeFeeBps: this.endsCache.feeBps } : {}) }
  }
  private get info() {
    return hyperCoreInfo(this.d.hlApi.replace(/\/+$/, ''), this.f)
  }

  // ---------------------------------------------------------------- state

  /** the state as it is now. To look at: what is to be changed is changed in `change` */
  private async read(): Promise<View> {
    const raw = await this.d.store.get(this.storeKey)
    const s: PerpsState = raw ? JSON.parse(raw) : { v: 1, book: { version: 1, mode: 'perSession', nextIndex: 0, accounts: [] }, transfers: {}, funded: {}, jobs: [] }
    const book = new HlAccountBook(this.d.keys, s.book)
    book.mode = 'perSession' // owner decision: a new one-time account per session
    return { s, book }
  }

  /**
   * One change: read the store, change, write, all under the lock of this account's state (other tabs included). `fn` cannot
   * wait for anything, and when it throws nothing is written. Resolves once the change survives a crash.
   */
  private change<T>(fn: (v: View) => T): Promise<T> {
    return withStoreLock(this.lock, async (late) => {
      const v = await this.read()
      const text = () => JSON.stringify({ ...v.s, book: v.book.toJSON() })
      const before = text()
      const r = fn(v)
      const after = text()
      if (after !== before && !late()) {
        await this.d.store.set(this.storeKey, after)
        await this.d.store.flush?.()
        this.d.onUpdate?.()
      }
      return r
    })
  }

  /** hold everything that takes USDC out of account `index` by itself (a return, a gas drop, the end of the session) */
  private moving<T>(index: number, fn: () => Promise<T>, busy: () => T | Promise<T>) {
    return withLease(`${this.lock}-move-${index}`, fn, busy)
  }

  /** the open session account in use (the one trading and funding use) */
  private active(v: View) {
    const at = (i: number) => {
      const n = (v.s.order ?? []).indexOf(i)
      return n < 0 ? Infinity : n
    }
    const open = v.book.all().filter((a) => a.purpose === 'session' && a.state === 'open').sort((a, b) => a.index - b.index)
    return open.reduce<HlAccountRecord | undefined>((best, a) => (best && at(best.index) <= at(a.index) ? best : a), undefined)
  }

  private useFirst(v: View, indexes: number[]) {
    v.s.order = [...new Set([...indexes, ...(v.s.order ?? [])])].filter((i) => v.book.record(i)?.state === 'open')
  }

  /** open account `index` again; the account in use stays in use */
  private reopen(v: View, index: number) {
    const a = this.active(v)
    v.book.reopen(index)
    if (a) this.useFirst(v, [a.index])
  }

  /** use another open account (when several hold funds) */
  async select(index: number) {
    this.invalidate()
    await this.change((v) => {
      for (const [i, x] of this.lastWorth) v.s.worth = { ...v.s.worth, [i]: x }
      if (v.book.record(index)?.state !== 'open') throw new Error('This account is not open')
      this.useFirst(v, [index])
    })
  }

  /**
   * A random transfer index for account `index` (CSPRNG, 32 bits), never a counter: two installs of the same seed (or
   * a lost store) must not re-derive the same forwarder signer, fallback, helper and note key (privacy audit #1). The
   * job record keeps it (what refund / complete / rescue need); the return note itself is found by the vault scan.
   */
  private freshTransfer(v: View, index: number): number {
    const used = new Set(v.s.jobs.filter((j) => j.accountIndex === index).map((j) => j.transferIndex))
    for (;;) {
      const t = crypto.getRandomValues(new Uint32Array(1))[0]
      if (!used.has(t)) return t
    }
  }

  /**
   * The index a NEW one-time account gets: the book's next index, skipping indexes that already have a Hyperliquid
   * ledger (used by another install of the same seed, or before a lost store; privacy audit #1). Asked through
   * hl-proxy, which sees the account anyway once it trades. Indexes stay sequential, so `recover()` still finds every
   * account by its gap scan.
   */
  private async unusedAccountIndex(book: HlAccountBook): Promise<number> {
    const first = book.toJSON().nextIndex
    let i = first
    for (let n = 0; n < FRESH_ACCOUNT_PROBES; n++, i++) {
      const ledger = await this.client.info<any[]>({ type: 'userNonFundingLedgerUpdates', user: book.account(i).address, startTime: 0 })
      if (!Array.isArray(ledger) || !ledger.length) break
    }
    if (i !== first) await this.change((v) => v.book.skipTo(i))
    return i
  }

  private job(v: View, id: string): PerpsJob {
    const j = v.s.jobs.find((x) => x.id === id)
    if (!j) throw new Error('unknown transfer')
    return j
  }

  private async jobNow(id: string): Promise<PerpsJob> {
    return this.job(await this.read(), id)
  }

  private touch(j: PerpsJob, patch: Partial<PerpsJob>) {
    return Object.assign(j, patch, { updatedAt: this.now() })
  }

  // ---------------------------------------------------------------- availability

  fundingAvailability(): { ok: true } | { ok: false; reason: string } {
    if (this.d.exclusive === false) return { ok: false, reason: 'Funding needs a browser with Web Locks and a page served over https: without them another open tab could lose track of it' }
    return this.bridgeAvailability()
  }

  private bridgeAvailability(): { ok: true } | { ok: false; reason: string } {
    if (!this.d.keeperUrl) return { ok: false, reason: 'Set the bridge keeper URL in Settings' }
    if (!this.d.deployment?.perpsBridge) return { ok: false, reason: 'The perps bridge is not deployed on this network yet' }
    if (!this.d.vault) return { ok: false, reason: this.d.vaultReason ?? 'The private balance is not available on this network' }
    if (!this.d.chain) return { ok: false, reason: 'No RPC for this network' }
    return { ok: true }
  }

  private async ends(): Promise<PerpsEnds> {
    const a = this.bridgeAvailability()
    if (!a.ok) throw new Error(a.reason)
    if (!this.endsCache) {
      const bridge = getAddress(String(this.d.deployment!.perpsBridge))
      const [codeHash, feeBps] = await Promise.all([this.d.chain!.forwarderCodeHash(bridge), this.d.chain!.feeBps(bridge)])
      this.endsCache = {
        ends: { elysiumBridge: bridge, elysiumCodeHash: codeHash, elysiumChainId: this.d.chainId, ...(this.d.deployment!.USDC ? { usdc: getAddress(String(this.d.deployment!.USDC)) } : {}) },
        feeBps,
      }
    }
    return this.endsCache.ends
  }

  // ---------------------------------------------------------------- reads

  async markets(force = false): Promise<HlMarkets> {
    // metadata + 24h contexts of every dex cost ~260 request weight (hl-proxy budget 1000/min for everyone): reload rarely
    if (!force && this.marketCache && this.now() - this.marketCache.at < 5 * MIN) return this.marketCache.m
    // one load at a time, shared by every caller; after a failed load, no new attempt for MARKETS_RETRY_MS (the last
    // good list is used meanwhile). Live 2026-12-01: concurrent callers each started a full load and failed loads were
    // never cached, so the site's perps page made ~57 loads (404 hl-proxy requests) a minute, which kept the client
    // over hl-proxy's per-client limit (429) and the account unreadable.
    if (this.marketLoad && !force) return this.marketLoad
    if (!force && this.now() - this.marketFailAt < MARKETS_RETRY_MS) {
      if (this.marketCache) return this.marketCache.m
      throw this.marketErr ?? new Error('market data unavailable, retrying shortly')
    }
    const load = (async () => {
      try {
        // pinned asset ids are checked on every load; a coin may not move between loads either (M-6)
        const m = await loadMarkets(this.client, { previous: this.marketCache?.m })
        this.marketCache = { at: this.now(), m }
        this.marketFailAt = 0
        for (const t of this.traders.values()) (t as any).markets = m // traders keep working with fresh contexts
        return m
      } catch (e) {
        this.marketFailAt = this.now()
        this.marketErr = e as Error
        // a forced reload reports its failure (e.g. data refused by the pin checks, M-6); others may use the last good list
        if (this.marketCache && !force) return this.marketCache.m
        throw e
      } finally {
        this.marketLoad = undefined
      }
    })()
    this.marketLoad = load
    return load
  }

  /**
   * Markets for the list: main perps, HIP-3 dexes with USDC collateral (stocks, commodities…) and spot pairs. `liquid`
   * keeps those with 24h volume >= `minVolume` (default $1M; perps also need the client library's open-interest floor).
   */
  async marketRows(o: { minVolume?: number; all?: boolean } = {}): Promise<MarketRow[]> {
    const m = await this.markets()
    const v = o.minVolume ?? 1_000_000
    const list = o.all
      ? m.list.filter((x) => !x.delisted && x.collateral === 'USDC')
      : filterLiquid(m.list, { perpMinDayVolumeUsd: v, spotMinDayVolumeUsd: v })
    return list.map(row).sort((a, b) => b.dayVolumeUsd - a.dayVolumeUsd)
  }

  /** mid prices of the main dex (incl. spot `@N`) and the given HIP-3 dexes */
  async mids(dexes: string[] = []): Promise<Record<string, string>> {
    const all = await Promise.all(['', ...new Set(dexes.filter(Boolean))].map((dex) =>
      this.client.info<Record<string, string>>(dex ? { type: 'allMids', dex } : { type: 'allMids' }).catch(() => ({}))))
    return Object.assign({}, ...all)
  }

  private async trader({ book }: View, index: number): Promise<HlTrader> {
    const markets = await this.markets()
    let t = this.traders.get(index)
    if (!t) {
      t = new HlTrader({ client: this.client, account: book.account(index), markets, builder: this.d.builder ? { address: this.d.builder } : null, notionalCapUsd: this.cap })
      this.traders.set(index, t)
    }
    // another tab may have traded on a dex this one does not know of
    for (const d of book.record(index)?.dexes ?? []) t.dexes.add(d)
    return t
  }

  /** the account in use, and how many other ones are open */
  async inUse(): Promise<{ address: Address; others: number } | null> {
    const v = await this.read()
    const a = this.active(v)
    return a ? { address: a.address, others: v.book.all().filter((r) => r.state === 'open' && r.index !== a.index).length } : null
  }

  /** `account`: the one the user was looking at. Another tab may have switched since: then nothing is done */
  private same(a: HlAccountRecord, account?: string): HlAccountRecord {
    if (account !== undefined && a.address.toLowerCase() !== account.toLowerCase()) {
      throw Object.assign(new Error('Another one-time account is in use now. Nothing was done: look at the account shown, then try again.'), { code: 'ACCOUNT_CHANGED' })
    }
    return a
  }

  private async activeTrader(account?: string): Promise<{ t: HlTrader; index: number }> {
    const v = await this.read()
    const a = this.active(v)
    if (!a) throw new Error('No active one-time account: fund one first')
    this.same(a, account)
    const t = await this.trader(v, a.index)
    if (!this.setupDone.has(a.index)) {
      // standard account mode + builder fee approval; idempotent, a no-op once done (Hyperliquid refuses it before funding)
      await t.setup()
      this.setupDone.add(a.index)
    }
    return { t, index: a.index }
  }

  /** perps account value of the main dex + spot USDC (credit detection before any trading) */
  private async accountUsd(address: Address): Promise<number> {
    const [ch, sp] = await Promise.all([
      this.client.info<any>({ type: 'clearinghouseState', user: address }),
      this.client.info<any>({ type: 'spotClearinghouseState', user: address }),
    ])
    const usdc = (sp?.balances ?? []).find((b: any) => b?.coin === 'USDC')
    return Number(ch?.marginSummary?.accountValue ?? 0) + Number(usdc?.total ?? 0)
  }

  /** everything the Perps screens show in one call (and advances transfers that are due) */
  async status(o: { balances?: boolean } = {}) {
    if (this.now() - this.lastTick > 8_000) await this.tick().catch(() => {})
    const v = await this.read()
    const { s, book } = v
    const a = this.active(v)
    const funded = a ? BigInt(s.funded[a.index] ?? '0') : 0n
    let summary: unknown = null
    let summaryError: string | undefined
    /** when the summary shown was read (older than now when the last read failed: `summaryStale`) */
    let summaryAt: number | undefined
    let summaryStale: true | undefined
    if (a && o.balances) {
      try {
        const x = await this.readSummary(v, a.index)
        summaryAt = this.now()
        this.lastWorth.set(a.index, { usd: x.accountValueUsd, at: summaryAt })
        this.lastSummary.set(a.index, { summary: x, at: summaryAt })
        summary = x
      } catch (e) {
        summaryError = isHlBusy(e) ? 'Hyperliquid is busy, retrying shortly' : errMsg(e)
        // a failed read (mostly hl-proxy busy) is not an empty account: the last one read is shown, marked stale
        const last = this.lastSummary.get(a.index)
        if (last) {
          summary = last.summary
          summaryAt = last.at
          summaryStale = true
        }
      }
    }
    const fa = this.fundingAvailability()
    return {
      funding: fa,
      publicNote: PERPS_PUBLIC_NOTE,
      builder: this.d.builder,
      builderFeePct: (HL_TRADING.builderFeeTenthsBps / 1000).toString(),
      notionalCapUsd: this.cap,
      accountCap: usd6(this.fundCfg.accountCap),
      nominals: this.fundCfg.nominals.map(usd6),
      active: a ? { index: a.index, address: a.address, openedAt: a.openedAt, funded: usd6(funded), headroom: usd6(this.fundCfg.accountCap > funded ? this.fundCfg.accountCap - funded : 0n), dexes: a.dexes } : null,
      nextIndex: book.toJSON().nextIndex,
      others: book.all().filter((r) => r.state !== 'returned' && r.index !== a?.index).map((r) => ({ index: r.index, address: r.address, state: r.state, ...this.worth(v, r.index) })),
      summary,
      summaryError,
      ...(summaryAt !== undefined ? { summaryAt } : {}),
      ...(summaryStale ? { summaryStale } : {}),
      jobs: [...s.jobs].sort((x, y) => y.createdAt - x.createdAt).filter((j, i) => i < 30 || !TERMINAL.has(j.stage)).map((j) => {
        const error = this.stepErrors.get(j.id) ?? j.error
        // auto: a return that was not sent yet, and is tried again without the user
        return { ...j, ...(error ? { error } : {}), actions: this.actionsFor(j, v), ...(this.nextTry(v, j) !== undefined ? { auto: true } : {}) }
      }),
    }
  }

  /** what account `index` held when this wallet last read it; nothing is asked for it */
  private worth({ s }: View, index: number): { worth?: { usd: number; at: number } } {
    const [a, b] = [this.lastWorth.get(index), s.worth?.[index]]
    const worth = a && b ? (a.at >= b.at ? a : b) : a ?? b
    return worth ? { worth } : {}
  }

  async summary() {
    const { t } = await this.activeTrader()
    return t.summary()
  }

  /**
   * The summary an open page shows: balances read now, open orders reused for ORDERS_TTL_MS unless the positions or
   * balances moved since they were read (then they are read again, and the fills are due too). See ORDERS_TTL_MS.
   */
  private async readSummary(v: View, index: number): Promise<HlAccountSummary> {
    const gen = this.slowGen
    const t = await this.trader(v, index)
    const c = { ...this.slow.get(index) }
    const reuse = c.orders && this.now() - c.orders.at < ORDERS_TTL_MS ? c.orders.list : undefined
    let x = await t.summary(reuse ? { openOrders: reuse } : {})
    let shape = shapeOf(x)
    if (reuse && c.shape !== undefined && c.shape !== shape) {
      x = await t.summary()
      shape = shapeOf(x)
    }
    if (c.shape !== undefined && c.shape !== shape) c.fills = undefined
    if (!reuse || x.openOrders !== reuse) c.orders = { list: x.openOrders, at: this.now() }
    c.shape = shape
    // an action since this read began: what it read may be from before the action
    if (gen === this.slowGen) this.slow.set(index, c)
    return x
  }

  /** an action of this wallet: open orders and fills are read again by the next refresh */
  private invalidate() {
    this.slowGen++
    this.slow.clear()
  }

  /** an action that a refused read (hl-proxy busy / rate limit) stopped says so plainly; the cache is dropped either way */
  private async acting<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      if (isHlBusy(e)) throw Object.assign(new Error(busyText(what)), { code: 'HL_BUSY' })
      throw e
    } finally {
      this.invalidate()
    }
  }

  // ---------------------------------------------------------------- spot (same one-time account, hlSpot.ts)

  /** display name of a market ('@107' -> 'HYPE/USDC'), from the pinned market list; undefined when unknown */
  async marketName(coin: string): Promise<string | undefined> {
    return (await this.markets()).find(coin)?.name
  }

  /** Hyperliquid spot pairs quoted in USDC (liquid: 24h volume >= `minVolume`, default $1M), most traded first */
  async spotMarkets(o: { minVolume?: number; all?: boolean } = {}): Promise<MarketRow[]> {
    return (await this.marketRows(o)).filter((r) => r.kind === 'spot' && r.collateral === 'USDC')
  }

  /**
   * The spot side of the active account: USDC (spot + what a buy can pull from perps), token balances with their USDC
   * market, resting spot orders, plus what the funding / return controls need (from status()).
   */
  async spotState(): Promise<HlSpotView & { funding: { ok: true } | { ok: false; reason: string }; publicNote: string; nominals: string[]; headroom: string | null; error?: string }> {
    const st = await this.status({ balances: true })
    const m = st.summary ? await this.markets().catch(() => null) : null
    const view = spotView(st.summary as Parameters<typeof spotView>[0], {
      account: st.active?.address ?? null,
      notionalCapUsd: st.notionalCapUsd,
      pairOf: (token) => m?.spotPairOf(token)?.coin,
      ...(m ? { isSpot: (coin: string) => m.find(coin)?.kind === 'spot' } : {}),
    })
    return {
      ...view, funding: st.funding, publicNote: st.publicNote, nominals: st.nominals, headroom: st.active?.headroom ?? null,
      ...(st.summaryError ? { error: st.summaryError } : {}),
    }
  }

  /**
   * A spot order (market = IOC limit at mid ± slippage, limit = GTC by default) from the active account, signed like
   * every order (pins, price vs mark, notional cap, builder code). Spot-only checks first (checkSpotOrder): no
   * leverage / TP / SL / reduce-only, sells sized in tokens and never above the free balance. A buy moves the USDC it
   * needs from the perps balance to the spot balance (usdClassTransfer) before it is placed.
   */
  async spotOrder(r: OrderRequest, account?: string) {
    return this.acting('placed', () => this.spotOrderNow(r, account))
  }

  private async spotOrderNow(r: OrderRequest, account?: string) {
    const { t } = await this.activeTrader(account)
    const m = t.market(r.coin)
    let freeBase = 0
    let px: number | undefined
    if (m.kind === 'spot' && r.side === 'sell') {
      const bal = (await t.spotBalances()).find((b) => b.coin === m.base)
      freeBase = bal ? Math.max(0, bal.total - bal.hold) : 0
      if (r.sizeIn === 'usd') px = r.type === 'limit' ? positiveNumber(r.price, 'limit price') : await t.mid(m.coin)
    }
    return this.order(checkSpotOrder(r, m, { freeBase, px }), t.address)
  }

  // ---------------------------------------------------------------- HIP-4 outcomes (same one-time account, docs/PREDICT-HIP4.md)

  /**
   * The live outcome markets (`outcomeMeta` + `outcomeTemplates`), at most every OUTCOMES_TTL_MS, one load at a time.
   * After a failed load the last good list is used. Titles come from Hyperliquid's data through our proxy.
   */
  async outcomeCatalog(force = false): Promise<OutcomeCatalog> {
    if (!force && this.outcomeCache && this.now() - this.outcomeCache.at < OUTCOMES_TTL_MS) return this.outcomeCache.cat
    if (this.outcomeLoad) return this.outcomeLoad
    const load = (async () => {
      try {
        const cat = await loadOutcomeCatalog(this.client)
        this.outcomeCache = { at: this.now(), cat }
        return cat
      } catch (e) {
        if (this.outcomeCache && !force) return this.outcomeCache.cat
        throw e
      } finally {
        this.outcomeLoad = undefined
      }
    })()
    this.outcomeLoad = load
    return load
  }

  /** 'BTC at or above 47,468 on Dec 13, 2026 06:00 UTC? · Yes' for a `#…` coin, from the wallet's own catalog */
  async outcomeName(coin: string): Promise<string | undefined> {
    return outcomeLabel(await this.outcomeCatalog(), coin) ?? undefined
  }

  /**
   * Check an outcome order without signing anything (what the approval shows): a live USDC market of the catalog,
   * whole shares, the price (market: the mid checked against the mark; limit: on the grid), the $10 minimum for buys,
   * the free shares for sells. Uses the active account's balances for sells.
   */
  async outcomePreview(r: OutcomeOrderRequest, account?: string): Promise<OutcomeOrderPlan> {
    const { t } = await this.activeTrader(account)
    const cat = await this.outcomeCatalog()
    const freeShares = r.side === 'sell' ? await freeOutcomeShares(t, r.coin) : undefined
    return planOutcomeOrder(this.client, cat, outcomeInput(r), { freeShares, minOrderUsd: t.minOrderUsd, slippage: t.slippage })
  }

  /**
   * Buy or sell shares of one outcome side from the active account, under the account's trading lease. A buy first
   * moves the USDC it needs at its limit price from the perps balance to the spot balance (standard account mode),
   * then counts towards the account's notional cap like a spot buy. Signed by the account; builder code attached.
   */
  async outcomeOrder(r: OutcomeOrderRequest, account?: string, approved?: { price: string }): Promise<{ entry: any; coin: string; name: string; plan: OutcomeOrderPlan }> {
    return this.acting('placed', async () => {
      const { t, index } = await this.activeTrader(account)
      const cat = await this.outcomeCatalog()
      // re-planned below with fresh prices: never worse than the price the user approved (planOutcomeOrder caps it)
      const input = { ...outcomeInput(r), ...(approved ? { approvedPrice: approved.price } : {}) }
      return this.tradeLease(index, { adds: r.side === 'buy' }, async () => {
        const freeShares = r.side === 'sell' ? await freeOutcomeShares(t, r.coin) : undefined
        const plan = await planOutcomeOrder(this.client, cat, input, { freeShares, minOrderUsd: t.minOrderUsd, slippage: t.slippage })
        if (plan.isBuy) await this.outcomeCollateral(t, plan.shares * Number(plan.price))
        try {
          const placed = await placeOutcomeOrder(t, cat, input, { plan })
          return { entry: placed.entry, coin: plan.side.coin, name: `${plan.info.fullTitle} · ${plan.side.name}`, plan }
        } catch (e) {
          throw this.capError(e)
        }
      })
    })
  }

  /** cancel a resting outcome order of the active account */
  async outcomeCancel(coin: string, oid: number) {
    return this.acting('cancelled', async () => cancelOutcomeOrder((await this.activeTrader()).t, coin, Number(oid)))
  }

  /** the active account's outcome positions (from its spot balances), named from the catalog, valued at the mids */
  async outcomePositions(): Promise<OutcomePosition[]> {
    const st = await this.status({ balances: true })
    const spot = ((st.summary as HlAccountSummary | null)?.spot ?? []) as HlAccountSummary['spot']
    if (!spot.some((b) => b.coin.startsWith('+'))) return []
    const [cat, mids] = await Promise.all([this.outcomeCatalog().catch(() => null), this.mids()])
    return outcomePositions(spot.map((b) => ({ coin: b.coin, total: b.total, hold: b.hold, entryNtl: b.entryNtl })), cat, mids)
  }

  /** a buy pays from the spot balance: move what is missing (at the limit price, + 1 cent) from the main perps balance */
  private async outcomeCollateral(t: HlTrader, cost: number) {
    // the builder fee of an outcome BUY is charged in USDC on top of the cost (HIP-4 docs: builder codes), best-effort
    // by Hyperliquid: keep it on the spot balance too (0.05 % covers our 0.025 %), plus a cent for rounding
    const need = cost * 1.0005 + 0.01
    const usdc = (await t.spotBalances()).find((b) => b.coin === 'USDC')
    const free = usdc ? usdc.total - usdc.hold : 0
    if (free >= need) return
    const main = await t.perpBalance('')
    const move = Math.min(Math.ceil((need - free) * 100) / 100, Math.floor(main.withdrawable * 100) / 100)
    if (!(move > 0)) throw new Error('Not enough USDC on the trading account for this buy: fund it from your private balance first')
    await t.usdClassTransfer(usdAmount(move), false)
  }

  /**
   * The active account's last 50 fills. Read again at most every FILLS_TTL_MS, sooner after an action or when the
   * positions moved (see ORDERS_TTL_MS); when a read fails, the last list read is returned.
   */
  async fills(): Promise<PerpsFill[]> {
    const v = await this.read()
    const a = this.active(v)
    if (!a) return []
    const gen = this.slowGen
    const cached = this.slow.get(a.index)?.fills
    if (cached && this.now() - cached.at < FILLS_TTL_MS) return cached.list
    let list: PerpsFill[]
    try {
      const t = await this.trader(v, a.index)
      const m = await this.markets()
      const fills: any[] = await t.fills()
      list = fills.sort((x, y) => Number(y.time) - Number(x.time)).slice(0, 50).map((x) => ({
        coin: x.coin, name: m.find(x.coin)?.name ?? x.coin, side: x.side === 'B' ? 'buy' as const : 'sell' as const, px: Number(x.px), sz: Number(x.sz),
        time: Number(x.time), fee: Number(x.fee ?? 0), builderFee: Number(x.builderFee ?? 0), closedPnl: Number(x.closedPnl ?? 0), dir: x.dir ?? '',
      }))
    } catch (e) {
      const last = cached?.list ?? this.lastFills.get(a.index)
      if (last) return last
      throw e
    }
    this.lastFills.set(a.index, list)
    if (gen === this.slowGen) this.slow.set(a.index, { ...this.slow.get(a.index), fills: { list, at: this.now() } })
    return list
  }

  // ---------------------------------------------------------------- funding

  /**
   * Plan and quote one standard funding of the active account (or a new one), WITHOUT committing anything: the cost
   * breakdown is shown before the user confirms with `fund(id)`.
   */
  async fundQuote(amountUsdc: string) {
    const fa = this.fundingAvailability()
    if (!fa.ok) throw new Error(fa.reason)
    const ends = await this.ends()
    const cfg = this.fundCfg
    const amount = parseUnits(String(amountUsdc).trim(), 6)
    if (!cfg.nominals.includes(amount)) throw new Error(`Choose a standard amount: ${cfg.nominals.map(usd6).join(' / ')} USDC`)
    const v = await this.read()
    const a = this.active(v)
    const index = a?.index ?? (await this.unusedAccountIndex(v.book))
    const funded = BigInt(v.s.funded[index] ?? '0')
    if (a && amount > cfg.accountCap - funded) throw this.overCap(funded)
    const transferIndex = this.freshTransfer(v, index)
    // Relay's quote to an account that does not exist on HyperCore yet is lower by Hyperliquid's new-account fee;
    // a top-up of an account that exists keeps the full floor (the fee is allowed for only when it is due)
    const newAccount = !a || !(v.s.live?.[index] || (await this.accountUsd(a.address).catch(() => 0)) > 0)
    const plan = planPerpsFunding(this.d.keys, ends, { accountIndex: index, transferIndex, amount, now: Math.floor(this.now() / 1000), fundedSoFar: funded, newAccount, config: cfg })
    const raw = await fetchPerpsQuote(perpsFundingQuoteRequest(plan), { proxyUrl: this.d.keeperUrl, fetch: this.f })
    const q = checkPerpsFundingQuote(raw, plan) // throws on anything we did not plan (the quote proxy is not trusted)
    const c = perpsFundingCosts(plan, q, cfg.bridgeFeeBps)
    const whype = this.d.deployment?.WHYPE ? getAddress(String(this.d.deployment.WHYPE)) : undefined
    const gas = whype ? await this.d.vault!.fee(whype, 'swap').catch(() => null) : null
    const costs = {
      amount: usd6(amount), vaultOutflow: usd6(c.vaultOutflow), bridgeFee: usd6(c.bridgeFee), keeperFee: usd6(c.keeperFee),
      relayFee: usd6(c.relayFee), expectedCredit: usd6(c.expectedCredit), minCredit: usd6(q.minOut8 / 100n),
      bridgeFeePct: (Number(cfg.bridgeFeeBps) / 100).toString(), ...(gas !== null ? { relayerGasWhype: formatUnits(gas, 18) } : {}),
    }
    const id = rid()
    this.quotes.set(id, { plan, q, at: this.now(), isNew: !a, costs })
    return { id, accountIndex: index, account: plan.account, newAccount: !a, expiresAt: this.now() + QUOTE_TTL_MS, costs }
  }

  private overCap(funded: bigint) {
    const cap = this.fundCfg.accountCap
    return new Error(`This account can take ${usd6(cap > funded ? cap - funded : 0n)} USDC more (cap ${usd6(cap)} per account). End the session to start a new account.`)
  }

  /**
   * Confirm a quote: the transfer is put on record, then the keeper job (it waits for the money), then the private vault
   * transaction. `since`: when the user asked for it (unix ms, default: now), see the client library's SendOptions
   */
  async fund(quoteId: string, o: { since?: number } = {}) {
    const since = o.since ?? Date.now()
    const x = this.quotes.get(quoteId)
    if (!x || this.now() - x.at > QUOTE_TTL_MS) throw new Error('This quote expired. Get a new quote.')
    this.quotes.delete(quoteId)
    const fa = this.fundingAvailability()
    if (!fa.ok) throw new Error(fa.reason)
    const { plan, q } = x
    const baseline = await this.accountUsd(plan.account).catch(() => 0)
    const nowMs = this.now()
    const job: PerpsJob = {
      id: rid(), kind: 'fund', accountIndex: plan.accountIndex, account: plan.account, transferIndex: plan.transferIndex,
      amount: plan.amount.toString(), stage: 'submitting', createdAt: nowMs, updatedAt: nowMs, plannedAt: Number(plan.out.deadline) - this.fundCfg.forwardWindow,
      forwarder: plan.outAddress, deadline: Number(plan.out.deadline), helper: plan.keys.helper.address, fallback: plan.keys.fallback.address,
      minArrival: (q.minOut8 / 100n).toString(), expected: (q.expectedOut8 / 100n).toString(), baseline: String(baseline), costs: x.costs,
      struct: jsonStruct(plan.out), sinkData: plan.outSinkData,
    }
    return withLease(this.fundLease(job), () => this.fundNow(job, x, since), () => {
      throw new Error('This funding is already under way')
    })
  }

  /** held from before the transfer is on record until it is known what became of the payment */
  private fundLease(j: PerpsJob) {
    return `${this.lock}-fund-${j.id}`
  }

  private async fundNow(job: PerpsJob, { plan, q, isNew }: { plan: PerpsFundingPlan; q: CheckedFundingQuote; isNew: boolean }, since: number): Promise<PerpsJob> {
    const index = plan.accountIndex
    // on record before anything leaves: the random transfer index is the only way to a refund
    await this.change((v) => {
      if (isNew) {
        if (this.active(v)) throw new Error('An account was opened meanwhile. Get a new quote.')
        if (v.book.toJSON().nextIndex !== index) throw new Error('The quote is outdated. Get a new quote.')
        v.book.forTrade()
      } else if (this.active(v)?.index !== index) throw new Error('The quote is outdated. Get a new quote.')
      if (v.s.jobs.some((j) => j.accountIndex === index && j.transferIndex === plan.transferIndex)) throw new Error('The quote is outdated. Get a new quote.')
      // with what other tabs are paying in right now
      const coming = BigInt(v.s.funded[index] ?? '0') + sum(v.s.jobs.filter((j) => j.kind === 'fund' && j.accountIndex === index && j.stage === 'submitting'))
      if (coming + plan.amount > this.fundCfg.accountCap) throw this.overCap(coming)
      v.s.jobs.push(job)
    })
    try {
      const sig = await signPerpsFunding(plan, q)
      // the keeper forwards only once the Out forwarder holds the money, at a random later time (15-300 s)
      await this.keeperPost('/v1/jobs', perpsFundingKeeperJob(plan, q, sig, Math.floor(job.createdAt / 1000) + randomDelaySec(15, 300)))
      if ((await this.read()).s.jobs.find((x) => x.id === job.id)?.stage !== 'submitting') throw new Error('its record was changed by another tab')
    } catch (e) {
      const error = `Nothing left your private balance: ${errMsg(e)}`
      await this.change((v) => {
        const x = v.s.jobs.find((y) => y.id === job.id)
        if (x) this.touch(x, { stage: 'failed', error })
      })
      throw new Error(error)
    }
    let hash: Hex
    try {
      hash = await this.d.vault!.spendToAdapter(plan.out.token, plan.vaultAmount, plan.elysiumBridge, plan.adapterData, { repeatOf: plan.account, since })
    } catch (e) {
      const error = errMsg(e)
      // tick() watches the Out forwarder until its deadline (also when this write fails: see `interrupted`)
      await this.change((v) => {
        const x = this.onRecord(v, job)
        if (x.stage === 'submitting') this.touch(x, { stage: 'vault-error', error })
      }).catch(() => {})
      // it may still go through (the job keeps watching), or the try before it (or another tab's) did: not "failed"
      const code = (e as { code?: unknown })?.code
      if (code === 'OUTCOME_UNKNOWN' || code === 'EARLIER_LANDED' || code === 'MADE_ELSEWHERE') throw e
      throw Object.assign(new Error(`The private payment failed: ${error}`), code === undefined ? {} : { code })
    }
    return this.change((v) => {
      const x = this.onRecord(v, job)
      if (x.stage === 'submitting' || x.stage === 'vault-error' || x.stage === 'failed') {
        this.addFunded(v, x)
        this.touch(x, { stage: 'vault-sent', error: undefined })
      }
      x.vaultTx = hash
      return structuredClone(x)
      // paid, whatever the store says: the record is still 'submitting', and tick() finds the money at the forwarder
    }).catch(() => ({ ...job, stage: 'vault-sent' as const, vaultTx: hash }))
  }

  /** `job` in the store; put back, with its account, when a page of an older version wrote over it */
  private onRecord(v: View, job: PerpsJob): PerpsJob {
    let x = v.s.jobs.find((y) => y.id === job.id)
    if (!x) v.s.jobs.push((x = { ...job }))
    if (!v.book.record(job.accountIndex)) this.addAccounts(v, [{ index: job.accountIndex, address: job.account, purpose: 'session', dexes: [], openedAt: job.createdAt, state: 'open' }])
    return x
  }

  private addAccounts(v: View, add: HlAccountRecord[], next = 0) {
    const cur = v.book.toJSON()
    const accounts = [...cur.accounts, ...add].sort((a, b) => a.index - b.index)
    v.book = new HlAccountBook(this.d.keys, { ...cur, nextIndex: Math.max(cur.nextIndex, next, ...add.map((a) => a.index + 1)), accounts })
  }

  /** the payment of a funding is at its forwarder: it counts for the account's cap */
  private addFunded(v: View, j: PerpsJob) {
    v.s.funded[j.accountIndex] = (BigInt(v.s.funded[j.accountIndex] ?? '0') + BigInt(j.amount)).toString()
  }

  // ---------------------------------------------------------------- trading

  /**
   * Resolve an order request: the market (asset id checked against the pins, HlTrader.market), the reference price
   * (market: the mid, refused when > 5 % from Hyperliquid's mark / oracle price; limit: the user's price) and the size.
   */
  private async prepareOrder(r: OrderRequest, t: HlTrader) {
    const m = t.market(r.coin)
    let px: number
    let ctx: { markPx: number; oraclePx: number | null }
    if (r.type === 'limit') {
      px = positiveNumber(r.price, 'limit price')
      ctx = await t.assetContext(m.coin) // also re-checks that the asset id still names this coin
    } else {
      px = await t.mid(m.coin)
      ctx = await t.checkReferencePrice(m.coin, px)
    }
    const typed = positiveNumber(r.size, 'size')
    const size = r.sizeIn === 'usd' ? typed / px : typed
    return { m, px, size, ctx }
  }

  private capError(e: unknown): unknown {
    if (e instanceof NotionalCapError) {
      return new Error(`Notional cap: this order would take the account to $${(e.currentUsd + e.addedUsd).toFixed(2)} of exposure, above the $${e.capUsd.toLocaleString('en-US')} limit per one-time account. Reduce the size or close a position first.`)
    }
    return e
  }

  /**
   * Step 1 of the order ticket: everything the confirmation shows (market name, asset id, price, size, notional),
   * checked like the order itself (pins, price vs mark / oracle, notional cap) but nothing is signed.
   * `confirmOrder(id)` then places exactly this order.
   */
  async orderPreview(r: OrderRequest, account?: string): Promise<OrderPreview> {
    return this.acting('placed', () => this.previewNow(r, account))
  }

  private async previewNow(r: OrderRequest, account?: string): Promise<OrderPreview> {
    const { t, index } = await this.activeTrader(account)
    const { m, px, size, ctx } = await this.prepareOrder(r, t)
    const lots = lotSize(size, m.szDecimals)
    const reduceOnly = !!r.reduceOnly
    if (!reduceOnly) {
      try {
        await t.checkCap(m, r.side === 'buy', Number(lots), px)
      } catch (e) {
        throw this.capError(e)
      }
    }
    const slip = r.type === 'market' ? (r.slippage ?? t.slippage) : null
    const isPerp = m.kind === 'perp'
    const p: OrderPreview = {
      id: rid(), expiresAt: this.now() + ORDER_PREVIEW_TTL_MS, coin: m.coin, name: m.name, kind: m.kind, dex: m.dex, assetId: m.assetId,
      side: r.side, type: r.type, reduceOnly, price: px, worstPrice: slip === null ? px : px * (r.side === 'buy' ? 1 + slip : 1 - slip), slippage: slip,
      markPx: ctx.markPx, oraclePx: ctx.oraclePx, size: lots, notional: Number(lots) * px,
      ...(isPerp && r.leverage && !reduceOnly ? { leverage: Math.min(Math.max(1, Math.round(r.leverage)), m.maxLeverage), marginMode: r.marginMode === 'isolated' || m.isolatedOnly ? 'isolated' as const : 'cross' as const } : {}),
      ...(isPerp && r.tp ? { tp: r.tp } : {}), ...(isPerp && r.sl ? { sl: r.sl } : {}),
    }
    for (const [k, v] of this.previews) if (this.now() - v.at > ORDER_PREVIEW_TTL_MS) this.previews.delete(k)
    this.previews.set(p.id, { r, p, index, at: this.now() })
    return p
  }

  /** Step 2: place the order the user confirmed (same market, size and reference price; checked again before signing) */
  async confirmOrder(id: string) {
    return this.acting('placed', () => this.confirmNow(id))
  }

  private async confirmNow(id: string) {
    const x = this.previews.get(id)
    if (!x || this.now() - x.at > ORDER_PREVIEW_TTL_MS) throw new Error('This order confirmation expired. Review the order again.')
    this.previews.delete(id)
    const { t, index } = await this.activeTrader()
    if (index !== x.index) throw new Error('The session account changed. Review the order again.')
    const m = t.market(x.p.coin)
    if (m.assetId !== x.p.assetId) throw new Error('The market changed. Review the order again.')
    return this.placeOrder(x.r, t, index, m, x.p.price, Number(x.p.size))
  }

  /** place an order in one step (no confirmation; API / tests) */
  async order(r: OrderRequest, account?: string) {
    return this.acting('placed', async () => {
      const { t, index } = await this.activeTrader(account)
      const { m, px, size } = await this.prepareOrder(r, t)
      return this.placeOrder(r, t, index, m, px, size)
    })
  }

  /** orders share the account's trading lease; the end of the session needs it alone (no order may land on a closed account) */
  private placeOrder(r: OrderRequest, t: HlTrader, index: number, m: HlMarket, px: number, size: number) {
    return this.tradeLease(index, { dex: m.dex, adds: !r.reduceOnly }, () => this.placeNow(r, t, m, px, size))
  }

  /**
   * Run `fn` (an order) under the account's shared trading lease, once the account is on record as open. `dex`: noted on
   * the record first (a dex the account has no record of would not be closed at the end of the session); `adds`: the
   * order adds exposure, so a return that could not be sent waits for the user again.
   */
  private tradeLease<T>(index: number, o: { dex?: string; adds: boolean }, fn: () => Promise<T>): Promise<T> {
    return withLease(`${this.lock}-trade-${index}`, async () => {
      const open = await this.change((v) => {
        if (o.dex) v.book.noteDexes(index, [o.dex])
        if (v.book.record(index)?.state !== 'open') return false
        if (o.adds) for (const j of v.s.jobs) if (j.accountIndex === index && this.nextTry(v, j) !== undefined) this.touch(j, { retryAt: undefined })
        return true
      })
      if (!open) throw new Error('This session was ended. Nothing was placed.')
      return fn()
    }, () => {
      throw new Error('This session is being ended. Nothing was placed.')
    }, { shared: true })
  }

  private async placeNow(r: OrderRequest, t: HlTrader, m: HlMarket, px: number, size: number) {
    const isPerp = m.kind === 'perp'
    const reduceOnly = !!r.reduceOnly
    if (isPerp && r.leverage && !reduceOnly) {
      const mode = r.marginMode === 'isolated' || m.isolatedOnly ? 'isolated' : 'cross'
      const lev = Math.min(Math.max(1, Math.round(r.leverage)), m.maxLeverage)
      await t.setLeverage(m.coin, lev, mode) // every time: another tab may have set another one since
    }
    if (!reduceOnly) await this.ensureCollateral(t, m, size * px, r.leverage ?? 1, r.side, r.slippage)
    try {
      const placed = await t.order({
        coin: m.coin, side: r.side, size, type: r.type, ...(r.type === 'limit' ? { price: px, tif: r.tif ?? 'Gtc' } : {}),
        reduceOnly, ...(r.slippage ? { slippage: r.slippage } : {}),
        ...(isPerp && r.tp ? { tp: { triggerPx: positiveNumber(r.tp, 'take-profit price') } } : {}),
        ...(isPerp && r.sl ? { sl: { triggerPx: positiveNumber(r.sl, 'stop-loss price') } } : {}),
        ...(r.type === 'market' ? { refPx: px } : {}),
      })
      return { entry: placed.entry, tp: placed.tp, sl: placed.sl, coin: m.coin, name: m.name }
    } catch (e) {
      throw this.capError(e)
    }
  }

  /**
   * Standard account mode keeps balances apart: a HIP-3 dex needs its own margin (moved from the main perps balance)
   * and a spot buy needs USDC in the spot balance.
   */
  private async ensureCollateral(t: HlTrader, m: HlMarket, notional: number, leverage: number, side: 'buy' | 'sell', slippage?: number) {
    if (m.kind === 'perp' && !m.dex) {
      // the account is shared with spot: USDC from spot sells sits on the spot balance; margin comes from the main
      // perps balance, so free spot USDC is moved up when the perps balance is short (nothing to do otherwise)
      const need = notional / Math.max(1, leverage) * 1.05 + 1
      const main = await t.perpBalance('')
      if (main.withdrawable >= need) return
      await this.spotToPerps(t, need - main.withdrawable)
    } else if (m.kind === 'perp' && m.dex) {
      const need = notional / Math.max(1, leverage) * 1.05 + 1
      const dex = await t.perpBalance(m.dex)
      if (dex.withdrawable >= need) return
      let main = await t.perpBalance('')
      if (main.withdrawable < need - dex.withdrawable && (await this.spotToPerps(t, need - dex.withdrawable - main.withdrawable))) main = await t.perpBalance('')
      const move = Math.min(Math.ceil((need - dex.withdrawable) * 100) / 100, Math.floor(main.withdrawable * 100) / 100)
      if (!(move > 0)) throw new Error(`No free USDC on the main perps balance to use as margin on the ${m.dex} dex`)
      await t.moveCollateral('', m.dex, usdAmount(move))
    } else if (m.kind === 'spot' && side === 'buy') {
      const need = notional * (1 + (slippage ?? t.slippage)) + 0.01
      const usdc = (await t.spotBalances()).find((b) => b.coin === 'USDC')
      const free = usdc ? usdc.total - usdc.hold : 0
      if (free >= need) return
      const main = await t.perpBalance('')
      const move = Math.min(Math.ceil((need - free) * 100) / 100, Math.floor(main.withdrawable * 100) / 100)
      if (!(move > 0)) throw new Error('No free USDC on the perps balance to pay for this spot buy')
      await t.usdClassTransfer(usdAmount(move), false)
    }
  }

  /** move up to `short` USD (rounded up to the cent) of free spot USDC to the main perps balance; false when there is none */
  private async spotToPerps(t: HlTrader, short: number): Promise<boolean> {
    const usdc = (await t.spotBalances()).find((b) => b.coin === 'USDC')
    const free = usdc ? usdc.total - usdc.hold : 0
    const move = Math.min(Math.ceil(short * 100) / 100, Math.floor(free * 100) / 100)
    if (!(move > 0)) return false
    await t.usdClassTransfer(usdAmount(move), true)
    return true
  }

  async cancel(coin: string, oid: number) {
    return this.acting('cancelled', async () => (await this.activeTrader()).t.cancel(coin, Number(oid)))
  }

  async cancelAll() {
    return this.acting('cancelled', async () => (await this.activeTrader()).t.cancelAll())
  }

  async closePosition(coin: string, size?: number, account?: string) {
    return this.acting('closed', async () => (await this.activeTrader(account)).t.closePosition(coin, size ? { size } : {}))
  }

  // ---------------------------------------------------------------- return to the vault

  private newReturnJob(v: View, index: number, amount: bigint, timing: 'now' | 'private'): PerpsJob {
    const nowMs = this.now()
    const j: PerpsJob = {
      id: rid(), kind: 'return', accountIndex: index, account: v.book.record(index)!.address, transferIndex: this.freshTransfer(v, index), amount: amount.toString(),
      stage: 'scheduled', createdAt: nowMs, updatedAt: nowMs,
      notBefore: timing === 'now' ? nowMs : schedulePerpsReturn({ now: nowMs, config: this.d.returnDelay ? { returnDelay: this.d.returnDelay } : undefined }),
    }
    v.s.jobs.push(j)
    return j
  }

  /**
   * Return `amount` USDC (partial) from an account to the vault. `timing: 'private'` (default) sends it at a random
   * time 5-60 min later (PERPS-A.md 5); 'now' sends it at once. The account keeps trading.
   */
  async returnFunds(o: { amount: string; timing?: 'now' | 'private'; index?: number; account?: string }) {
    try {
      return await this.returnFundsNow(o)
    } finally {
      this.invalidate()
    }
  }

  private async returnFundsNow(o: { amount: string; timing?: 'now' | 'private'; index?: number; account?: string }) {
    const v = await this.read()
    const index = o.index ?? this.active(v)?.index
    const rec = index === undefined ? undefined : v.book.record(index)
    if (!rec || rec.state === 'returned') throw new Error('No account to return from')
    this.same(rec, o.account)
    const amount = parseUnits(String(o.amount).trim().replace(/,/g, ''), 6)
    if (amount < U) throw new Error('Return at least 1 USDC')
    // what waits now may leave while the balance is read: it counts as reserved either way
    const waiting = this.pending(v, rec.index).map((j) => j.id)
    const bal = await perpsAccountBalance(this.info, rec.address)
    const job = await this.change((now) => {
      if ((now.book.record(rec.index)?.state ?? 'returned') === 'returned') throw new Error('No account to return from')
      const waits = new Set([...waiting, ...this.pending(now, rec.index).map((j) => j.id)])
      const free = bal.perps + bal.spot - sum(now.s.jobs.filter((j) => waits.has(j.id)))
      if (free < amount) throw new Error(`Only ${usd6(free > 0n ? free : 0n)} USDC can be returned now (the rest is margin in use or already on its way)`)
      return structuredClone(this.newReturnJob(now, rec.index, amount, o.timing ?? 'private'))
    })
    return this.sendIfDue(job)
  }

  private async sendIfDue(job: PerpsJob): Promise<PerpsJob> {
    if (job.notBefore! <= this.now()) await this.sendReturn(job).catch(() => {})
    return this.jobNow(job.id)
  }

  /** returns of an account that have not left it yet, and will without the user */
  private pending(v: View, index: number) {
    return v.s.jobs.filter((j) => j.kind === 'return' && j.accountIndex === index && (j.stage === 'scheduled' || j.stage === 'sending' || this.nextTry(v, j) !== undefined))
  }

  /**
   * When a return that failed is tried again without the user: only one of which nothing was handed to Hyperliquid. The USDC of
   * an ended session always goes home (its account is not shown any more); see RETRY_OPEN_MS for the others.
   */
  private nextTry(v: View, j: PerpsJob): number | undefined {
    if (j.kind !== 'return' || j.stage !== 'retry' || j.submitted || this.successor(v, j)) return undefined
    return v.book.record(j.accountIndex)?.state === 'closing' ? j.retryAt ?? 0 : j.retryAt
  }

  /** when the USDC of return `j` left its account, from Hyperliquid's ledger; undefined: it did not */
  private async leftAt(j: PerpsJob): Promise<number | undefined> {
    const same = (a: unknown, b: string) => String(a ?? '').toLowerCase() === b.toLowerCase()
    const rows = await this.client.info<any[]>({ type: 'userNonFundingLedgerUpdates', user: j.account, startTime: Math.max(0, j.createdAt - MIN) })
    if (!Array.isArray(rows)) throw new Error('Hyperliquid: no account history')
    const out = rows.filter(({ delta: d }) => same(d?.user, j.account) && same(d?.destination, HYPERCORE.relayDepository))
    if (j.nonce !== undefined) return out.find((e) => Number(e.delta.nonce) === j.nonce)?.time
    // written by an older version, which kept no nonce: one of this amount that no other return accounts for
    const others = (await this.read()).s.jobs.filter((x) => x.kind === 'return' && x.id !== j.id && x.accountIndex === j.accountIndex && x.amount === j.amount && x.stage !== 'retry' && (x.sentAt ?? 0) >= j.createdAt - MIN)
    const fits = out.filter((e) => Number(e.delta.amount) === Number(usd6(BigInt(j.amount))) && !others.some((x) => x.nonce === Number(e.delta.nonce)))
    return fits.length > others.filter((x) => x.nonce === undefined).length ? fits.at(-1)!.time : undefined
  }

  private went(j: PerpsJob, at: number): PerpsJob {
    return { ...j, stage: 'sent', sentAt: at, submitted: undefined, error: undefined }
  }

  /**
   * End the session: cancel every order, close every position, sell spot tokens, gather the USDC and return it all
   * (privately timed unless 'now'). Without another open account, the next funding uses a fresh one.
   */
  async endSession(o: { timing?: 'now' | 'private'; account?: string } = {}) {
    try {
      return await this.endSessionNow(o)
    } finally {
      this.invalidate()
    }
  }

  private async endSessionNow(o: { timing?: 'now' | 'private'; account?: string } = {}) {
    const a = this.active(await this.read())
    if (!a) throw new Error('No active session')
    this.same(a, o.account)
    const busy = (what: string) => () => {
      throw new Error(`${what} (maybe in another tab). Try again in a moment.`)
    }
    const { job, ...result } = await withLease(
      `${this.lock}-trade-${a.index}`,
      () => this.moving(a.index, () => this.closeSession(a.index, o.timing ?? 'private'), busy('USDC of this account is being moved')),
      busy('An order is being placed, or the session is being ended'),
    )
    return { ...result, job: job ? await this.sendIfDue(job) : undefined }
  }

  private async closeSession(index: number, timing: 'now' | 'private') {
    const check = (v: View) => {
      if (v.book.record(index)?.state !== 'open') throw new Error('This session was ended in another tab.')
      if (v.s.jobs.some((j) => j.kind === 'fund' && j.accountIndex === index && !TERMINAL.has(j.stage) && j.stage !== 'stuck')) {
        throw new Error('A funding of this account is still on its way. Wait until it is credited.')
      }
    }
    const v = await this.read()
    check(v)
    // nobody else sends from this account now: what is still 'sending' was interrupted, and may have left already
    for (const j of v.s.jobs) if (j.kind === 'return' && j.accountIndex === index && j.stage === 'sending') await this.interruptedReturn(j)
    const t = await this.trader(v, index)
    await this.findDexes(t)
    const report = await closeEverything(t)
    if (!report.flat) throw new Error(`Could not close everything: ${report.leftovers.map((l) => `${l.coin} (${l.reason})`).join(', ')}. Try again.`)
    const left = report.summary.perps.filter((p) => p.dex && p.accountValue >= 1)
    if (left.length) throw new Error(`Could not move the USDC back from ${left.map((p) => p.dex).join(', ')}. Try again.`)
    const usdc = parseUnits(report.usdc.toFixed(6), 6)
    if (usdc < U && this.holdings(t, report.summary).funds) throw new Error('Could not sell everything. Try again.')
    const job = await this.change((now) => {
      check(now) // a funding may have started meanwhile
      now.book.noteDexes(index, t.dexes)
      now.book.markClosing(index)
      // what earlier tries left on the account goes with it: they are not to be repeated
      const replaced = now.s.jobs.filter((x) => x.accountIndex === index && this.halted(now, x))
      const amount = usdc - sum(this.pending(now, index).filter((x) => !replaced.includes(x)))
      if (amount >= U) {
        const n = this.newReturnJob(now, index, amount, timing)
        for (const x of replaced) this.touch(x, { supersededBy: n.id })
        return structuredClone(n)
      }
      if (!this.returning(now, index)) now.book.markReturned(index, this.now())
      return undefined
    })
    this.traders.delete(index)
    return { job, closed: report.closed.length, sold: report.sold.length, cancelled: report.cancelled, usdc: report.usdc, leftovers: report.leftovers }
  }

  /**
   * Quote, check, register the In forwarder with the keeper, sign the nonce mapping + sendAsset, submit. One at a time per
   * account; a return that another tab is sending, or has sent, is left alone.
   */
  private sendReturn({ id, accountIndex }: PerpsJob): Promise<PerpsJob> {
    return this.moving(accountIndex, async () => {
      let was: PerpsJob | undefined
      const j = await this.change((v) => {
        const x = this.job(v, id)
        if (x.stage !== 'scheduled' && (this.nextTry(v, x) ?? Infinity) > this.now()) return undefined
        was = structuredClone(x)
        return structuredClone(this.touch(x, { stage: 'sending', submitted: false, error: undefined, retryAt: undefined }))
      })
      return j ? this.sendReturnNow(j, was!) : this.jobNow(id)
    }, () => this.jobNow(id))
  }

  private async sendReturnNow(j: PerpsJob, was: PerpsJob): Promise<PerpsJob> {
    /** stores `patch` if the transfer is still ours to send; otherwise nothing goes out */
    const mine = (patch: Partial<PerpsJob>) =>
      this.change((v) => {
        const x = this.job(v, j.id)
        if (x.stage !== 'sending') throw new Error('it was changed by another tab')
        this.touch(x, patch)
        Object.assign(j, patch)
      })
    let submitted = false
    let refused = false
    /** no use to try again by itself: the account holds less than this */
    let short = false
    let end: Partial<PerpsJob>
    // what Hyperliquid was asked, and whether it said no (no answer is not a no)
    const f = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!/\/exchange$/.test(String(url))) return this.f(url, init)
      submitted = true
      const r = await this.f(url, init)
      refused = r.ok && ((await r.clone().json().catch(() => null)) as any)?.status === 'err'
      return r
    }) as typeof fetch
    try {
      // a try of an older version says less surely that nothing was handed over
      const went = was.stage === 'retry' && was.submitted === undefined ? await this.leftAt(was) : undefined
      if (went !== undefined) {
        await this.settle(j, this.went(j, went))
        return this.jobNow(j.id)
      }
      const ends = await this.ends()
      const v = await this.read()
      const account = v.book.account(j.accountIndex)
      let amount = BigInt(j.amount)
      const bal = await perpsAccountBalance(this.info, account.address)
      const free = bal.perps + bal.spot
      if (free < amount) {
        short = true
        if (v.book.record(j.accountIndex)?.state !== 'closing' || free < U) throw new Error(`the account holds ${usd6(free)} USDC free, less than ${usd6(amount)}`)
        // the session is over: what is there goes home
        short = false
        amount = free
        await mine({ amount: amount.toString() })
      }
      if (bal.perps < amount) {
        const t = await this.trader(v, j.accountIndex)
        await t.usdClassTransfer(usd6(amount - bal.perps), true)
      }
      const nowS = Math.floor(this.now() / 1000)
      const plan = planPerpsReturn(this.d.keys, ends, { accountIndex: j.accountIndex, transferIndex: j.transferIndex, amount, now: nowS, config: this.fundCfg })
      // the In forwarder's parameters are kept before anything is sent
      await mine({
        plannedAt: nowS, forwarder: plan.inAddress, deadline: Number(plan.in.openUntil), minArrival: plan.in.minAmount.toString(),
        helper: plan.keys.helper.address, fallback: plan.keys.fallback.address, struct: jsonStruct(plan.in), sinkData: plan.inSinkData,
      })
      const raw = await fetchPerpsQuote(perpsReturnQuoteRequest(plan), { proxyUrl: this.d.keeperUrl, fetch: this.f })
      const q = checkPerpsReturnQuote(raw, plan, { now: this.now() })
      await this.keeperPost('/v1/jobs', perpsReturnKeeperJob(plan)) // register the In forwarder FIRST
      const signed = await signHyperCoreDeposit(account, q)
      await mine({ submitted: true, nonce: q.nonce, sentAt: this.now() }) // on record before Hyperliquid hears of it
      await submitHyperCoreDeposit(signed, { proxyUrl: this.d.keeperUrl, hyperliquidApi: this.d.hlApi.replace(/\/+$/, ''), fetch: f })
      end = { stage: 'sent', sentAt: this.now(), expected: q.expectedOut.toString(), submitted: undefined }
    } catch (e) {
      const why = errMsg(e)
      if (submitted) {
        end = { stage: 'retry', submitted, refused: refused || undefined, error: refused ? `Hyperliquid refused the transfer: ${why}` : `No clear answer from Hyperliquid, the transfer may have gone through: ${why}` }
      } else {
        // nothing moved
        const tries = (j.tries ?? 0) + 1
        end = { stage: 'retry', submitted, nonce: undefined, sentAt: undefined, tries, retryAt: this.now() + Math.min(MIN * 2 ** (tries - 1), RETRY_MAX_MS), error: `Not sent: ${why}` }
      }
    }
    return this.change((v) => {
      let x = v.s.jobs.find((y) => y.id === j.id)
      if (!x && submitted) v.s.jobs.push((x = j)) // a page of an older version wrote over it
      if (!x) throw new Error('unknown transfer')
      if (x.stage !== 'sending') return structuredClone(x)
      this.touch(x, end)
      const closing = v.book.record(x.accountIndex)?.state === 'closing'
      // an ended session with nothing to return: `settleClosing` looks where the rest is
      if (short && closing) this.touch(x, { stage: 'failed', retryAt: undefined })
      else if (!closing && (short || this.now() - (x.notBefore ?? x.createdAt) > RETRY_OPEN_MS)) x.retryAt = undefined
      return structuredClone(x)
    })
  }

  // ---------------------------------------------------------------- progress (alarm + while a page is open)

  /** advance every transfer that is due or in flight. Safe to call often, and from several tabs. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking
    this.ticking = (async () => {
      try {
        const { s } = await this.read()
        this.lastTick = this.now()
        for (const { id } of s.jobs.filter((j) => !TERMINAL.has(j.stage))) {
          try {
            await this.step(id)
            this.stepErrors.delete(id)
          } catch (e) {
            this.stepErrors.set(id, errMsg(e))
          }
        }
        await this.settleClosing()
      } finally {
        this.ticking = undefined
      }
    })()
    return this.ticking
  }

  private async step(id: string): Promise<void> {
    const v = await this.read()
    const j = v.s.jobs.find((x) => x.id === id)
    if (!j || TERMINAL.has(j.stage)) return
    if (j.stage === 'sending' || j.stage === 'submitting') {
      if (this.now() - j.updatedAt > SENDING_STALE_MS) await this.interrupted(j)
    } else if (j.stage === 'scheduled') {
      if ((j.notBefore ?? 0) <= this.now()) await this.sendReturn(j)
    } else if ((this.nextTry(v, j) ?? Infinity) <= this.now()) await this.sendReturn(j)
    else if (j.kind === 'fund') await this.stepFund(v, j)
    else await this.stepReturn(j)
  }

  /**
   * Nobody is at it any more (the service worker was stopped, the tab or the browser closed): a return stayed 'sending' forever
   * with no action and its USDC reserved (live, mainnet 2026-12-01). The money may or may not have gone out. See
   * `interruptedReturn`; the Out forwarder of a funding is watched as after a payment without an answer.
   */
  private interrupted(j: PerpsJob): Promise<void> {
    const busy = () => {} // still under way, here or in another tab
    if (j.kind === 'return') return this.moving(j.accountIndex, () => this.interruptedReturn(j), busy)
    return withLease(this.fundLease(j), () => this.settle(j, { ...j, stage: 'vault-error', error: 'Interrupted while paying (the wallet was closed). If the payment went out, the funding goes on by itself.' }), busy)
  }

  /**
   * Hyperliquid says whether it went out. If not, and it may have been handed over, it becomes a submitted 'retry': its In
   * forwarder stays watched, and Retry starts a new attempt. If it was not handed over it is tried again by itself.
   */
  private async interruptedReturn(j: PerpsJob) {
    const at = j.submitted === false ? undefined : await this.leftAt(j)
    await this.settle(j, at !== undefined ? this.went(j, at) : j.submitted === false
      ? { ...j, stage: 'retry', retryAt: this.now(), error: 'Not sent: interrupted (the wallet was closed).' }
      : { ...j, stage: 'retry', submitted: true, error: 'Interrupted while sending (the wallet was closed). If it went out it still arrives; otherwise use Retry.' })
  }

  /**
   * Store what a step made of transfer `was`, unless the transfer changed meanwhile: then another tab was faster, and what this
   * one found out is out of date. `also`: what else changes with it.
   */
  private async settle(was: PerpsJob, is: PerpsJob, also?: (v: View, j: PerpsJob) => void): Promise<void> {
    const plain = (j: PerpsJob) => JSON.stringify({ ...j, updatedAt: 0 })
    if (plain(was) === plain(is)) return
    await this.change((v) => {
      const x = v.s.jobs.find((y) => y.id === was.id)
      if (!x || x.stage !== was.stage || x.updatedAt !== was.updatedAt) return
      Object.assign(x, is, { updatedAt: was.stage === is.stage ? was.updatedAt : this.now() })
      also?.(v, x)
    })
  }

  /**
   * The keeper's view of a forwarder (GET /v1/jobs/:id): its state plus what it observed (Out: funded / forwarded /
   * refunded; In: arrived / completed / rescued). The keeper watches every forwarder anyway, so this device does not
   * read one-time forwarders from the public RPC on every tick (privacy audit #4). undefined = unknown / unreachable.
   */
  private async keeperView(id?: Address): Promise<KeeperView | undefined> {
    if (!id || !this.d.keeperUrl) return undefined
    const r = await this.f(`${this.d.keeperUrl.replace(/\/+$/, '')}/v1/jobs/${id}`).catch(() => null)
    if (!r?.ok) return undefined
    const j = (await r.json().catch(() => null)) as any
    return typeof j?.state === 'string' ? j : undefined
  }

  /**
   * Chain fallback for a transfer the keeper cannot describe (unknown job, keeper down, or a keeper without the
   * observation fields): a public-RPC read from this device, at most every CHAIN_FALLBACK_MS per transfer.
   */
  private chainDue(j: PerpsJob): boolean {
    if (!this.d.chain || !j.forwarder) return false
    const last = this.chainReadAt.get(j.id) ?? 0
    if (this.now() - last < CHAIN_FALLBACK_MS) return false
    this.chainReadAt.set(j.id, this.now())
    return true
  }

  private async keeperPost(path: string, body: unknown) {
    if (!this.d.keeperUrl) throw new Error('no bridge keeper URL')
    const r = await this.f(`${this.d.keeperUrl.replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = (await r.json().catch(() => null)) as any
    if (!r.ok) throw new Error(`bridge keeper: ${j?.error ?? r.status}`)
    return j
  }

  /** the funding reached the account: its value rose by at least the guaranteed credit, or the ledger shows it */
  private async credited(j: PerpsJob): Promise<boolean> {
    const min = Number(formatUnits(BigInt(j.minArrival ?? '0'), 6))
    const value = await this.accountUsd(j.account)
    if (value >= Number(j.baseline ?? 0) + min - 0.000001) return true
    // UNVERIFIED (live check): the ledger entry type of a Relay credit; any incoming USDC >= the minimum after the funding
    const ledger = await this.client.info<any[]>({ type: 'userNonFundingLedgerUpdates', user: j.account, startTime: Math.max(0, j.createdAt - MIN) }).catch(() => [])
    return (ledger ?? []).some((e: any) => {
      const d = e?.delta ?? {}
      const amt = Number(d.usdc ?? d.amount ?? 0)
      const from = String(d.user ?? '').toLowerCase()
      return amt >= min && from !== j.account.toLowerCase()
    })
  }

  private async stepFund(v: View, was: PerpsJob) {
    const j = structuredClone(was)
    let paid = false
    let live = false
    let failed: Error | undefined
    const nowS = Math.floor(this.now() / 1000)
    const k = await this.keeperView(j.forwarder)
    const ks = k?.state
    if (ks) j.keeperState = ks
    const seen = typeof k?.funded === 'boolean' // the keeper reports what it observed (no RPC read here)
    if (j.stage === 'vault-error' && j.forwarder) {
      let arrived: boolean | undefined = seen ? !!(k!.funded || k!.forwarded) : ks === 'forwarded' ? true : undefined
      if (arrived === undefined && this.chainDue(j)) {
        const usdc = this.usdc()
        arrived = (usdc ? await this.d.chain!.erc20Balance(usdc, j.forwarder).catch(() => 0n) : 0n) >= BigInt(j.amount)
      }
      if (arrived) {
        paid = true
        this.touch(j, { stage: 'vault-sent', error: undefined })
      } else if (arrived === false && nowS > (j.deadline ?? 0) + 600) this.touch(j, { stage: 'failed', error: 'The private payment did not go through; nothing left your private balance.' })
    }
    if (j.stage === 'vault-sent' && ks === 'forwarded') this.touch(j, { stage: 'relaying' })
    if (ks === 'failed') this.touch(j, { stage: 'stuck', reason: 'relay-failed' })
    if ((j.stage === 'vault-sent' || j.stage === 'relaying' || j.stage === 'stuck') && (await this.credited(j))) {
      this.touch(j, { stage: 'credited', reason: undefined })
      live = true
    }
    if (j.stage === 'credited') {
      try {
        const t = await this.trader(v, j.accountIndex)
        await t.setup()
        this.setupDone.add(j.accountIndex)
        this.touch(j, { stage: 'ready', error: undefined })
      } catch (e) {
        failed = new Error(`Account setup: ${errMsg(e)}`)
      }
    }
    if ((j.stage === 'vault-sent' || j.stage === 'relaying') && j.forwarder && (ks === 'done' || nowS > (j.deadline ?? 0) + 300)) {
      let forwarded: boolean | undefined
      let bal: bigint | undefined
      if (seen) {
        forwarded = !!k!.forwarded
        bal = ks === 'done' || k!.refunded ? 0n : k!.funded && !k!.forwarded ? 1n : 0n // presence only: no amounts
        if (ks === 'done' && k!.refunded) forwarded = false
      } else if (this.chainDue(j)) {
        const bridge = getAddress(String(this.d.deployment?.perpsBridge))
        const usdc = this.usdc()
        ;[forwarded, bal] = await Promise.all([
          this.d.chain!.isForwarded(bridge, j.forwarder).catch(() => true),
          usdc ? this.d.chain!.erc20Balance(usdc, j.forwarder).catch(() => 0n) : Promise.resolve(0n),
        ])
      }
      if (forwarded === undefined || bal === undefined) {
        // nothing known this tick (keeper silent, chain read not due): decide on a later tick
      } else if (!forwarded && bal === 0n && ks === 'done') this.touch(j, { stage: 'refunded', reason: undefined })
      else if (!forwarded && bal > 0n && nowS > (j.deadline ?? 0) + 600) this.touch(j, { stage: 'stuck', reason: 'not-forwarded' })
      else if (forwarded && this.now() - j.createdAt > 30 * MIN) this.touch(j, { stage: 'stuck', reason: 'relay-slow' })
    }
    await this.settle(was, j, (now, x) => {
      if (paid) this.addFunded(now, x)
      if (live) this.markLive(now, x.accountIndex)
    })
    if (failed) throw failed
  }

  private async stepReturn(was: PerpsJob) {
    // a 'retry' whose sendAsset was handed over may still have moved the USDC: keep watching its In forwarder
    if (was.stage !== 'sent' && was.stage !== 'arrived' && was.stage !== 'stuck' && !(was.stage === 'retry' && was.submitted)) return
    const j = structuredClone(was)
    const nowS = Math.floor(this.now() / 1000)
    const k = await this.keeperView(j.forwarder)
    const ks = k?.state
    if (ks) j.keeperState = ks
    // USDC waiting at the In forwarder: from the keeper's observation (presence only), else a throttled chain read
    let bal: bigint | undefined
    if (typeof k?.arrived === 'boolean') bal = k.arrived && ks !== 'done' ? 1n : 0n
    else if (this.chainDue(j)) {
      const usdc = this.usdc()
      bal = usdc ? await this.d.chain!.erc20Balance(usdc, j.forwarder!).catch(() => 0n) : 0n
    }
    if (bal === undefined) {
      if (ks === 'done') {
        this.touch(j, { stage: nowS > (j.deadline ?? 0) ? 'rescued' : 'done', reason: undefined })
      }
    } else if (ks === 'done' && bal === 0n) {
      this.touch(j, { stage: k?.rescued || (k?.rescued === undefined && nowS > (j.deadline ?? 0)) ? 'rescued' : 'done', reason: undefined })
    } else if (bal > 0n) {
      if (nowS > (j.deadline ?? 0)) this.touch(j, { stage: 'stuck', reason: 'late' })
      else if (j.stage === 'sent' || j.stage === 'retry' || (j.stage === 'stuck' && j.reason === 'nothing-arrived')) this.touch(j, { stage: 'arrived', reason: undefined, error: undefined })
      else if (j.stage === 'arrived' && this.now() - j.updatedAt > 15 * MIN) this.touch(j, { stage: 'stuck', reason: 'not-completed' })
    } else if (j.stage === 'sent' && this.now() - (j.sentAt ?? j.createdAt) > 30 * MIN) {
      this.touch(j, { stage: 'stuck', reason: 'nothing-arrived' })
    }
    await this.settle(was, j, (v, x) => {
      if (TERMINAL.has(x.stage)) this.returnConfirmed(v, x)
    })
  }

  /** a return of the account is not through yet */
  private returning(v: View, index: number) {
    return v.s.jobs.some((x) => x.kind === 'return' && x.accountIndex === index && !TERMINAL.has(x.stage) && !this.removable(v, x))
  }

  /** a return that got no further: not sent, refused, without an answer, or it never arrived */
  private halted(v: View, j: PerpsJob) {
    return j.kind === 'return' && !this.successor(v, j) && (j.stage === 'retry' || (j.stage === 'stuck' && j.reason === 'nothing-arrived'))
  }

  /**
   * An ended session whose returns are all through is 'returned', but only if nothing is left on the account. Otherwise (a return
   * took less than there was, or its record is lost) it is open again: an account that is not shown must not hold funds.
   */
  private async settleClosing() {
    const v = await this.read()
    for (const { index, state } of v.book.all()) {
      if (state !== 'closing' || this.returning(v, index) || this.now() < (this.lookAgainAt.get(index) ?? 0)) continue
      try {
        const x = await this.look(v, index)
        await this.change((now) => {
          if (now.book.record(index)?.state !== 'closing' || this.returning(now, index)) return
          now.book.noteDexes(index, x.dexes)
          if (x.funds) this.reopen(now, index)
          else now.book.markReturned(index, this.now())
        })
      } catch {
        this.lookAgainAt.set(index, this.now() + MIN)
      }
    }
  }

  /** a return went through: the attempts it replaced (retries) are retired */
  private returnConfirmed(v: View, j: PerpsJob) {
    const retire = (id: string) => {
      for (const x of v.s.jobs) {
        if (x.supersededBy === id && !x.retired) {
          x.retired = true
          retire(x.id)
        }
      }
    }
    retire(j.id)
  }

  /** the retry that replaced `j`, while it is still kept */
  private successor(v: View, j: PerpsJob): PerpsJob | undefined {
    return j.supersededBy ? v.s.jobs.find((x) => x.id === j.supersededBy) : undefined
  }

  /**
   * A replaced return attempt whose record is no longer needed: its replacement went through, or it never handed
   * its sendAsset to Hyperliquid (nothing can reach its In forwarder).
   */
  private removable(v: View, j: PerpsJob): boolean {
    if (!this.successor(v, j)) return false
    return !!j.retired || (j.stage === 'retry' && !j.submitted)
  }

  private markLive(v: View, index: number) {
    v.s.live = { ...(v.s.live ?? {}), [index]: true }
  }

  private usdc(): Address | undefined {
    const u = this.d.deployment?.USDC
    return u ? getAddress(String(u)) : undefined
  }

  // ---------------------------------------------------------------- recovery

  private actionsFor(j: PerpsJob, v: View): JobAction[] {
    if (TERMINAL.has(j.stage)) return ['dismiss']
    if (j.kind === 'return' && this.successor(v, j)) {
      // retried: keep the recovery of this attempt's In forwarder (the USDC may still reach it), no second retry or
      // cancel; it can be removed once the retry went through (or if this attempt never sent anything)
      const keep = this.returnActions(j).filter((a) => a !== 'retry' && a !== 'cancel' && a !== 'sendNow')
      return this.removable(v, j) ? [...keep, 'dismiss'] : keep
    }
    if (j.kind === 'return') return this.returnActions(j)
    if (j.stage === 'stuck' && j.reason === 'not-forwarded') return ['gasDropVault', 'refund']
    if (j.stage === 'failed') return ['dismiss']
    return []
  }

  private returnActions(j: PerpsJob): JobAction[] {
    if (j.stage === 'scheduled') return ['sendNow', 'cancel']
    if (j.stage === 'retry') return ['retry', 'cancel']
    if (j.stage === 'stuck' && j.reason === 'nothing-arrived') return ['retry']
    if (j.stage === 'stuck' && j.reason === 'late') return ['gasDropAccount', 'gasDropVault', 'rescueIn']
    if (j.stage === 'stuck') return ['gasDropAccount', 'gasDropVault', 'complete']
    return []
  }

  /** transfer `id`, if its current stage offers `action` (the same list the UI shows) */
  private offered(v: View, id: string, action: JobAction): PerpsJob {
    const j = this.job(v, id)
    if (!this.actionsFor(j, v).includes(action)) throw new Error(`"${action}" is not possible for this transfer now (${j.stage}${j.reason ? `, ${j.reason}` : ''})`)
    return j
  }

  /** the recovery buttons of a transfer (refund / complete / rescue from the seed-derived helper, gas drops, retry) */
  async jobAction(jobId: string, action: JobAction) {
    const j = this.offered(await this.read(), jobId, action)
    const busy = () => {
      throw new Error('This transfer is being worked on (maybe in another tab). Try again in a moment.')
    }
    switch (action) {
      case 'dismiss':
        return this.change((v) => {
          this.offered(v, jobId, action)
          v.s.jobs = v.s.jobs.filter((x) => x.id !== jobId)
        })
      case 'cancel':
        return this.change((v) => this.callOff(v, this.offered(v, jobId, action)))
      case 'sendNow':
        await this.change((v) => void this.touch(this.offered(v, jobId, action), { notBefore: this.now() }))
        return this.sendReturn(j)
      case 'retry': {
        // a new transfer index (new In forwarder, new note keys). The old attempt is KEPT (L-c): its record is the only
        // way to complete / rescue its In forwarder if the earlier USDC arrives after all; it is watched until the
        // retry went through and can be removed then.
        if (j.stage === 'retry' && j.submitted !== false) {
          const at = await this.leftAt(j)
          if (at !== undefined) {
            await this.settle(j, this.went(j, at)) // it did go through: nothing to repeat
            return this.jobNow(jobId)
          }
          if (j.submitted && !j.refused && this.now() - (j.sentAt ?? 0) < SENDING_STALE_MS) throw new Error('Hyperliquid may still carry out the last try. Wait two minutes, then retry.')
        }
        const bal = await perpsAccountBalance(this.info, j.account)
        const free = bal.perps + bal.spot
        const next = await this.change((v) => {
          const x = this.job(v, jobId)
          if (this.successor(v, x) || !this.actionsFor(x, v).includes('retry')) throw new Error('This transfer was already retried')
          // of an ended session, what is there goes home
          const rest = v.book.record(x.accountIndex)?.state === 'closing' && free >= U && free < BigInt(x.amount)
          if (free < BigInt(x.amount) && !rest) throw new Error(`The account holds ${usd6(free)} USDC free; the earlier attempt may still be on its way`)
          const n = this.newReturnJob(v, x.accountIndex, rest ? free : BigInt(x.amount), 'now')
          this.touch(x, { supersededBy: n.id })
          return structuredClone(n)
        })
        return this.sendReturn(next)
      }
      case 'gasDropVault': {
        if (!this.d.vault || !this.d.deployment?.WHYPE) throw new Error('The private balance is not available')
        const whype = getAddress(String(this.d.deployment.WHYPE))
        const helper = await this.helperOf(j)
        return this.helping(j, () => this.d.vault!.unshield(whype, GAS_DROP_WHYPE, helper.address, true), busy)
      }
      case 'gasDropAccount':
        return this.moving(j.accountIndex, () => this.gasDropFromAccount(j), busy)
      case 'refund': case 'complete': case 'rescueIn':
        return this.helping(j, () => this.helperCall(jobId, action), busy)
    }
    throw new Error(`unknown action ${action}`)
  }

  /** the 'cancel' of a return that waits for its next automatic try, and only then: nothing of it was handed to Hyperliquid */
  cancelRetry(id: string): Promise<void> {
    return this.change((v) => {
      const j = this.job(v, id)
      if (this.nextTry(v, j) === undefined) throw new Error('This return is not waiting any more')
      this.callOff(v, j)
    })
  }

  private callOff(v: View, { id, accountIndex }: PerpsJob) {
    v.s.jobs = v.s.jobs.filter((x) => x.id !== id)
    for (const x of v.s.jobs) if (x.supersededBy === id) x.supersededBy = undefined // the attempt it replaced is current again
    if (v.book.record(accountIndex)?.state === 'closing') this.reopen(v, accountIndex) // its USDC stays on the account: return it later
  }

  /** one thing at a time for the helper of a transfer, in all tabs */
  private helping<T>(j: PerpsJob, fn: () => Promise<T>, busy: () => T) {
    return withLease(`${this.lock}-help-${j.id}`, fn, busy)
  }

  private async helperCall(jobId: string, action: 'refund' | 'complete' | 'rescueIn') {
    const ends = await this.ends()
    const j = this.offered(await this.read(), jobId, action)
    const helper = await this.helperOf(j)
    const gas = await this.d.chain!.nativeBalance(helper.address)
    if (gas < HELPER_MIN_GAS) throw new Error('The helper address has no gas yet: get a gas drop first (it arrives within a minute)')
    let call: { to: Address; data: Hex }
    if (!j.struct || !j.sinkData) throw new Error('this transfer has no forwarder yet')
    if (action === 'refund') {
      if (j.kind !== 'fund') throw new Error('refund is for fundings')
      call = perpsRefundCall({ elysiumBridge: ends.elysiumBridge, out: parseOut(j.struct), outSinkData: j.sinkData } as PerpsFundingPlan)
    } else {
      if (j.kind !== 'return') throw new Error(`${action} is for returns`)
      const plan = { elysiumBridge: ends.elysiumBridge, in: parseIn(j.struct), inSinkData: j.sinkData } as PerpsReturnPlan
      call = action === 'complete' ? perpsCompleteCall(plan) : perpsRescueInCall(plan)
    }
    const hash = await this.d.chain!.send(helper, call.to, call.data)
    await this.change((v) => {
      const x = v.s.jobs.find((y) => y.id === jobId)
      if (!x) return
      this.touch(x, { stage: action === 'refund' ? 'refunded' : action === 'complete' ? 'done' : 'rescued', reason: undefined })
      if (x.kind === 'return') this.returnConfirmed(v, x)
    })
    await this.settleClosing()
    return hash
  }

  private async helperOf(j: PerpsJob) {
    return perpsTransferKeys(this.d.keys, j.accountIndex, j.transferIndex).helper
  }

  /** 1 USDC from the one-time account -> native HYPE for the transfer's helper (Relay, PERPS-A.md 4.3) */
  private async gasDropFromAccount(j: PerpsJob) {
    const account = perpsAccount(this.d.keys, j.accountIndex)
    const bal = await perpsAccountBalance(this.info, account.address)
    if (bal.perps < 2n * U) throw new Error('The account needs at least 2 USDC free on perps for a gas drop: use the vault gas drop')
    // the helper of this transfer (same keys): Relay's order links it to the account, which is already linked to the forwarder
    const g = planGasDrop(this.d.keys, { accountIndex: j.accountIndex, transferIndex: j.transferIndex })
    const raw = await fetchPerpsQuote(gasDropQuoteRequest(g, this.d.chainId), { proxyUrl: this.d.keeperUrl, fetch: this.f })
    const q = checkGasDropQuote(raw, g, { now: this.now(), elysiumChainId: this.d.chainId })
    const signed = await signHyperCoreDeposit(account, q)
    await submitHyperCoreDeposit(signed, { proxyUrl: this.d.keeperUrl, hyperliquidApi: this.d.hlApi.replace(/\/+$/, ''), fetch: this.f })
    return { helper: g.helper, minHype: formatUnits(q.minOut, 18) }
  }

  /**
   * Find this wallet's used one-time accounts from the seed (a restored wallet, a lost record; scan through the proxy) and add
   * them to the book. Those that hold funds are open, also when the book had them as returned, or as closing with no return on
   * its way. The account in use stays in use; without one, an account with positions or orders comes first, then the largest.
   * The proxy sees all accounts of the wallet together, so this runs only when the user asks for it.
   *
   * It takes its time (SCAN_PACE: the proxy is there for everybody). Each account is stored as soon as it is found; after an
   * error, or when the page was closed, the next call goes on from there and reports what was found since the search began.
   */
  recover(o: { gapLimit?: number } = {}) {
    return withLease(`${this.lock}-scan`, () => this.scan(o.gapLimit ?? 5), () => {
      throw new Error('Your accounts are being looked for already (maybe in another tab). Wait until that is done.')
    })
  }

  private async scan(gap: number) {
    const pace = { ...SCAN_PACE, ...this.d.scanPace }
    const client = new HyperliquidClient({ api: this.client.api, fetch: this.pacedFetch(pace) })
    let { next, misses } = await this.change((v) => {
      const s = v.s.scan
      const at = this.now()
      if (s && s.gap === gap && s.at <= at && at - s.at < SCAN_KEEP_MS) return s
      const used = this.active(v)?.index
      return (v.s.scan = { at, gap, next: 0, misses: 0, ...(used !== undefined ? { used, lead: used } : {}), seen: [], added: [], reopened: [], on: {} })
    })
    try {
      const markets = await this.scanMarkets(pace)
      while (misses < gap) {
        const ledger = await client.info<any[]>({ type: 'userNonFundingLedgerUpdates', user: perpsAccount(this.d.keys, next).address, startTime: 0 })
        if (Array.isArray(ledger) && ledger.length) {
          const v = await this.read()
          const x = this.onItsWay(v, next) ? undefined : await this.look(v, next, { client, markets })
          await this.change((now) => this.foundAccount(now, next, Number(ledger[0]?.time ?? this.now()), x))
          misses = 0
        } else misses++
        next++
      }
    } catch (e) {
      const kept = await this.change((v) => {
        if (v.s.scan) Object.assign(v.s.scan, { at: this.now(), next, misses })
        return next > 0
      }).catch(() => false)
      throw new Error(`${busyProxy(e) ? 'Hyperliquid reads are busy right now (503)' : errMsg(e)}${kept ? '. What was found so far is kept: search again in a minute to go on.' : ''}`, { cause: e })
    }
    return this.change((v) => {
      const s = v.s.scan ?? { seen: [], added: [], reopened: [] }
      delete v.s.scan
      const brief = (i: number) => ({ index: i, address: v.book.record(i)!.address })
      return {
        added: s.added.map((i) => ({ ...brief(i), state: v.book.record(i)!.state })),
        reopened: s.reopened.map(brief),
        /** ended sessions whose USDC is on its way back, or will be sent without the user */
        returning: s.seen.filter((i) => this.onItsWay(v, i)).map(brief),
      }
    })
  }

  /** one account of the search: `x` is what it holds (undefined: it was not looked at, its USDC is on its way home) */
  private foundAccount(v: View, index: number, openedAt: number, x: Holdings | undefined) {
    const s = v.s.scan
    if (!s) throw new Error('The search was started again in another tab')
    const now = this.active(v)?.index
    const used = now !== undefined && now !== s.lead ? now : s.used
    const state = v.book.record(index)?.state
    s.seen.push(index)
    if (!state) {
      this.addAccounts(v, [{ index, address: perpsAccount(this.d.keys, index).address, purpose: 'session', dexes: [], openedAt, state: x?.funds === false ? 'returned' : 'open' }])
      // transfer indexes are random (freshTransfer): nothing to skip for accounts used on another device
      this.markLive(v, index) // found because it was used: it exists on HyperCore
      s.added.push(index)
    } else {
      v.book.skipTo(index + 1)
      if (x?.funds && state !== 'open' && !this.onItsWay(v, index)) {
        v.book.reopen(index)
        s.reopened.push(index)
      }
    }
    if (x) {
      v.book.noteDexes(index, x.dexes)
      v.s.worth = { ...v.s.worth, [index]: { usd: x.usd, at: this.now() } }
      s.on[index] = { funds: x.funds, trading: x.trading, usd: x.usd }
    }
    const first = Object.entries(s.on).filter(([, a]) => a.funds).sort(([, a], [, b]) => Number(b.trading) - Number(a.trading) || b.usd - a.usd).map(([i]) => Number(i))
    if (s.added.length || s.reopened.length) this.useFirst(v, [...(used !== undefined ? [used] : []), ...first])
    Object.assign(s, { at: this.now(), next: index + 1, misses: 0, used, lead: this.active(v)?.index })
  }

  /** wait until the search may ask for `weight` more */
  private async scanRoom(weight: number, p: typeof SCAN_PACE) {
    for (;;) {
      const at = Date.now()
      // (entries of the future: the clock was set back)
      this.scanned = this.scanned.filter(([t]) => t > at - p.windowMs && t <= at)
      if (!this.scanned.length || this.scanned.reduce((n, [, w]) => n + w, weight) <= p.weight) return void this.scanned.push([at, weight])
      await pause(this.scanned[0][0] + p.windowMs - at + 1)
    }
  }

  private pacedFetch(p: typeof SCAN_PACE): typeof fetch {
    return (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const weight = READ_WEIGHT[JSON.parse(String(init?.body)).type] ?? 20
      for (let busy = 0; ;) {
        await this.scanRoom(weight, p)
        const r = await this.f(url, init)
        if (r.status !== 503 && r.status !== 429) return r
        const text = await r.text()
        if (!busyProxy(text)) return new Response(text, { status: r.status })
        busy ||= Date.now()
        if (Date.now() - busy > p.patienceMs) throw new Error(text)
        await pause(p.busyMs)
      }
    }) as typeof fetch
  }

  private async scanMarkets(p: typeof SCAN_PACE): Promise<HlMarkets> {
    for (const from = Date.now(); ;) {
      if (!this.marketCache || this.now() - this.marketCache.at >= 5 * MIN) await this.scanRoom(Math.min(MARKETS_WEIGHT, p.weight), p)
      try {
        return await this.markets()
      } catch (e) {
        if (!busyProxy(e) || Date.now() - from > p.patienceMs) throw e
        await pause(p.busyMs)
      }
    }
  }

  /** the session is ended and its USDC comes home without the user */
  private onItsWay(v: View, index: number) {
    return v.book.record(index)?.state === 'closing' && v.s.jobs.some((j) =>
      j.kind === 'return' && j.accountIndex === index && !TERMINAL.has(j.stage) && !this.successor(v, j) && (!this.halted(v, j) || this.nextTry(v, j) !== undefined))
  }

  /** what is on account `index` now, on every dex the app can trade on */
  private async look(v: View, index: number, o?: { client: HyperliquidClient; markets: HlMarkets }): Promise<Holdings> {
    const t = new HlTrader({ ...(o ?? { client: this.client, markets: await this.markets() }), account: v.book.account(index), builder: null })
    for (const d of v.book.record(index)?.dexes ?? []) t.dexes.add(d)
    const [main, spot] = await Promise.all([t.perpBalance(''), t.spotBalances(), this.findDexes(t)])
    const perps = [main, ...(await Promise.all([...t.dexes].map((d) => t.perpBalance(d))))]
    const { funds, positions } = this.holdings(t, { perps, spot })
    // orders only matter where there is something (they cost ten times as much to read)
    const trading = positions || (funds && (await t.openOrders()).length > 0)
    return { funds, trading, usd: perps.reduce((a, p) => a + p.accountValue, 0) + spot.reduce((a, b) => a + b.usdValue, 0), dexes: [...t.dexes] }
  }

  /** more than the dust a finished session leaves behind (a return takes 1 USDC, a spot sale 10)? */
  private holdings(t: HlTrader, x: Pick<HlAccountSummary, 'perps' | 'spot'>) {
    const usdc = x.perps.reduce((a, p) => a + p.accountValue, 0) + (x.spot.find((b) => b.coin === 'USDC')?.total ?? 0)
    const positions = x.perps.some((p) => p.positions.length > 0)
    return { positions, funds: usdc >= 1 || positions || x.spot.some((b) => b.coin !== 'USDC' && b.usdValue >= t.minOrderUsd) }
  }

  /** a trader reads and closes only the dexes on record: add every other one (of those the app trades on) the account has something on */
  private async findDexes(t: HlTrader) {
    const rest = t.markets.dexes.map((d) => d.name).filter((d) => d && !t.dexes.has(d))
    const on = await Promise.all(rest.map((d) => t.perpBalance(d)))
    for (const b of on) if (b.accountValue !== 0 || b.positions.length) t.dexes.add(b.dex)
  }
}
