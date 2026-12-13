/**
 * Service worker: the only context that ever holds decrypted keys. Wires the keyring, the EIP-1193 router, the
 * approval windows, the security checks and the private wallet together.
 */
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, isHex, isAddress, parseUnits, formatUnits, getAddress, type PublicClient, type Address } from 'viem'
import { Keyring } from './keyring'
import { WalletSet, MAIN_WALLET } from '@sotto/wallet-core/walletSet'
import { nameStatus, registerName, setNamePqKey, type NameRegistries } from '@sotto/wallet-core/names'
import { WalletSession } from '@sotto/wallet-core/walletSession'
import { catalogFor, hlPickerTokens, swapSections, type HlRowLike, type MemeLike } from '@sotto/wallet-core/tokenCatalog'
import { buildPortfolio, priceBook, type BalanceIn } from '@sotto/wallet-core/portfolio'
import { planHlSpotBuy } from '@sotto/wallet-core/hlSpot'
import { HyperEvmBridge } from '@sotto/wallet-core/hyperEvm'
import { QuoteWatches } from '@sotto/wallet-core/speed'
import { executePublicSwap, publicQuoteToWire, publicRouteExpect, publicSwapChain, quotePublicSwap, type PublicSwapDeps } from '@sotto/wallet-core/publicSwap'
import { publicDexVenues } from '@sotto/wallet-core/publicRoutes'
import { chromeLocal, chromeSession } from './storage'
import { Permissions, normalizeOrigin } from './permissions'
import { handleRequest, type ProviderBackend, type TxParams } from './provider'
import { Approvals, type AnyKind } from './approvals'
import { PhishingService } from './phishing'
import { assessOrigin, analyzeMessage, analyzeTypedData, assessTransaction, type TypedData } from './security'
import { BUILTIN_NETWORKS, DEFAULT_CHAIN_ID, type NetworkConfig } from '../shared/networks'
import { PORT_PROVIDER, PORT_UI, STORE } from '../shared/constants'
import { toRpcError } from '../shared/errors'
import { toWire } from '../shared/json'
import { limitFromWire, limitToWire, quoteNoFeeFunds } from '../shared/swapLimit'
import { BRAND } from '../brand'
import { decodePaymentLink, encodePaymentLink, SottoKeys, Note, buildVaultTree, buildVaultTransaction, assetOf, chromeStorageStore, EncryptedStore, bridgeAbi, priorityProver, waitReceipt, type HonkProof, type VaultProverLike } from '@sotto/client'

declare const __DEV__: boolean
/** the rewards tasks (build.ts `--rewards`, default off): off, ./rewards is not bundled at all */
declare const __REWARDS__: boolean
import { routedProver, setProver } from '../integrations/prover'
import { AutoProver, InWorkerProver, OffscreenProver } from '../integrations/provers'
import { availability, VaultWalletAdapter, type PrivateEnv } from '../integrations/privateWallet'
import { createRelayer } from '../integrations/relayer'
import { PerpsService, type PerpsChain } from '../integrations/perps'
import { perpsActions } from './perpsActions'
import { SottoConnect, isSottoMethod, noFeeFunds, type ConnectBackend, type ConnectGrants } from './connect'
import { activityView, addActivity, dappBook, dappsBackend, type ActivityItem } from './dapps'
import { DAPP_EVENTS, cleanLine } from '@sotto/wallet-core/connectDapps'
import { connectBridge } from './connectBridge'
import { extendsSession } from './autolock'
import { depositError } from './gasNeeded'
import { maxSpend, refuseShort } from './spendable'
import { backgroundAccounts, identityNotice, IDENTITY_NOTICE_FLAG } from './legacy'
import { bridgeSendMismatch, withdrawMismatch, QUOTE_KEEP_MS, type BridgeQuoteRecord, type ExitPreviewRecord } from './sendBinding'
import { OrderEngine, denominationsFor, historyReconciler, walletPriceFeed, walletExecutor, type OrderWallet, type OrderEvent, type OrderKind } from '@sotto/wallet-core/orders'
import { OrdersHost, type OrdersScope } from './orders'
import { extensionRewards } from './rewards'
import { unwrapActions } from './unwrap'
import { contactsUi } from './contacts'
import { fetchBoard, fetchTokenPage, searchTokens } from './onchain'

const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin
const local = chromeLocal()
const session = chromeSession()
/**
 * Several wallets (seed phrases), one password (wallet-core walletSet.ts). `keyring` is always the SELECTED wallet:
 * every other part of the worker (private wallet, perps, Sotto Connect, permissions) works on it unchanged.
 * touch / lock go to every wallet, so they stay unlocked and lock together.
 */
const wallets = new WalletSet(local, { externalLock: true })
/**
 * Auto-lock (wallet-core walletSession.ts): the unlocked phrases live in memory and chrome.storage.session (RAM only,
 * extension contexts only, gone when the browser closes), so a restarted worker re-opens the wallets without the
 * password while the auto-lock window is open. Never chrome.storage.local.
 */
const walletSession = new WalletSession(wallets, session)
const ready: Promise<boolean> = (async () => {
  try {
    await (chrome.storage.session as any).setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
  } catch {}
  await wallets.load()
  return walletSession.restore().catch(() => false)
})()
const keyring: Keyring = new Proxy({} as Keyring, {
  get(_t, prop) {
    if (prop === 'touch') return () => walletSession.touch()
    if (prop === 'lock') return () => walletSession.lock()
    if (prop === 'lockIfExpired') return () => walletSession.check()
    const r = wallets.active as unknown as Record<string | symbol, unknown>
    const v = r[prop]
    return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(wallets.active) : v
  },
  set(_t, prop, value) {
    if (prop === 'onLock') {
      walletSession.onLock = value as () => void
      return true
    }
    ;(wallets.active as unknown as Record<string | symbol, unknown>)[prop] = value
    return true
  },
})
const phishing = new PhishingService(local)
const inWorkerProver = new InWorkerProver()
const offscreenProver = new OffscreenProver()
/** "Faster (background page)": the offscreen prover with bb.js threads, the in-worker one when it fails */
const autoProver = new AutoProver(offscreenProver, inWorkerProver)
/**
 * The proof mode in use: the one picked in Settings, else the default "Faster" (1.0.20: offscreen with fallback;
 * before, wallets kept 'in-worker' without anyone choosing it, so an unpicked 'in-worker' is the old default).
 */
const proverMode = (): 'in-worker' | 'offscreen' => (keyring.unlocked && keyring.state.proverChosen ? keyring.state.prover : 'offscreen')
const activeProver = () => (proverMode() === 'offscreen' ? autoProver : inWorkerProver)
setProver(inWorkerProver)
/**
 * What the private wallet proves with: the routed prover (in-worker or offscreen, Settings), one proof at a time with
 * click proofs first. With the offscreen prover the witness and the proof run in the offscreen document, so this
 * worker's message loop stays free for a click while a background proof (quick trades, prepared forms, ticket upkeep)
 * runs; the in-worker prover blocks this worker for the length of one proof (~1-2.5 s), a click then waits for it.
 */
const walletProver = priorityProver(routedProver)

// ------------------------------------------------------------------ networks

/** user-added ones may carry a name from before provider.ts checked it: cleaned, because windows print it */
const networks = (): NetworkConfig[] =>
  [...BUILTIN_NETWORKS, ...(keyring.unlocked ? keyring.state.networks : []).map((n) => ({ ...n, name: cleanLine(n.name), currency: { ...n.currency, name: cleanLine(n.currency.name) } }))]
const network = (id: number) => networks().find((n) => n.chainId === id)

const chainOf = (n: NetworkConfig) =>
  defineChain({ id: n.chainId, name: n.name, nativeCurrency: n.currency, rpcUrls: { default: { http: [n.rpcUrl] } } })

const clients = new Map<string, PublicClient>()
function clientFor(chainId: number): PublicClient {
  const n = network(chainId)
  if (!n) throw new Error(`unknown chain ${chainId}`)
  const k = `${chainId}:${n.rpcUrl}`
  let c = clients.get(k)
  if (!c) clients.set(k, (c = createPublicClient({ chain: chainOf(n), transport: http(n.rpcUrl) }) as PublicClient))
  return c
}

/** per-site chain, in chrome.storage.session: survives worker restarts, never written to disk */
async function chainIdFor(origin: string) {
  const m = (await session.get<Record<string, number>>(STORE.originChains)) ?? {}
  const id = m[origin]
  return id && network(id) ? id : DEFAULT_CHAIN_ID
}
async function setChainFor(origin: string, chainId: number) {
  const m = (await session.get<Record<string, number>>(STORE.originChains)) ?? {}
  m[origin] = chainId
  await session.set(STORE.originChains, m)
}
const UI_CHAIN = '#wallet' // the popup's own network selection, stored like a site's

// ------------------------------------------------------------------ site ports and events

const sitePorts = new Map<string, Set<chrome.runtime.Port>>()

/**
 * Sites that saw a public account (memory only): the only ones told when it goes away. Every other site would learn from
 * `accountsChanged` the moment the wallet locks or another wallet is chosen.
 */
const seesAccounts = new Set<string>()
const noteAccounts = (origin: string) => { if (permissions()?.isConnected(origin)) seesAccounts.add(origin) }

function emit(origin: string, event: string, data: unknown) {
  // the last gate for sotto_* events: third-party sites get the ones of their tier only, whoever calls this
  if (event.startsWith('sotto_') && !connect.allowed(origin) && !DAPP_EVENTS.has(event)) return
  for (const p of sitePorts.get(origin) ?? []) {
    try {
      p.postMessage({ event, data })
    } catch {}
  }
}

keyring.onLock = () => {
  // orders need the keys: they stop here (stopped synchronously) and the locked popup says how many wait for unlock
  void orders.stopAndCount().then((n) => session.set(ORDERS_PAUSED, n)).catch(() => {})
  dropPrivateWallets()
  perpsServices.clear()
  backgroundPerps.clear()
  bridgeQuotes.clear()
  exitPreviews.clear()
  hyperEvms.clear()
  privateCache.clear()
  connect.onLock(sitePorts.keys()) // trading sessions end; the official site hears sotto_locked
  for (const origin of sitePorts.keys()) if (seesAccounts.has(origin) || connect.allowed(origin)) emit(origin, 'accountsChanged', [])
  seesAccounts.clear()
  void chrome.runtime.sendMessage({ type: 'locked' }).catch(() => {})
}

/** another account is selected: its private keys differ, so the per-network private services start over */
function switchedIdentity() {
  orders.stopAll() // the old account's orders wait in its encrypted store; the new account's start below
  dropPrivateWallets() // the old account's prepared proofs and quote watches go with its wallet objects
  perpsServices.clear()
  backgroundPerps.clear()
  bridgeQuotes.clear()
  exitPreviews.clear()
  hyperEvms.clear()
  connect.balancesChanged()
  startOrders()
  // the new account's private side comes up now (device cache + delta sync) and its ML-KEM key goes into the key
  // directory: without this an added / selected account could not be paid until the next unlock or browser start
  startPrivate()
}

/** another wallet is selected: its keys differ, so the per-network services start over and sites hear about it */
function switchedWallet() {
  orders.stopAll()
  dropPrivateWallets()
  perpsServices.clear()
  backgroundPerps.clear()
  bridgeQuotes.clear()
  exitPreviews.clear()
  hyperEvms.clear()
  const p = permissions()
  connect.walletSwitched()
  for (const origin of sitePorts.keys()) {
    if (seesAccounts.has(origin) || p?.isConnected(origin) || connect.allowed(origin)) emit(origin, 'accountsChanged', p ? p.accounts(origin) : [])
    if (connect.allowed(origin)) emit(origin, 'sotto_balancesChanged', null)
  }
  seesAccounts.clear()
  for (const origin of sitePorts.keys()) noteAccounts(origin)
  void chrome.runtime.sendMessage({ type: 'wallet' }).catch(() => {})
  startPrivate() // the newly selected wallet's private side comes up (device cache + delta)
  startOrders()
}

const permissions = () => (keyring.unlocked ? new Permissions(keyring.state.permissions, () => keyring.update(() => {})) : null)

// ------------------------------------------------------------------ approvals

async function openApprovalWindow(id: string) {
  const url = chrome.runtime.getURL(`popup.html#approve/${id}`)
  let left: number | undefined
  let top: number | undefined
  try {
    const w = await chrome.windows.getLastFocused()
    if (w.left !== undefined && w.width) {
      left = Math.max(0, w.left + w.width - 400)
      top = (w.top ?? 0) + 60
    }
  } catch {}
  const opts: chrome.windows.CreateData = { url, type: 'popup', width: 380, height: 640, focused: true }
  // top-right of the current window; Chrome refuses bounds that are mostly off-screen, then let it place the window
  const win = await chrome.windows.create({ ...opts, left, top }).catch(() => chrome.windows.create(opts))
  return win?.id
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))])

