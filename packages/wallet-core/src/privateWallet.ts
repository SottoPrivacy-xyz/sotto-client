/**
 * PRIVATE WALLET INTEGRATION POINT (shield / send privately / unshield / balances).
 *
 * The client library wallet keeps its synced state (leaves, nullifiers, its notes, the vault tree) encrypted in `env.store` and
 * syncs only the delta after a restart (`start()`; client syncCache.ts). The popup and the background only see the
 * `PrivateWallet` interface below.
 */
import {
  SottoVaultWallet, quoteRpcUrl, quoteTransport, type VaultArtifacts, type VaultDeployment, type VaultProgress, type SottoKeys, type KVStore, type PrivacyWarning,
  type Prepared, type PreparedKind, type PreparedState, type RelayOptions, type SendOptions,
} from '@sotto/client'
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex, type LocalAccount } from 'viem'
import type { NetworkConfig } from './networkTypes'
import { encodeAddress, encodePaymentLink, roundExitAmount, type ExactSwapOptions, type SpendFingerprints, type SwapLimit, type UpkeepOptions, type UpkeepResult } from '@sotto/client'
import { wireMark, wireTiming, type ActOptions, type ActionMark, type ActionTiming, type TradePath } from './speed'

export interface PrivateBalance {
  token: Address
  symbol: string
  decimals: number
  balance: bigint
  notes: number
}

export type PrivateProgress = VaultProgress

export interface PrivateWallet {
  /** shielded receiving address (display only) */
  readonly address: string
  /**
   * bring the wallet up (unlock / browser or extension start): prover loading, device cache, delta sync. Resolves when
   * the notes are known; idempotent. Background preparations may start from the cached state before that.
   */
  start(o?: { warmup?: boolean }): Promise<void>
  /** the wallet's state is known (cache restored or synced) */
  readonly stateKnown: boolean
  /**
   * the ML-KEM key in the indexer's key directory (start() publishes it once, through the private transport): without
   * it nobody can pay the address except by a payment link. 'published' | 'unknown' | 'not published: <reason>'
   */
  readonly pqKeyStatus: string
  /** publish the ML-KEM key now if the directory does not serve it yet (retry after an error) */
  ensurePqKeyPublished(): Promise<boolean>
  balances(): Promise<PrivateBalance[]>
  /** public -> private. The deposit is public on-chain: address, token and amount are visible */
  shield(from: LocalAccount, token: Address, amount: bigint): Promise<Hex>
  /** private -> private (token hidden when a WHYPE gas note pays the relayer) */
  send(token: Address, to: string, amount: bigint): Promise<Hex>
  /**
   * private -> public address (the withdrawal is public: token, amount, recipient). `gasDrop`: the relayer also
   * sends the recipient a little native HYPE for gas, paid inside its fee (for a fresh, empty address)
   */
  unshield(token: Address, amount: bigint, to: Address | undefined, gasDrop?: boolean): Promise<Hex>
  fee(token: Address, kind: 'transfer' | 'withdraw' | 'withdraw_gas' | 'swap'): Promise<bigint>
  /** the gas drop for a withdrawal of `token`: HYPE wei it delivers, and the relayer fee with / without it (token units) */
  gasDropQuote(token: Address): Promise<{ drop: bigint; withDrop: bigint; without: bigint }>
  /**
   * private -> a registered hub adapter with proof-bound instructions (perps funding: the perps ElysiumBridge funds a
   * one-time Out forwarder in the same transaction, see client perpsFunding.ts). Relayed as kind `swap`.
   */
  spendToAdapter(token: Address, amount: bigint, adapter: Address, adapterData: Hex, o?: { allowVisibleFee?: boolean; repeatOf?: string; since?: number }): Promise<Hex>
  /** how a `kind` spend of `token` would pay the relayer now: a private WHYPE gas note (hidden) or the token (visible) */
  feePreview(token: Address, kind: 'transfer' | 'withdraw' | 'withdraw_gas' | 'swap'): Promise<{ via: 'gas-note' | 'token'; fee: bigint; feeToken: Address }>
  /**
   * expected output of a private trade (after the 0.3% swap fee), best route first; 0 = no route. `amountIn` is what
   * the trade will really spend: the public amount, rounded under the privacy policy (privacy audit #3). With
   * `slippageBps`, the numbers of a swap to show: what leaves the balance at most (`spent`), the least that comes back
   * (`minOut`), and the `limit` that swap() / submitPrepared() keep to
   */
  quote(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { shared?: boolean; slippageBps?: number }): Promise<SwapQuote>
  /**
   * what a public exit (withdrawal / swap input) of `amount` really uses (rounded under the privacy policy) and its
   * privacy warnings (exact public amount, rounding leftover only; a withdrawal also the deposit checks, with
   * `recipient` the withdraw-to-depositor one); show it before the user confirms
   */
  exitPreview(token: Address, amount: bigint, kind: 'withdraw' | 'swap', recipient?: Address): Promise<{ amount: bigint; requested: bigint; rounded: boolean; leftover: bigint; warnings: PrivacyWarning[] }>
  /**
   * private buy with WHYPE: a pre-proved ticket when one of that size is ready (~1 s), else a proof at click. The
   * result carries the action's timeline (speed.ts ActionTiming); `o.onMark` gets each mark as it happens.
   */
  buyFast(token: Address, amountWhype: bigint, o?: ActOptions): Promise<FastResult>
  /** private sell of a share of the position back to WHYPE (sell ticket when ready, else the prepared quick sell) */
  sellFast(token: Address, fractionBps: number, o?: ActOptions & { slippageBps?: number; noPreempt?: boolean }): Promise<FastResult>
  /** ready tickets (for the UI) */
  /** `coolingUntil` (unix ms): the ticket's last order failed; it rests until then (relayer NOTES_COOLDOWN) */
  tickets(): Promise<{ kind: 'buy' | 'sell'; tokenIn: Address; amount: bigint; sellFractionBps?: number; health: string; coolingUntil?: number }[]>
  /** background: keep the ticket stock (one proof per call) */
  provisionTickets(): Promise<string[]>
  /** background: keep the balance trade-ready (at most one bounded merge per call, SDK keepTradeReady) */
  keepTradeReady(o?: UpkeepOptions): Promise<UpkeepResult>
  /** any token -> any token, from the private balance back into it (WHYPE buys of a standard size use tickets) */
  /**
   * `minOutPer`: a floor of the output (amountIn * out / per), e.g. an order's limit; the proof never accepts less.
   * With a floor, WHYPE buys skip the ticket / prepared paths (their minimum comes from their own quote).
   * `limit`: the numbers a quote of `amountIn` showed; every path keeps to them
   */
  swap(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { slippageBps?: number; limit?: SwapLimit; minOutPer?: { out: bigint; per: bigint }; noPreempt?: boolean } & ActOptions): Promise<{ hash: Hex; viaTicket: boolean; path?: TradePath } & ActionTiming>
  /** a new fresh one-time address of this wallet and its index (the index recovers its key from the seed) */
  freshAddress(): Promise<{ address: Address; index: number }>
  /** keep the ticket click path free of network reads while a trade screen is open */
  warmTickets(): Promise<void>
  /** whether this deployment supports tickets */
  readonly ticketsAvailable: boolean

