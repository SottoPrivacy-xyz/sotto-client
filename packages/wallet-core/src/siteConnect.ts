/**
 * Sotto Connect for the SITE wallet: the same `SottoConnect` (sotto_* methods, sessions, tickets, perps, the error
 * codes) the extension runs, with a backend built on the selected site wallet instead of the extension's keyring.
 * The terminals therefore talk to the site wallet exactly as they talk to the extension.
 *
 * Differences from the extension backend, all deliberate:
 *  - the only origin is the site itself (passed by the worker); connecting is automatic with balances shared — it is
 *    the user's own wallet in their own tab;
 *  - approvals ("windows") are confirm sheets on the page (`approve` callback);
 *  - quick-buy limits: `quickSession()` starts a ticket-only session capped at today's remaining daily limit; the page
 *    sends trades above the per-trade limit through the confirm sheet instead (see the web terminals).
 * Account actions that are not part of Sotto Connect (shield, private send, withdraw) are exposed directly.
 */
import { EncryptedStore, type KVStore, type VaultProverLike } from '@sotto/client'
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, erc20Abi, formatUnits, getAddress, http, isAddress, type Address, type Hex } from 'viem'
import { nameStatus, registerName, setNamePqKey, type NameRegistries, type NameStatus } from './names'
import { unwrapWhype, whypeOf } from './unwrapWhype'

import { SottoConnect, type ConnectApprovalKind, type ConnectApprovalPayloads, type ConnectApprovalResults, type ConnectBackend, type ConnectGrants } from './connect'
import type { Keyring } from './keyring'
import type { NetworkConfig } from './networkTypes'
import { OrderFormError, parseOrderForm, type DurationField, type OrderForm, type OrderFormKind } from './orderForm'
import { denominationsFor, describeOrder, historyReconciler, OrderEngine, OrderError, ORDERS_RUN_NOTE, walletExecutor, walletPriceFeed, type Order, type OrderEvent, type OrderStatus, type OrderWallet } from './orders'
import { PerpsService, type PerpsJob } from './perps'
import { HyperEvmBridge } from './hyperEvm'
import { executePublicSwap, publicQuoteToWire, publicRouteExpect, publicSwapChain, PublicSwapError, quotePublicSwap, type PublicSwapDeps } from './publicSwap'
import { publicDexVenues } from './publicRoutes'
import { availability, VaultWalletAdapter, type PrivateEnv, type PrivateProgress } from './privateWallet'
import type { ActOptions } from './speed'
import type { DoneAction } from './actions'

export interface SiteConnectDeps {
  /** the site's origin (https://sottoprivacy.xyz, or http://localhost:… in dev) */
  origin: string
  /** the selected wallet's unlocked keyring, or null while locked */
  ring: () => Keyring | null
  network: NetworkConfig
  prover: VaultProverLike
  /** plain device store (IndexedDB); the client library encrypts every value with the wallet's viewing key */
  store: KVStore
  approve<K extends ConnectApprovalKind>(kind: K, payload: ConnectApprovalPayloads[K]): Promise<ConnectApprovalResults[K]>
  emit(event: string, data: unknown): void
  progress?(p: PrivateProgress): void
  now?: () => number
  /** the auto-lock in minutes (the Orders page says the lock pauses orders) */
  autoLockMinutes?: () => number | null
  /** order engine loop interval while unlocked (default 5 s; 0 = no loop, tests) */
  ordersIntervalMs?: number
  /**
   * cross-tab locks (`navigator.locks` in the wallet worker): every tab runs its own worker on the SAME IndexedDB
   * store, so orders take an exclusive lock per wallet for every pass and change, and only the tab that holds the
   * run lock loops. Without it (tests, old browsers) one tab is assumed for orders, and perps refuse new fundings.
   */
  locks?: OrderLocks
  /** a finished Sotto Connect action (actions.ts; listeners in the worker only) */
  onAction?(a: DoneAction): void
  /** add-on sotto_* methods (ConnectBackend.extraMethods) */
  extraMethods?: ConnectBackend['extraMethods']
  /** fetch for the bridge keeper (tests); default: the global fetch */
  fetch?: typeof fetch
}

/** the subset of the Web Locks API the orders use */
export interface OrderLocks {
  request<T>(name: string, options: { mode?: 'exclusive' | 'shared'; signal?: AbortSignal }, cb: (lock: unknown) => Promise<T> | T): Promise<T>
}

const chainOf = (n: NetworkConfig) =>
  defineChain({ id: n.chainId, name: n.name, nativeCurrency: n.currency, rpcUrls: { default: { http: [n.rpcUrl] } } })

/** a refusal of unwrapWhype() the page shows as it is (`data.reason`); the unwrap itself lives in unwrapWhype.ts */
export { UnwrapError } from './unwrapWhype'