async function makeReport(origin: string, kind: AnyKind, payload: any) {
  const lists = await phishing.get()
  const domain = assessOrigin(origin, lists, BRAND.officialDomains)
  const listsInfo = { loadedAt: lists.loadedAt, domains: lists.blocked.size, addresses: lists.addresses.size }
  switch (kind) {
    case 'personalSign':
      return { domain, lists: listsInfo, message: analyzeMessage(payload.data, origin, payload.address) }
    case 'typedData':
      return { domain, lists: listsInfo, typed: analyzeTypedData(payload.typedData, { chainId: payload.chainId, drainers: lists.addresses }) }
    case 'transaction': {
      const tx = payload.tx as TxParams
      const report = await withTimeout(
        assessTransaction(clientFor(payload.chainId), { from: tx.from, to: tx.to, data: tx.data, value: tx.value ? BigInt(tx.value) : 0n }, lists),
        12_000,
        null,
      )
      return { domain, lists: listsInfo, tx: report ?? { verdict: 'caution', findings: [{ level: 'caution', code: 'SIMULATION_TIMEOUT', message: 'Could not simulate in time (RPC slow)' }] } }
    }
    case 'addChain':
      return {
        domain, lists: listsInfo,
        chain: { findings: [{ level: 'caution', code: 'CUSTOM_RPC', message: 'This RPC will see your addresses, balances and transactions on that chain. Add only networks you trust.' }] },
      }
    default:
      return { domain, lists: listsInfo }
  }
}

const approvals = new Approvals(
  { open: openApprovalWindow, close: async (w) => { await chrome.windows.remove(w) } },
  makeReport,
)
chrome.windows.onRemoved.addListener((w) => approvals.windowClosed(w))

// ------------------------------------------------------------------ provider backend

const backend: ProviderBackend = {
  permissions,
  async ensureUnlocked(origin) {
    if (!keyring.unlocked) await approvals.request(origin, 'unlock', {})
  },
  approve: (origin, kind, payload) => approvals.request(origin, kind, payload) as any,
  chainIdFor,
  setChainFor,
  network,
  addNetwork: (n) => keyring.update((s) => { s.networks = [...s.networks.filter((x) => x.chainId !== n.chainId), n] }),
  rpc: (chainId, method, params) => clientFor(chainId).request({ method, params } as any),
  signMessage: (address, data) => keyring.signer(address).signMessage({ message: isHex(data) ? { raw: data } : data }),
  signTypedData: (address, td: TypedData) => {
    const domain = { ...td.domain, ...(td.domain.chainId !== undefined ? { chainId: Number(td.domain.chainId) } : {}) }
    return keyring.signer(address).signTypedData({ domain, types: td.types, primaryType: td.primaryType, message: td.message } as any)
  },
  async sendTransaction(chainId, tx) {
    const n = network(chainId)
    if (!n) throw new Error('unknown chain')
    const account = keyring.signer(tx.from)
    const wallet = createWalletClient({ account, chain: chainOf(n), transport: http(n.rpcUrl) })
    const b = (h?: string) => (h ? BigInt(h) : undefined)
    const fees = tx.maxFeePerGas ? { maxFeePerGas: b(tx.maxFeePerGas), maxPriorityFeePerGas: b(tx.maxPriorityFeePerGas) } : tx.gasPrice ? { gasPrice: b(tx.gasPrice) } : {}
    return wallet.sendTransaction({
      account, chain: chainOf(n), to: tx.to ?? null, data: tx.data, value: b(tx.value), gas: b(tx.gas),
      nonce: tx.nonce ? Number(BigInt(tx.nonce)) : undefined, ...fees,
    } as any)
  },
  emit: (origin, event, data) => emit(origin, event, data),
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === PORT_PROVIDER) {
    const origin = normalizeOrigin(port.sender?.origin)
    // only our own content script, only the top frame, only web origins we serve
    if (!origin || port.sender?.id !== chrome.runtime.id || port.sender.frameId !== 0) return port.disconnect()
    let set = sitePorts.get(origin)
    if (!set) sitePorts.set(origin, (set = new Set()))
    set.add(port)
    void ready.then(() => noteAccounts(origin))
    // closed, reloaded or navigated away: a window still open for a third-party site's Sotto request goes with the page
    const gone = new AbortController()
    port.onDisconnect.addListener(() => {
      gone.abort()
      set!.delete(port)
      if (!set!.size) sitePorts.delete(origin)
    })
    port.onMessage.addListener(async (msg: any) => {
      if (!msg || msg.type === 'ping' || typeof msg.id !== 'number') return
      await ready
      try {
        // auto-lock counts from real use only: a site's polling or reads never extend it (review-3 M-5, autolock.ts),
        // and no call of a third-party site does (the user's click in the approval window counts on its own)
        if (keyring.unlocked && connect.allowed(origin) && extendsSession({ from: 'site', method: String(msg.method) })) keyring.touch()
        const req = { method: msg.method, params: msg.params }
        // sotto_* (Sotto Connect): the official site, and the small dApp tier for others; gated inside connect.handle
        const result = isSottoMethod(msg.method) ? await connect.handle(origin, req, gone.signal) : await handleRequest(backend, origin, req)
        noteAccounts(origin)
        port.postMessage({ id: msg.id, result })
      } catch (e) {
        try {
          port.postMessage({ id: msg.id, error: toRpcError(e) })
        } catch {}
      }
    })
    return
  }
  if (port.name === PORT_UI) {
    // extension pages keep this port open and ping it: keeps the WORKER alive while a popup, side panel or approval
    // window is open. It does not extend the auto-lock window (review-3 M-5): only real input does (`userActive`)
    if (port.sender?.origin !== EXT_ORIGIN) return port.disconnect()
    port.onMessage.addListener(() => {})
  }
})

// ------------------------------------------------------------------ private wallet

const privateWallets = new Map<number, VaultWalletAdapter>()
/** the popup's trade screen keeps a token's quotes fresh while open (renewed by its `warm` tick, gone ~15 s after) */
const popupWatches = new QuoteWatches()

/** the wallet objects go (lock, wallet switch, new service URLs): their prepared proofs and quote watches with them */
function dropPrivateWallets(chainId?: number) {
  for (const [id, w] of [...privateWallets]) {
    if (chainId !== undefined && id !== chainId) continue
    w.cancelAllPrepared()
    privateWallets.delete(id)
  }
  popupWatches.clear()
  connect.walletsDropped()
}

function privateEnv(n: NetworkConfig): PrivateEnv {
  const o = keyring.state.services[n.chainId] ?? {}
  return {
    network: n,
    indexerUrl: o.indexerUrl || n.private?.indexerUrl,
    relayerUrl: o.relayerUrl || n.private?.relayerUrl,
    artifacts: { prover: walletProver },
    // privacy queue + ticket stock survive worker restarts; the client library encrypts every value with the viewing key
    store: chromeStorageStore(chrome.storage.local),
    // swap quotes go through the keeper's /v1/swap/* proxy, not from this IP to KyberSwap / Montra (privacy audit #4)
    quoteProxyUrl: perpsEnv(n).keeperUrl,
  }
}

/** the name registries of a network's deployment (registryV2 absent until it is deployed: names then report "unavailable") */
function nameRegistriesOf(n: NetworkConfig): NameRegistries {
  const d = (n.private?.deployment ?? {}) as { registry?: string; registryV2?: string }
  if (!d.registry) throw new Error('this network has no name registry')
  return { registry: getAddress(d.registry), ...(d.registryV2 ? { registryV2: getAddress(d.registryV2) } : {}) }
}

function privateWallet(n: NetworkConfig) {
  setProver(activeProver())
  // the offscreen document loads bb.js in the background as soon as it exists; nothing to wait for here
  if (proverMode() === 'offscreen') void autoProver.warmup().catch(() => {})
  let w = privateWallets.get(n.chainId)
  if (!w) {
    w = new VaultWalletAdapter(privateEnv(n), keyring.sottoKeys(), keyring.privateAddress(), (p) => {
      void chrome.runtime.sendMessage({ type: 'progress', progress: toWire(p) }).catch(() => {})
    })
    privateWallets.set(n.chainId, w)
  }
  return w
}

/**
 * Cold start: right after the worker starts with the wallet open (browser start, worker restart) or right after an
 * unlock, the private wallet of the popup's network comes up in the background: the offscreen prover document loads
 * bb.js when that prover is selected, the encrypted device cache of the synced state is read and
 * only the delta since the last run is synced (client SottoVaultWallet.start). A click soon after then does not wait for
 * a full sync and the first prepared proof is made from the cached state.
 */
function startPrivate() {
  void (async () => {
    if (!keyring.unlocked) return
    const n = network(await uiChain())
    if (!n || !availability(privateEnv(n)).ok) return
    // the offscreen prover (a document that outlives worker restarts) starts loading here when it is selected; bb.js
    // in this worker is not loaded eagerly (a worker restart would load it again on every wake-up)
    const w = privateWallet(n)
    await keepAlive(() => w.start({ warmup: false }))
    await connect.settleSpends(n.chainId) // a third-party payment that was cut off by a restart or a lock
  })().catch(() => {})
}
void ready.then((open) => {
  if (open) {
    startPrivate()
    startOrders()
  }
})

/** long private operations: an extension API call every 20 s keeps the worker from being stopped mid-proof */
async function keepAlive<T>(fn: () => Promise<T>): Promise<T> {
  const t = setInterval(() => void chrome.runtime.getPlatformInfo(), 20_000)
  try {
    return await fn()
  } finally {
    clearInterval(t)
  }
}

// ------------------------------------------------------------------ perps (Hyperliquid from one-time accounts)

const perpsServices = new Map<number, PerpsService>()

function perpsEnv(n: NetworkConfig) {
  const o = keyring.state.services[n.chainId] ?? {}
  return { hlProxyUrl: o.hlProxyUrl || n.perps?.hlProxyUrl, keeperUrl: o.keeperUrl || n.perps?.keeperUrl, builder: n.perps?.builder ?? null }
}

/** Elysium reads + the seed-derived helper's own calls (self-service refund / complete / rescue) */
function perpsChain(n: NetworkConfig): PerpsChain {
  const c = clientFor(n.chainId)
  const bridge = (address: Address, functionName: 'forwarded' | 'forwarderCodeHash' | 'feeBps', args: readonly unknown[] = []) =>
    c.readContract({ address, abi: bridgeAbi, functionName, args } as any)
  return {
    erc20Balance: (token, holder) => c.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] }),
    nativeBalance: (address) => c.getBalance({ address }),
    isForwarded: async (b, f) => !!(await bridge(b, 'forwarded', [f])),
    forwarderCodeHash: async (b) => (await bridge(b, 'forwarderCodeHash')) as `0x${string}`,
    feeBps: async (b) => BigInt((await bridge(b, 'feeBps')) as number),
    async send(from, to, data) {
      const wallet = createWalletClient({ account: from, chain: chainOf(n), transport: http(n.rpcUrl) })
      const hash = await wallet.sendTransaction({ account: from, chain: chainOf(n), to, data })
      const r = await waitReceipt(c, hash)
      if (r.status !== 'success') throw new Error('the transaction reverted')
      return hash
    },
  }
}

/** the network's perps service (keys stay in this worker; the store is encrypted with the viewing key) */
function perpsService(n: NetworkConfig): PerpsService | { unavailable: string } {
  const env = perpsEnv(n)
  if (!env.hlProxyUrl) return { unavailable: `Set the Hyperliquid proxy URL for ${n.name} in Settings` }
  let s = perpsServices.get(n.chainId)
  if (!s) {
    s = newPerpsService(n, keyring.sottoKeys(), {
      spendToAdapter: (t, a, ad, data, o) => privateWallet(n).spendToAdapter(t, a, ad, data, o),
      fee: (t, k) => privateWallet(n).fee(t, k),
      unshield: (t, a, to, g) => privateWallet(n).unshield(t, a, to, g),
    })
    perpsServices.set(n.chainId, s)
  }
  return s
}

/**
 * review-3 L-9 / L-11: the perps service of ANOTHER account of this wallet (not the selected one), for background
 * work only: its pending HL spot buys and account 0's (the pre-1.0 identity of every account) fundings / returns
 */
const backgroundPerps = new Map<string, { s: PerpsService; w?: VaultWalletAdapter }>()
function perpsServiceFor(n: NetworkConfig, account: number): PerpsService | null {
  if (account === keyring.state.selected) {
    const s = perpsService(n)
    return 'unavailable' in s ? null : s
  }
  if (!perpsEnv(n).hlProxyUrl || !keyring.state.accounts.some((a) => a.index === account)) return null
  const k = `${n.chainId}:${account}`
  let x = backgroundPerps.get(k)
  if (!x) {
    const keys = keyring.sottoKeys(account)
    const entry: { s?: PerpsService; w?: VaultWalletAdapter } = {}
    const wallet = () => (entry.w ??= new VaultWalletAdapter(privateEnv(n), keys, keyring.privateAddress(account), () => {}))
    entry.s = newPerpsService(n, keys, {
      spendToAdapter: (t, a, ad, data, o) => wallet().spendToAdapter(t, a, ad, data, o),
      fee: (t, kind) => wallet().fee(t, kind),
      unshield: (t, a, to, g) => wallet().unshield(t, a, to, g),
    })
    backgroundPerps.set(k, (x = entry as { s: PerpsService; w?: VaultWalletAdapter }))
  }
  return x.s
}