  // ---------------------------------------------------------------- speed (click -> inclusion)

  /** relayer keep-alive + ticket store + tree counters; every ~2 s while a trade / send screen is open */
  warm(): Promise<void>
  /** pairs on screen: read their independent price check in the background (SDK watchPrices) */
  watchPrices(pairs: readonly (readonly [Address, Address])[]): void
  /** keep fresh quotes (and pre-built calldata) for every quick-buy size and ready sell ticket of `token` */
  watchToken(token: Address): void
  unwatchToken(token: Address): void
  /**
   * quick trades (client QuickTrades): keep one swap proved ahead for the quick buy of `buy` WHYPE and / or the quick sell
   * of `sellBps` of `token` while it is on screen (renew with quickRenew; stop when hidden / closed)
   */
  quickSet(token: Address, sel: QuickSelectionWire): QuickStatusWire
  quickRenew(token?: Address): number
  quickStop(token?: Address): void
  quickStatus(token: Address): QuickStatusWire
  /** send() / unshield() with the action's timeline */
  sendTimed(token: Address, to: string, amount: bigint, o?: ActOptions): Promise<{ hash: Hex } & ActionTiming>
  /** `noPreempt`: a background spend (an order fill) never takes a gas note back from the user's prepared trades */
  unshieldTimed(token: Address, amount: bigint, to: Address | undefined, gasDrop?: boolean, o?: ActOptions & { noPreempt?: boolean }): Promise<{ hash: Hex } & ActionTiming>
  /**
   * prove now, relay at the click (client Prepared): the proof never leaves the wallet; callers hold the id only. One per
   * form: cancel the previous one when the form changes.
   */
  prepareSend(token: Address, to: string, amount: bigint): PreparedInfo
  prepareUnshield(token: Address, amount: bigint, to: Address, gasDrop?: boolean): PreparedInfo
  prepareSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint, o?: { slippageBps?: number }): PreparedInfo
  /** the prepared transaction's current state (undefined: unknown id) */
  preparedInfo(id: string): PreparedInfo | undefined
  /** resolves with the info once the proof is ready; rejects when preparing failed or it was cancelled */
  preparedReady(id: string): Promise<PreparedInfo>
  /** its numbers as soon as its quote is there (the proof may still run); one made again meanwhile keeps its minimum */
  preparedQuoted(id: string): Promise<PreparedInfo | undefined>
  /** relay a prepared transaction (re-proved transparently when it became invalid: `reproved`); swaps keep to `limit` */
  submitPrepared(id: string, o?: ActOptions & { kinds?: PreparedKind[]; limit?: SwapLimit }): Promise<PreparedResult>
  cancelPrepared(id: string): boolean
  /** every action mark (any action), e.g. for a speed log; returns the unsubscribe function */
  onMark(fn: (m: ActionMark) => void): () => void
}

export interface SwapQuote {
  amountOut: bigint
  route: string
  amountIn: bigint
  spent?: bigint
  minOut?: bigint
  limit?: SwapLimit
}

/** a fast trade's result: how it ran (`path`) and why it retried (`retryReason`, in the timing) */
export type FastResult = { hash: Hex; viaTicket: boolean; path: TradePath; reproved?: boolean } & ActionTiming

/** the quick selection of a token (amounts in base units) */
export interface QuickSelectionWire {
  buy?: bigint | null
  sellBps?: number | null
  slippageBps?: number
}

/** a quick side as callers see it: ready / preparing / waiting, and the prepared swap's quote */
export interface QuickSideWire {
  state: 'ready' | 'preparing' | 'waiting'
  amountIn?: bigint
  amountOut?: bigint
  minOut?: bigint
  expiresAt?: number
  note?: string
}