const bridgeAbi = [
  { type: 'function', name: 'forwarded', stateMutability: 'view', inputs: [{ name: 'f', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'forwarderCodeHash', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'feeBps', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint16' }] },
] as const

export class SiteConnect {
  readonly connect: SottoConnect
  private grants: ConnectGrants = {}
  private wallets = new Map<string, VaultWalletAdapter>()
  private perpsByWallet = new Map<string, PerpsService>()
  private hyperEvmByWallet = new Map<string, HyperEvmBridge>()
  private tokenInfo = new Map<string, { symbol: string; decimals: number }>()
  private readonly client
  /** set only while quickSession() starts the limits session, so its approval does not open a sheet */
  private quickSessionPending = false
  /** client-side orders of the selected wallet (orders.ts), run here while it is unlocked */
  readonly orders: SiteOrders

  constructor(private readonly d: SiteConnectDeps) {
    this.client = createPublicClient({ chain: chainOf(d.network), transport: http(d.network.rpcUrl) })
    this.connect = new SottoConnect(this.backend(), { officialDomains: [new URL(d.origin).hostname], dev: new URL(d.origin).protocol === 'http:' })
    this.orders = new SiteOrders(this.ordersDeps())
  }

  /** a sotto_* call from the page (the worker passes the site's own origin) */
  request(method: string, params?: unknown) {
    return this.connect.handle(this.d.origin, { method, params })
  }

  /** the USD value of an amount at the wallet's own prices (undefined when there is none) */
  usdValue(token: Address, amount: bigint) {
    return this.connect.usdValue(this.d.origin, token, amount)
  }

  /**
   * Quick buy (GMGN-style): a ticket-only session capped at what is left of today's limit, started by the page from
   * the user's own settings — no sheet for it. Trades above the per-trade limit never use it (the page routes them
   * through a confirmed swap).
   */
  async quickSession(remainingTodayUsd: number, ttlSec = 8 * 3600, perTradeUsd?: number) {
    if (!(remainingTodayUsd > 0)) return null
    this.quickSessionPending = true
    let s: { id: string } | null
    try {
      s = (await this.request('sotto_startSession', { maxSpendUsd: Math.min(remainingTodayUsd, 100_000), ttlSec, kinds: ['ticket'] })) as { id: string } | null
    } finally {
      this.quickSessionPending = false
    }
    // review-3 L-2: the per-trade limit is enforced by the session itself (the wallet's own price), not only by the page
    if (s && perTradeUsd !== undefined) this.connect.sessions.setPerTradeCap(this.d.origin, s.id, perTradeUsd)
    return s ? this.connect.sessions.get(this.d.origin) : null
  }

  /**
   * Bring the selected wallet's private side up right after unlock: prover loading, the encrypted device cache of its
   * synced state, the delta since the last visit (client SottoVaultWallet.start). A click soon after does not wait for a
   * full sync. Never throws (locked / unavailable: nothing to do).
   */
  start() {
    try {
      void this.privateWallet().start().catch(() => {})
    } catch {}
    // the selected wallet's orders run again (their engine loads its encrypted store and loops while unlocked)
    void this.orders.current().catch(() => {})
  }

  /**
   * wallet switched or locked: drop the per-wallet services and the grant (the next call reconnects). Order engines of
   * any wallet but the selected one stop here (all of them once locked); `start()` brings the selected one's up.
   */
  reset() {
    this.orders.settle()
    for (const w of this.wallets.values()) w.cancelAllPrepared()
    this.connect.walletsDropped()
    this.wallets.clear()
    this.perpsByWallet.clear()
    this.hyperEvmByWallet.clear()
    this.grants = {}
  }

  /** the selected wallet's device store, every value encrypted with its viewing key (page-side history: review-3 L-3) */
  encryptedStore(): EncryptedStore {
    return new EncryptedStore(this.d.store, this.ring().sottoKeys())
  }

  private ring(): Keyring {
    const r = this.d.ring()
    if (!r?.unlocked) throw Object.assign(new Error('The Sotto wallet is locked'), { code: 4900 })
    return r
  }

  private walletKey() {
    return this.ring().privateAddress()
  }

  private env(): PrivateEnv {
    return {
      network: this.d.network,
      indexerUrl: this.d.network.private?.indexerUrl,
      relayerUrl: this.d.network.private?.relayerUrl,
      artifacts: { prover: this.d.prover },
      store: this.d.store,
      quoteProxyUrl: this.d.network.perps?.keeperUrl, // swap quotes via our server (privacy audit #4)
    }
  }

  /** the selected wallet's private balance service (throws the reason when private features are unavailable) */
  privateWallet(): VaultWalletAdapter {
    const a = availability(this.env())
    if (!a.ok) throw new Error(a.reason)
    const ring = this.ring()
    const k = this.walletKey()
    let w = this.wallets.get(k)
    if (!w) {
      const locks = this.d.locks
      const lockName = `sotto-fresh-${this.d.network.chainId}:${ring.privateAddress()}`
      w = new VaultWalletAdapter(
        { ...this.env(), ...(locks ? { freshLock: <T>(fn: () => Promise<T>) => locks.request(lockName, { mode: 'exclusive' }, fn) } : {}) },
        ring.sottoKeys(), ring.privateAddress(), (p) => this.d.progress?.(p),
      )
      this.wallets.set(k, w)
    }
    return w
  }

  perps(): PerpsService {
    const n = this.d.network
    if (!n.perps?.hlProxyUrl) throw new Error('Perps are not available here yet')
    const ring = this.ring()
    const k = this.walletKey()
    let s = this.perpsByWallet.get(k)
    if (!s) {
      const priv = availability(this.env())
      const keys = ring.sottoKeys()
      s = new PerpsService({
        keys,
        store: new EncryptedStore(this.d.store, keys),
        chainId: n.chainId,
        hlApi: n.perps.hlProxyUrl,
        keeperUrl: n.perps.keeperUrl,
        builder: n.perps.builder ?? null,
        deployment: n.private?.deployment,
        vault: priv.ok
          ? {
              spendToAdapter: (t, a, ad, data, o) => this.privateWallet().spendToAdapter(t, a, ad, data, o),
              fee: (t, kind) => this.privateWallet().fee(t, kind),
              unshield: (t, a, to, g) => this.privateWallet().unshield(t, a, to, g),
            }
          : undefined,
        vaultReason: priv.ok ? undefined : priv.reason,
        chain: {
          erc20Balance: (token, holder) => this.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] }),
          nativeBalance: (address) => this.client.getBalance({ address }),
          isForwarded: async (b, f) => !!(await this.client.readContract({ address: b, abi: bridgeAbi, functionName: 'forwarded', args: [f] })),
          forwarderCodeHash: async (b) => (await this.client.readContract({ address: b, abi: bridgeAbi, functionName: 'forwarderCodeHash' })) as Hex,
          feeBps: async (b) => BigInt(await this.client.readContract({ address: b, abi: bridgeAbi, functionName: 'feeBps' })),
          send: async (from, to, data) => {
            const wallet = createWalletClient({ account: from, chain: chainOf(n), transport: http(n.rpcUrl) })
            const hash = await wallet.sendTransaction({ account: from, chain: chainOf(n), to, data })
            const r = await this.client.waitForTransactionReceipt({ hash })
            if (r.status !== 'success') throw new Error('the transaction reverted')
            return hash
          },
        },
        exclusive: !!this.d.locks, // the service takes its own Web Locks; without them it funds nothing
        onUpdate: () => this.connect.perpsChanged(),
      })
      this.perpsByWallet.set(k, s)
    }
    return s
  }

  /**
   * The selected wallet's HyperEVM sends (hyperEvm.ts, the same bridge the extension's Swap uses): a private send of
   * USDC from the vault to an address on HyperEVM through the bridge keeper. Reached only through Sotto Connect
   * (sotto_hyperEvmQuote / sotto_hyperEvmSend), so every send goes through the confirm sheet.
   */
  hyperEvm(): HyperEvmBridge {
    const n = this.d.network
    const ring = this.ring()
    const k = this.walletKey()
    let b = this.hyperEvmByWallet.get(k)
    if (!b) {
      const keys = ring.sottoKeys()
      const priv = availability(this.env())
      b = new HyperEvmBridge({
        keys,
        store: new EncryptedStore(this.d.store, keys),
        chainId: n.chainId,
        keeperUrl: n.perps?.keeperUrl,
        hlApi: n.perps?.hlProxyUrl,
        deployment: n.private?.deployment,
        vault: priv.ok
          ? {
              spendToAdapter: (t, a, ad, data, o) => this.privateWallet().spendToAdapter(t, a, ad, data, o),
              feePreview: (t, kind) => this.privateWallet().feePreview(t, kind),
            }
          : undefined,
        chain: {
          forwarderCodeHash: async (br) => (await this.client.readContract({ address: br, abi: bridgeAbi, functionName: 'forwarderCodeHash' })) as Hex,
          feeBps: async (br) => BigInt(await this.client.readContract({ address: br, abi: bridgeAbi, functionName: 'feeBps' })),
        },
        ...(this.d.now ? { now: this.d.now } : {}),
        ...(this.d.fetch ? { fetch: this.d.fetch } : {}),
      })
      this.hyperEvmByWallet.set(k, b)
    }
    return b
  }

  // ---------------------------------------------------------------- account actions (not in Sotto Connect)

  /**
   * Find the selected wallet's one-time Hyperliquid accounts again from its seed ("Find my accounts"): the ones this
   * browser has no record of, and the ones of ended sessions that still hold funds. Moves nothing. `returning`: accounts whose
   * USDC is on its way back.
   */
  async perpsRecover(): Promise<{ found: { address: Address; open: boolean }[]; returning: number }> {
    const r = await this.perps().recover()
    this.connect.perpsChanged()
    return { found: [...r.added.map((a) => ({ address: a.address, open: a.state === 'open' })), ...r.reopened.map((a) => ({ address: a.address, open: true }))], returning: r.returning.length }
  }

  /**
   * What the perps panel needs besides `sotto_perpsState`: the other open accounts (`worth`: what they held when they were last read), and what becomes of the returns that are not
   * through ('auto': tried again by itself, 'retry': the user can retry it, 'replaced': a later try took over)
   */
  async perpsMore(): Promise<{ others: { index: number; address: Address; worth?: { usd: number; at: number } }[]; returns: Record<string, 'auto' | 'retry' | 'replaced'> }> {
    const st = await this.perps().status()
    const returns: Record<string, 'auto' | 'retry' | 'replaced'> = {}
    for (const j of st.jobs) {
      if (j.kind !== 'return') continue
      if (j.auto) returns[j.id] = 'auto'
      else if (j.actions.includes('retry')) returns[j.id] = 'retry'
      else if (j.supersededBy && (j.stage === 'retry' || j.stage === 'stuck')) returns[j.id] = 'replaced'
    }
    return { others: st.others.filter((a) => a.state === 'open').map(({ index, address, worth }) => ({ index, address, ...(worth ? { worth } : {}) })), returns }
  }

  /** send a return that did not go through again (Hyperliquid is asked first whether it did) */
  async perpsRetry(id: string): Promise<{ status: string }> {
    const j = (await this.perps().jobAction(id, 'retry')) as PerpsJob
    this.connect.perpsChanged()
    return { status: j.stage }
  }

  /** call off a return that was not sent yet and would be tried again by itself: the USDC stays on its account */
  async perpsCancelReturn(id: string): Promise<void> {
    await this.perps().cancelRetry(id)
    this.connect.perpsChanged()
  }

  /** show and trade on another open one-time account */
  async perpsSelect(index: number): Promise<void> {
    await this.perps().select(index)
    this.connect.perpsChanged()
  }

  /** public → private from the selected wallet's public account (the deposit is public) */
  shield(token: Address, amount: bigint) {
    const ring = this.ring()
    return this.privateWallet().shield(ring.signer(ring.selected.address), token, amount)
  }

  send(token: Address, to: string, amount: bigint) {
    return this.privateWallet().send(token, to, amount)
  }

  /**
   * `gasDrop` is the caller's decision, never an RPC probe of `to` (privacy audit #2): true for an address the wallet
   * just generated, or when the user ticked "new, empty address" for one they typed. The amount is rounded under the
   * privacy policy (privacy audit #3): show `exitPreview` first.
   */
  withdraw(token: Address, amount: bigint, to: Address, gasDrop: boolean) {
    return this.privateWallet().unshield(token, amount, getAddress(to), gasDrop)
  }

  /** the gas drop of a withdrawal of `token`: HYPE wei the fresh address receives, relayer fee with / without it */
  gasDropQuote(token: Address) {
    return this.privateWallet().gasDropQuote(getAddress(token))
  }

  /** a send / withdraw form's "Max": the private balance less the relayer fee when the fee comes out of it */
  maxSpend(token: Address, kind: 'transfer' | 'withdraw' | 'withdraw_gas') {
    return this.privateWallet().maxSpend(getAddress(token), kind)
  }

  // ---------------------------------------------------------------- speed: timed + prepared account actions
  // Same rules as send / withdraw above (the page is the user's own; no sheet for them today), with the action's
  // timeline and its marks (`onMark`: op id, mark, time, hash, block, relayer timings; never an amount or a key).

  sendTimed(token: Address, to: string, amount: bigint, o?: ActOptions) {
    return this.privateWallet().sendTimed(token, to, amount, o)
  }

  withdrawTimed(token: Address, amount: bigint, to: Address, gasDrop: boolean, o?: ActOptions) {
    return this.privateWallet().unshieldTimed(token, amount, getAddress(to), gasDrop, o)
  }

  /** prove a send while the form is edited; `submitPrepared(id)` relays it at the click */
  prepareSend(token: Address, to: string, amount: bigint) {
    return this.privateWallet().prepareSend(token, to, amount)
  }

  /** prove a withdrawal while the form is edited (amount rounded like withdraw(); `gasDrop` the caller's decision) */
  prepareWithdraw(token: Address, amount: bigint, to: Address, gasDrop: boolean) {
    return this.privateWallet().prepareUnshield(token, amount, getAddress(to), gasDrop)
  }

  preparedReady(id: string) {
    return this.privateWallet().preparedReady(id)
  }

  /**
   * relay a prepared send / withdrawal. Swaps prepared through Sotto Connect are refused here: they go through
   * sotto_submitPrepared, which applies the session / confirm-sheet rule of every swap.
   */
  submitPrepared(id: string, o?: ActOptions) {
    return this.privateWallet().submitPrepared(id, { ...o, kinds: ['send', 'withdraw'] })
  }

  cancelPrepared(id: string) {
    try {
      return this.privateWallet().cancelPrepared(id)
    } catch {
      return false
    }
  }

  /** relayer keep-alive + ticket store + tree counters (a send / withdraw form is open) */
  warm() {
    return this.privateWallet().warm()
  }

  /** the amount a withdrawal / swap of `amount` really makes public (rounded) and its privacy warnings */
  exitPreview(token: Address, amount: bigint, kind: 'withdraw' | 'swap' = 'withdraw', recipient?: Address) {
    return this.privateWallet().exitPreview(token, amount, kind, recipient)
  }

  /** public balances of the selected wallet: native HYPE and the network's listed tokens */
  async publicBalances(): Promise<{ token: Address | 'native'; symbol: string; decimals: number; balance: bigint }[]> {
    const holder = this.ring().selected.address as Address
    const n = this.d.network
    const native = await this.client.getBalance({ address: holder })
    const tokens = await Promise.all(
      n.tokens.map(async (t) => ({ token: t.address, symbol: t.symbol, decimals: t.decimals, balance: await this.client.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [holder] }) })),
    )
    return [{ token: 'native', symbol: n.currency.symbol, decimals: n.currency.decimals, balance: native }, ...tokens]
  }

  /**
   * WHYPE on the selected wallet's public account -> the same amount of native HYPE: `WHYPE.withdraw(amount)` sent from
   * that account (signed here, like shield). Withdrawals from the vault pay out WHYPE, and wallets such as MetaMask
   * show only native HYPE. The account pays the gas in native HYPE: with too little of it this refuses
   * (UnwrapError NO_GAS, with the amount needed) before anything is signed. Shared with the extension: unwrapWhype.ts.
   */
  async unwrapWhype(amount: bigint): Promise<Hex> {
    const ring = this.ring()
    return unwrapWhype(this.client, this.d.network, ring.signer(ring.selected.address), amount)
  }

  // ---------------------------------------------------------------- public swaps (publicSwap.ts)

  /** the shared public-swap code over this wallet's network: KyberSwap through the keeper's quote proxy, this RPC, and the on-chain DEX routes (Elysium) quoted through this RPC */
  private publicSwapDeps(): PublicSwapDeps {
    const whype = whypeOf(this.d.network)
    if (!whype) throw new PublicSwapError(`No WHYPE on ${this.d.network.name}`, { reason: 'UNAVAILABLE' })
    const venues = publicDexVenues(this.d.network.chainId)
    return {
      chain: publicSwapChain(this.client),
      whype,
      quoteProxyUrl: this.d.network.perps?.keeperUrl,
      ...(venues ? { venues } : {}),
      ...(this.d.fetch ? { fetch: this.d.fetch } : {}),
      ...(this.d.now ? { now: this.d.now } : {}),
    }
  }

  /** the selected public account's balance of one token ('native' = HYPE), for a public swap's "From" line */
  async publicBalanceOf(token: Address | 'native'): Promise<bigint> {
    const holder = this.ring().selected.address as Address
    const c = publicSwapChain(this.client)
    return token === 'native' ? c.nativeBalance(holder) : c.tokenBalance(getAddress(token), holder)
  }

  /**
   * A swap from the selected wallet's PUBLIC account (not the private balance): what it gives, its minimum, whether an
   * approval goes first, the balances and the gas it needs. Nothing is signed. Public on chain like any swap of an
   * address. `tokenIn` / `tokenOut`: a token address or 'native' (HYPE).
   */
  async publicSwapQuote(p: { tokenIn: Address | 'native'; tokenOut: Address | 'native'; amountIn: bigint; slippageBps?: number }) {
    return publicQuoteToWire(await quotePublicSwap(this.publicSwapDeps(), { ...p, account: this.ring().selected.address as Address }))
  }

  /**
   * Run it from the selected public account (signed here, like unwrapWhype): a fresh quote that must still reach
   * `minOut` (the minimum the page showed) and take the route the page showed (`kind` + `target` of its quote), the
   * exact-amount approval if the allowance is short, then the swap. Both are required, as in the extension. Refuses
   * (PublicSwapError, `data.reason`) before signing when the balance or the HYPE for gas is short.
   */
  async publicSwap(p: { tokenIn: Address | 'native'; tokenOut: Address | 'native'; amountIn: bigint; minOut: bigint; kind: string; target: string; slippageBps?: number }) {
    if (typeof p.minOut !== 'bigint' || p.minOut < 0n) throw new PublicSwapError('Get a price for this swap first.', { reason: 'AMOUNT' })
    const expect = publicRouteExpect(p.kind, p.target)
    if (!expect) throw new PublicSwapError('Get a price for this swap first.', { reason: 'AMOUNT' })
    const ring = this.ring()
    const from = ring.signer(ring.selected.address)
    const chain = chainOf(this.d.network)
    const wallet = createWalletClient({ account: from, chain, transport: http(this.d.network.rpcUrl) })
    const r = await executePublicSwap(
      { ...this.publicSwapDeps(), send: (tx) => wallet.sendTransaction({ account: from, chain, ...tx }) },
      { tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: p.amountIn, minOut: p.minOut, expect, ...(p.slippageBps !== undefined ? { slippageBps: p.slippageBps } : {}), account: from.address },
    )
    return { hash: r.hash, ...(r.approveHash ? { approveHash: r.approveHash } : {}), amountIn: r.amountIn.toString(), amountOut: r.amountOut.toString(), minOut: r.minOut.toString() }
  }

  // ---------------------------------------------------------------- @names (names.ts)

  /** the name registries of the deployment (registryV2 absent until deployed: names report "unavailable") */
  private nameRegistries(): NameRegistries {
    const d = (this.d.network.private?.deployment ?? {}) as { registry?: string; registryV2?: string }
    if (!d.registry || !isAddress(d.registry)) throw new Error('this network has no name registry')
    return { registry: getAddress(d.registry), ...(d.registryV2 && isAddress(d.registryV2) ? { registryV2: getAddress(d.registryV2) } : {}) }
  }

  /** a name's status for the selected wallet (its private keys; its public account as the controller) */
  async nameStatus(name: string): Promise<NameStatus> {
    const ring = this.ring()
    return nameStatus(this.client, this.nameRegistries(), name, ring.sottoKeys(), ring.selected.address)
  }

  private nameTx() {
    const ring = this.ring()
    const from = ring.signer(ring.selected.address)
    const chain = chainOf(this.d.network)
    return { ring, ctx: { client: this.client, wallet: createWalletClient({ account: from, chain, transport: http(this.d.network.rpcUrl) }), account: from, chain } }
  }

  /** register the name to this wallet + its post-quantum key: two transactions from the selected public account */
  async registerName(name: string): Promise<{ hashes: [Hex, Hex]; status: NameStatus }> {
    const { ring, ctx } = this.nameTx()
    return registerName(ctx, this.nameRegistries(), name, ring.sottoKeys())
  }

  /** set the post-quantum key of a name already pointing to this wallet: one transaction from its controller */
  async setNamePqKey(name: string): Promise<{ hash: Hex; status: NameStatus }> {
    const { ring, ctx } = this.nameTx()
    return setNamePqKey(ctx, this.nameRegistries(), name, ring.sottoKeys())
  }

  /** symbol and decimals of a token: the network's list, else the chain (cached) */
  private async tokenMeta(token: Address): Promise<OrderTokenMeta> {
    const known = this.d.network.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase())
    if (known) return { symbol: known.symbol, decimals: known.decimals }
    const k = token.toLowerCase()
    let x = this.tokenInfo.get(k)
    if (!x) {
      const [symbol, decimals] = await Promise.all([
        this.client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '?'),
        this.client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
      ])
      this.tokenInfo.set(k, (x = { symbol: String(symbol).slice(0, 20), decimals: Number(decimals) }))
    }
    return x
  }

  // ---------------------------------------------------------------- client-side orders (orders.ts)

  /**
   * One engine per unlocked wallet (keyed by chain + private address), the selected one running. Its store is the client library
   * EncryptedStore over this worker's device store with that wallet's keys (namespaced and encrypted with its viewing
   * key, like perps); price checks are the private wallet's own route quotes at the feed's fixed reference size; each
   * fire is one ordinary private swap / withdrawal (fresh one-time addresses: the client library picks them). The private wallet
   * is looked up on every call and refused once the wallet locked or another one is selected, so a pass already
   * running can never spend from the wrong wallet.
   */
  private ordersDeps(): SiteOrdersDeps {
    const d = this.d
    const scopeKey = (r: Keyring) => `${d.network.chainId}:${r.privateAddress()}`
    const decimals = async (t: Address) => (await this.tokenMeta(t)).decimals
    return {
      scope: () => {
        const ring = d.ring()
        if (!ring?.unlocked) return { unavailable: 'Orders are paused while the wallet is locked: unlock to run them.', locked: true }
        const a = availability(this.env())
        if (!a.ok) return { unavailable: a.reason }
        const whype = d.network.private?.deployment?.WHYPE
        if (!whype) return { unavailable: `No WHYPE on ${d.network.name}` }
        return { key: scopeKey(ring), payToken: getAddress(String(whype)) }
      },
      engine: (scope, onEvent) => {
        const keys = this.ring().sottoKeys()
        const wallet = () => {
          const r = d.ring()
          if (!r?.unlocked || scopeKey(r) !== scope.key) throw new Error('orders paused: the wallet is locked or another wallet is selected')
          return this.privateWallet()
        }
        const w: OrderWallet = {
          quote: (i, o, amount, x) => wallet().quote(i, o, amount, x),
          swap: (i, o, amount, x) => wallet().swap(i, o, amount, x),
          sellFast: (t, bps, x) => wallet().sellFast(t, bps, x),
          unshieldTimed: (t, amount, to, g, x) => wallet().unshieldTimed(t, amount, to, g, x),
          balances: () => wallet().balances(),
          freshAddress: () => wallet().freshAddress(),
          recordsHandover: true,
        }
        return new OrderEngine({
          store: new EncryptedStore(d.store, keys),
          key: siteOrdersKey(d.network.chainId),
          feed: walletPriceFeed(w, { decimals }),
          executor: walletExecutor(w),
          reconcile: historyReconciler(() => wallet().core.localHistory()),
          // no `changes` lock here: a tab with an earlier site version holds only this one, for its whole pass, and then writes
          // back its own list. A change saved under another lock meanwhile (a cancel, a new stop-loss) would be lost
          ...(d.locks ? { exclusive: <T>(fn: () => Promise<T>) => d.locks!.request(`sotto-orders-${scope.key}`, { mode: 'exclusive' }, fn) } : {}),
          defaultPayToken: scope.payToken,
          denominations: denominationsFor(d.network.private?.deployment),
          onEvent,
          ...(d.now ? { now: d.now } : {}),
        })
      },
      tokenInfo: (t) => this.tokenMeta(t),
      price: (scope, token) => walletPriceFeed({ quote: (i, o, a, x) => this.privateWallet().quote(i, o, a, x) }, { decimals }).price(token, scope.payToken),
      notify: (m) => d.emit('orders', m),
      onEvent: (_scope, e) => {
        if (e.type === 'submitted') this.connect.balancesChanged()
      },
      autoLockMinutes: () => d.autoLockMinutes?.() ?? null,
      intervalMs: d.ordersIntervalMs,
      ...(d.locks ? { locks: d.locks } : {}),
      now: d.now,
    }
  }

  // ---------------------------------------------------------------- backend

  private backend(): ConnectBackend {
    const d = this.d
    return {
      unlocked: () => !!d.ring()?.unlocked,
      ensureUnlocked: async () => {
        this.ring()
      },
      grants: () => (d.ring()?.unlocked ? this.grants : null),
      saveGrants: async () => {},
      // the site wallet is the user's own: connecting shares balances without a window; sessions and trades go to
      // the page's confirm sheet
      approve: async (_origin, kind, payload) => {
        if (kind === 'sottoConnect') return { balancesShared: true } as ConnectApprovalResults[typeof kind]
        if (kind === 'sottoSession' && this.quickSessionPending) return true as ConnectApprovalResults[typeof kind]
        return d.approve(kind, payload)
      },
      publicAddress: () => this.ring().selected.address,
      grantAccount: async () => {},
      revokeAccounts: async () => {},
      network: async () => {
        const dep = d.network.private?.deployment
        return {
          chainId: d.network.chainId,
          name: d.network.name,
          ...(dep?.WHYPE ? { whype: getAddress(String(dep.WHYPE)) } : {}),
          ...(dep?.USDC ? { usdc: getAddress(String(dep.USDC)) } : {}),
          ...(dep?.vault ? { vault: getAddress(String(dep.vault)) } : {}),
        }
      },
      wallet: () => this.privateWallet(),
      perps: () => this.perps(),
      hyperEvm: () => this.hyperEvm(),
      tokenInfo: (_chainId, token) => this.tokenMeta(token),
      provisionTickets: (_chainId, rounds) => {
        void (async () => {
          for (let i = 0; i < rounds; i++) {
            try {
              const done = await this.privateWallet().provisionTickets()
              if (!done.length) break
            } catch {
              break
            }
          }
        })()
      },
      run: (fn) => fn(),
      depositKeys: () => (d.ring()?.unlocked ? (d.ring() as Keyring).sottoKeys() : null),
      emit: (_origin, event, data) => d.emit(event, data),
      now: d.now,
      ...(d.onAction ? { onAction: (_origin: string, a: DoneAction) => d.onAction!(a) } : {}),
      ...(d.extraMethods ? { extraMethods: d.extraMethods } : {}),
    }
  }
}

