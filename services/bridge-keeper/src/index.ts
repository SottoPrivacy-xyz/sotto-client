/**
 * Sotto bridge keeper. Watches one-time forwarder addresses on Elysium and HyperEVM and pokes the
 * bridge contracts: forwards user-signed Relay deposits, refunds expired / Relay-refunded transfers into their note or
 * alias, completes arrivals, sends late arrivals to their fallback address. It earns each forwarder's keeper fee and
 * cannot redirect anything (every destination is fixed by the forwarder's CREATE2 parameters).
 *
 * Anyone can run one; the wallet can also call the same functions itself.
 *
 * POST /v1/jobs        body = client keeperOutJob(...) | keeperInJob(...)   -> { id, state }
 * GET  /v1/jobs/:id    -> { id, state, ...observed }  (id = the one-time forwarder address). Out jobs add
 *                       { funded, forwarded, refunded }, In jobs { arrived, completed, rescued } (booleans only, see
 *                       OutSeen / InSeen in src/keeper.ts): wallets track a transfer here instead of polling an RPC
 * GET  /v1/info        -> keeper address, chains, bridges
 * POST /v1/bridge/quote body = client relayQuoteRequest(t) | perps*QuoteRequest(plan) -> Relay POST /quote/v3 answer
 *                       (stateless proxy, see src/quoteProxy.ts: adds RELAY_API_KEY, Relay sees this server's IP,
 *                       nothing is logged). Routes between Elysium, HyperEVM and HyperCore (1337).
 * POST /v1/bridge/authorize body = { signature, body }: the nonce mapping of a HyperCore-origin deposit (perps
 *                       return, gas drop) -> Relay POST /authorize (same proxy rules)
 * GET  /v1/swap/kyber/routes?tokenIn=&tokenOut=&amountIn=&excludeRFQSources= -> KyberSwap GET /routes
 * POST /v1/swap/kyber/route/build body = { routeSummary, sender, recipient, slippageTolerance, deadline, source }
 *                       -> KyberSwap POST /route/build
 * GET  /v1/swap/montra/tokens/:address -> Montra GET /api/tokens/:address
 *                       (stateless swap quote proxy, see src/swapProxy.ts: KyberSwap / Montra see this server's IP,
 *                       adds KYBER_CLIENT_ID when set, nothing is logged; own rate limit SWAP_QUOTE_RATE_LIMIT)
 * POST /v1/swap/rpc    JSON-RPC request or batch (<= 20 calls, body <= 64 KB) for swap quoting, ONLY eth_chainId,
 *                       eth_blockNumber, eth_call (quoting targets + selectors only, latest / pending, gas <= 30M, the
 *                       Montra route quoter override only), eth_getCode -> the keeper's Elysium RPC through the proxy's
 *                       OWN failover (retryCount 0, never the chain ops' endpoint state; src/rpcProxy.ts; extra targets:
 *                       QUOTE_RPC_TARGETS=addr[:0xselector],...): the RPC provider sees this server's IP, not the user's; nothing logged;
 *                       errors never contain the RPC URL; SWAP_RPC_RATE_LIMIT calls per minute per client (1800; an open token panel re-quotes a few entries every 5 s);
 *                       503 without BRIDGE_ELYSIUM
 *
 * Jobs (user data: one-time forwarder parameters incl. the return note's key / blinding, Relay request ids) are kept
 * only while needed and written to STORE_FILE encrypted with KEEPER_STORE_KEY (src/store.ts), at most once a second;
 * without the key the keeper runs memory-only and deletes a leftover plaintext job file (its jobs run on in memory).
 * POST /v1/jobs (review-3 M-9): KEEPER_JOBS_RATE_LIMIT per minute (10) and KEEPER_JOBS_PER_HOUR (60) per client
 * (salted hash), a fee floor per token (USDC: MIN_KEEPER_FEE_USDC; other tokens only via KEEPER_MIN_FEES=addr:units,..),
 * windows <= KEEPER_MAX_JOB_WINDOW_SEC (8 days), at most KEEPER_MAX_JOBS (5000) open jobs (503 beyond), at most
 * KEEPER_TICK_BUDGET (200) jobs looked at per tick, most urgent first; idle jobs are looked at less often.
 *
 * RPC (@sotto/rpc): Elysium KEEPER_RPC_URL or RPC_URL (RPC_ELYSIUM still read),
 * RPC_FALLBACK_URLS; HyperEVM KEEPER_RPC_HYPEREVM or RPC_HYPEREVM, RPC_HYPEREVM_FALLBACK_URLS. Reads fail over on
 * 429 / 5xx / timeouts; sends go to the primary first (same signed bytes to a fallback only if it is unreachable).
 * The keeper is driven by its jobs (POLL_MS), not by blocks: with no job it sends no RPC request at all.
 *
 * Logs: fixed event names and counters only; never addresses, amounts, Relay ids or client IPs.
 */
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  createPublicClient, createWalletClient, getAddress, erc20Abi, type Address, type Hex, type PublicClient,
} from 'viem'
import { installConsoleRedaction, rpcSettings, failoverFromSettings, startStatsLog, statsEveryS, type Failover } from '@sotto/rpc'
import { privateKeyToAccount, nonceManager } from 'viem/accounts'
import { bridgeAbi, RELAY, BRIDGE_CHAINS, KYBER, MONTRA, type BridgeOut, type BridgeIn } from '@sotto/client'
import { Keeper, DEFAULT_CONFIG, DryRunSkip, safeErr, type ChainOps } from './keeper'
import { createQuoteProxy, createAuthorizeProxy, SaltedRateLimiter, HYPERCORE_CHAIN, clientAddress } from './quoteProxy'
import { createSwapProxy } from './swapProxy'
import { createRpcProxy, quoteTargets, RPC_PROXY_MAX_BODY } from './rpcProxy'
import { parseStoreKey, readStore, writeStore, dropPlaintextStore, createPersister } from './store'
import { KeeperBusy } from './keeper'