export interface QuickStatusWire {
  token: Address
  buy: QuickSideWire | null
  sell: QuickSideWire | null
}

/** what callers see of a prepared transaction (never the proof or the notes) */
export interface PreparedInfo {
  id: string
  kind: PreparedKind
  state: PreparedState
  /** what leaves the notes (rounded for public exits); final once ready */
  amountIn: bigint
  /** swaps: the quoted output of the prepared route */
  amountOut?: bigint
  /** swaps: the minimum output its proof enforces */
  minOut?: bigint
  /** swaps: the prepared route's description */
  route?: string
  /** swaps: unix ms of the quote behind the prepared route */
  quotedAt?: number
  /** swaps: what leaves the balance at most, a fee paid in the token included, and the limits of showing these numbers */
  spent?: bigint
  limit?: SwapLimit
  expiresAt: number
  tokenIn: Address
  tokenOut?: Address
  slippageBps?: number
}

export type PreparedResult = { hash: Hex; viaTicket: false; reproved: boolean; amountIn: bigint; amountOut?: bigint; kind: PreparedKind } & ActionTiming

/** at most this many prepared transactions per wallet (the oldest is cancelled) */
export const MAX_PREPARED = 6

export type Availability = { ok: true } | { ok: false; reason: string }

export interface PrivateEnv {
  network: NetworkConfig
  indexerUrl?: string
  relayerUrl?: string
  /** `{ prover }`: the extension's routed UltraHonk prover (in-worker or offscreen) */
  artifacts: VaultArtifacts
  /**
   * device storage for the privacy queue and the ticket stock (chrome.storage.local in the extension; the client library
   * encrypts every value with the viewing key). Without it they live in memory and are lost when the worker stops.
   */
  store?: KVStore
  /**
   * swap quotes (KyberSwap / Montra) through this server's /v1/swap/* (services/bridge-keeper, the same URL as the
   * perps keeper): the third parties see our IP, not the user's (privacy audit #4). Unset = direct (fallback).
   */
  quoteProxyUrl?: string
  /**
   * transport hook for the indexer, relayer and quote requests (Tor / OHTTP / a proxy; client `transport.fetch`).
   * A settings toggle can route everything through it; default: the platform fetch.
   */
  fetch?: typeof fetch
  /** longest time of one indexer / relayer read (client `transport.timeoutMs`); unset = no limit of our own */
  requestTimeoutMs?: number
  /** stop waiting for a submission the relayer has not called sent after this time (client `transport.answerMs`); unset = no limit */
  answerMs?: number
  /**
   * read-only JSON-RPC for route quoting (bridge-keeper POST /v1/swap/rpc): the user's IP never reaches the public RPC
   * next to the pair and amount of a coming swap. Default: quoteRpcUrl(quoteProxyUrl) when quoteProxyUrl is set; '' =
   * off (quotes read the public RPC, as before).
   */
  quoteRpcUrl?: string
  /**
   * cross-context lock for fresh withdrawal addresses (the site wallet: a Web Lock `sotto-fresh-<wallet>`, every tab
   * has its own worker on one IndexedDB store): allocation and the "submitting" mark run inside it (review round 3 R4)
   */
  freshLock?: <T>(fn: () => Promise<T>) => Promise<T>
}

/** whether private features can run on this network with the current client/deployment */
export function availability(env: PrivateEnv): Availability {
  const d = env.network.private?.deployment
  if (!d) return { ok: false, reason: `Private balances are not available on ${env.network.name}` }
  if (!d.vault) return { ok: false, reason: `The shielded vault is not deployed on ${env.network.name} yet` }
  if (!env.indexerUrl || !env.relayerUrl) return { ok: false, reason: 'Set the indexer and relayer URLs in Settings' }
  return { ok: true }
}

const chainOf = (n: NetworkConfig) =>
  defineChain({ id: n.chainId, name: n.name, nativeCurrency: n.currency, rpcUrls: { default: { http: [n.rpcUrl] } } })

/** the quote RPC URL an env uses (undefined = none: quotes read the public RPC) */
export function quoteRpcOf(env: Pick<PrivateEnv, 'quoteRpcUrl' | 'quoteProxyUrl'>): string | undefined {
  if (env.quoteRpcUrl !== undefined) return env.quoteRpcUrl || undefined
  return env.quoteProxyUrl ? quoteRpcUrl(env.quoteProxyUrl) : undefined
}

type PreparedEntry = {
  p: Prepared<any>
  info: Pick<PreparedInfo, 'tokenIn' | 'tokenOut' | 'slippageBps'>
  /** swaps: the form it was made for */
  form?: string
  /** make the same transaction again (fresh notes, root, quote): the id the caller holds stays the same */
  remake?: () => Prepared<any>
  remadeAt?: number
  /** why it was last made again (a stale input, a moved quote...): logged with the action when it is submitted */
  remadeBecause?: string
}

/** a display quote waits this long for the first sync of the private balance */
const FIRST_SYNC_MS = 2_000
/** preparedQuoted waits this long for the quote behind a proof */
const PREPARED_QUOTE_WAIT_MS = 5_000
/** a shown minimum is taken over by a proof made within this time */
const SHOWN_MS = 2 * 60_000
/** one swap form: the pair, the typed amount and the slippage */
const formOf = (tokenIn: Address, tokenOut: Address, amount: bigint, slippageBps: number) => `${tokenIn}:${tokenOut}:${amount}:${slippageBps}`.toLowerCase()