// ------------------------------------------------------------------ client-side orders for the page

/** the device-store key of a wallet's orders (inside its EncryptedStore namespace) */
export const siteOrdersKey = (chainId: number) => `orders.v1.${chainId}`

/** The only order methods the page can call (worker `{ kind: "orders" }` messages). Anything else is refused. */
export const SITE_ORDER_METHODS = ['ordersStatus', 'ordersList', 'ordersPrice', 'ordersCreate', 'ordersCancel', 'ordersPause', 'ordersResume', 'ordersClear'] as const
export type SiteOrderMethod = (typeof SITE_ORDER_METHODS)[number]

export interface SiteOrdersScope {
  /** distinct per chain + wallet: engines never mix wallets */
  key: string
  /** WHYPE: what orders pay with / receive */
  payToken: Address
}
export type SiteOrdersScopeResult = SiteOrdersScope | { unavailable: string; locked?: boolean }
export interface OrderTokenMeta {
  symbol: string
  decimals: number
}

export interface SiteOrdersDeps {
  /** the selected wallet, or why orders cannot run now */
  scope(): SiteOrdersScopeResult
  /** a new engine for this scope (store, feed, executor wired by the caller); `onEvent` must reach the engine */
  engine(scope: SiteOrdersScope, onEvent: (e: OrderEvent) => void): OrderEngine
  tokenInfo(token: Address): Promise<OrderTokenMeta>
  /** the current price (pay token per 1 token) at the feed's fixed reference size; null = no route */
  price(scope: SiteOrdersScope, token: Address): Promise<number | null>
  /** the page hears about it: the event and the order id only (no level, no amount: it asks for the list) */
  notify(m: { event: OrderEvent['type']; id: string }): void
  onEvent?(scope: SiteOrdersScope, e: OrderEvent): void
  autoLockMinutes?(): number | null
  /** loop interval while unlocked (default 5 s); 0 = no loop (tests) */
  intervalMs?: number
  now?(): number
  /** cross-tab run lock: only the tab holding `sotto-orders-run-<wallet>` loops (another takes over when it closes) */
  locks?: OrderLocks
}