type PerpsVault = NonNullable<ConstructorParameters<typeof PerpsService>[0]['vault']>
function newPerpsService(n: NetworkConfig, keys: SottoKeys, vault: PerpsVault): PerpsService {
  const env = perpsEnv(n)
  const priv = availability(privateEnv(n))
  return new PerpsService({
    keys, store: new EncryptedStore(chromeStorageStore(chrome.storage.local), keys), chainId: n.chainId,
    hlApi: env.hlProxyUrl!, keeperUrl: env.keeperUrl, builder: env.builder, deployment: n.private?.deployment,
    vault: priv.ok ? vault : undefined,
    vaultReason: priv.ok ? undefined : priv.reason,
    chain: perpsChain(n),
    onUpdate: () => {
      void chrome.runtime.sendMessage({ type: 'perps' }).catch(() => {})
      perpsChangedSoon()
    },
  })
}

// ------------------------------------------------------------------ Sotto Connect (official site -> private wallet)

const tokenInfoCache = new Map<string, { symbol: string; decimals: number }>()

const connectBackend: ConnectBackend = {
  unlocked: () => keyring.unlocked,
  async ensureUnlocked(origin, gone) {
    if (!keyring.unlocked) await approvals.request(origin, 'unlock', {}, gone)
  },
  grants: () => (keyring.unlocked ? (keyring.state.connect ??= {}) as ConnectGrants : null),
  saveGrants: () => keyring.update(() => {}),
  approve: (origin, kind, payload, gone, rest) => approvals.request(origin, kind, payload, gone, rest) as any,
  publicAddress: () => keyring.selected.address,
  async grantAccount(origin, address) {
    const p = permissions()
    if (!p) return
    if (!p.isPermitted(origin, address)) await p.grant(origin, [...p.accounts(origin), address])
    emit(origin, 'accountsChanged', p.accounts(origin))
  },
  async revokeAccounts(origin) {
    if (await permissions()?.revoke(origin)) emit(origin, 'accountsChanged', [])
  },
  async network(origin) {
    const n = network(await chainIdFor(origin))!
    const d = n.private?.deployment
    return {
      chainId: n.chainId, name: n.name,
      ...(d?.WHYPE ? { whype: getAddress(String(d.WHYPE)) } : {}), ...(d?.USDC ? { usdc: getAddress(String(d.USDC)) } : {}),
      ...(d?.vault ? { vault: getAddress(String(d.vault)) } : {}),
    }
  },
  wallet(chainId) {
    const n = network(chainId)
    if (!n) throw new Error('unknown network')
    const a = availability(privateEnv(n))
    if (!a.ok) throw new Error(a.reason)
    return privateWallet(n)
  },
  perps(chainId) {
    const n = network(chainId)
    if (!n) throw new Error('unknown network')
    const s = perpsService(n)
    if ('unavailable' in s) throw new Error(s.unavailable)
    return s
  },
  /** the popup Swap's own HyperEVM bridge (same quotes, same send, same Activity line); recipients are addresses only */
  hyperEvm(chainId) {
    const n = network(chainId)
    if (!n) throw new Error('unknown network')
    return connectBridge(hyperEvm(n), { keepAlive, logActivity })
  },
  async tokenInfo(chainId, token) {
    const n = network(chainId)!
    const known = n.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase())
    if (known) return { symbol: known.symbol, decimals: known.decimals }
    const k = `${chainId}:${token.toLowerCase()}`
    let x = tokenInfoCache.get(k)
    if (!x) {
      const c = clientFor(chainId)
      const [symbol, decimals] = await Promise.all([
        c.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '?'),
        c.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
      ])
      tokenInfoCache.set(k, (x = { symbol: String(symbol).slice(0, 20), decimals: Number(decimals) }))
    }
    return x
  },
  provisionTickets: (chainId, rounds) => void provisionTickets(chainId, rounds),
  run: keepAlive,
  emit,
  depositKeys: () => (keyring.unlocked ? keyring.sottoKeys() : null),
  // third-party sites (dapps.ts): only facts the wallet has itself
  dapps: dappsBackend({
    lists: () => phishing.get(),
    // the built-in networks only: a network a site added brings no "known" tokens
    network: (chainId) => BUILTIN_NETWORKS.find((n) => n.chainId === chainId),
    erc20: async (chainId, token) => {
      const c = clientFor(chainId)
      const [symbol, decimals] = await Promise.all([
        c.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '?'),
        c.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
      ])
      return { symbol: String(symbol), decimals: Number(decimals) }
    },
    address: () => ({ address: keyring.privateAddress(), link: encodePaymentLink(keyring.sottoKeys().address, { withKey: true }) }),
    seesAccount: (origin) => !!permissions()?.isConnected(origin),
    book: () => dappBook(wallets.active),
  }),
}

const connect = new SottoConnect(connectBackend, { officialDomains: BRAND.officialDomains, dev: __DEV__ })

/** the SDK vault wallet of a network (its notes and holding proofs) */
async function vaultOn(chainId: number) {
  const n = network(chainId)
  if (!n) throw new Error('unknown network')
  const a = availability(privateEnv(n))
  if (!a.ok) throw new Error(a.reason)
  return { core: privateWallet(n).core, network: n }
}

// the rewards tasks (only when built in): finished actions are counted in the encrypted keyring state, the site reads
// them with sotto_rewards, the popup's Rewards tab claims from the selected public account
const rewards = __REWARDS__
  ? extensionRewards({
      keyring,
      uiNetwork: async () => network(await uiChain())!,
      usd: (token, amount) => connect.usdValue(EXT_ORIGIN, token, amount),
      tokenAddress: (n, v) => tokenAddress(n, v),
      privateBalance: async (n, token) => (await privateWallet(n).balances()).find((x) => x.token.toLowerCase() === token.toLowerCase())?.balance ?? 0n,
      takeDepositPrepared: (origin) => connect.takeDepositPrepared(origin),
      vaultFor: async (origin) => vaultOn(await chainIdFor(origin)),
      uiVault: async () => vaultOn(await uiChain()),
      keepAlive,
    })
  : null
if (rewards) Object.assign(connectBackend, rewards.connectExtras)

let perpsTimer: ReturnType<typeof setTimeout> | undefined
/** perps saves come in bursts: one sotto_perpsChanged per second at most */
function perpsChangedSoon() {
  if (perpsTimer) return
  perpsTimer = setTimeout(() => {
    perpsTimer = undefined
    connect.perpsChanged()
  }, 1_000)
}

// ------------------------------------------------------------------ device settings (readable while locked)

interface DeviceSettings { autoLockMinutes: number; openIn: 'popup' | 'sidepanel'; lockOnScreenLock: boolean; tradeReady: boolean }
/**
 * auto-lock minutes, popup / side panel, lock with the computer, background note upkeep ("keep the balance ready for
 * fast trades", default on): kept with the main wallet's (non-secret) settings
 */
async function deviceSettings(): Promise<DeviceSettings> {
  const s = { ...(await wallets.main.settings()) } as any
  return {
    autoLockMinutes: Number(s.autoLockMinutes), openIn: s.openIn === 'sidepanel' ? 'sidepanel' : 'popup', lockOnScreenLock: s.lockOnScreenLock === true,
    tradeReady: s.tradeReady !== false,
  }
}
/** "Open Sotto in: side panel" = the toolbar button opens Chrome's side panel instead of the popup */
async function applyOpenIn() {
  try {
    const side = (await deviceSettings()).openIn === 'sidepanel'
    await (chrome as any).sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: side })
    await chrome.action.setPopup({ popup: side ? '' : 'popup.html' })
  } catch {}
}
void applyOpenIn()

// ------------------------------------------------------------------ activity (this device only, in the encrypted state)

async function logActivity(x: Omit<ActivityItem, 'at' | 'account' | 'dapp'>) {
  if (!keyring.unlocked) return
  const item: ActivityItem = { ...x, at: Date.now(), account: keyring.state.selected }
  await keyring.update((st) => { st.activity = addActivity(st.activity, item) }).catch(() => {})
}

// ------------------------------------------------------------------ prices, memes, tokens (public market data)

const marketCache = new Map<number, { at: number; rows: HlRowLike[] }>()
async function hlRows(n: NetworkConfig): Promise<HlRowLike[]> {
  const c = marketCache.get(n.chainId)
  if (c && Date.now() - c.at < 60_000) return c.rows
  const s = perpsService(n)
  if ('unavailable' in s) return c?.rows ?? []
  try {
    // market data is decoration here (prices, the HL lists): never hold a screen up for it
    const rows = (await withTimeout(s.marketRows({ all: true }), 8_000, null as any)) as unknown as HlRowLike[] | null
    if (!rows) return c?.rows ?? []
    marketCache.set(n.chainId, { at: Date.now(), rows })
    return rows
  } catch {
    return c?.rows ?? []
  }
}
const memeCache = new Map<number, { at: number; list: MemeLike[] }>()
/** the indexer's trending memes (a public list, the same for everyone: asking for it says nothing about the user) */
async function memes(n: NetworkConfig): Promise<MemeLike[]> {
  const c = memeCache.get(n.chainId)
  if (c && Date.now() - c.at < 60_000) return c.list
  const url = privateEnv(n).indexerUrl
  if (!url) return []
  try {
    const r = await fetch(`${url.replace(/\/+$/, '')}/v1/memes?list=trending&page=1`, { signal: AbortSignal.timeout(8_000) })
    const j: any = await r.json()
    const list: MemeLike[] = (j?.tokens ?? []).map((t: any) => ({ address: t.address, symbol: String(t.symbol ?? '?').slice(0, 20), name: String(t.name ?? '').slice(0, 60), priceUsd: t.priceUsd ?? null, change24hPct: t.change24hPct ?? null, volume24hUsd: t.volume24hUsd ?? null }))
    memeCache.set(n.chainId, { at: Date.now(), list })
    return list
  } catch {
    return c?.list ?? []
  }
}
/** the network's indexer (market data of the Onchain tab) */
function indexerOf(n: NetworkConfig): string {
  const url = privateEnv(n).indexerUrl
  if (!url) throw new Error('Market data is not available on this network.')
  return url
}
/** last private balances per private address (a sync takes seconds; Home shows the last one meanwhile) */
const privateCache = new Map<string, { at: number; balances: BalanceIn[]; stale?: boolean }>()
/** counts the actions that move private funds: a reading that began before the last one is old when it arrives */
let privateMoves = 0
function privateMoved() {
  privateMoves++
  for (const x of privateCache.values()) x.stale = true
}

/** the Swap page has no slippage setting: the wallet's default */
const POPUP_SLIPPAGE_BPS = 300

/** symbol or address -> ERC-20 address on the network (HYPE / 'native' / 'WHYPE' -> WHYPE: the vault holds wrapped HYPE) */
function tokenAddress(n: NetworkConfig, v: unknown): Address {
  const s = String(v ?? '')
  if (s === 'native' || s.toUpperCase() === 'WHYPE' || s.toUpperCase() === 'HYPE') {
    const w = n.private?.deployment?.WHYPE
    if (!w) throw new Error('no WHYPE on this network')
    return getAddress(String(w))
  }
  return getAddress(s)
}
/** a public swap's side as the popup sends it: 'native' (HYPE) or a token address (WHYPE stays WHYPE here) */
const publicSide = (v: unknown): Address | 'native' => (v === 'native' ? 'native' : getAddress(String(v ?? '')))
/** the shared public-swap code over this network: its RPC, its WHYPE, KyberSwap through the keeper's quote proxy, and the on-chain DEX routes (Elysium) quoted through its RPC */
function publicSwapDeps(n: NetworkConfig): PublicSwapDeps {
  const w = n.private?.deployment?.WHYPE
  if (!w) throw new Error('no WHYPE on this network')
  const venues = publicDexVenues(n.chainId)
  return { chain: publicSwapChain(clientFor(n.chainId)), whype: getAddress(String(w)), quoteProxyUrl: perpsEnv(n).keeperUrl, ...(venues ? { venues } : {}) }
}
async function decimalsOf(n: NetworkConfig, token: Address): Promise<number> {
  const k = catalogFor(n.chainId, n.private?.deployment).find((t) => t.address !== 'native' && t.address.toLowerCase() === token.toLowerCase())
  if (k) return k.decimals
  return Number(await clientFor(n.chainId).readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }))
}