/** a prepared transaction is made again at most this often when it keeps going stale */
export const PREPARED_REMAKE_MIN_MS = 10_000

/** the exactly-once options of a call (never from a page: they stay inside this process) */
const relayOf = (o?: RelayOptions): RelayOptions => ({
  ...(o?.beforeRelay ? { beforeRelay: o.beforeRelay } : {}), ...(o?.mayRelay ? { mayRelay: o.mayRelay } : {}), ...(o?.conflictWith?.length ? { conflictWith: o.conflictWith } : {}), ...(o?.answerMs ? { answerMs: o.answerMs } : {}),
  ...(o?.since !== undefined ? { since: o.since } : {}),
})

export class VaultWalletAdapter implements PrivateWallet {
  /** every action awaits `beforeRelay` before each hand-over (orders.ts) */
  readonly recordsHandover = true
  private readonly w: SottoVaultWallet
  /** set synchronously around an client call: the action's first mark (`click`) names its op id */
  private capture?: (op: string) => void
  private readonly opListeners = new Map<string, (m: ActionMark) => void>()
  private readonly opRelays = new Map<string, NonNullable<ActOptions['onRelay']>>()
  /** asked right before anything (also a merge or a ticket) is handed to the relayer; throwing calls it off */
  relayGate?: () => void
  private readonly opHash = new Map<string, string>()
  private readonly markListeners = new Set<(m: ActionMark) => void>()
  private readonly preparedById = new Map<string, PreparedEntry>()
  /** the minimum last shown per swap form */
  private readonly shownMin = new Map<string, { amountIn: bigint; minOut: bigint; at: number }>()

  constructor(private readonly env: PrivateEnv, keys: SottoKeys, readonly address: string, onProgress?: (p: PrivateProgress) => void) {
    const a = availability(env)
    if (!a.ok) throw new Error(a.reason)
    const chain = chainOf(env.network)
    const qrpc = quoteRpcOf(env)
    this.w = new SottoVaultWallet({
      keys,
      publicClient: createPublicClient({ chain, transport: http(env.network.rpcUrl) }) as any,
      deployment: env.network.private!.deployment as VaultDeployment,
      indexerUrl: env.indexerUrl!,
      relayerUrl: env.relayerUrl!,
      artifacts: env.artifacts,
      store: env.store,
      onProgress: (p) => {
        this.progress(p)
        onProgress?.(p)
      },
      quoteProxyUrl: env.quoteProxyUrl,
      // route quoting reads through the keeper's read-only proxy (privacy: not from this IP to the public RPC);
      // identical reads made at the same moment (several quote entries in one tick) share one call (client quoteCache.ts)
      ...(qrpc ? { quoteClient: createPublicClient({ chain, transport: quoteTransport(http(qrpc, { batch: true, ...(env.fetch ? { fetchFn: env.fetch } : {}) })) }) as any } : {}),
      ...(env.fetch || env.requestTimeoutMs || env.answerMs ? { transport: { ...(env.fetch ? { fetch: env.fetch } : {}), ...(env.requestTimeoutMs ? { timeoutMs: env.requestTimeoutMs } : {}), ...(env.answerMs ? { answerMs: env.answerMs } : {}) } } : {}),
      ...(env.freshLock ? { freshLock: env.freshLock } : {}),
    })
    this.w.onRelay = (e) => {
      this.relayGate?.()
      try {
        if (e.op) this.opRelays.get(e.op)?.({ nullifiers: [...e.nullifiers], ...(e.quotedOut !== undefined ? { quotedOut: e.quotedOut } : {}) })
      } catch {}
    }
  }

  /** the client library vault wallet underneath (fresh addresses, deposits, history): for the public client and tools */
  get core(): SottoVaultWallet {
    return this.w
  }

  freshAddress() {
    return this.w.freshAddress()
  }

  get pqKeyStatus(): string {
    return this.w.pqKeyStatus
  }

  ensurePqKeyPublished(): Promise<boolean> {
    return this.w.ensurePqKeyPublished()
  }

  /** the quote RPC route quotes read through (undefined: the public RPC) */
  get quoteRpc(): string | undefined {
    return quoteRpcOf(this.env)
  }

  /** the client library wallet's quote client is not the public one (tests) */
  get quotesViaProxy(): boolean {
    return this.w.quoteClient !== this.w.client
  }

  // ---------------------------------------------------------------- marks

  private progress(p: PrivateProgress) {
    if ((p as { stage?: string }).stage !== 'mark') return
    const e = p as Extract<PrivateProgress, { stage: 'mark' }>
    if (e.mark === 'click' && this.capture) {
      const c = this.capture
      this.capture = undefined
      c(e.op)
    }
    if (e.hash) this.opHash.set(e.op, e.hash)
    const m = wireMark(e, this.opHash.get(e.op))
    try {
      this.opListeners.get(e.op)?.(m)
    } catch {}
    for (const f of this.markListeners) {
      try {
        f(m)
      } catch {}
    }
  }

  onMark(fn: (m: ActionMark) => void) {
    this.markListeners.add(fn)
    return () => void this.markListeners.delete(fn)
  }