/** one order as the page shows it (amounts formatted here; JSON-safe) */
export interface SiteOrderView {
  id: string
  kind: OrderFormKind
  status: OrderStatus
  /** describeOrder() with the tokens' symbols and decimals */
  line: string
  label: string | null
  token: Address
  symbol: string
  paySymbol: string | null
  side: 'buy' | 'sell'
  createdAt: number
  updatedAt: number
  expiresAt: number | null
  lastPrice: number | null
  lastCheckedAt: number | null
  peak: number | null
  /** when the next part / the armed trigger fires (active orders) */
  next: number | null
  armed: boolean
  partsLeft: number | null
  fills: { at: number; hash: string; reason: string; price: number | null; amount: string }[]
  failures: number
  lastError: string | null
  /** a remark for the user (a part whose outcome is unknown: the order paused itself) */
  note: string | null
  canPause: boolean
  canResume: boolean
  canCancel: boolean
}

export type SiteOrdersStatus =
  | { available: false; reason: string; locked: boolean; note: string; autoLockMinutes: number | null }
  | { available: true; running: boolean; note: string; autoLockMinutes: number | null; payToken: Address }

const ORDER_ID = /^ord-[0-9a-z]{6,20}$/
const KINDS: readonly OrderFormKind[] = ['limit-buy', 'exit', 'dca', 'twap', 'snipe', 'withdraw-waves']
const FORM_TEXT = ['token', 'amount', 'total', 'maxPrice', 'takeProfit', 'stopLoss', 'trailingPct', 'sellPct', 'sellAmount', 'count', 'parts', 'limitPrice', 'slippagePct', 'label'] as const
const FORM_DURATIONS = ['every', 'over', 'expiresIn'] as const