function loadEnv() {
  const p = resolve(process.cwd(), '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
}
loadEnv()
installConsoleRedaction()

const PORT = Number(process.env.PORT ?? 8084)
const POLL_MS = Number(process.env.POLL_MS ?? 5000)
const DRY_RUN = process.env.DRY_RUN === 'true'
/** with NODE_ENV=production (the container image sets it) a dry-run keeper refuses jobs */
const PRODUCTION = process.env.NODE_ENV === 'production'
const STORE_FILE = process.env.STORE_FILE ? resolve(process.env.STORE_FILE) : undefined
// 32 bytes as hex; a malformed value stops the service (the message never contains it). Unset: memory only
const STORE_KEY = parseStoreKey(process.env.KEEPER_STORE_KEY)
const RELAY_API = process.env.RELAY_API ?? RELAY.api
const MIN_KEEPER_FEE_USDC = BigInt(process.env.MIN_KEEPER_FEE_USDC ?? 20_000) // 0.02 USDC (6 decimals)
// quote proxy: the key stays in this process (never logged); without it /v1/bridge/quote answers 503
const quoteProxy = createQuoteProxy({
  apiKey: process.env.RELAY_API_KEY || undefined,
  keylessFallback: process.env.RELAY_KEYLESS_FALLBACK === 'true',
  upstream: RELAY_API,
  chains: [BRIDGE_CHAINS.elysium, BRIDGE_CHAINS.hyperevm, HYPERCORE_CHAIN],
})
const authorizeProxy = createAuthorizeProxy({ apiKey: process.env.RELAY_API_KEY || undefined, upstream: RELAY_API })
const quoteLimiter = new SaltedRateLimiter(Number(process.env.QUOTE_RATE_LIMIT ?? 20))
// swap quote proxy (KyberSwap / Montra): the wallet's IP stays here; the optional client id never leaves this process
const swapProxy = createSwapProxy({
  kyberApi: process.env.KYBER_API || KYBER.api,
  montraApi: process.env.MONTRA_API || MONTRA.api,
  kyberClientId: process.env.KYBER_CLIENT_ID || undefined,
})
const swapLimiter = new SaltedRateLimiter(Number(process.env.SWAP_QUOTE_RATE_LIMIT ?? 120))
// quote RPC proxy: calls (not requests) per minute per client; a batch of n counts n
const swapRpcLimiter = new SaltedRateLimiter(Number(process.env.SWAP_RPC_RATE_LIMIT ?? 1800))
// behind a reverse proxy set TRUST_PROXY=true so the limiter sees the client, not the proxy (never logged)
const TRUST_PROXY = process.env.TRUST_PROXY === 'true'
// POST /v1/jobs per client (salted hash, memory only): per minute and per hour
const jobsLimiter = new SaltedRateLimiter(Number(process.env.KEEPER_JOBS_RATE_LIMIT ?? 10))
const jobsHourLimiter = new SaltedRateLimiter(Number(process.env.KEEPER_JOBS_PER_HOUR ?? 60), 3_600_000, Date.now(), 3_600_000)
const envInt = (name: string, def: number) => {
  const v = process.env[name]
  if (v === undefined || v.trim() === '') return def
  const n = Number(v)
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`)
  return n
}
if (!process.env.KEEPER_PRIVATE_KEY) throw new Error('KEEPER_PRIVATE_KEY is not set (see .env.example)')
const account = privateKeyToAccount(process.env.KEEPER_PRIVATE_KEY as Hex, { nonceManager })

const log = (event: string, n?: number) => console.log(`[keeper] ${event}${n === undefined ? '' : ' ' + n}`)

function chainRpc(name: string, settings: Parameters<typeof failoverFromSettings>[0]): Failover {
  const rpc = failoverFromSettings(settings, (l) => console.error(l), `keeper ${name}`)
  startStatsLog(rpc, `keeper ${name}`, statsEveryS(process.env))
  return rpc
}

async function chainOps(name: string, rpc: Failover, bridgeAddr: string): Promise<ChainOps> {
  const transport = rpc.transport
  const pub = createPublicClient({ transport }) as PublicClient
  const chainId = await pub.getChainId()
  const chain = {
    id: chainId, name, nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: rpc.endpoints().map((e) => e.url) } }, // redacted; the transport holds the real URLs
  } as const
  const wallet = createWalletClient({ account, chain, transport })
  const bridge = getAddress(bridgeAddr)
  const codeHash = (await pub.readContract({ address: bridge, abi: bridgeAbi, functionName: 'forwarderCodeHash' })) as Hex

  async function send(functionName: 'forward' | 'refund' | 'complete' | 'rescueIn', args: readonly unknown[]): Promise<Hex> {
    const { request } = await pub.simulateContract({ account, address: bridge, abi: bridgeAbi, functionName, args } as any)
    if (DRY_RUN) {
      log(`dry-run.${functionName}`)
      throw new DryRunSkip(functionName) // nothing sent: the job keeps its state
    }
    const hash = await wallet.writeContract(request as any)
    const r = await pub.waitForTransactionReceipt({ hash })
    if (r.status !== 'success') throw new Error(`${functionName} reverted`)
    return hash
  }

  return {
    chainId, bridge, codeHash,
    balanceOf: (token, holder) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] }),
    isTarget: (t) => pub.readContract({ address: bridge, abi: bridgeAbi, functionName: 'isTarget', args: [t] }) as Promise<boolean>,
    isForwarded: (f) => pub.readContract({ address: bridge, abi: bridgeAbi, functionName: 'forwarded', args: [f] }) as Promise<boolean>,
    forward: (o: BridgeOut, target: Address, data: Hex, sig: Hex) => send('forward', [o, target, data, sig]),
    refund: (o: BridgeOut, sinkData: Hex) => send('refund', [o, sinkData]),
    complete: (i: BridgeIn, sinkData: Hex) => send('complete', [i, sinkData]),
    rescueIn: (i: BridgeIn, token: Address) => send('rescueIn', [i, token]),
  }
}

async function relayStatus(requestId: Hex) {
  const r = await fetch(`${RELAY_API}/intents/status/v3?requestId=${requestId}`)
  if (!r.ok) return null
  return (await r.json()) as { status: string; refundFailReason?: string | null }
}

const chains: ChainOps[] = []
// the Elysium RPC also serves the quote RPC proxy (POST /v1/swap/rpc)
const elysiumRpc = process.env.BRIDGE_ELYSIUM ? chainRpc('elysium', rpcSettings(process.env, { service: 'keeper', legacy: ['RPC_ELYSIUM'] })) : undefined
if (process.env.BRIDGE_ELYSIUM) chains.push(await chainOps('elysium', elysiumRpc!, process.env.BRIDGE_ELYSIUM))
if (process.env.BRIDGE_HYPEREVM) {
  chains.push(await chainOps('hyperevm', chainRpc('hyperevm', rpcSettings(process.env, { service: 'keeper', chain: 'hyperevm' })), process.env.BRIDGE_HYPEREVM))
}
if (!chains.length) throw new Error('set BRIDGE_ELYSIUM and/or BRIDGE_HYPEREVM')

// the quote RPC proxy: its OWN failover over the same Elysium endpoints, no retry rounds (review-3 M-8): a quote call
// never marks the endpoints of the keeper's own chain operations down and is never replayed endpoints x rounds
const quoteRpc = process.env.BRIDGE_ELYSIUM
  ? failoverFromSettings(rpcSettings(process.env, { service: 'keeper', legacy: ['RPC_ELYSIUM'] }), (l) => console.error(l), 'keeper quote-rpc', { retryCount: 0 })
  : undefined
/** the deployment's own quoting contracts (v3 quoter, a local test launchpad): DEPLOYMENT or the repo's file for the chain */
function deploymentTargets(): { v3Quoter?: string; launchpad?: string } {
  const ely = chains.find((c) => c.chainId !== 999)
  const file = process.env.DEPLOYMENT ? resolve(process.env.DEPLOYMENT) : ely ? resolve(process.cwd(), `../../packages/client/deployments/${ely.chainId}.json`) : undefined
  if (!file || !existsSync(file)) return {}
  const d = JSON.parse(readFileSync(file, 'utf8'))
  return { v3Quoter: d.v3Quoter, launchpad: d.launchpad }
}
const targets = quoteTargets({ ...deploymentTargets(), extra: (process.env.QUOTE_RPC_TARGETS ?? '').split(',').filter((x) => x.trim()) })
const rpcProxy = createRpcProxy({ request: quoteRpc?.request, targets, endpoints: quoteRpc?.endpoints().length ?? 1 })
log('quote-rpc targets', targets.size)

// fee floor per token (review-3 M-9): USDC on every served chain, other tokens only when listed; the rest is refused
const minKeeperFee: Record<string, bigint> = {}
for (const c of chains) {
  const usdc = RELAY.usdc[c.chainId]
  if (usdc) minKeeperFee[usdc.toLowerCase()] = MIN_KEEPER_FEE_USDC
}
for (const e of (process.env.KEEPER_MIN_FEES ?? '').split(',').filter((x) => x.trim())) {
  const [a, v] = e.trim().split(':')
  if (!/^0x[0-9a-fA-F]{40}$/.test(a ?? '') || !/^[0-9]+$/.test(v ?? '') || BigInt(v) === 0n) throw new Error('KEEPER_MIN_FEES: token:minimum (base units, > 0),...')
  minKeeperFee[a.toLowerCase()] = BigInt(v)
}

// persistence (user data, see src/keeper.ts): unfinished jobs only, AES-256-GCM under KEEPER_STORE_KEY. Never plaintext
const STORE = STORE_FILE && STORE_KEY ? { file: STORE_FILE, key: STORE_KEY } : undefined
function persistNow() {
  if (!STORE) return
  writeStore(STORE.file, keeper.toJSON(), STORE.key)
}
// a burst of submits / changes is one write (review-3 M-9); flushed on shutdown
const persister = createPersister(persistNow, 1_000)
const persist = () => persister.schedule()
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    try {
      persister.flush()
    } finally {
      process.exit(0)
    }
  })
}

const keeper = new Keeper(chains, relayStatus, {
  ...DEFAULT_CONFIG, minKeeperFee,
  maxWindow: envInt('KEEPER_MAX_JOB_WINDOW_SEC', DEFAULT_CONFIG.maxWindow),
  maxJobs: envInt('KEEPER_MAX_JOBS', DEFAULT_CONFIG.maxJobs),
  tickBudget: envInt('KEEPER_TICK_BUDGET', DEFAULT_CONFIG.tickBudget),
}, log, persist)
if (STORE) {
  // a file that does not decrypt (wrong key) stops the service here rather than being overwritten
  const { rows, legacy } = readStore(STORE.file, STORE.key)
  keeper.load(rows)
  if (legacy) {
    persistNow() // migrate: the old plaintext file is replaced by the encrypted one now
    log('store.migrated')
  }
} else if (STORE_FILE) {
  // review-3 I-13: no key = memory only, and no plaintext job file (note keys in sinkData) stays on disk
  const { rows, deleted } = dropPlaintextStore(STORE_FILE)
  if (deleted) {
    keeper.load(rows as any[])
    console.error('[keeper] WARNING: deleted the old PLAINTEXT job file (no KEEPER_STORE_KEY); its unfinished jobs run on in memory only')
  }
  const warn = () =>
    console.error('[keeper] WARNING: STORE_FILE is set but KEEPER_STORE_KEY is not: jobs are kept in memory only (the job file is neither read nor written) and are lost on restart. Set KEEPER_STORE_KEY (openssl rand -hex 32)')
  warn()
  setInterval(warn, 60 * 60_000).unref()
}

const now = () => Math.floor(Date.now() / 1000)
let running = false
setInterval(async () => {
  if (running) return
  running = true
  try {
    const n = await keeper.tick(now())
    if (n) log('changed', n)
  } catch (e) {
    log(`error.tick: ${safeErr(e)}`)
  } finally {
    running = false
  }
}, POLL_MS)

// ------------------------------------------------------------------ http

async function readBody(req: IncomingMessage) {
  let s = ''
  for await (const c of req) {
    s += c
    if (s.length > 100_000) throw new Error('body too large')
  }
  return JSON.parse(s || '{}')
}

/** the raw body, refusing (null) once it exceeds `max` bytes */
async function readRaw(req: IncomingMessage, max: number): Promise<string | null> {
  const parts: Buffer[] = []
  let n = 0
  for await (const c of req) {
    n += (c as Buffer).length
    if (n > max) return null
    parts.push(c as Buffer)
  }
  return Buffer.concat(parts).toString('utf8')
}

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  })
  res.end(JSON.stringify(body))
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method === 'GET' && url.pathname === '/v1/info') {
      return send(res, 200, { keeper: account.address, dryRun: DRY_RUN, chains: chains.map((c) => ({ chainId: c.chainId, bridge: c.bridge, codeHash: c.codeHash })) })
    }
    if (req.method === 'POST' && (url.pathname === '/v1/bridge/quote' || url.pathname === '/v1/bridge/authorize')) {
      if (quoteLimiter.limited(clientAddress(req, TRUST_PROXY))) return send(res, 429, { error: 'slow down' })
      const body = await readBody(req)
      const r = url.pathname === '/v1/bridge/quote' ? await quoteProxy(body) : await authorizeProxy(body)
      return send(res, r.status, r.body)
    }
    if (req.method === 'POST' && url.pathname === '/v1/swap/rpc') {
      const raw = await readRaw(req, RPC_PROXY_MAX_BODY)
      if (raw === null) return send(res, 413, { error: 'body too large' })
      const client = clientAddress(req, TRUST_PROXY)
      // counted in upstream calls: every call of a batch, plus the further endpoints a failed-over call reached
      const r = await rpcProxy(raw, (calls) => !swapRpcLimiter.limited(client, Date.now(), calls), (extra) => void swapRpcLimiter.limited(client, Date.now(), extra))
      return send(res, r.status, r.body)
    }
    if (url.pathname.startsWith('/v1/swap/')) {
      if (swapLimiter.limited(clientAddress(req, TRUST_PROXY))) return send(res, 429, { error: 'slow down' })
      const r = await swapProxy(req.method ?? 'GET', url, () => readBody(req))
      return send(res, r.status, r.body)
    }
    if (req.method === 'POST' && url.pathname === '/v1/jobs') {
      // a dry-run keeper never forwards / completes: in production a job would just wait until its deadline
      if (DRY_RUN && PRODUCTION) return send(res, 503, { error: 'bridge keeper is in DRY_RUN: jobs are not accepted' })
      // cheap refusals before any work: per-client limits (salted hash, memory only), then the body
      const client = clientAddress(req, TRUST_PROXY)
      if (jobsLimiter.limited(client) || jobsHourLimiter.limited(client)) return send(res, 429, { error: 'slow down' })
      try {
        return send(res, 200, await keeper.submit(await readBody(req), now()))
      } catch (e) {
        if (e instanceof KeeperBusy) return send(res, 503, { error: e.message })
        throw e
      }
    }
    const m = url.pathname.match(/^\/v1\/jobs\/(0x[0-9a-fA-F]{40})$/)
    if (req.method === 'GET' && m) {
      const s = keeper.status(m[1])
      return s ? send(res, 200, s) : send(res, 404, { error: 'unknown job' })
    }
    send(res, 404, { error: 'not found' })
  } catch (e) {
    send(res, 400, { error: safeErr(e) })
  }
}).listen(PORT, () => log(`listening on :${PORT}${DRY_RUN ? ' (dry run)' : ''}, chains`, chains.length))

if (DRY_RUN) {
  // loud and repeated: a keeper left in dry run silently strands every perps transfer
  const warn = () =>
    console.error(`[keeper] WARNING: DRY_RUN=true, nothing is sent${PRODUCTION ? ' and POST /v1/jobs is refused' : ''} (DRY_RUN=false to go live)`)
  warn()
  setInterval(warn, 10 * 60_000).unref()
}