  /**
   * Runs one client action: its op id is taken from its first mark (`click`, which the client library emits synchronously when the
   * method is called), `o.onMark` gets that action's marks, and the result gets its wire timing.
   */
  private async timed<R extends { timeline?: { mark: string; at: number }[]; relayer?: unknown; blockNumber?: unknown }>(
    o: ActOptions | undefined, fn: () => Promise<R>,
  ): Promise<{ r: R; timing: ActionTiming }> {
    let op: string | undefined
    this.capture = (id) => {
      op = id
      if (o?.onMark) this.opListeners.set(id, o.onMark)
      if (o?.onRelay) this.opRelays.set(id, o.onRelay)
    }
    let p: Promise<R>
    try {
      p = fn()
    } finally {
      this.capture = undefined
    }
    try {
      const r = await p
      return { r, timing: wireTiming(r, op) }
    } finally {
      if (op) {
        this.opListeners.delete(op)
        this.opRelays.delete(op)
        this.opHash.delete(op)
      }
    }
  }

  get ticketsAvailable() {
    return this.w.tickets.available
  }

  start(o?: { warmup?: boolean }) {
    return this.w.start(o)
  }

  get stateKnown() {
    return this.w.stateKnown
  }

  async quote(tokenIn: Address, tokenOut: Address, amountIn: bigint, o: { shared?: boolean; exact?: boolean; slippageBps?: number } = {}): Promise<SwapQuote> {
    if (o.slippageBps !== undefined && !o.exact) return this.quoteShown(tokenIn, tokenOut, amountIn, o.slippageBps, !!o.shared)
    const used = o.exact ? amountIn : this.w.exitAmount(tokenIn, amountIn) // the same pick the trade itself makes (remembered)
    const r = (await (o.shared ? this.w.quoteShared(tokenIn, tokenOut, used) : this.w.quoteSwap(tokenIn, tokenOut, used)))[0]
    return r ? { amountOut: r.amountOut, route: r.description, amountIn: used } : { amountOut: 0n, route: '', amountIn: used }
  }

  private async quoteShown(tokenIn: Address, tokenOut: Address, amount: bigint, slippageBps: number, shared: boolean): Promise<SwapQuote> {
    const plan = await this.w.swapPlan(tokenIn, amount, shared ? { waitMs: FIRST_SYNC_MS } : {})
    const { amountIn, spent, cap } = plan
    const r = (await (shared ? this.w.quoteShared(tokenIn, tokenOut, amountIn) : this.w.quoteSwap(tokenIn, tokenOut, amountIn)))[0]
    if (!r) return { amountOut: 0n, route: '', amountIn }
    const least = (bps: number) => (r.amountOut * BigInt(10_000 - bps)) / 10_000n
    let minOut = least(slippageBps)
    // the click relays a proof made for this form: its minimum is the one to show. One further off than half the slippage
    // is proved again anyway (a better quote arrived)
    const form = formOf(tokenIn, tokenOut, amount, slippageBps)
    const proofs: { amountIn: bigint; minOut?: bigint }[] = [...this.preparedById.values()].filter((e) => e.form === form && ['ready', 'preparing'].includes(e.p.state)).map((e) => e.p)
    const quick = this.isWhype(tokenIn) ? this.w.quick.peek(tokenOut, 'buy', { amount, slippageBps }) : undefined
    for (const p of quick ? [...proofs, quick] : proofs) {
      if (p.amountIn === amountIn && p.minOut !== undefined && p.minOut < minOut && p.minOut >= least(Math.ceil(slippageBps * 1.5))) minOut = p.minOut
    }
    this.showMin(form, { amountIn, minOut })
    return { amountOut: r.amountOut, route: r.description, amountIn, spent, minOut, limit: { amountIn, minOut, cap } }
  }

  private showMin(form: string, x: { amountIn: bigint; minOut: bigint }) {
    const at = Date.now()
    for (const [k, v] of this.shownMin) if (at - v.at > SHOWN_MS) this.shownMin.delete(k)
    this.shownMin.set(form, { ...x, at })
  }

  prepareExternalDeposit(token: Address, amount: bigint, from?: Address) {
    return this.w.prepareExternalDeposit(token, amount, from)
  }

  exitPreview(token: Address, amount: bigint, kind: 'withdraw' | 'swap', recipient?: Address) {
    return this.w.exitPreview(token, amount, { kind, recipient })
  }

  async buyFast(token: Address, amountWhype: bigint, o?: ActOptions & RelayOptions): Promise<FastResult> {
    const { r, timing } = await this.timed(o, () => this.w.buyFast(token, amountWhype, relayOf(o)))
    return { hash: r.hash, viaTicket: r.viaTicket, ...(r.path ? { path: r.path } : {}), ...(r.reproved ? { reproved: true } : {}), ...timing } as FastResult
  }

  async sellFast(token: Address, fractionBps: number, o?: ActOptions & RelayOptions & { slippageBps?: number; noPreempt?: boolean }): Promise<FastResult> {
    // the caller's slippage is passed on, so only a prepared sell made with exactly that slippage is used
    const { r, timing } = await this.timed(o, () => this.w.sellFast(token, fractionBps, { ...relayOf(o), ...(o?.slippageBps !== undefined ? { slippageBps: o.slippageBps } : {}), ...(o?.noPreempt ? { noPreempt: true } : {}) }))
    return { hash: r.hash, viaTicket: r.viaTicket, ...(r.path ? { path: r.path } : {}), ...(r.reproved ? { reproved: true } : {}), ...timing } as FastResult
  }