const hyperEvms = new Map<number, HyperEvmBridge>()
function hyperEvm(n: NetworkConfig): HyperEvmBridge {
  let b = hyperEvms.get(n.chainId)
  if (!b) {
    const keys = keyring.sottoKeys()
    const priv = availability(privateEnv(n))
    const c = clientFor(n.chainId)
    b = new HyperEvmBridge({
      keys, store: new EncryptedStore(chromeStorageStore(chrome.storage.local), keys), chainId: n.chainId, keeperUrl: perpsEnv(n).keeperUrl,
      hlApi: perpsEnv(n).hlProxyUrl, deployment: n.private?.deployment,
      vault: priv.ok ? {
        spendToAdapter: (t, a, ad, data, o) => privateWallet(n).spendToAdapter(t, a, ad, data, o),
        feePreview: (t, kind) => privateWallet(n).feePreview(t, kind),
      } : undefined,
      chain: {
        forwarderCodeHash: async (br) => (await c.readContract({ address: br, abi: bridgeAbi, functionName: 'forwarderCodeHash' } as any)) as `0x${string}`,
        feeBps: async (br) => BigInt((await c.readContract({ address: br, abi: bridgeAbi, functionName: 'feeBps' } as any)) as number),
      },
    })
    hyperEvms.set(n.chainId, b)
  }
  return b
}

// ------------------------------------------------------------------ client-side orders (wallet-core orders.ts)

/** how many open orders the lock paused (RAM only, chrome.storage.session): the locked popup says so */
const ORDERS_PAUSED = 'wx.ordersPaused.v1'
const decimalsCache = new Map<string, number>()
async function cachedDecimals(n: NetworkConfig, token: Address) {
  const k = `${n.chainId}:${token.toLowerCase()}`
  let d = decimalsCache.get(k)
  if (d === undefined) decimalsCache.set(k, (d = await decimalsOf(n, token)))
  return d
}
const scopeKey = (chainId: number) => `${chainId}:${keyring.privateAddress()}`
const ORDER_TITLE: Record<OrderKind, string> = {
  'limit-buy': 'Limit buy', exit: 'Take-profit / stop-loss', dca: 'DCA buy', twap: 'TWAP part', snipe: 'Snipe', 'withdraw-waves': 'Withdrawal wave',
}

/**
 * One engine per unlocked account + network. Its store is the client library EncryptedStore over chrome.storage.local with the
 * account's keys (namespaced and encrypted with its viewing key, like the perps service); its price checks are the
 * private wallet's own route quotes at a fixed reference size; each fire is one ordinary private swap / withdrawal of
 * that wallet. The wallet is looked up on every call and refused once the wallet locked or another account is
 * selected, so a pass that was already running can never spend from the wrong account.
 */
const orders = new OrdersHost({
  async scope() {
    if (!keyring.unlocked) return { unavailable: 'Orders are paused while the wallet is locked: unlock to run them.', locked: true }
    const n = network(await uiChain())
    if (!n) return { unavailable: 'Unknown network' }
    const a = availability(privateEnv(n))
    if (!a.ok) return { unavailable: a.reason }
    const whype = n.private?.deployment?.WHYPE
    if (!whype) return { unavailable: `No WHYPE on ${n.name}` }
    return { key: scopeKey(n.chainId), chainId: n.chainId, payToken: getAddress(String(whype)) }
  },
  engine(scope, onEvent) {
    const n = network(scope.chainId)!
    const keys = keyring.sottoKeys()
    const wallet = () => {
      if (!keyring.unlocked || scopeKey(n.chainId) !== scope.key) throw new Error('orders paused: the wallet is locked or another account is selected')
      return privateWallet(n)
    }
    const w: OrderWallet = {
      quote: (i, o, amount, x) => wallet().quote(i, o, amount, x),
      swap: (i, o, amount, x) => keepAlive(() => wallet().swap(i, o, amount, x)),
      sellFast: (t, bps, x) => keepAlive(() => wallet().sellFast(t, bps, x)),
      unshieldTimed: (t, amount, to, g, x) => keepAlive(() => wallet().unshieldTimed(t, amount, to, g, x)),
      balances: () => wallet().balances(),
      freshAddress: () => wallet().freshAddress(),
      recordsHandover: true,
    }
    return new OrderEngine({
      store: new EncryptedStore(chromeStorageStore(chrome.storage.local), keys),
      key: `orders.v1.${n.chainId}`,
      feed: walletPriceFeed(w, { decimals: (t) => cachedDecimals(n, t) }),
      executor: walletExecutor(w),
      reconcile: historyReconciler(() => wallet().core.localHistory()),
      defaultPayToken: scope.payToken,
      denominations: denominationsFor(n.private?.deployment),
      onEvent,
    })
  },
  async tokenInfo(scope, token) {
    const n = network(scope.chainId)!
    const k = catalogFor(n.chainId, n.private?.deployment).find((t) => t.address !== 'native' && t.address.toLowerCase() === token.toLowerCase())
    return k ? { symbol: k.symbol, decimals: k.decimals } : connectBackend.tokenInfo(scope.chainId, token)
  },
  price: (scope, token) => {
    const n = network(scope.chainId)!
    return walletPriceFeed({ quote: (i, o, a, x) => privateWallet(n).quote(i, o, a, x) }, { decimals: (t) => cachedDecimals(n, t) }).price(token, scope.payToken)
  },
  notify: (m) => void chrome.runtime.sendMessage(m).catch(() => {}),
  onEvent(scope, e: OrderEvent) {
    rewards?.order(e.type)
    if (e.type === 'submitted') {
      privateCache.delete(`${scope.chainId}:${keyring.privateAddress()}`) // Home re-reads the private balance
      connect.balancesChanged()
      void logActivity({ kind: 'order', title: `${ORDER_TITLE[e.order.spec.kind]} sent`, detail: 'Order on this device', status: 'confirmed', private: true, hash: e.hash })
    } else if (e.type === 'failed' && e.final) {
      void logActivity({ kind: 'order', title: `${ORDER_TITLE[e.order.spec.kind]} failed`, detail: e.error.slice(0, 80), status: 'failed', private: true })
    }
  },
  autoLockMinutes: async () => (await deviceSettings()).autoLockMinutes,
})

/** after unlock / worker restart / account or wallet switch: the selected account's orders run again */
function startOrders() {
  if (keyring.unlocked) void orders.current().catch(() => {})
}

/** HL spot buys waiting for their funding to arrive (encrypted state; placed by the perps tick when the account is ready) */
interface PendingSpot { coin: string; usd: number; jobId: string; at: number; symbol: string; /** account index (review-3 L-9); absent on items from before */ account?: number }

// ------------------------------------------------------------------ popup actions

async function uiChain() {
  return chainIdFor(UI_CHAIN)
}


/**
 * HyperEVM quotes the popup was shown (review-3 M-4): the send must name the same recipient, amount and token, and a
 * "new account" recipient must still be the next account. Withdrawal previews likewise (L-8): the amount sent must be
 * the previewed one for the same token and recipient.
 */
const bridgeQuotes = new Map<string, BridgeQuoteRecord>()
const exitPreviews = new Map<string, ExitPreviewRecord>()
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')
function prune<T extends { at: number }>(m: Map<string, T>) {
  for (const [k, v] of m) if (Date.now() - v.at > QUOTE_KEEP_MS) m.delete(k)
}
/**
 * a wallet that only ever had Account 1 needs no account-identity notice (review-3 L-11): mark it before its first
 * extra account, so only wallets that had accounts > 0 before the update see it
 */
async function addAccountKeepingNotice(name?: string, o?: { select?: boolean }) {
  if (keyring.state.accounts.length === 1 && !(keyring.state as any)[IDENTITY_NOTICE_FLAG]) await keyring.update((s) => { (s as any)[IDENTITY_NOTICE_FLAG] = Date.now() })
  return keyring.addAccount(name, o)
}
/** the address the next account of this wallet will get (the HyperEVM "new account" recipient) */
function nextFreshAddress(): Address {
  const next = Math.max(...keyring.state.accounts.map((x) => x.index)) + 1
  return keyring.evmAddressOf(next)
}

/** before a send or withdrawal: an amount the notes can never pay is refused here, before merges cost a fee */
function affordable(n: NetworkConfig, token: Address, kind: 'transfer' | 'withdraw' | 'withdraw_gas', amount: bigint) {
  const w = privateWallet(n)['w']
  return refuseShort(amount, (x) => w.spendPreview(token, kind, x, { local: 'all' }), (x) => w.spendPreview(token, kind, x))
}