/**
 * The page's form as plain strings (untrusted JSON from the page): known fields only, bounded lengths, durations as
 * { value, unit }. parseOrderForm does the rest.
 */
export function orderFormOf(v: unknown): OrderForm {
  const f = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  if (!KINDS.includes(f.kind as OrderFormKind)) throw new OrderFormError('Choose a kind of order.')
  const out: OrderForm = { kind: f.kind as OrderFormKind, token: '' }
  const text = (x: unknown, max = 120) => (typeof x === 'string' ? x.slice(0, max) : typeof x === 'number' && Number.isFinite(x) ? String(x) : undefined)
  for (const k of FORM_TEXT) {
    const s = text(f[k])
    if (s !== undefined) out[k] = s
  }
  for (const k of FORM_DURATIONS) {
    const x = f[k] as { value?: unknown; unit?: unknown } | undefined
    const value = text(x?.value, 40)
    if (x && typeof x === 'object' && value !== undefined && (x.unit === 'm' || x.unit === 'h' || x.unit === 'd')) out[k] = { value, unit: x.unit } satisfies DurationField
  }
  if (f.side === 'buy' || f.side === 'sell') out.side = f.side
  if (f.sellBy === 'pct' || f.sellBy === 'amount') out.sellBy = f.sellBy
  if (f.to === 'fresh' || f.to === 'list') out.to = f.to
  const recipients = text(f.recipients, 4_000)
  if (recipients !== undefined) out.recipients = recipients
  if (typeof f.gasDrop === 'boolean') out.gasDrop = f.gasDrop
  return out
}