  // ---------------------------------------------------------------- quick trades (prepared quick buy / sell)

  quickSet(token: Address, sel: QuickSelectionWire): QuickStatusWire {
    return this.w.quick.set(token, sel)
  }

  quickRenew(token?: Address) {
    return this.w.quick.renew(token)
  }

  quickStop(token?: Address) {
    this.w.quick.stop(token)
  }

  quickStatus(token: Address): QuickStatusWire {
    const s = this.w.quick.status(token)
    const side = (x: typeof s.buy) => (x ? { state: x.state, ...(x.amountIn !== undefined ? { amountIn: x.amountIn } : {}), ...(x.amountOut !== undefined ? { amountOut: x.amountOut } : {}), ...(x.minOut !== undefined ? { minOut: x.minOut } : {}), ...(x.expiresAt !== undefined ? { expiresAt: x.expiresAt } : {}), ...(x.note ? { note: x.note } : {}) } : null)
    return { token: s.token, buy: side(s.buy), sell: side(s.sell) }
  }

  tickets() {
    return this.w.tickets.stock()
  }

  provisionTickets() {
    return this.w.provisionTickets()
  }

  keepTradeReady(o?: UpkeepOptions) {
    return this.w.keepTradeReady(o)
  }

  async swap(tokenIn: Address, tokenOut: Address, amountIn: bigint, o: { slippageBps?: number; limit?: SwapLimit; minOutPer?: { out: bigint; per: bigint }; noPreempt?: boolean } & ExactSwapOptions & ActOptions & RelayOptions = {}) {
    const slip = { ...relayOf(o), ...(o.slippageBps !== undefined ? { slippageBps: o.slippageBps } : {}), ...(o.noPreempt ? { noPreempt: true } : {}) }
    const { limit } = o
    if (limit && o.minOutPer) throw new Error('limit and minOutPer are two minimums: pass one of them')
    if (limit && !this.isWhype(tokenIn)) {
      const { r, timing } = await this.timed(o, () => this.w.swap(tokenIn, tokenOut, limit.amountIn, { ...slip, typed: amountIn, exactIn: true, minOutPer: { out: limit.minOut, per: limit.amountIn }, cap: limit.cap }))
      return { hash: r.hash, viaTicket: false, ...timing }
    }
    if (o.exactIn) {
      // the amount, the floor and the fees of a confirm window: exactly these
      const { slippageBps, minOutPer, exactIn, noVisibleFee, cap } = o
      const { r, timing } = await this.timed(o, () => this.w.swap(tokenIn, tokenOut, amountIn, { ...relayOf(o), slippageBps, minOutPer, exactIn, noVisibleFee, cap }))
      return { hash: r.hash, viaTicket: false, ...timing }
    }
    if (o.minOutPer) {
      // a level to enforce: a plain private swap whose proof carries the floor (no ticket / prepared shortcut)
      const floor = { minOutPer: o.minOutPer }
      const { r, timing } = await this.timed(o, () => this.w.swap(tokenIn, tokenOut, amountIn, this.isWhype(tokenIn) ? { ...slip, ...floor } : { includeFee: true, ...slip, ...floor }))
      return { hash: r.hash, viaTicket: false, ...timing }
    }
    if (this.isWhype(tokenIn)) {
      // ticket when one of exactly this size is ready, else the prepared quick buy of this size
      const { r, timing } = await this.timed(o, () => this.w.buyFast(tokenOut, amountIn, { ...slip, ...(limit ? { limit } : {}) }))
      return { hash: r.hash, viaTicket: r.viaTicket, ...(r.path ? { path: r.path } : {}), ...timing }
    }
    const { r, timing } = await this.timed(o, () => this.w.swap(tokenIn, tokenOut, amountIn, { includeFee: true, ...slip }))
    return { hash: r.hash, viaTicket: false, ...timing }
  }

  private isWhype(token: Address) {
    return token.toLowerCase() === String(this.w.dep.WHYPE).toLowerCase()
  }

  warmTickets() {
    return this.w.tickets.warm()
  }

  async warm() {
    await this.w.warm()
    this.refreshPrepared()
  }

  /**
   * Before the click: a held prepared transaction whose inputs went stale (an input note spent or in another
   * transaction, its root about to leave the history, the relayer fee or the quote moved, it expired or failed) is
   * made again NOW, under the same id, so the click relays a valid proof instead of being refused and re-proving
   * (mainnet 2026-12-02: two site swaps refused ~0.5 s after the click and re-proved in 5.7 s). Returns the ids made again.
   */
  refreshPrepared(now = Date.now()): string[] {
    const out: string[] = []
    for (const [id, e] of this.preparedById) {
      if (!e.remake || (e.remadeAt !== undefined && now - e.remadeAt < PREPARED_REMAKE_MIN_MS)) continue
      const st = e.p.state
      const reason = st === 'failed' ? 'preparing failed' : st === 'expired' ? 'it expired' : st === 'ready' ? e.p.stale() : undefined
      if (!reason) continue
      e.p.cancel()
      e.p = e.remake()
      e.remadeAt = now
      e.remadeBecause = reason
      out.push(id)
    }
    return out
  }

  watchPrices(pairs: readonly (readonly [Address, Address])[]) {
    this.w.watchPrices(pairs)
  }

  watchToken(token: Address) {
    if (this.w.tickets.available) void this.w.tickets.watchToken(token).catch(() => {})
  }