const ui: Record<string, (a: any) => Promise<unknown>> = {
  ...perpsActions(async () => perpsService(network(await uiChain())!), keepAlive),
  // client-side orders: ordersStatus / ordersList / ordersPrice / ordersCreate / ordersCancel / ordersPause / ordersResume / ordersClear
  ...orders.actions(),
  // Unwrap to HYPE: unwrapQuote / unwrapWhype (WHYPE on the selected public account -> native HYPE, signed here)
  ...unwrapActions({ network: async () => network(await uiChain())!, client: (n) => clientFor(n.chainId), address: () => keyring.selected.address as Address, signer: () => keyring.signer(keyring.selected.address), log: logActivity, keepAlive }),
  async status() {
    const chainId = await uiChain()
    const n = network(chainId)!
    const base = {
      brand: { name: BRAND.name }, hasVault: await keyring.hasVault(), unlocked: keyring.unlocked,
      settings: await deviceSettings(), chainId, networks: networks().map((x) => ({ chainId: x.chainId, name: x.name, testnet: !!x.testnet })),
      pending: approvals.list().length,
    }
    if (!keyring.unlocked) return { ...base, ordersPaused: Number(await session.get<number>(ORDERS_PAUSED).catch(() => 0)) || 0 }
    const env = privateEnv(n)
    return {
      ...base,
      accounts: keyring.accounts(), selected: keyring.state.selected, privateAddress: keyring.privateAddress(),
      // the address with the full ML-KEM key: pays it even when the key directory cannot be reached
      privateLink: encodePaymentLink(keyring.sottoKeys().address, { withKey: true }),
      // 'published' once the key directory serves the ML-KEM key (the wallet publishes it at start)
      pqKeyStatus: availability(env).ok ? privateWallet(n).pqKeyStatus : 'unknown',
      walletName: keyring.state.walletName ?? ((await wallets.list()).find((w) => w.selected)?.id === MAIN_WALLET ? 'Main wallet' : 'Wallet'),
      network: { chainId: n.chainId, name: n.name, explorer: n.explorer, currency: n.currency, tokens: n.tokens },
      private: { ...availability(env), indexerUrl: env.indexerUrl ?? '', relayerUrl: env.relayerUrl ?? '' },
      perps: { hlProxyUrl: perpsEnv(n).hlProxyUrl ?? '', keeperUrl: perpsEnv(n).keeperUrl ?? '' },
      prover: proverMode(),
      notice: identityNotice(keyring.state as any),
    }
  },
  /** the one-time account-identity notice was read (review-3 L-11) */
  async dismissNotice() {
    await keyring.update((s) => { (s as any)[IDENTITY_NOTICE_FLAG] = Date.now() })
    return true
  },
  generate: async (a) => Keyring.generate(a?.strength === 256 ? 256 : 128),
  /** real input in an extension page (popup.ts): the touch happens in the message listener (autolock.ts) */
  userActive: async () => true,
  /**
   * Home: public + private amount per token with USD prices and the totals. `sync`: read the private balance from
   * the chain now (seconds); otherwise the last one is used and `private.syncing` asks the page to sync.
   */
  async portfolio(a) {
    const n = network(await uiChain())!
    const catalog = catalogFor(n.chainId, n.private?.deployment)
    const address = keyring.selected.address
    const c = clientFor(n.chainId)
    const pubP = Promise.all(catalog.map(async (t): Promise<BalanceIn> => ({
      token: t.address, symbol: t.symbol, decimals: t.decimals,
      balance: await (t.address === 'native' ? c.getBalance({ address }) : c.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [address] })).catch(() => null),
    })))
    const env = privateEnv(n)
    const avail = availability(env)
    const key = `${n.chainId}:${keyring.privateAddress()}`
    let priv = privateCache.get(key)
    let privError: string | undefined
    if (avail.ok && (a?.sync || !priv)) {
      if (a?.sync) {
        try {
          const moves = privateMoves
          const b = await keepAlive(() => privateWallet(n).balances())
          priv = { stale: moves !== privateMoves, at: Date.now(), balances: b.map((x) => ({ token: x.token, symbol: x.symbol, decimals: x.decimals, balance: x.balance })) }
          privateCache.set(key, priv)
        } catch (e) {
          privError = toRpcError(e).message
        }
      }
    }
    const [pub, rows, ms] = await Promise.all([pubP, hlRows(n), memes(n)])
    const prices = priceBook({ catalog, hl: rows, memes: ms, deployment: n.private?.deployment })
    const p = buildPortfolio({ catalog, publicBalances: pub, privateBalances: priv?.balances ?? [], prices })
    return {
      ...p,
      private: avail.ok ? { ok: true, syncedAt: priv?.at ?? null, syncing: !priv || (!!priv.stale && !a?.sync), error: privError } : { ok: false, reason: avail.reason },
    }
  },
  /**
   * the Onchain tab (background/onchain.ts): the launch lists, a token's page and search, public market data from the
   * indexer (the same for every visitor). Balances and trades stay here: the tab reads them with privateBalances.
   */
  async onchainBoard() {
    return fetchBoard(indexerOf(network(await uiChain())!))
  },
  async onchainToken(a) {
    return fetchTokenPage(indexerOf(network(await uiChain())!), String(a?.token ?? ''))
  },
  async onchainSearch(a) {
    return searchTokens(indexerOf(network(await uiChain())!), String(a?.query ?? ''))
  },
  /** Swap token picker: Main / stocks / Elysium tokens / memes (+ Hyperliquid spot and stock perps for that destination) */
  async swapTokens(a) {
    const n = network(await uiChain())!
    const dest = a?.dest === 'hyperliquid' ? 'hyperliquid' : 'elysium'
    const catalog = catalogFor(n.chainId, n.private?.deployment)
    const [rows, ms] = await Promise.all([hlRows(n), dest === 'elysium' ? memes(n) : Promise.resolve([])])
    const prices = priceBook({ catalog, hl: rows, memes: ms, deployment: n.private?.deployment })
    const q = String(a?.query ?? '').slice(0, 64)
    return swapSections({
      catalog: dest === 'elysium' ? catalog : [], memes: ms, hl: dest === 'hyperliquid' ? hlPickerTokens(rows) : [], prices, query: q,
      limitPerSection: q ? 30 : 12,
    })
  },
  /** what a Hyperliquid spot buy of `usd` takes: a standard funding first when the account lacks USDC, then the buy */
  async hlSpotPlan(a) {
    const s = perpsService(network(await uiChain())!)
    if ('unavailable' in s) return { ok: false, reason: s.unavailable, freeUsdc: 0, publicNote: '' }
    return planHlSpotBuy((await s.status({ balances: true })) as any, String(a?.coin ?? ''), Number(a?.usd))
  },
  /** run it: buy now, or fund now and buy when the USDC is on the account (perps tick) */
  async hlSpotBuy(a) {
    const n = network(await uiChain())!
    const s = perpsService(n)
    if ('unavailable' in s) throw new Error(s.unavailable)
    const coin = String(a?.coin ?? '')
    const usd = Number(a?.usd)
    const rows = await hlRows(n)
    const symbol = (rows.find((r) => r.coin === coin) as any)?.base ?? coin
    const st = await s.status({ balances: true })
    const plan = planHlSpotBuy(st as any, coin, usd)
    if (!plan.ok) throw new Error(plan.reason)
    const fund = plan.steps.find((x) => x.kind === 'fund')
    if (!fund) {
      await keepAlive(() => s.order({ coin, side: 'buy', type: 'market', size: String(usd), sizeIn: 'usd' }, st.active?.address))
      await logActivity({ kind: 'hlSpot', title: `Bought ${symbol}`, detail: 'Hyperliquid spot', amount: `$${usd.toFixed(2)}`, status: 'confirmed' })
      return { stage: 'bought' }
    }
    const q = await s.fundQuote((fund as any).amount)
    const job = await keepAlive(() => s.fund(q.id))
    await keyring.update((st) => {
      const s2 = st as any
      s2.pendingSpot = [...((s2.pendingSpot as PendingSpot[] | undefined) ?? []), { coin, usd, jobId: job.id, at: Date.now(), symbol, account: keyring.state.selected }]
    })
    await logActivity({ kind: 'perpsFund', title: 'Funded Hyperliquid account', detail: `for a ${symbol} spot buy`, amount: `-${(fund as any).amount} USDC`, status: 'pending', private: true })
    return { stage: 'funding', jobId: job.id }
  },
  /** this wallet's activity on this device (selected account), newest first, plus HyperEVM sends in flight */
  async activity() {
    // open third-party payments are looked up first (nothing to do without one)
    await withTimeout(connect.settleSpends(await uiChain()).catch(() => {}), 3_000, undefined)
    return activityView(keyring.state)
  },
  /** a plain public transfer from the selected public account (native HYPE or an ERC-20) */
  /**
   * @names (Settings → @name): the status of a name for the selected account (its private keys and its public address
   * as the controller), and the two fixes: register (SottoRegistry + SottoRegistryV2, two transactions) or set the
   * post-quantum key (SottoRegistryV2, one). Both are sent from the selected PUBLIC account, which is publicly linked
   * to the name.
   */
  async nameStatus(a) {
    const n = network(await uiChain())!
    return nameStatus(clientFor(n.chainId), nameRegistriesOf(n), String(a.name), keyring.sottoKeys(), keyring.selected.address)
  },
  async nameRegister(a) {
    const n = network(await uiChain())!
    const from = keyring.signer(keyring.selected.address)
    const wallet = createWalletClient({ account: from, chain: chainOf(n), transport: http(n.rpcUrl) })
    const r = await registerName({ client: clientFor(n.chainId), wallet, account: from, chain: chainOf(n) }, nameRegistriesOf(n), String(a.name), keyring.sottoKeys())
    await logActivity({ kind: 'name', title: `Registered @${r.status.name}`, detail: 'name + post-quantum key (2 transactions)', status: 'confirmed', hash: r.hashes[1] })
    return { hashes: r.hashes, status: r.status }
  },
  async nameSetPqKey(a) {
    const n = network(await uiChain())!
    const from = keyring.signer(keyring.selected.address)
    const wallet = createWalletClient({ account: from, chain: chainOf(n), transport: http(n.rpcUrl) })
    const r = await setNamePqKey({ client: clientFor(n.chainId), wallet, account: from, chain: chainOf(n) }, nameRegistriesOf(n), String(a.name), keyring.sottoKeys())
    await logActivity({ kind: 'name', title: `@${r.status.name}: post-quantum key set`, detail: 'SottoRegistryV2', status: 'confirmed', hash: r.hash })
    return { hash: r.hash, status: r.status }
  },
  async sendPublic(a) {
    const n = network(await uiChain())!
    const to = getAddress(String(a.to))
    const from = keyring.signer(keyring.selected.address)
    const wallet = createWalletClient({ account: from, chain: chainOf(n), transport: http(n.rpcUrl) })
    const native = a.token === 'native'
    const token = native ? null : getAddress(String(a.token))
    const decimals = native ? n.currency.decimals : await decimalsOf(n, token!)
    const amount = parseUnits(String(a.amount), decimals)
    if (amount <= 0n) throw new Error('enter an amount')
    const hash = native
      ? await wallet.sendTransaction({ account: from, chain: chainOf(n), to, value: amount })
      : await wallet.writeContract({ account: from, chain: chainOf(n), address: token!, abi: erc20Abi, functionName: 'transfer', args: [to, amount] })
    await logActivity({ kind: 'publicSend', title: 'Sent', detail: `to ${to.slice(0, 6)}…${to.slice(-4)}`, amount: `-${a.amount}`, status: 'confirmed', hash })
    return hash
  },
  /**
   * Swap -> HyperEVM: rounded amount (privacy policy), recipient = a new account of this wallet ('fresh', added without
   * switching to it) or a given address; Relay quote checked before anything is signed
   */
  async bridgeQuote(a) {
    const n = network(await uiChain())!
    const usdc = tokenAddress(n, a.token)
    if (usdc.toLowerCase() !== String(n.private?.deployment?.USDC ?? '').toLowerCase()) throw new Error('HyperEVM: USDC only for now')
    const to = a.to === 'fresh' ? 'fresh' : getAddress(String(a.to))
    const p = await keepAlive(() => privateWallet(n).exitPreview(usdc, parseUnits(String(a.amount), 6), 'withdraw', to === 'fresh' ? undefined : to))
    const recipient = to === 'fresh' ? nextFreshAddress() : to
    const q = await hyperEvm(n).quote(formatUnits(p.amount, 6), recipient)
    if (getAddress(q.recipient) !== recipient) throw new Error('the quote names another recipient')
    prune(bridgeQuotes)
    bridgeQuotes.set(q.id, { to, recipient, amount: String(a.amount).trim(), token: usdc, chainId: n.chainId, at: Date.now() })
    return {
      // the true total leaving the private balance (a USDC relayer fee included when there is no private HYPE for it)
      id: q.id, spend: q.costs.total ?? q.costs.vaultOutflow, rounded: p.rounded, receive: q.costs.expectedArrival, minReceive: q.costs.minArrival, receiveSymbol: 'USDC',
      fees: `${(Number(q.costs.bridgeFee) + Number(q.costs.keeperFee) + Number(q.costs.relayFee)).toFixed(2)} USDC`, eta: 'about a minute',
      relayerFee: q.costs.relayerFee ? `${q.costs.relayerFee} ${q.costs.relayerFeeToken}` : null, feeVisible: !!q.feeVisible,
      recipient: q.recipient, warnings: p.warnings,
    }
  },
  async bridgeSend(a) {
    const n = network(await uiChain())!
    const id = String(a?.quoteId ?? '')
    const b = bridgeQuotes.get(id)
    // the quote must be the one for what the form shows NOW: same recipient, amount and token (review-3 M-4)
    const bad = bridgeSendMismatch(b, { to: String(a?.to ?? ''), amount: String(a?.amount ?? ''), token: tokenAddress(n, a?.token), chainId: n.chainId }, { now: Date.now(), nextFresh: nextFreshAddress })
    if (bad || !b) throw new Error(bad ?? 'no quote')
    const fresh = b.to === 'fresh'
    bridgeQuotes.delete(id)
    if (fresh) await addAccountKeepingNotice(`HyperEVM ${keyring.state.accounts.length + 1}`, { select: false }) // the receiving account becomes visible in the wallet
    // paying the relayer fee in USDC (visible) needs the user's explicit yes from the confirm sheet
    const job = await keepAlive(() => hyperEvm(n).send(id, { allowVisibleFee: a?.allowVisibleFee === true }))
    if (getAddress(job.recipient) !== getAddress(b.recipient)) throw new Error('the bridge sent to an unexpected recipient') // cannot happen: the plan is fixed at quote time
    await logActivity({ kind: 'bridge', title: 'Sent to HyperEVM', detail: `to ${job.recipient.slice(0, 6)}…${job.recipient.slice(-4)}`, amount: `-${formatUnits(BigInt(job.amount), 6)} USDC`, status: 'pending', private: true, hash: job.vaultTx })
    return job
  },
  async create(a) {
    await keyring.create(String(a.mnemonic), String(a.password), { replace: !!a.replace })
    await keyring.update((s) => { (s as any)[IDENTITY_NOTICE_FLAG] = Date.now() }) // a new wallet has no pre-1.0 accounts
    await walletSession.started()
    approvals.unlocked()
    startPrivate()
    startOrders()
    return true
  },
  async unlock(a) {
    await walletSession.unlock(String(a.password))
    approvals.unlocked()
    startPrivate()
    startOrders()
    return true
  },
  /** several wallets: list, add (new or imported phrase; the current password), switch, rename, remove */
  walletsList: async () => wallets.list(),
  async walletAdd(a) {
    const words = String(a.mnemonic ?? '').trim()
    if (![12, 24].includes(words.split(/\s+/).length)) throw new Error('A recovery phrase has 12 or 24 words')
    await wallets.add(words, String(a.password), a.name ? String(a.name) : undefined)
    await keyring.update((s) => { (s as any)[IDENTITY_NOTICE_FLAG] = Date.now() })
    await walletSession.started()
    switchedWallet()
    return true
  },
  async walletSelect(a) {
    await wallets.select(String(a.id))
    await walletSession.started()
    switchedWallet()
    return true
  },
  walletRename: async (a) => wallets.rename(String(a.id), String(a.name)),
  async walletRemove(a) {
    await wallets.remove(String(a.id), String(a.password))
    await walletSession.started()
    switchedWallet()
    return true
  },
  lock: async () => keyring.lock(),
  async addAccount(a) {
    const r = await addAccountKeepingNotice(a?.name)
    switchedIdentity() // the new account is selected: its own private address, private balance and perps accounts
    return r
  },
  renameAccount: async (a) => keyring.renameAccount(Number(a.index), String(a.name)),
  async select(a) {
    await keyring.select(Number(a.index))
    switchedIdentity() // each account has its own private keys: the private wallet and perps start over on it
    const p = permissions()!
    for (const origin of await p.promote(keyring.selected.address)) emit(origin, 'accountsChanged', p.accounts(origin))
    return true
  },
  setNetwork: async (a) => {
    if (!network(Number(a.chainId))) throw new Error('unknown network')
    await setChainFor(UI_CHAIN, Number(a.chainId))
    startOrders() // orders run on the popup's network: that network's engine takes over
  },
  async publicBalances() {
    const n = network(await uiChain())!
    const address = keyring.selected.address
    const c = clientFor(n.chainId)
    const [native, ...tokens] = await Promise.all([
      c.getBalance({ address }),
      ...n.tokens.map((t) => c.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [address] }).catch(() => null)),
    ])
    return {
      native: { symbol: n.currency.symbol, decimals: n.currency.decimals, balance: native },
      tokens: n.tokens.map((t, i) => ({ ...t, balance: tokens[i] })),
    }
  },
  async privateBalances() {
    const n = network(await uiChain())!
    return keepAlive(() => privateWallet(n).balances())
  },
  async privateFee(a) {
    const n = network(await uiChain())!
    const kind = a.kind === 'withdraw' || a.kind === 'withdraw_gas' ? a.kind : 'transfer'
    return privateWallet(n).fee(getAddress(a.token), kind)
  },
  /** Send page, Max: the most that can be sent or withdrawn, the fees of every transaction it takes included */
  async maxPrivate(a) {
    const n = network(await uiChain())!
    const kind = a.kind === 'withdraw' || a.kind === 'withdraw_gas' ? a.kind : 'transfer'
    const token = getAddress(a.token)
    return keepAlive(async () => {
      const w = privateWallet(n)
      const row = (await w.balances()).find((x) => getAddress(x.token) === token)
      return maxSpend(row?.balance ?? 0n, (x) => w['w'].spendPreview(token, kind, x, { local: 'all' }))
    })
  },
  async shield(a) {
    const n = network(await uiChain())!
    const token = tokenAddress(n, a.token)
    const from = keyring.signer(keyring.selected.address)
    const decimals = await decimalsOf(n, token)
    try {
      return await keepAlive(() => privateWallet(n).shield(from, token, parseUnits(String(a.amount), decimals)))
    } catch (e) {
      const c = clientFor(n.chainId)
      throw await depositError(e, {
        hype: token.toLowerCase() === String(n.private?.deployment?.WHYPE).toLowerCase(),
        balance: () => c.getBalance({ address: from.address }),
        maxFeePerGas: async () => (await c.estimateFeesPerGas()).maxFeePerGas,
      })
    }
  },
  async sendPrivate(a) {
    const n = network(await uiChain())!
    const to = String(a.to).trim()
    if (to.startsWith('@')) {
      if (!/^@[a-z0-9_]{1,32}$/i.test(to)) throw new Error('invalid @name')
    } else decodePaymentLink(to) // throws on anything that is not a valid private address (or payment link)
    // with the action's timeline ({ hash, op, timeline, relayer, blockNumber }); its marks reach the popup as progress
    const token = getAddress(a.token)
    const amount = parseUnits(String(a.amount), Number(a.decimals))
    return keepAlive(async () => {
      await affordable(n, token, 'transfer', amount)
      return privateWallet(n).sendTimed(token, to, amount)
    })
  },
  /** Send page: what the gas drop delivers (HYPE wei) and the relayer fee with / without it, in the token's units */
  async gasDropQuote(a) {
    const n = network(await uiChain())!
    const q = await keepAlive(() => privateWallet(n).gasDropQuote(getAddress(a.token)))
    return { drop: q.drop.toString(), withDrop: q.withDrop.toString(), without: q.without.toString() }
  },
  async unshield(a) {
    const n = network(await uiChain())!
    const to = getAddress(a.to)
    // an empty plain address (fresh) cannot move what it receives without gas: the relayer drops a little HYPE on
    // it, paid inside its fee. The USER decides (the "new, empty address" box): the recipient is never looked up on
    // the public RPC before the withdrawal, which would tie it to this device's IP (privacy audit #2)
    const gasDrop = a.gasDrop === true
    const token = getAddress(a.token)
    const amount = parseUnits(String(a.amount), Number(a.decimals))
    // exactly what the user was shown (review-3 L-8): the preview's token and (rounded) amount
    const bad = withdrawMismatch(exitPreviews.get(String(a.previewId ?? '')), { token, amount, decimals: Number(a.decimals), chainId: n.chainId }, Date.now())
    if (bad) throw new Error(bad)
    exitPreviews.delete(String(a.previewId))
    return keepAlive(async () => {
      await affordable(n, token, gasDrop ? 'withdraw_gas' : 'withdraw', amount)
      return privateWallet(n).unshieldTimed(token, amount, to, gasDrop)
    })
  },
  // ---------------------------------------------------------------- speed: warm click path, proofs made while editing
  /**
   * a trade / swap / send screen is open (every ~2 s): relayer keep-alive, ticket store, tree counters; with `token`
   * the wallet also keeps that token's quotes fresh (quick-buy sizes, ready sell tickets) until ~15 s after the last call
   */
  async warm(a) {
    const n = network(await uiChain())!
    const w = privateWallet(n)
    if (typeof a?.token === 'string' && isAddress(a.token)) popupWatches.watch('popup', n.chainId, [getAddress(a.token)], () => privateWallet(n))
    else popupWatches.renew('popup')
    await w.warm()
    return true
  },
  async unwatch() {
    popupWatches.unwatch('popup')
    return true
  },
  /**
   * tokens or a swap pair on screen (Onchain rows in view, a token page, a swap form with both tokens chosen): the
   * wallet reads their independent price check in the background so a tap does not wait for it. `tokens`: the buy
   * side (WHYPE -> token), with `sell` also token -> WHYPE; `pair`: [tokenIn, tokenOut] ('WHYPE' / 'native' = WHYPE).
   * The reads go to the user's own RPC with the pair and fixed reference amounts only.
   */
  async pricesShown(a) {
    const n = network(await uiChain())!
    const whypeRaw = n.private?.deployment?.WHYPE
    if (!whypeRaw || !keyring.unlocked) return false
    const whype = getAddress(String(whypeRaw))
    const addr = (t: unknown) => (t === 'WHYPE' || t === 'native' ? whype : typeof t === 'string' && isAddress(t) ? getAddress(t) : null)
    const pairs: [Address, Address][] = []
    for (const t of (Array.isArray(a?.tokens) ? a.tokens : []).slice(0, 8)) {
      const x = addr(t)
      if (!x || x === whype) continue
      pairs.push([whype, x])
      if (a?.sell) pairs.push([x, whype])
    }
    if (Array.isArray(a?.pair)) {
      const [x, y] = [addr(a.pair[0]), addr(a.pair[1])]
      if (x && y && x !== y) pairs.push([x, y])
    }
    if (pairs.length) privateWallet(n).watchPrices(pairs)
    return pairs.length > 0
  },
  /**
   * the trade card shows `token` (every ~1.5 s while open): keep its quick buy of `buyAmount` HYPE and quick sell of
   * `sellBps` proved ahead (buyFast / sellFast use them when no ticket is ready); returns their readiness. The wallet
   * stops ~15 s after the last call (popup closed) or at quickStop.
   */
  async quickPrepare(a) {
    const n = network(await uiChain())!
    if (typeof a?.token !== 'string' || !isAddress(a.token)) throw new Error('bad token')
    const token = getAddress(a.token)
    const whype = n.private?.deployment?.WHYPE
    if (whype && getAddress(String(whype)) === token) throw new Error('pick a token other than WHYPE')
    const buy = a.buyAmount !== undefined && a.buyAmount !== null ? parseUnits(String(a.buyAmount), 18) : null
    const bps = a.sellBps !== undefined && a.sellBps !== null ? Number(a.sellBps) : null
    if (bps !== null && !(Number.isInteger(bps) && bps >= 1 && bps <= 10_000)) throw new Error('bad sell share')
    const w = privateWallet(n)
    if (!w.ticketsAvailable && !buy && !bps) return null
    return w.quickSet(token, { buy: buy && buy > 0n ? buy : null, sellBps: bps })
  },
  async quickStop(a) {
    const n = network(await uiChain())!
    const w = privateWallets.get(n.chainId)
    w?.quickStop(typeof a?.token === 'string' && isAddress(a.token) ? getAddress(a.token) : undefined)
    return true
  },
  /** prove a send / unshield / swap now (the proof stays here; the popup gets the id), relay it with submitPrepared */
  async prepareSend(a) {
    const n = network(await uiChain())!
    const to = String(a.to).trim()
    if (to.startsWith('@')) {
      if (!/^@[a-z0-9_]{1,32}$/i.test(to)) throw new Error('invalid @name')
    } else decodePaymentLink(to)
    const token = getAddress(a.token)
    const amount = parseUnits(String(a.amount), Number(a.decimals))
    await affordable(n, token, 'transfer', amount)
    return privateWallet(n).prepareSend(token, to, amount)
  },
  async prepareUnshield(a) {
    const n = network(await uiChain())!
    const token = getAddress(a.token)
    const typed = parseUnits(String(a.amount), Number(a.decimals))
    // the wallet rounds the typed amount like the preview did: that one is what has to be paid
    await affordable(n, token, a.gasDrop === true ? 'withdraw_gas' : 'withdraw', privateWallet(n)['w'].exitAmount(token, typed))
    return privateWallet(n).prepareUnshield(token, typed, getAddress(a.to), a.gasDrop === true)
  },
  async prepareSwap(a) {
    const n = network(await uiChain())!
    const tin = tokenAddress(n, a.tokenIn)
    const tout = tokenAddress(n, a.tokenOut)
    if (tin === tout) throw new Error('pick two different tokens')
    const amount = parseUnits(String(a.amount), Number(a.decimals ?? 18))
    if (amount <= 0n) throw new Error('enter an amount')
    return privateWallet(n).prepareSwap(tin, tout, amount)
  },
  async preparedWait(a) {
    const n = network(await uiChain())!
    return keepAlive(() => privateWallet(n).preparedReady(String(a.id)))
  },
  async submitPrepared(a) {
    const n = network(await uiChain())!
    // a swap only within the numbers the popup showed
    const limit = limitFromWire(a.limit)
    return keepAlive(() => privateWallet(n).submitPrepared(String(a.id), limit ? { limit, kinds: ['swap'] } : { kinds: ['send', 'withdraw'] }))
  },
  async cancelPrepared(a) {
    const n = network(await uiChain())!
    return privateWallet(n).cancelPrepared(String(a.id))
  },
  /** expected output of a private trade; side 'buy' spends `amount` WHYPE, 'sell' sells `amount` of the token */
  async tradeQuote(a) {
    const n = network(await uiChain())!
    const whype = getAddress(String(n.private?.deployment?.WHYPE))
    const token = getAddress(String(a.token))
    const [tin, tout] = a.side === 'sell' ? [token, whype] : [whype, token]
    const amount = parseUnits(String(a.amount), Number(a.decimals ?? 18))
    return keepAlive(() => privateWallet(n).quote(tin, tout, amount))
  },
  async buyFast(a) {
    const n = network(await uiChain())!
    return keepAlive(() => privateWallet(n).buyFast(getAddress(String(a.token)), parseUnits(String(a.amount), 18)))
  },
  async sellFast(a) {
    const n = network(await uiChain())!
    const bps = Number(a.fractionBps)
    if (!(bps > 0 && bps <= 10_000)) throw new Error('bad sell share')
    return keepAlive(() => privateWallet(n).sellFast(getAddress(String(a.token)), bps))
  },
  /**
   * quote for any pair (amount in units of tokenIn): what the Swap page shows, with the `limit` that it passes back to
   * swapPrivate / submitPrepared. `live`: a refresh of the numbers on screen (the shared background quote)
   */
  async swapQuote(a) {
    const n = network(await uiChain())!
    const amount = parseUnits(String(a.amount), Number(a.decimals ?? 18))
    const pw = privateWallet(n)
    const tin = tokenAddress(n, a.tokenIn)
    const q = await keepAlive(() => pw.quote(tin, tokenAddress(n, a.tokenOut), amount, { slippageBps: POPUP_SLIPPAGE_BPS, ...(a.live === true ? { shared: true } : {}) }))
    // nothing can pay the relayer fee (a token it cannot be taken in, no private WHYPE note, ticket-held ones counted):
    // said with the price, before the click, as sotto_quote does for sites (`noFeeFunds`)
    const unpaid = await quoteNoFeeFunds(q, (x) => pw.spendPreview(tin, 'swap', x), noFeeFunds)
    return { ...q, limit: q.limit && limitToWire(q.limit), ...(unpaid ? { noFeeFunds: true } : {}) }
  },
  async swapPrivate(a) {
    const n = network(await uiChain())!
    const tin = tokenAddress(n, a.tokenIn)
    const tout = tokenAddress(n, a.tokenOut)
    if (tin === tout) throw new Error('pick two different tokens')
    const amount = parseUnits(String(a.amount), Number(a.decimals ?? 18))
    if (amount <= 0n) throw new Error('enter an amount')
    const limit = limitFromWire(a.limit)
    if (!limit) throw new Error('Get a price for this swap first.')
    return keepAlive(() => privateWallet(n).swap(tin, tout, amount, { slippageBps: POPUP_SLIPPAGE_BPS, limit }))
  },
  /**
   * Swap → From: Public: a swap from the selected PUBLIC account, not the private balance (wallet-core publicSwap.ts:
   * KyberSwap through the keeper's quote proxy like private swaps, HYPE <-> WHYPE as a 1:1 wrap / unwrap). The quote
   * signs nothing; publicSwap sends from that account (exact-amount approval first when needed, gas in HYPE) and keeps
   * to the minimum the page showed. Public on chain: the address, the tokens and the amounts.
   */
  async publicSwapQuote(a) {
    const n = network(await uiChain())!
    const amount = parseUnits(String(a.amount), Number(a.decimals ?? 18))
    const q = await quotePublicSwap(publicSwapDeps(n), { account: keyring.selected.address as Address, tokenIn: publicSide(a.tokenIn), tokenOut: publicSide(a.tokenOut), amountIn: amount, slippageBps: POPUP_SLIPPAGE_BPS })
    return publicQuoteToWire(q)
  },
  async publicSwap(a) {
    const n = network(await uiChain())!
    const amount = parseUnits(String(a.amount), Number(a.decimals ?? 18))
    const minOut = typeof a.minOut === 'string' && /^\d{1,78}$/.test(a.minOut) ? BigInt(a.minOut) : undefined
    if (minOut === undefined) throw new Error('Get a price for this swap first.')
    // the route the popup showed (source + router, the approval's spender): a fresh quote on another one is refused
    const expect = publicRouteExpect(a.kind, a.target)
    if (!expect) throw new Error('Get a price for this swap first.')
    const from = keyring.signer(keyring.selected.address)
    const chain = chainOf(n)
    const wallet = createWalletClient({ account: from, chain, transport: http(n.rpcUrl) })
    const tin = publicSide(a.tokenIn)
    const tout = publicSide(a.tokenOut)
    try {
      const r = await keepAlive(() => executePublicSwap(
        { ...publicSwapDeps(n), send: (tx) => wallet.sendTransaction({ account: from, chain, ...tx }) },
        { account: from.address, tokenIn: tin, tokenOut: tout, amountIn: amount, minOut, expect, slippageBps: POPUP_SLIPPAGE_BPS },
      ))
      await logActivity({ kind: 'swap', title: `Swapped ${String(a.symbolIn ?? '')} → ${String(a.symbolOut ?? '')}`.trim(), detail: 'from your public address', amount: `-${a.amount}`, status: 'confirmed', private: false, hash: r.hash })
      return { hash: r.hash, approveHash: r.approveHash ?? null, amountOut: r.amountOut.toString(), minOut: r.minOut.toString() }
    } catch (e) {
      await logActivity({ kind: 'swap', title: `Swap ${String(a.symbolIn ?? '')} → ${String(a.symbolOut ?? '')} failed`, detail: 'from your public address', amount: `-${a.amount}`, status: 'failed', private: false })
      throw e
    }
  },
  /** symbol / decimals of any ERC-20 on the network (public read) */
  async tokenInfo(a) {
    const chainId = await uiChain()
    const c = clientFor(chainId)
    const address = getAddress(String(a.token))
    const [symbol, decimals] = await Promise.all([
      c.readContract({ address, abi: erc20Abi, functionName: 'symbol' }).catch(() => '?'),
      c.readContract({ address, abi: erc20Abi, functionName: 'decimals' }),
    ])
    return { address, symbol: String(symbol), decimals: Number(decimals) }
  },
  async warmTickets() {
    const n = network(await uiChain())!
    const w = privateWallet(n)
    if (w.ticketsAvailable) await w.warmTickets()
  },
  async ticketStock() {
    const n = network(await uiChain())!
    const w = privateWallet(n)
    return w.ticketsAvailable ? w.tickets() : []
  },
  /**
   * what a withdrawal / swap of `amount` really makes public (rounded under the privacy policy) + its privacy
   * warnings, before the user confirms (privacy audit #3)
   */
  async exitPreview(a) {
    const n = network(await uiChain())!
    const kind = a.kind === 'swap' ? 'swap' : 'withdraw'
    const token = getAddress(String(a.token))
    const decimals = Number(a.decimals ?? 18)
    const to = typeof a.to === 'string' && isAddress(a.to) ? getAddress(a.to) : undefined
    const p = await keepAlive(() => privateWallet(n).exitPreview(token, parseUnits(String(a.amount), decimals), kind, to))
    // the withdraw form sends this id with the previewed amount: unshield refuses another token or amount (review-3 L-8)
    prune(exitPreviews)
    const previewId = rid()
    exitPreviews.set(previewId, { token, amount: (p as any).amount.toString(), decimals, chainId: n.chainId, at: Date.now() })
    return { ...p, previewId }
  },
  async relayerInfo() {
    const n = network(await uiChain())!
    const env = privateEnv(n)
    if (!env.relayerUrl) throw new Error('no relayer URL')
    return createRelayer(env.relayerUrl).info()
  },
  /** `whole`: waits until the payload is complete */
  async approvalGet(a) {
    if (a.whole === true) await approvals.get(String(a.id))?.ready
    const p = approvals.get(String(a.id))
    if (!p) throw new Error('This request is no longer pending')
    const n = network((p.payload as any)?.chainId ?? DEFAULT_CHAIN_ID)
    return {
      id: p.id, origin: p.origin, kind: p.kind, loading: p.loading, payload: p.payload, report: await p.report, official: connect.allowed(p.origin),
      // a public account shown to a site that already uses the private wallet links the two: the window says so
      privateSite: keyring.unlocked && connect.sites().some((x) => x.origin === p.origin && x.tier === 'dapp'),
      chain: n ? { chainId: n.chainId, name: n.name, currency: n.currency } : null,
      accounts: keyring.unlocked ? keyring.accounts() : null, selected: keyring.unlocked ? keyring.state.selected : null,
    }
  },
  async approvalResolve(a) {
    const p = approvals.get(String(a.id))
    if (!p) throw new Error('This request is no longer pending')
    if (p.kind === 'unlock') throw new Error('unlock instead')
    if (!keyring.unlocked) throw new Error('wallet is locked')
    if (p.kind === 'personalSign') {
      // enforced here, not only in the UI: the key-derivation message can never be signed for a site
      const r = (await p.report) as any
      if (r?.message?.findings?.some((f: any) => f.code === 'PRIVATE_KEY_MESSAGE')) throw new Error('This message is blocked for your safety')
    }
    // enforced here too: a payment or swap the window shows as impossible cannot be confirmed
    if (p.kind.startsWith('dapp') && (p.payload as any)?.blocked) throw new Error('This request cannot be confirmed')
    if (p.kind === 'connect') {
      const accounts = (Array.isArray(a.accounts) ? a.accounts : []).map(String)
      if (!accounts.length || !accounts.every((x: string) => keyring.owns(x))) throw new Error('choose at least one of your accounts')
      approvals.resolve(p.id, { accounts })
    } else if (p.kind === 'sottoConnect') approvals.resolve(p.id, { balancesShared: a.balancesShared === true })
    else approvals.resolve(p.id, true)
    return true
  },
  approvalReject: async (a) => approvals.reject(String(a.id)),
  /** connected sites: EIP-1193 account grants, plus the Sotto Connect grant and trading session of the official site */
  async sites() {
    const list: any[] = (permissions()?.list() ?? []).map((x) => ({ ...x }))
    for (const c of connect.sites()) {
      const row = list.find((x) => x.origin === c.origin)
      const info = { balancesShared: c.balancesShared, session: c.session, ...(c.tier ? { tier: c.tier } : {}) }
      if (row) row.connect = info
      else list.push({ origin: c.origin, accounts: [], grantedAt: c.grantedAt, lastUsed: c.lastUsed, connect: info })
    }
    return list
  },
  async revokeSite(a) {
    const origin = String(a.origin)
    await connect.revoke(origin)
    if (await permissions()?.revoke(origin)) emit(origin, 'accountsChanged', [])
    return true
  },
  async siteBalances(a) {
    await connect.setBalancesShared(String(a.origin), a.shared === true)
    if (a.shared !== true) emit(String(a.origin), 'sotto_balancesChanged', null)
    return true
  },
  siteEndSession: async (a) => connect.sessions.end(String(a.origin)),
  async setSettings(a) {
    if (a.autoLockMinutes !== undefined) await walletSession.setAutoLock(Number(a.autoLockMinutes))
    if (a.openIn !== undefined || a.lockOnScreenLock !== undefined || a.tradeReady !== undefined) {
      const d = await deviceSettings()
      await local.set(STORE.settings, {
        ...d, ...(a.openIn !== undefined ? { openIn: a.openIn === 'sidepanel' ? 'sidepanel' : 'popup' } : {}),
        ...(a.lockOnScreenLock !== undefined ? { lockOnScreenLock: a.lockOnScreenLock === true } : {}),
        ...(a.tradeReady !== undefined ? { tradeReady: a.tradeReady === true } : {}),
      })
      await applyOpenIn()
    }
    if (a.prover !== undefined) {
      await keyring.update((s) => { s.prover = a.prover === 'offscreen' ? 'offscreen' : 'in-worker'; s.proverChosen = true })
      setProver(activeProver())
    }
    if (a.services) {
      const chainId = await uiChain()
      const clean = (u: unknown) => {
        const s = String(u ?? '').trim().replace(/\/+$/, '')
        if (s && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(s)) throw new Error('service URLs must be https:// (or http://localhost)')
        return s || undefined
      }
      const v = {
        indexerUrl: clean(a.services.indexerUrl), relayerUrl: clean(a.services.relayerUrl),
        hlProxyUrl: clean(a.services.hlProxyUrl), keeperUrl: clean(a.services.keeperUrl),
      }
      await keyring.update((s) => { s.services[chainId] = v })
      dropPrivateWallets(chainId)
      perpsServices.delete(chainId)
    }
    return true
  },
  revealSeed: async (a) => keyring.revealMnemonic(String(a.password)),
  async changePassword(a) {
    await keyring.changePassword(String(a.oldPassword), String(a.newPassword))
    return true
  },
  async reset(a) {
    await keyring.revealMnemonic(String(a.password)) // proves the user knows the password
    await wallets.resetAll()
    return true
  },
  async erase(a) {
    // "forgot password": wipes the encrypted wallet; recoverable only with the seed phrase
    if (a.confirm !== 'ERASE') throw new Error('type ERASE to confirm')
    await wallets.resetAll()
    return true
  },
  /** the offscreen document (isolation, threads, load state) and the fallback (the last offscreen failure, if any) */
  proverInfo: async () => ({
    ...(await offscreenProver.info().catch((e: Error) => ({ state: 'failed', error: e?.message ?? String(e) }))),
    mode: proverMode(), usingOffscreen: proverMode() === 'offscreen' && autoProver.usingFast, lastFallback: autoProver.lastFailure ?? null,
  }),
  /**
   * dev builds: proves a real vault transaction (hidden transfer with a gas note) for THROWAWAY keys, fully offline,
   * through the same client path as a real send. Measures the active prover.
   */
  async proverBench(a) {
    if (!__DEV__) throw new Error('dev builds only')
    const prover = a.mode === 'offscreen' ? offscreenProver : inWorkerProver
    setProver(prover)
    try {
      const alice = new SottoKeys(crypto.getRandomValues(new Uint8Array(32)))
      const bob = new SottoKeys(crypto.getRandomValues(new Uint8Array(32)))
      const A = '0x000000000000000000000000000000000000a0A0' as const
      const W = '0x000000000000000000000000000000000000e3e3' as const
      const note = new Note({ amount: 10n, owner: alice, asset: assetOf(A) })
      const gas = new Note({ amount: 3n, owner: alice, keyIndex: 2, asset: assetOf(W) })
      const tree = buildVaultTree([note.commitment, gas.commitment])
      let last: HonkProof | undefined // the raw proof + public inputs, to verify it below
      const capture: VaultProverLike = { prove: async (i, l) => (last = await routedProver.prove(i, l)) }
      const tx = () => buildVaultTransaction({
        tree, token: A, inputs: [note], outputs: [new Note({ amount: 10n, recipient: bob.address, asset: assetOf(A) })],
        gasInput: gas, gasFee: 1n, owner: alice, artifacts: { prover: capture },
      })
      const t0 = performance.now()
      await keepAlive(() => prover.warmup())
      const t1 = performance.now()
      const r = await keepAlive(tx) // warm: what a send pays once the prover is loaded
      const t2 = performance.now()
      // the proof must verify against the packaged verification key (checked in this worker, by bb.js)
      const verified = await keepAlive(() => inWorkerProver.verify(last!))
      const proof = last!.proof
      const bad = proof.slice()
      bad[100] ^= 1
      const tamperedRejected = !(await inWorkerProver.verify({ proof: bad, publicInputs: last!.publicInputs }).catch(() => false))
      return {
        mode: prover.id, ms: Math.round(t2 - t1), startupMs: Math.round(t1 - t0), witnessMs: Math.round(r.timings.witness),
        proveMs: Math.round(r.timings.prove), proofBytes: proof.length, verified, tamperedRejected,
        hiddenToken: r.extData.token === '0x0000000000000000000000000000000000000000',
      }
    } finally {
      setProver(activeProver())
    }
  },
}

