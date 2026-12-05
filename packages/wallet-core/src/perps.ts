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
 * Everything outside the device is injected (`PerpsDeps`), so tests run it against a simulated Hyperliquid, Relay,
 * keeper, vault and chain (test/fakes/perpsBackend.ts).
 */
import { formatUnits, getAddress, parseUnits, type Address, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import {
  HyperliquidClient, HlAccountBook, HlTrader, NotionalCapError, HL_TRADING, loadMarkets, filterLiquid, closeEverything,
  usdAmount, lotSize, PERPS_FUNDING_DEFAULTS, planPerpsFunding, planPerpsReturn, planGasDrop, perpsFundingQuoteRequest,
  perpsReturnQuoteRequest, gasDropQuoteRequest, fetchPerpsQuote, checkPerpsFundingQuote, checkPerpsReturnQuote,
  checkGasDropQuote, signPerpsFunding, perpsFundingKeeperJob, perpsReturnKeeperJob, signHyperCoreDeposit,
  submitHyperCoreDeposit, perpsFundingCosts, perpsRefundCall, perpsCompleteCall, perpsRescueInCall, perpsAccountBalance,
  hyperCoreInfo, schedulePerpsReturn, randomDelaySec, perpsAccount, perpsTransferKeys, parseOut, parseIn,
  type SottoKeys, type KVStore, type HlMarkets, type HlMarket, type HlAccountBookState, type PerpsEnds,
  type PerpsFundingPlan, type PerpsReturnPlan, type CheckedFundingQuote, type PerpsFundingConfig, type Tif,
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
  spendToAdapter(token: Address, amount: bigint, adapter: Address, adapterData: Hex): Promise<Hex>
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
  /** return: the sendAsset was handed to Hyperliquid (an attempt that ended in 'retry' may still have moved the USDC) */
  submitted?: boolean
  /** return: this attempt was retried as job `supersededBy`; its record (In forwarder) is kept until that one is through */
  supersededBy?: string
  /** return: a later attempt that replaced this one went through (the record may be removed) */
  retired?: boolean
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
}

const TERMINAL = new Set(['ready', 'refunded', 'failed', 'done', 'rescued'])
const U = 1_000_000n
const MIN = 60_000
const QUOTE_TTL_MS = 90_000
/** a return still 'sending' this long without this process sending it was interrupted (a send takes seconds) */
const SENDING_STALE_MS = 2 * 60_000
/** after a failed market load, the next attempt waits this long (the last good list is used meanwhile) */
const MARKETS_RETRY_MS = 15_000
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
const usd6 = (x: bigint) => formatUnits(x, 6)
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
  private state?: PerpsState
  private book?: HlAccountBook
  private queue: Promise<unknown> = Promise.resolve()
  private marketCache?: { at: number; m: HlMarkets }
  private marketLoad?: Promise<HlMarkets>
  private marketFailAt = 0
  private marketErr?: Error
  private traders = new Map<number, HlTrader>()
  private setupDone = new Set<number>()
  private leverage = new Map<string, string>()
  private quotes = new Map<string, { plan: PerpsFundingPlan; q: CheckedFundingQuote; at: number; isNew: boolean; costs: Record<string, string> }>()
  private previews = new Map<string, { r: OrderRequest; p: OrderPreview; index: number; at: number }>()
  private endsCache?: { ends: PerpsEnds; feeBps: bigint }
  private lastTick = 0
  /** returns being sent by this process right now (a 'sending' job not in here was interrupted) */
  private sendingNow = new Set<string>()
  private ticking?: Promise<void>
  /** last chain fallback read per transfer (see CHAIN_FALLBACK_MS) */
  private chainReadAt = new Map<string, number>()

  constructor(private readonly d: PerpsDeps) {
    const std = new Set(PERPS_FUNDING_DEFAULTS.nominals.map(String))
    if (!d.allowTestNominals && d.funding?.nominals?.some((x) => !std.has(String(x)))) {
      throw new Error('perps: only the standard funding sizes (100 / 500 / 1,000 / 5,000 USDC) are allowed')
    }
    const base = d.fetch ?? fetch
    this.f = ((...a: Parameters<typeof fetch>) => base(...a)) as typeof fetch // never call fetch as a method of another object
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

  /** one state mutation at a time (UI actions, the alarm tick and progress updates interleave) */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn)
    this.queue = p.catch(() => {})
    return p
  }

  private async load(): Promise<PerpsState> {
    if (this.state) return this.state
    const raw = await this.d.store.get(this.storeKey)
    const s: PerpsState = raw ? JSON.parse(raw) : { v: 1, book: { version: 1, mode: 'perSession', nextIndex: 0, accounts: [] }, transfers: {}, funded: {}, jobs: [] }
    this.state = s
    this.book = new HlAccountBook(this.d.keys, s.book)
    this.book.mode = 'perSession' // owner decision: a new one-time account per session
    return s
  }

  private async save() {
    const s = this.state!
    s.book = this.book!.toJSON()
    await this.d.store.set(this.storeKey, JSON.stringify(s))
    this.d.onUpdate?.()
  }

  private async bookNow() {
    await this.load()
    return this.book!
  }

  /** the open session account (the one trading and funding use) */
  private active() {
    return this.book!.all().filter((a) => a.purpose === 'session' && a.state === 'open').sort((a, b) => a.index - b.index)[0]
  }

  /**
   * A random transfer index for account `index` (CSPRNG, 32 bits), never a counter: two installs of the same seed (or
   * a lost store) must not re-derive the same forwarder signer, fallback, helper and note key (privacy audit #1). The
   * job record keeps it (what refund / complete / rescue need); the return note itself is found by the vault scan.
   */
  private freshTransfer(index: number): number {
    const used = new Set(this.state!.jobs.filter((j) => j.accountIndex === index).map((j) => j.transferIndex))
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
  private async unusedAccountIndex(): Promise<number> {
    const book = this.book!
    let i = book.toJSON().nextIndex
    for (let n = 0; n < FRESH_ACCOUNT_PROBES; n++, i++) {
      const ledger = await this.client.info<any[]>({ type: 'userNonFundingLedgerUpdates', user: book.account(i).address, startTime: 0 })
      if (!Array.isArray(ledger) || !ledger.length) break
    }
    if (i !== book.toJSON().nextIndex) {
      book.skipTo(i)
      await this.save()
    }
    return i
  }

  private job(id: string): PerpsJob {
    const j = this.state!.jobs.find((x) => x.id === id)
    if (!j) throw new Error('unknown transfer')
    return j
  }

  private touch(j: PerpsJob, patch: Partial<PerpsJob>) {
    Object.assign(j, patch, { updatedAt: this.now() })
  }

  // ---------------------------------------------------------------- availability

  fundingAvailability(): { ok: true } | { ok: false; reason: string } {
    if (!this.d.keeperUrl) return { ok: false, reason: 'Set the bridge keeper URL in Settings' }
    if (!this.d.deployment?.perpsBridge) return { ok: false, reason: 'The perps bridge is not deployed on this network yet' }
    if (!this.d.vault) return { ok: false, reason: this.d.vaultReason ?? 'The private balance is not available on this network' }
    if (!this.d.chain) return { ok: false, reason: 'No RPC for this network' }
    return { ok: true }
  }

  private async ends(): Promise<PerpsEnds> {
    const a = this.fundingAvailability()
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

  private async trader(index: number): Promise<HlTrader> {
    const markets = await this.markets()
    let t = this.traders.get(index)
    if (!t) {
      const rec = this.book!.record(index)
      t = new HlTrader({
        client: this.client, account: this.book!.account(index), markets,
        builder: this.d.builder ? { address: this.d.builder } : null, notionalCapUsd: this.cap, dexes: rec?.dexes ?? [],
      })
      this.traders.set(index, t)
    }
    return t
  }

  private async activeTrader(): Promise<{ t: HlTrader; index: number }> {
    await this.load()
    const a = this.active()
    if (!a) throw new Error('No active one-time account: fund one first')
    const t = await this.trader(a.index)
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
    await this.load()
    if (this.now() - this.lastTick > 8_000) await this.tick().catch(() => {})
    const book = this.book!
    const a = this.active()
    const s = this.state!
    const funded = a ? BigInt(s.funded[a.index] ?? '0') : 0n
    let summary: unknown = null
    let summaryError: string | undefined
    if (a && o.balances) {
      try {
        summary = await (await this.trader(a.index)).summary()
      } catch (e) {
        summaryError = errMsg(e)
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
      others: book.all().filter((r) => r.state !== 'returned' && r.index !== a?.index).map((r) => ({ index: r.index, address: r.address, state: r.state })),
      summary,
      summaryError,
      jobs: [...s.jobs].sort((x, y) => y.createdAt - x.createdAt).slice(0, 30).map((j) => ({ ...j, actions: this.actionsFor(j) })),
    }
  }

  async summary() {
    const { t } = await this.activeTrader()
    return t.summary()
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
  async spotOrder(r: OrderRequest) {
    const { t } = await this.activeTrader()
    const m = t.market(r.coin)
    let freeBase = 0
    let px: number | undefined
    if (m.kind === 'spot' && r.side === 'sell') {
      const bal = (await t.spotBalances()).find((b) => b.coin === m.base)
      freeBase = bal ? Math.max(0, bal.total - bal.hold) : 0
      if (r.sizeIn === 'usd') px = r.type === 'limit' ? positiveNumber(r.price, 'limit price') : await t.mid(m.coin)
    }
    return this.order(checkSpotOrder(r, m, { freeBase, px }))
  }

  async fills() {
    await this.load()
    const a = this.active()
    if (!a) return []
    const t = await this.trader(a.index)
    const m = await this.markets()
    const fills: any[] = await t.fills()
    return fills.sort((x, y) => Number(y.time) - Number(x.time)).slice(0, 50).map((x) => ({
      coin: x.coin, name: m.find(x.coin)?.name ?? x.coin, side: x.side === 'B' ? 'buy' : 'sell', px: Number(x.px), sz: Number(x.sz),
      time: Number(x.time), fee: Number(x.fee ?? 0), builderFee: Number(x.builderFee ?? 0), closedPnl: Number(x.closedPnl ?? 0), dir: x.dir ?? '',
    }))
  }

  // ---------------------------------------------------------------- funding

  /**
   * Plan and quote one standard funding of the active account (or a new one), WITHOUT committing anything: the cost
   * breakdown is shown before the user confirms with `fund(id)`.
   */
  fundQuote(amountUsdc: string) {
    return this.serial(async () => {
      await this.load()
      const ends = await this.ends()
      const cfg = this.fundCfg
      const amount = parseUnits(String(amountUsdc).trim(), 6)
      if (!cfg.nominals.includes(amount)) throw new Error(`Choose a standard amount: ${cfg.nominals.map(usd6).join(' / ')} USDC`)
      const a = this.active()
      const index = a?.index ?? (await this.unusedAccountIndex())
      const funded = BigInt(this.state!.funded[index] ?? '0')
      if (a && amount > cfg.accountCap - funded) {
        throw new Error(`This account can take ${usd6(cfg.accountCap > funded ? cfg.accountCap - funded : 0n)} USDC more (cap ${usd6(cfg.accountCap)} per account). End the session to start a new account.`)
      }
      const transferIndex = this.freshTransfer(index)
      // Relay's quote to an account that does not exist on HyperCore yet is lower by Hyperliquid's new-account fee;
      // a top-up of an account that exists keeps the full floor (the fee is allowed for only when it is due)
      const newAccount = !a || !(this.state!.live?.[index] || (await this.accountUsd(a.address).catch(() => 0)) > 0)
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
    })
  }

  /** Confirm a quote: keeper job first (it waits for the money), then the private vault transaction. */
  async fund(quoteId: string) {
    const c = await this.serial(async () => {
      await this.load()
      const x = this.quotes.get(quoteId)
      if (!x || this.now() - x.at > QUOTE_TTL_MS) throw new Error('This quote expired. Get a new quote.')
      this.quotes.delete(quoteId)
      const { plan, q } = x
      const book = this.book!
      const s = this.state!
      if (x.isNew) {
        if (this.active()) throw new Error('An account was opened meanwhile. Get a new quote.')
        const { record } = book.forTrade()
        if (record.index !== plan.accountIndex) throw new Error('The quote is outdated. Get a new quote.')
      } else if (this.active()?.index !== plan.accountIndex) throw new Error('The quote is outdated. Get a new quote.')
      // never reused, even if what follows fails: the job below records it
      if (s.jobs.some((j) => j.accountIndex === plan.accountIndex && j.transferIndex === plan.transferIndex)) throw new Error('The quote is outdated. Get a new quote.')
      const baseline = await this.accountUsd(plan.account).catch(() => 0)
      const nowMs = this.now()
      const job: PerpsJob = {
        id: rid(), kind: 'fund', accountIndex: plan.accountIndex, account: plan.account, transferIndex: plan.transferIndex,
        amount: plan.amount.toString(), stage: 'submitting', createdAt: nowMs, updatedAt: nowMs, plannedAt: Number(plan.out.deadline) - this.fundCfg.forwardWindow,
        forwarder: plan.outAddress, deadline: Number(plan.out.deadline), helper: plan.keys.helper.address, fallback: plan.keys.fallback.address,
        minArrival: (q.minOut8 / 100n).toString(), expected: (q.expectedOut8 / 100n).toString(), baseline: String(baseline), costs: x.costs,
        struct: jsonStruct(plan.out), sinkData: plan.outSinkData,
      }
      s.jobs.push(job)
      await this.save()
      return { job, plan, q, nowMs }
    })
    // the proof + relay take seconds: other actions and progress keep running meanwhile
    const { job, plan, q, nowMs } = c
    const s = this.state!
    try {
      const sig = await signPerpsFunding(plan, q)
      // the keeper forwards only once the Out forwarder holds the money, at a random later time (15-300 s)
      await this.keeperPost('/v1/jobs', perpsFundingKeeperJob(plan, q, sig, Math.floor(nowMs / 1000) + randomDelaySec(15, 300)))
    } catch (e) {
      await this.serial(async () => {
        this.touch(job, { stage: 'failed', error: `Nothing left your private balance: ${errMsg(e)}` })
        await this.save()
      })
      throw new Error(job.error)
    }
    let hash: Hex | undefined
    let vaultErr: unknown
    try {
      hash = await this.d.vault!.spendToAdapter(plan.out.token, plan.vaultAmount, plan.elysiumBridge, plan.adapterData)
    } catch (e) {
      vaultErr = e
    }
    await this.serial(async () => {
      if (hash) {
        s.funded[plan.accountIndex] = (BigInt(s.funded[plan.accountIndex] ?? '0') + plan.amount).toString()
        this.touch(job, { stage: 'vault-sent', vaultTx: hash })
      } else this.touch(job, { stage: 'vault-error', error: errMsg(vaultErr) }) // tick() watches the Out forwarder until its deadline
      await this.save()
    })
    if (job.stage === 'vault-error') throw new Error(`The private payment failed: ${job.error}`)
    return job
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
  async orderPreview(r: OrderRequest): Promise<OrderPreview> {
    const { t, index } = await this.activeTrader()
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
  async order(r: OrderRequest) {
    const { t, index } = await this.activeTrader()
    const { m, px, size } = await this.prepareOrder(r, t)
    return this.placeOrder(r, t, index, m, px, size)
  }

  private async placeOrder(r: OrderRequest, t: HlTrader, index: number, m: HlMarket, px: number, size: number) {
    const isPerp = m.kind === 'perp'
    const reduceOnly = !!r.reduceOnly
    if (isPerp && r.leverage && !reduceOnly) {
      const mode = r.marginMode === 'isolated' || m.isolatedOnly ? 'isolated' : 'cross'
      const lev = Math.min(Math.max(1, Math.round(r.leverage)), m.maxLeverage)
      const key = `${index}:${m.coin}`
      if (this.leverage.get(key) !== `${lev}:${mode}`) {
        await t.setLeverage(m.coin, lev, mode)
        this.leverage.set(key, `${lev}:${mode}`)
      }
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
    } finally {
      await this.serial(async () => {
        this.book!.noteDexes(index, t.dexes)
        await this.save()
      })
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
    const { t } = await this.activeTrader()
    return t.cancel(coin, Number(oid))
  }

  async cancelAll() {
    const { t } = await this.activeTrader()
    return t.cancelAll()
  }

  async closePosition(coin: string, size?: number) {
    const { t } = await this.activeTrader()
    return t.closePosition(coin, size ? { size } : {})
  }

  // ---------------------------------------------------------------- return to the vault

  private newReturnJob(index: number, amount: bigint, timing: 'now' | 'private'): PerpsJob {
    const nowMs = this.now()
    const rec = this.book!.record(index)!
    const j: PerpsJob = {
      id: rid(), kind: 'return', accountIndex: index, account: rec.address, transferIndex: this.freshTransfer(index), amount: amount.toString(),
      stage: 'scheduled', createdAt: nowMs, updatedAt: nowMs,
      notBefore: timing === 'now' ? nowMs : schedulePerpsReturn({ now: nowMs, config: this.d.returnDelay ? { returnDelay: this.d.returnDelay } : undefined }),
    }
    this.state!.jobs.push(j)
    return j
  }

  /**
   * Return `amount` USDC (partial) from an account to the vault. `timing: 'private'` (default) sends it at a random
   * time 5-60 min later (PERPS-A.md 5); 'now' sends it at once. The account keeps trading.
   */
  async returnFunds(o: { amount: string; timing?: 'now' | 'private'; index?: number }) {
    const job = await this.serial(async () => {
      await this.load()
      const index = o.index ?? this.active()?.index
      const rec = index === undefined ? undefined : this.book!.record(index)
      if (!rec || rec.state === 'returned') throw new Error('No account to return from')
      const amount = parseUnits(String(o.amount).trim().replace(/,/g, ''), 6)
      if (amount < U) throw new Error('Return at least 1 USDC')
      const bal = await perpsAccountBalance(this.info, rec.address)
      const reserved = this.pendingReturns(rec.index)
      if (bal.perps + bal.spot - reserved < amount) {
        throw new Error(`Only ${usd6(bal.perps + bal.spot - reserved > 0n ? bal.perps + bal.spot - reserved : 0n)} USDC can be returned now (the rest is margin in use or already on its way)`)
      }
      const j = this.newReturnJob(rec.index, amount, o.timing ?? 'private')
      await this.save()
      return j
    })
    if (job.notBefore! <= this.now()) await this.sendReturn(job.id).catch(() => {})
    return this.job(job.id)
  }

  /** USDC of returns of an account that have not left it yet */
  private pendingReturns(index: number) {
    return this.state!.jobs.filter((j) => j.kind === 'return' && j.accountIndex === index && (j.stage === 'scheduled' || j.stage === 'sending')).reduce((a, j) => a + BigInt(j.amount), 0n)
  }

  /**
   * End the session: cancel every order, close every position, sell spot tokens, gather the USDC and return it all
   * (privately timed unless 'now'). The next funding uses a fresh one-time account.
   */
  async endSession(o: { timing?: 'now' | 'private' } = {}) {
    await this.load()
    const a = this.active()
    if (!a) throw new Error('No active session')
    if (this.state!.jobs.some((j) => j.kind === 'fund' && j.accountIndex === a.index && !TERMINAL.has(j.stage) && j.stage !== 'stuck')) {
      throw new Error('A funding of this account is still on its way. Wait until it is credited.')
    }
    const t = await this.trader(a.index)
    const report = await closeEverything(t)
    const result = await this.serial(async () => {
      this.book!.noteDexes(a.index, t.dexes)
      if (!report.flat) {
        await this.save()
        throw new Error(`Could not close everything: ${report.leftovers.map((l) => `${l.coin} (${l.reason})`).join(', ')}. Try again.`)
      }
      this.book!.markClosing(a.index)
      const amount = parseUnits(report.usdc.toFixed(6), 6) - this.pendingReturns(a.index)
      let job: PerpsJob | undefined
      if (amount >= U) job = this.newReturnJob(a.index, amount, o.timing ?? 'private')
      else if (!this.state!.jobs.some((j) => j.kind === 'return' && j.accountIndex === a.index && !TERMINAL.has(j.stage))) this.book!.markReturned(a.index)
      this.traders.delete(a.index)
      await this.save()
      return { job, closed: report.closed.length, sold: report.sold.length, cancelled: report.cancelled, usdc: report.usdc, leftovers: report.leftovers }
    })
    if (result.job && result.job.notBefore! <= this.now()) await this.sendReturn(result.job.id).catch(() => {})
    return { ...result, job: result.job ? this.job(result.job.id) : undefined }
  }

  /** quote, check, register the In forwarder with the keeper, sign the nonce mapping + sendAsset, submit */
  private sendReturn(jobId: string) {
    return this.serial(async () => {
      const j = this.job(jobId)
      if (j.stage !== 'scheduled') return j
      this.sendingNow.add(j.id)
      try {
        return await this.sendReturnNow(j)
      } finally {
        this.sendingNow.delete(j.id)
      }
    })
  }

  private async sendReturnNow(j: PerpsJob) {
    {
      this.touch(j, { stage: 'sending', error: undefined })
      await this.save()
      let submitted = false
      try {
        const ends = await this.ends()
        const account = this.book!.account(j.accountIndex)
        const amount = BigInt(j.amount)
        const bal = await perpsAccountBalance(this.info, account.address)
        if (bal.perps < amount) {
          if (bal.perps + bal.spot < amount) throw new Error(`the account holds ${usd6(bal.perps + bal.spot)} USDC free, less than ${usd6(amount)}`)
          const t = await this.trader(j.accountIndex)
          await t.usdClassTransfer(usd6(amount - bal.perps), true)
        }
        const nowS = Math.floor(this.now() / 1000)
        const plan = planPerpsReturn(this.d.keys, ends, { accountIndex: j.accountIndex, transferIndex: j.transferIndex, amount, now: nowS, config: this.fundCfg })
        this.touch(j, {
          plannedAt: nowS, forwarder: plan.inAddress, deadline: Number(plan.in.openUntil), minArrival: plan.in.minAmount.toString(),
          helper: plan.keys.helper.address, fallback: plan.keys.fallback.address, struct: jsonStruct(plan.in), sinkData: plan.inSinkData,
        })
        await this.save() // the In forwarder's parameters are kept before anything is sent
        const raw = await fetchPerpsQuote(perpsReturnQuoteRequest(plan), { proxyUrl: this.d.keeperUrl, fetch: this.f })
        const q = checkPerpsReturnQuote(raw, plan, { now: this.now() })
        await this.keeperPost('/v1/jobs', perpsReturnKeeperJob(plan)) // register the In forwarder FIRST
        const signed = await signHyperCoreDeposit(account, q)
        submitted = true
        await submitHyperCoreDeposit(signed, { proxyUrl: this.d.keeperUrl, hyperliquidApi: this.d.hlApi.replace(/\/+$/, ''), fetch: this.f })
        this.touch(j, { stage: 'sent', sentAt: this.now(), expected: q.expectedOut.toString() })
      } catch (e) {
        // before the sendAsset nothing moved; a refused sendAsset moved nothing either (PERPS-A.md 8)
        this.touch(j, { stage: 'retry', error: `${submitted ? 'Hyperliquid refused the transfer' : 'Not sent'}: ${errMsg(e)}`, ...(submitted ? { submitted: true } : {}) })
      }
      await this.save()
      return j
    }
  }

  // ---------------------------------------------------------------- progress (alarm + while a page is open)

  /** advance every transfer that is due or in flight. Safe to call often. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking
    this.ticking = (async () => {
      try {
        await this.load()
        this.lastTick = this.now()
        for (const j of [...this.state!.jobs]) {
          if (TERMINAL.has(j.stage)) continue
          try {
            if (j.kind === 'return' && j.stage === 'scheduled' && (j.notBefore ?? 0) <= this.now()) await this.sendReturn(j.id)
            else if (j.kind === 'return' && j.stage === 'sending' && !this.sendingNow.has(j.id) && this.now() - j.updatedAt > SENDING_STALE_MS) {
              // interrupted mid-send (the service worker was stopped, the browser closed): it stayed 'sending' forever with
              // no action and its USDC reserved (live, mainnet 2026-12-01). The sendAsset may or may not have gone out, so it
              // becomes a submitted 'retry': its In forwarder stays watched, and Retry starts a new attempt.
              await this.serial(async () => {
                this.touch(j, { stage: 'retry', submitted: true, error: 'Interrupted while sending (the wallet was closed). If it went out it still arrives; otherwise use Retry.' })
                await this.save()
              })
            }
            else if (j.kind === 'fund') await this.serial(() => this.stepFund(j))
            else if (j.kind === 'return') await this.serial(() => this.stepReturn(j))
          } catch (e) {
            j.error = errMsg(e)
          }
        }
      } finally {
        this.ticking = undefined
      }
    })()
    return this.ticking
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

  private async stepFund(j: PerpsJob) {
    const nowS = Math.floor(this.now() / 1000)
    const k = await this.keeperView(j.forwarder)
    const ks = k?.state
    if (ks) j.keeperState = ks
    const seen = typeof k?.funded === 'boolean' // the keeper reports what it observed (no RPC read here)
    const before = j.stage
    if (j.stage === 'vault-error' && j.forwarder) {
      let arrived: boolean | undefined = seen ? !!(k!.funded || k!.forwarded) : ks === 'forwarded' ? true : undefined
      if (arrived === undefined && this.chainDue(j)) {
        const usdc = this.usdc()
        arrived = (usdc ? await this.d.chain!.erc20Balance(usdc, j.forwarder).catch(() => 0n) : 0n) >= BigInt(j.amount)
      }
      if (arrived) {
        const s = this.state!
        s.funded[j.accountIndex] = (BigInt(s.funded[j.accountIndex] ?? '0') + BigInt(j.amount)).toString()
        this.touch(j, { stage: 'vault-sent', error: undefined })
      } else if (arrived === false && nowS > (j.deadline ?? 0) + 600) this.touch(j, { stage: 'failed', error: 'The private payment did not go through; nothing left your private balance.' })
    }
    if (j.stage === 'vault-sent' && ks === 'forwarded') this.touch(j, { stage: 'relaying' })
    if (ks === 'failed') this.touch(j, { stage: 'stuck', reason: 'relay-failed' })
    if ((j.stage === 'vault-sent' || j.stage === 'relaying' || j.stage === 'stuck') && (await this.credited(j))) {
      this.touch(j, { stage: 'credited', reason: undefined })
      this.markLive(j.accountIndex)
    }
    if (j.stage === 'credited') {
      try {
        const t = await this.trader(j.accountIndex)
        await t.setup()
        this.setupDone.add(j.accountIndex)
        this.touch(j, { stage: 'ready', error: undefined })
      } catch (e) {
        j.error = `Account setup: ${errMsg(e)}`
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
    if (j.stage !== before) await this.save()
  }

  private async stepReturn(j: PerpsJob) {
    // a 'retry' whose sendAsset was handed over may still have moved the USDC: keep watching its In forwarder
    if (j.stage !== 'sent' && j.stage !== 'arrived' && j.stage !== 'stuck' && !(j.stage === 'retry' && j.submitted)) return
    const before = j.stage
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
        this.returnConfirmed(j)
      }
    } else if (ks === 'done' && bal === 0n) {
      this.touch(j, { stage: k?.rescued || (k?.rescued === undefined && nowS > (j.deadline ?? 0)) ? 'rescued' : 'done', reason: undefined })
      this.returnConfirmed(j)
    } else if (bal > 0n) {
      if (nowS > (j.deadline ?? 0)) this.touch(j, { stage: 'stuck', reason: 'late' })
      else if (j.stage === 'sent' || j.stage === 'retry' || (j.stage === 'stuck' && j.reason === 'nothing-arrived')) this.touch(j, { stage: 'arrived', reason: undefined, error: undefined })
      else if (j.stage === 'arrived' && this.now() - j.updatedAt > 15 * MIN) this.touch(j, { stage: 'stuck', reason: 'not-completed' })
    } else if (j.stage === 'sent' && this.now() - (j.sentAt ?? j.createdAt) > 30 * MIN) {
      this.touch(j, { stage: 'stuck', reason: 'nothing-arrived' })
    }
    if (j.stage !== before) await this.save()
  }

  /** a closing account whose returns are all through is 'returned' */
  private maybeReturned(index: number) {
    const rec = this.book!.record(index)
    if (rec?.state !== 'closing') return
    if (this.state!.jobs.some((x) => x.kind === 'return' && x.accountIndex === index && !TERMINAL.has(x.stage) && !this.removable(x))) return
    this.book!.markReturned(index, this.now())
  }

  /** a return went through: the attempts it replaced (retries) are retired, then the account may be 'returned' */
  private returnConfirmed(j: PerpsJob) {
    const retire = (id: string) => {
      for (const x of this.state!.jobs) {
        if (x.supersededBy === id && !x.retired) {
          x.retired = true
          retire(x.id)
        }
      }
    }
    retire(j.id)
    this.maybeReturned(j.accountIndex)
  }

  /** the retry that replaced `j`, while it is still kept */
  private successor(j: PerpsJob): PerpsJob | undefined {
    return j.supersededBy ? this.state!.jobs.find((x) => x.id === j.supersededBy) : undefined
  }

  /**
   * A replaced return attempt whose record is no longer needed: its replacement went through, or it never handed
   * its sendAsset to Hyperliquid (nothing can reach its In forwarder).
   */
  private removable(j: PerpsJob): boolean {
    if (!this.successor(j)) return false
    return !!j.retired || (j.stage === 'retry' && !j.submitted)
  }

  private markLive(index: number) {
    const s = this.state!
    s.live = { ...(s.live ?? {}), [index]: true }
  }

  private usdc(): Address | undefined {
    const u = this.d.deployment?.USDC
    return u ? getAddress(String(u)) : undefined
  }

  // ---------------------------------------------------------------- recovery

  actionsFor(j: PerpsJob): JobAction[] {
    if (TERMINAL.has(j.stage)) return ['dismiss']
    if (j.kind === 'return' && this.successor(j)) {
      // retried: keep the recovery of this attempt's In forwarder (the USDC may still reach it), no second retry or
      // cancel; it can be removed once the retry went through (or if this attempt never sent anything)
      const keep = this.returnActions(j).filter((a) => a !== 'retry' && a !== 'cancel' && a !== 'sendNow')
      return this.removable(j) ? [...keep, 'dismiss'] : keep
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

  /** the recovery buttons of a transfer (refund / complete / rescue from the seed-derived helper, gas drops, retry) */
  async jobAction(jobId: string, action: JobAction) {
    await this.load()
    const j = this.job(jobId)
    // only what the transfer's current stage offers (the same list the UI shows)
    if (!this.actionsFor(j).includes(action)) throw new Error(`"${action}" is not possible for this transfer now (${j.stage}${j.reason ? `, ${j.reason}` : ''})`)
    switch (action) {
      case 'dismiss':
        if (!TERMINAL.has(j.stage) && !this.removable(j)) throw new Error('Only finished transfers can be removed')
        return this.serial(async () => { this.state!.jobs = this.state!.jobs.filter((x) => x.id !== j.id); await this.save() })
      case 'cancel':
        if (j.kind !== 'return' || (j.stage !== 'scheduled' && j.stage !== 'retry')) throw new Error('Only a return that has not been sent can be cancelled')
        return this.serial(async () => {
          this.state!.jobs = this.state!.jobs.filter((x) => x.id !== j.id)
          for (const x of this.state!.jobs) if (x.supersededBy === j.id) x.supersededBy = undefined // the attempt it replaced is current again
          const rec = this.book!.record(j.accountIndex)
          if (rec?.state === 'closing') this.book!.reopen(j.accountIndex) // its USDC stays on the account: return it later
          await this.save()
        })
      case 'sendNow':
        if (j.stage !== 'scheduled') throw new Error('Not waiting')
        await this.serial(async () => { this.touch(j, { notBefore: this.now() }); await this.save() })
        return this.sendReturn(j.id)
      case 'retry': {
        // a new transfer index (new In forwarder, new note keys). The old attempt is KEPT (L-c): its record is the only
        // way to complete / rescue its In forwarder if the earlier USDC arrives after all; it is watched until the
        // retry went through and can be removed then.
        const bal = await perpsAccountBalance(this.info, j.account)
        if (bal.perps + bal.spot < BigInt(j.amount)) throw new Error(`The account holds ${usd6(bal.perps + bal.spot)} USDC free; the earlier attempt may still be on its way`)
        const nj = await this.serial(async () => {
          if (this.successor(j) || !this.actionsFor(j).includes('retry')) throw new Error('This transfer was already retried')
          const x = this.newReturnJob(j.accountIndex, BigInt(j.amount), 'now')
          this.touch(j, { supersededBy: x.id })
          await this.save()
          return x
        })
        return this.sendReturn(nj.id)
      }
      case 'gasDropVault': {
        if (!this.d.vault || !this.d.deployment?.WHYPE) throw new Error('The private balance is not available')
        const helper = await this.helperOf(j)
        return this.d.vault.unshield(getAddress(String(this.d.deployment.WHYPE)), GAS_DROP_WHYPE, helper.address, true)
      }
      case 'gasDropAccount':
        return this.gasDropFromAccount(j)
      case 'refund': case 'complete': case 'rescueIn': {
        const ends = await this.ends()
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
        await this.serial(async () => {
          if (action === 'refund') this.touch(j, { stage: 'refunded', reason: undefined })
          else this.touch(j, { stage: action === 'complete' ? 'done' : 'rescued', reason: undefined })
          if (j.kind === 'return') this.returnConfirmed(j)
          await this.save()
        })
        return hash
      }
    }
    throw new Error(`unknown action ${action}`)
  }

  private async helperOf(j: PerpsJob) {
    return perpsTransferKeys(this.d.keys, j.accountIndex, j.transferIndex).helper
  }

  /** 1 USDC from the one-time account -> native HYPE for the transfer's helper (Relay, PERPS-A.md 4.3) */
  private async gasDropFromAccount(j: PerpsJob) {
    const account = this.book!.account(j.accountIndex)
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

  /** a restored wallet: find used one-time accounts from the seed (scan through the proxy) and add them to the book */
  async recover(o: { gapLimit?: number } = {}) {
    await this.load()
    const found = await HlAccountBook.recover(this.client, this.d.keys, { gapLimit: o.gapLimit ?? 5, derive: perpsAccount })
    return this.serial(async () => {
      const cur = this.book!.toJSON()
      const known = new Set(cur.accounts.map((a) => a.index))
      const add = found.all().filter((a) => !known.has(a.index))
      this.book = new HlAccountBook(this.d.keys, { ...cur, nextIndex: Math.max(cur.nextIndex, found.toJSON().nextIndex), accounts: [...cur.accounts, ...add].sort((a, b) => a.index - b.index) })
      this.book.mode = 'perSession'
      // transfer indexes are random (freshTransfer): nothing to skip for accounts used on another device
      for (const a of add) this.markLive(a.index) // found because it was used: it exists on HyperCore
      await this.save()
      return { added: add.map((a) => ({ index: a.index, address: a.address, state: a.state })) }
    })
  }
}