  unwatchToken(token: Address) {
    if (this.w.tickets.available) this.w.tickets.unwatchToken(token)
  }

  async sendTimed(token: Address, to: string, amount: bigint, o?: ActOptions & SendOptions) {
    const send: SendOptions = {
      ...relayOf(o), ...(o?.noVisibleFee ? { noVisibleFee: true } : {}), ...(o?.background ? { background: true } : {}),
      ...(o?.cap ? { cap: o.cap } : {}),
    }
    const { r, timing } = await this.timed(o, () => this.w.sendTimed(token, to, amount, send))
    return { hash: r.hash, ...timing }
  }

  /**
   * A private address, payment link or @name -> the one address it means NOW and a payment link (with the checked
   * post-quantum key) that pays exactly that address: a window can show it and the send cannot end up elsewhere.
   */
  async resolveRecipient(to: string): Promise<{ address: string; link: string }> {
    const a = await this.w.resolve(to)
    return { address: encodeAddress(a), link: encodePaymentLink(a, { withKey: true }) }
  }

  /** the amount a public swap of at most `amount` uses: a fresh random pick, not the remembered one of exitAmount */
  roundExit(amount: bigint): bigint {
    return this.w.privacy.roundPublicExits ? roundExitAmount(amount) : amount
  }

  spendPreview(token: Address, kind: 'transfer' | 'swap', amount: bigint) {
    return this.w.spendPreview(token, kind, amount)
  }

  /**
   * The most of `token` a send / withdrawal can move (a form's "Max"): the whole private balance when a WHYPE gas note
   * pays the relayer fee, else the balance less the fee taken from it (WHYPE / USDC, merges included). `noFeeFunds`:
   * nothing can pay the fee (no private WHYPE, a token the relayer fee cannot be taken in) — the amount is the balance.
   */
  async maxSpend(token: Address, kind: 'transfer' | 'withdraw' | 'withdraw_gas'): Promise<{ amount: bigint; fee: bigint; feeToken: Address | null; noFeeFunds?: true }> {
    const held = (await this.w.balances()).find((b) => b.token.toLowerCase() === token.toLowerCase())?.balance ?? 0n
    if (held <= 0n) return { amount: 0n, fee: 0n, feeToken: null }
    let amount = held
    for (let i = 0; i < 3; i++) {
      let p: Awaited<ReturnType<SottoVaultWallet['spendPreview']>>
      try {
        p = await this.w.spendPreview(token, kind, amount)
      } catch (e) {
        if ((e as { code?: unknown })?.code === 'RELAYER_FEE_UNPRICEABLE' || /RELAYER_FEE_UNPRICEABLE|cannot price this token|cannot bound a relayer fee/i.test(String((e as Error)?.message))) {
          return { amount: held, fee: 0n, feeToken: null, noFeeFunds: true }
        }
        throw e
      }
      const fromToken = p.feeToken.toLowerCase() === token.toLowerCase() ? p.fee : 0n
      if (!p.short && amount + fromToken <= held) return { amount, fee: p.fee, feeToken: p.feeToken }
      // the fee does not come out of this token: nothing to leave room for (the send itself says what is missing)
      if (!fromToken) return { amount, fee: p.fee, feeToken: p.feeToken }
      const next = held - fromToken
      if (next <= 0n) return { amount: 0n, fee: p.fee, feeToken: p.feeToken }
      if (next >= amount) break
      amount = next
    }
    return { amount, fee: 0n, feeToken: null }
  }

  spendOutcome(a: SpendFingerprints & { hash?: Hex }) {
    return this.w.spendOutcome(a)
  }

  async unshieldTimed(token: Address, amount: bigint, to: Address | undefined, gasDrop = false, o?: ActOptions & RelayOptions & { noPreempt?: boolean }) {
    const { r, timing } = await this.timed(o, () => this.w.withdrawTimed(token, amount, to, { gasDrop, ...relayOf(o), ...(o?.noPreempt ? { noPreempt: true } : {}) }))
    return { hash: r.hash, ...timing }
  }

  // ---------------------------------------------------------------- prepared transactions

  private keepPrepared(p: Prepared<any>, info: PreparedEntry['info'], remake?: () => Prepared<any>, form?: string): PreparedInfo {
    // drop finished ones, then cap the number held (the oldest is cancelled: its notes are free again)
    for (const [id, e] of this.preparedById) {
      const st = e.p.state
      if (st === 'cancelled' || st === 'submitted' || ((st === 'expired' || st === 'failed') && e.p.expiresAt + 60_000 < Date.now())) this.preparedById.delete(id)
    }
    while (this.preparedById.size >= MAX_PREPARED) {
      const [id, e] = this.preparedById.entries().next().value as [string, PreparedEntry]
      e.p.cancel()
      this.preparedById.delete(id)
    }
    this.preparedById.set(p.id, { p, info, ...(remake ? { remake } : {}), ...(form ? { form } : {}) })
    return this.infoOf(p.id)!
  }

  private infoOf(id: string): PreparedInfo | undefined {
    const e = this.preparedById.get(id)
    if (!e) return undefined
    const p = e.p
    return {
      id, kind: p.kind, state: p.state, amountIn: p.amountIn, ...(p.amountOut !== undefined ? { amountOut: p.amountOut } : {}),
      ...(p.minOut !== undefined ? { minOut: p.minOut } : {}), ...(p.route !== undefined ? { route: p.route } : {}), ...(p.quotedAt !== undefined ? { quotedAt: p.quotedAt } : {}),
      ...(p.plan && p.minOut !== undefined ? { spent: p.plan.spent, limit: { amountIn: p.amountIn, minOut: p.minOut, cap: p.plan.cap } } : {}),
      expiresAt: p.expiresAt, ...e.info,
    }
  }