// the address book of the wallet in use (encrypted with its state; contacts.ts)
Object.assign(ui, contactsUi(() => keyring))

// a private-balance change made in the popup is announced to the official site too (sotto_balancesChanged, no payload,
// only to origins the user allowed to see the balance)
/** what the Activity tab lists (this device only, encrypted with the wallet's state) */
/** a token symbol the popup passed along for the Activity line (letters and digits only, short) */
const symOf = (a: any): string | null => (typeof a?.symbol === 'string' && /^[\p{L}\p{N}$._-]{1,20}$/u.test(a.symbol) ? a.symbol : null)
const ACTIVITY: Record<string, (a: any, r: any) => Omit<ActivityItem, 'at' | 'account' | 'status'>> = {
  shield: (a) => ({ kind: 'shield', title: 'Made private', amount: `+${a.amount}`, private: false }),
  sendPrivate: (a) => ({ kind: 'send', title: 'Sent privately', detail: `to ${String(a.to).slice(0, 12)}…`, amount: `-${a.amount}`, private: true }),
  unshield: (a) => ({ kind: 'unshield', title: 'Withdrawn to a public address', detail: `to ${String(a.to).slice(0, 6)}…${String(a.to).slice(-4)}`, amount: `-${a.amount}`, private: true }),
  swapPrivate: (a) => ({ kind: 'swap', title: 'Swapped privately', amount: `-${a.amount}`, private: true }),
  buyFast: (a) => ({ kind: 'swap', title: `Bought ${symOf(a) ?? ''} privately`.replace('  ', ' '), amount: `-${a.amount} HYPE`, private: true }),
  sellFast: (a) => ({ kind: 'swap', title: `Sold ${symOf(a) ?? ''} privately`.replace('  ', ' '), detail: `${Number(a.fractionBps) / 100}% of the position`, private: true }),
  perpsFund: () => ({ kind: 'perpsFund', title: 'Added funds to trading', detail: 'Hyperliquid', private: true }),
  perpsOrderConfirm: (_a, r) => ({ kind: 'perpsOrder', title: `Order placed${r?.name ? `: ${r.name}` : ''}`, detail: 'Hyperliquid' }),
  perpsClose: (a) => ({ kind: 'perpsOrder', title: `Closed ${a.coin}`, detail: 'Hyperliquid' }),
  perpsReturn: (a) => ({ kind: 'perpsReturn', title: 'Withdrawal to private balance', detail: a.timing === 'now' ? 'now' : 'private timing', amount: `${a.amount} USDC`, private: true }),
}
for (const [k, describe] of Object.entries(ACTIVITY)) {
  const f = ui[k]
  if (!f) continue
  ui[k] = async (a) => {
    try {
      const r = await f(a)
      const d = describe(a, r)
      await logActivity({ ...d, status: k === 'perpsFund' || k === 'perpsReturn' ? 'pending' : 'confirmed', hash: typeof r === 'string' ? r : (r as any)?.hash })
      return r
    } catch (e) {
      await logActivity({ ...describe(a, null), status: 'failed' })
      throw e
    }
  }
}