/** a price for lists: 4 significant digits, never in exponent notation (0.0000021) */
export function fmtOrderPrice(p: number): string {
  if (!Number.isFinite(p)) return '—'
  return p.toLocaleString('en-US', { maximumSignificantDigits: 4, useGrouping: p >= 10_000 })
}

const trimUnits = (s: string) => {
  const [i, f = ''] = s.split('.')
  const ff = f.slice(0, Number(i) === 0 ? 8 : 4).replace(/0+$/, '')
  return ff ? `${i}.${ff}` : i
}

interface Running {
  scope: SiteOrdersScope
  engine: OrderEngine
  /** waiting for / holding the cross-tab run lock */
  waitingRun?: AbortController
  released?: () => void
  /** settles when every pass started so far has finished (saves included) */
  idle: () => Promise<unknown>
}

/**
 * The site wallet's order host (mirrors the extension's background/orders.ts): the selected wallet's engine runs
 * (engine.start, 5 s loop) while it is unlocked; switching wallets or locking stops it, its orders wait in its
 * encrypted store. An engine for the same wallet is never loaded while the stopped one still finishes a pass (it
 * could fire a part the stopped one is submitting).
 */
export class SiteOrders {
  private engines = new Map<string, Running>()
  private opening = new Map<string, Promise<Running>>()
  /** stopped engines' last passes, per wallet */
  private draining = new Map<string, Promise<unknown>>()
  private metaCache = new Map<string, OrderTokenMeta>()
  private readonly now: () => number