  prepareSend(token: Address, to: string, amount: bigint) {
    const make = () => this.w.prepareSend(token, to, amount)
    return this.keepPrepared(make(), { tokenIn: token }, make)
  }

  prepareUnshield(token: Address, amount: bigint, to: Address, gasDrop = false) {
    const make = () => this.w.prepareWithdraw(token, amount, to, { gasDrop })
    return this.keepPrepared(make(), { tokenIn: token }, make)
  }

  /** the numbers of quote({ slippageBps }) for the same form: the same plan, at least the minimum last shown */
  prepareSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint, o: { slippageBps?: number } = {}) {
    const slip = o.slippageBps !== undefined ? { slippageBps: o.slippageBps } : {}
    const form = formOf(tokenIn, tokenOut, amountIn, o.slippageBps ?? 300)
    const make = () => {
      const shown = this.shownMin?.get(form)
      return this.w.prepareSwap(tokenIn, tokenOut, amountIn, { ...slip, plan: true, ...(shown && Date.now() - shown.at <= SHOWN_MS ? { atLeast: { amountIn: shown.amountIn, minOut: shown.minOut } } : {}) })
    }
    return this.keepPrepared(make(), { tokenIn, tokenOut, slippageBps: o.slippageBps ?? 300 }, make, form)
  }

  async preparedQuoted(id: string) {
    for (const until = Date.now() + PREPARED_QUOTE_WAIT_MS; ; ) {
      const x = this.infoOf(id)
      if (!x || x.limit || x.state !== 'preparing' || Date.now() > until) {
        const form = this.preparedById.get(id)?.form
        if (x?.limit && form) this.showMin(form, x.limit)
        return x
      }
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  preparedInfo(id: string) {
    return this.infoOf(id)
  }

  async preparedReady(id: string) {
    const e = this.preparedById.get(id)
    if (!e) throw new Error('unknown prepared transaction')
    // made again while waiting (refreshPrepared): wait for the new one
    for (let p = e.p; ; p = e.p) {
      await p.ready.catch(() => {})
      if (e.p === p) break
    }
    await e.p.ready
    if (e.p.state === 'cancelled') throw new Error('this prepared transaction was cancelled')
    return this.infoOf(id) ?? { ...e.info, id, kind: e.p.kind, state: e.p.state, amountIn: e.p.amountIn, expiresAt: e.p.expiresAt }
  }

  async submitPrepared(id: string, o: ActOptions & Pick<RelayOptions, 'since'> & { kinds?: PreparedKind[]; limit?: SwapLimit } = {}): Promise<PreparedResult> {
    const e = this.preparedById.get(id)
    if (!e) throw Object.assign(new Error('The prepared transaction is gone: prepare it again'), { code: 5002 })
    if (o.kinds && !o.kinds.includes(e.p.kind)) throw Object.assign(new Error(`not a prepared ${o.kinds.join(' / ')}`), { code: -32602 })
    this.preparedById.delete(id) // single use
    const { r, timing } = await this.timed(o, () => e.p.submit(o.limit, relayOf(o)))
    const x = r as { hash: Hex; reproved: boolean; amountIn?: bigint }
    return {
      hash: x.hash, viaTicket: false, reproved: !!x.reproved, kind: e.p.kind, amountIn: x.amountIn ?? e.p.amountIn,
      ...(e.p.amountOut !== undefined ? { amountOut: e.p.amountOut } : {}), ...timing,
    }
  }

  cancelPrepared(id: string) {
    const e = this.preparedById.get(id)
    if (!e) return false
    e.p.cancel()
    this.preparedById.delete(id)
    return true
  }

  /** cancel everything prepared (the page / popup went away, the wallet locks), quick trades included */
  cancelAllPrepared() {
    for (const [, e] of this.preparedById) e.p.cancel()
    this.preparedById.clear()
    this.w.quick?.stop()
  }

  balances() {
    return this.w.balances()
  }

  shield(from: LocalAccount, token: Address, amount: bigint) {
    const wallet = createWalletClient({ account: from, chain: chainOf(this.env.network), transport: http(this.env.network.rpcUrl) })
    return this.w.deposit(wallet, token, amount)
  }

  send(token: Address, to: string, amount: bigint) {
    return this.w.send(token, to, amount)
  }

  unshield(token: Address, amount: bigint, to: Address | undefined, gasDrop = false) {
    return this.w.withdraw(token, amount, to, { gasDrop })
  }

  spendToAdapter(token: Address, amount: bigint, adapter: Address, adapterData: Hex, o: { allowVisibleFee?: boolean; repeatOf?: string; since?: number } = {}) {
    return this.w.spendToAdapter(token, amount, adapter, adapterData, o)
  }

  feePreview(token: Address, kind: 'transfer' | 'withdraw' | 'withdraw_gas' | 'swap') {
    return this.w.feePreview(token, kind)
  }

  gasDropQuote(token: Address) {
    return this.w.gasDropQuote(token)
  }

  fee(token: Address, kind: 'transfer' | 'withdraw' | 'withdraw_gas' | 'swap') {
    return this.w.fee(token, kind)
  }
}