// Home and the Send page read the private balance again after anything that moves it (also when it failed: it may have landed)
for (const k of ['shield', 'sendPrivate', 'unshield', 'buyFast', 'sellFast', 'swapPrivate', 'submitPrepared', 'bridgeSend', 'perpsFund']) {
  const f = ui[k]
  if (!f) continue
  ui[k] = async (a) => {
    try {
      return await f(a)
    } finally {
      privateMoved()
    }
  }
}

for (const k of ['shield', 'sendPrivate', 'unshield', 'buyFast', 'sellFast', 'swapPrivate', 'perpsFund']) {
  const f = ui[k]
  ui[k] = async (a) => {
    const r = await f(a)
    connect.balancesChanged()
    return r
  }
}

// the rewards tasks (only when built in): the popup's actions count after they succeeded, and the Rewards tab's calls
if (rewards) {
  const counted = ['shield', 'sendPrivate', 'unshield', 'swapPrivate', 'buyFast', 'sellFast', 'prepareSend', 'prepareUnshield', 'prepareSwap', 'submitPrepared', 'bridgeSend', 'perpsFund', 'perpsOrderConfirm', 'perpsClose']
  for (const k of counted) {
    const f = ui[k]
    if (!f) continue
    ui[k] = async (a) => {
      const key = {}
      rewards.beforeUi(k, a ?? {}, key)
      const r = await f(a)
      void rewards.afterUi(k, a ?? {}, r, key).catch(() => {})
      return r
    }
  }
  Object.assign(ui, rewards.ui)
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || typeof msg.ui !== 'string') return false
  // only our own extension pages (popup, approval windows); content scripts have the page's origin
  if (sender.id !== chrome.runtime.id || sender.origin !== EXT_ORIGIN) return false
  const fn = ui[msg.ui]
  if (!fn) {
    sendResponse({ ok: false, error: `unknown action ${msg.ui}` })
    return false
  }
  ready.then(() => {
    if (keyring.unlocked && extendsSession({ from: 'ui', action: msg.ui })) keyring.touch()
    return fn(msg.args ?? {})
  }).then(
    (result) => sendResponse({ ok: true, result: toWire(result) }),
    (e) => sendResponse({ ok: false, error: toRpcError(e).message }),
  )
  return true
})