  constructor(private readonly d: SiteOrdersDeps) {
    this.now = d.now ?? Date.now
  }

  /** the selected wallet's engine (created, loaded and started on first use); stops any other wallet's */
  async current(): Promise<Running | { unavailable: string; locked?: boolean }> {
    const s = this.d.scope()
    this.stopOthers('unavailable' in s ? null : s.key)
    if ('unavailable' in s) return s
    let x = this.engines.get(s.key)
    if (!x) {
      let p = this.opening.get(s.key)
      if (!p) {
        p = this.open(s).finally(() => this.opening.delete(s.key))
        this.opening.set(s.key, p)
      }
      x = await p
    }
    // the selection may have changed while it loaded
    if (this.engines.get(s.key) !== x) return { unavailable: 'Another wallet was selected: try again.' }
    const interval = this.d.intervalMs ?? 5_000
    if (interval > 0 && !x.engine.isRunning && !x.waitingRun) this.run(x, interval)
    return x
  }

  /** loop the engine; with cross-tab locks only while this tab holds the wallet's run lock */
  private run(x: Running, interval: number) {
    if (!this.d.locks) return x.engine.start({ intervalMs: interval, onError: () => {} })
    const ctl = new AbortController()
    x.waitingRun = ctl
    void this.d.locks.request(`sotto-orders-run-${x.scope.key}`, { mode: 'exclusive', signal: ctl.signal }, async () => {
      if (this.engines.get(x.scope.key) !== x) return // stopped while waiting
      x.engine.start({ intervalMs: interval, onError: () => {} })
      await new Promise<void>((r) => (x.released = r)) // held until this engine stops
    }).catch(() => {})
  }

  private async open(scope: SiteOrdersScope): Promise<Running> {
    await this.draining.get(scope.key)
    this.draining.delete(scope.key)
    const engine = this.d.engine(scope, (e) => this.event(scope, e))
    // every pass (its own loop's and ours) is remembered, so a stop can be waited out before the next engine loads
    let passes: Promise<unknown> = Promise.resolve()
    const tick = engine.tick.bind(engine)
    engine.tick = () => {
      const p = tick()
      passes = Promise.allSettled([passes, p])
      return p
    }
    await engine.load()
    const x: Running = { scope, engine, idle: () => passes }
    const s = this.d.scope()
    if (!('unavailable' in s) && s.key === scope.key && !this.engines.has(scope.key)) this.engines.set(scope.key, x)
    return x
  }

  private event(scope: SiteOrdersScope, e: OrderEvent) {
    try {
      this.d.onEvent?.(scope, e)
    } catch {}
    if (this.engines.get(scope.key)?.scope !== scope) return // a stopped engine's last pass
    try {
      this.d.notify({ event: e.type, id: e.order.id })
    } catch {}
  }

  private stopOthers(keep: string | null) {
    for (const [k, x] of this.engines) {
      if (k === keep) continue
      x.engine.stop()
      x.waitingRun?.abort()
      void x.idle().then(() => x.released?.())
      this.engines.delete(k)
      this.draining.set(k, Promise.allSettled([this.draining.get(k), x.idle()]))
    }
  }

  /** wallet switched or locked: every engine but the selected wallet's stops now (synchronously) */
  settle() {
    const s = this.d.scope()
    this.stopOthers('unavailable' in s ? null : s.key)
  }

  /** the lock: every engine stops now (orders stay in their encrypted stores) */
  stopAll() {
    this.stopOthers(null)
  }

  /** engines running now (tests, status) */
  get running(): number {
    return [...this.engines.values()].filter((x) => x.engine.isRunning).length
  }

  private async meta(token: Address): Promise<OrderTokenMeta> {
    const k = token.toLowerCase()
    let m = this.metaCache.get(k)
    if (!m) {
      m = await this.d.tokenInfo(token).catch(() => ({ symbol: `${token.slice(0, 6)}…`, decimals: 18 }))
      this.metaCache.set(k, m)
    }
    return m
  }