// ------------------------------------------------------------------ lifecycle

chrome.runtime.onInstalled.addListener(async (d) => {
  void phishing.refresh().catch(() => {})
  if (d.reason === 'install' && !(await keyring.hasVault())) void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#onboarding') })
})
chrome.alarms.create('autolock', { periodInMinutes: 0.5 })
chrome.alarms.create('phishing', { periodInMinutes: 360 })
// trade tickets: one background proof per tick while the wallet is unlocked
chrome.alarms.create('tickets', { periodInMinutes: 2 })
// perps transfers: privately timed returns are sent, fundings / returns move through their stages (while unlocked)
chrome.alarms.create('perps', { periodInMinutes: 1 })
// note upkeep: keeps the private balance trade-ready (at most one merge per tick, bounded fees; Settings > Privacy)
chrome.alarms.create('upkeep', { periodInMinutes: 3 })
// client-side orders: wakes the worker (Chrome stops an idle one) and runs a pass; while the worker is alive each
// engine also runs its own 5 s loop. Only while unlocked: the orders need the keys
chrome.alarms.create('orders', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'autolock') void ready.then(() => keyring.lockIfExpired())
  if (a.name === 'phishing') void phishing.refresh().catch(() => {})
  if (a.name === 'tickets') void provisionTickets(undefined, 1)
  if (a.name === 'upkeep') void upkeepTick()
  if (a.name === 'perps') void perpsTick()
  if (a.name === 'orders') void ordersTick()
})

async function ordersTick() {
  await ready
  if (!keyring.unlocked) return
  try {
    await keepAlive(() => orders.tick())
  } catch {
    // background: the next pass retries (nothing about an order is logged)
  }
}

let upkeeping = false
/**
 * Background note upkeep (SDK keepTradeReady): when the private balance of a token is split so that a trade would merge
 * notes at the click (2-3 s per merge), one merge is made now instead, at most one per tick. The SDK's rules: never
 * while an action runs or a trade / send screen is open, never on notes tickets or prepared transactions hold, the fee
 * from a private HYPE note only, never dust, at most 0.02 HYPE of fees a day. Every merge is listed in Activity with
 * its fee. Off in Settings > Privacy ("Keep my balance ready for fast trades").
 */
async function upkeepTick() {
  await ready
  if (upkeeping || provisioning || !keyring.unlocked) return
  if (!(await deviceSettings()).tradeReady) return
  upkeeping = true
  try {
    const n = network(await uiChain())
    if (!n || !availability(privateEnv(n)).ok) return
    const w = privateWallet(n)
    const r = await keepAlive(() => w.keepTradeReady())
    if (r.action !== 'merge') return
    const sym = (await connectBackend.tokenInfo(n.chainId, r.token).catch(() => null))?.symbol ?? 'a token'
    await logActivity({
      kind: 'upkeep', title: 'Prepared your balance for fast trades', detail: `joined two parts of your ${sym}`,
      amount: `fee ${formatUnits(r.fee, 18)} HYPE`, private: true, status: 'confirmed', hash: r.hash,
    })
    privateMoved()
  } catch {
    // background: the next tick tries again (nothing about the user is logged)
  } finally {
    upkeeping = false
  }
}

let provisioning = false
/**
 * Background ticket upkeep: one proof per round. The alarm runs one round on the popup's network; Sotto Connect's
 * sotto_prepareTickets runs a few rounds on the site's network (stops early when a round had nothing to prove).
 */
async function provisionTickets(chainId?: number, rounds = 1) {
  if (provisioning || !keyring.unlocked) return
  provisioning = true
  try {
    const n = network(chainId ?? (await uiChain()))
    if (!n || !availability(privateEnv(n)).ok) return
    const w = privateWallet(n)
    if (!w.ticketsAvailable) return
    for (let i = 0; i < rounds && keyring.unlocked; i++) {
      const done = await keepAlive(() => w.provisionTickets())
      if (!done.some((d) => /^(prove|reprove|split)/.test(d))) break
    }
  } catch {
    // background upkeep: the next tick tries again (nothing about the user is logged)
  } finally {
    provisioning = false
  }
}
/**
 * HL spot buys whose funding arrived: place the buy (or give up when the funding was refunded / failed). Each buy is
 * placed by the perps service of the account that funded it, whatever account is selected now (review-3 L-9).
 */
async function placePendingSpot(n: NetworkConfig) {
  const pending = ((keyring.state as any).pendingSpot as PendingSpot[] | undefined) ?? []
  if (!pending.length) return
  const statuses = new Map<number, any>()
  const left: PendingSpot[] = []
  for (const p of pending) {
    const account = p.account ?? keyring.state.selected
    const s = perpsServiceFor(n, account)
    if (!s) { left.push(p); continue }
    let st = statuses.get(account)
    if (!st) statuses.set(account, (st = await s.status()))
    const job = st.jobs.find((j: any) => j.id === p.jobId)
    // an item from before the fix (no account) may belong to another account: never cancelled for a missing job
    const unknownOwner = p.account === undefined && !job
    if (job?.stage === 'ready') {
      try {
        await keepAlive(() => s.order({ coin: p.coin, side: 'buy', type: 'market', size: String(p.usd), sizeIn: 'usd' }, job.account)) // the account the USDC went to
        await logActivity({ kind: 'hlSpot', title: `Bought ${p.symbol}`, detail: 'Hyperliquid spot', amount: `$${p.usd.toFixed(2)}`, status: 'confirmed' })
      } catch (e) {
        await logActivity({ kind: 'hlSpot', title: `${p.symbol} buy not placed`, detail: toRpcError(e).message.slice(0, 80), status: 'failed' })
      }
    } else if ((!job && !unknownOwner) || (job && ['refunded', 'failed'].includes(job.stage)) || Date.now() - p.at > 3 * 3600_000) {
      await logActivity({ kind: 'hlSpot', title: `${p.symbol} buy cancelled`, detail: 'the funding did not arrive', status: 'failed' })
    } else left.push(p)
  }
  // merge: a buy added while this ran stays
  await keyring.update((x) => {
    const now = ((x as any).pendingSpot as PendingSpot[] | undefined) ?? []
    ;(x as any).pendingSpot = [...left, ...now.filter((q) => !pending.includes(q) && !pending.some((o) => o.jobId === q.jobId))]
  })
}

async function perpsTick() {
  if (!keyring.unlocked) return
  try {
    const n = network(await uiChain())
    const s = n && perpsService(n)
    if (s && !('unavailable' in s)) {
      await keepAlive(() => s.tick())
      // the other accounts with private background work: account 0 (the pre-1.0 identity of every account, review-3
      // L-11) and those with a pending spot buy (L-9)
      const pending = (((keyring.state as any).pendingSpot as PendingSpot[] | undefined) ?? []).map((p) => p.account)
      for (const i of backgroundAccounts(keyring.state.selected, pending)) {
        const o = perpsServiceFor(n, i)
        if (o) await keepAlive(() => o.tick()).catch(() => {})
      }
      await placePendingSpot(n)
    }
  } catch {
    // background upkeep: retried next minute
  }
}
// lock when the computer locks; Sotto Connect trading sessions also end when the user is away for 15 minutes
chrome.idle.setDetectionInterval(15 * 60)
chrome.idle.onStateChanged.addListener(async (s) => {
  // the computer locks: lock too only when the user chose it (Settings -> Auto-lock); the auto-lock window counts anyway
  // after the worker-start restore (review-3 L-7): a lock racing it would be undone; WalletSession also refuses a
  // restore that a lock overtook
  if (s === 'locked') {
    await ready
    if ((await deviceSettings()).lockOnScreenLock) keyring.lock()
  }
  if (s === 'idle') connect.onIdle()
})

export type { Address }