  /** one order for the list: its line, status, last price, next part, fills (amounts formatted here) */
  async view(scope: SiteOrdersScope, o: Order): Promise<SiteOrderView> {
    const s = o.spec
    const token = await this.meta(s.token)
    const payAddr = (s.payToken ?? scope.payToken) as Address
    const pay = s.kind === 'withdraw-waves' ? null : await this.meta(payAddr)
    const metaOf = (a: Address) => (a.toLowerCase() === s.token.toLowerCase() ? token : pay && a.toLowerCase() === payAddr.toLowerCase() ? pay : token)
    const amt = (a: Address, v: bigint) => `${trimUnits(formatUnits(v, metaOf(a).decimals))} ${metaOf(a).symbol}`
    const line = describeOrder(o, { amount: amt, price: fmtOrderPrice })
    // what a fill moved: buys spend the pay token, sells / withdrawals the token (share sells: "0", the share)
    const spentIn = s.kind === 'limit-buy' || s.kind === 'snipe' || s.kind === 'dca' || (s.kind === 'twap' && s.side === 'buy') ? payAddr : s.token
    const fills = o.fills.map((f) => ({
      at: f.at,
      hash: f.hash,
      reason: f.reason,
      price: f.price ?? null,
      amount: f.amount === '0' ? (s.kind === 'exit' ? `${(f.fractionBps ?? s.fractionBps ?? 10_000) / 100} % of the position` : '') : amt(spentIn, BigInt(f.amount)),
    }))
    const open = o.status === 'active' || o.status === 'paused'
    return {
      id: o.id,
      kind: s.kind,
      status: o.status,
      line,
      label: s.label ?? null,
      token: s.token,
      symbol: token.symbol,
      paySymbol: pay?.symbol ?? null,
      side: s.kind === 'twap' ? s.side : s.kind === 'exit' || s.kind === 'withdraw-waves' ? 'sell' : 'buy',
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      expiresAt: s.expiresAt ?? null,
      lastPrice: o.lastPrice ?? null,
      lastCheckedAt: o.lastCheckedAt ?? null,
      peak: o.peak ?? null,
      next: o.status === 'active' ? (o.fireAt ?? o.retryAt ?? o.slots?.[0]?.at ?? null) : null,
      armed: o.fireAt !== undefined,
      partsLeft: o.slots?.length ?? null,
      fills,
      failures: o.failures,
      lastError: o.lastError ?? null,
      note: o.note ?? null,
      canPause: o.status === 'active',
      canResume: o.status === 'paused',
      canCancel: open,
    }
  }

  // ---------------------------------------------------------------- the page's calls

  /** the boundary: allowlisted methods, validated params, readable errors (never a level or an amount in a log) */
  async handle(req: { method: string; params?: Record<string, unknown> }): Promise<unknown> {
    if (!(SITE_ORDER_METHODS as readonly string[]).includes(req.method)) throw new Error(`unknown method ${String(req.method)}`)
    const p = req.params ?? {}
    const m = req.method as SiteOrderMethod
    const need = async () => {
      const c = await this.current()
      if ('unavailable' in c) throw new Error(c.unavailable)
      return c
    }
    const id = () => {
      const v = typeof p.id === 'string' ? p.id : ''
      if (!ORDER_ID.test(v)) throw new Error('unknown order')
      return v
    }
    const token = (v: unknown) => {
      const s = typeof v === 'string' ? v.trim() : ''
      if (!isAddress(s, { strict: false })) throw new Error('token must be an address')
      return getAddress(s)
    }
    const friendly = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn()
      } catch (e) {
        if (e instanceof OrderError) throw new Error(e.code === 'UNKNOWN_ORDER' ? 'This order no longer exists.' : e.code === 'ORDER_CLOSED' ? `This order is already ${e.message.replace(/^order is /, '')}.` : e.message)
        throw e
      }
    }
    switch (m) {
      case 'ordersStatus': {
        const c = await this.current()
        const autoLockMinutes = this.d.autoLockMinutes?.() ?? null
        if ('unavailable' in c) return { available: false, reason: c.unavailable, locked: !!c.locked, note: ORDERS_RUN_NOTE, autoLockMinutes } satisfies SiteOrdersStatus
        return { available: true, running: c.engine.isRunning, note: ORDERS_RUN_NOTE, autoLockMinutes, payToken: c.scope.payToken } satisfies SiteOrdersStatus
      }
      case 'ordersList': {
        const c = await need()
        const views = await Promise.all((await c.engine.list()).map((o) => this.view(c.scope, o)))
        return { open: views.filter((v) => v.canCancel), closed: views.filter((v) => !v.canCancel).slice(0, 30) }
      }
      case 'ordersPrice': {
        const c = await need()
        const t = token(p.token)
        const [price, meta, pay] = await Promise.all([this.d.price(c.scope, t).catch(() => null), this.meta(t), this.meta(c.scope.payToken)])
        return { price, symbol: meta.symbol, decimals: meta.decimals, paySymbol: pay.symbol }
      }
      case 'ordersCreate': {
        const c = await need()
        const f = orderFormOf(p.form)
        const t = token(f.token)
        if (f.kind !== 'withdraw-waves' && t.toLowerCase() === c.scope.payToken.toLowerCase()) throw new Error('Pick a token other than WHYPE.')
        const [meta, pay] = await Promise.all([this.meta(t), this.meta(c.scope.payToken)])
        // relative levels ("+50 %") and the exit's sanity check need the price now; plain prices do not ask for it
        const relative = [f.maxPrice, f.takeProfit, f.stopLoss, f.limitPrice].some((v) => typeof v === 'string' && v.trim().endsWith('%'))
        const refPrice = relative || f.kind === 'exit' ? await this.d.price(c.scope, t).catch(() => null) : null
        let spec
        try {
          spec = parseOrderForm({ ...f, token: t }, { now: this.now(), tokenDecimals: meta.decimals, payDecimals: pay.decimals, refPrice })
        } catch (e) {
          if (e instanceof OrderFormError) throw new Error(e.message)
          throw e
        }
        if (spec.kind !== 'withdraw-waves') spec = { ...spec, payToken: c.scope.payToken }
        const o = await friendly(() => c.engine.create(spec))
        void c.engine.tick().catch(() => {}) // first check now, not in 5 s
        return this.view(c.scope, o)
      }
      case 'ordersCancel': {
        const c = await need()
        return this.view(c.scope, await friendly(() => c.engine.cancel(id())))
      }
      case 'ordersPause': {
        const c = await need()
        return this.view(c.scope, await friendly(() => c.engine.pause(id())))
      }
      case 'ordersResume': {
        const c = await need()
        return this.view(c.scope, await friendly(() => c.engine.resume(id())))
      }
      case 'ordersClear': {
        const c = await need()
        return { cleared: await c.engine.clearClosed() }
      }
    }
  }
}
