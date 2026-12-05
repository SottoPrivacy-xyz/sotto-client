/**
 * Sotto indexer. Follows the hub for pools (PoolSet) and every pool for NewCommitment / NewNullifier, and the
 * multi-asset vault (one pool, one tree for every token), stores them in SQLite and serves them over HTTP.
 *
 * PRIVACY RULES (do not break them when adding endpoints):
 *  - Everyone downloads the same data. Wallets fetch ALL commitments + encrypted outputs and ALL nullifiers and
 *    decide locally which notes are theirs and which are spent. No endpoint takes a nullifier, a note, a key or a
 *    shielded address. Responses depend only on the URL, so they are identical for every client and cacheable
 *    (full pages are immutable: CDN / Caddy / the browser can cache them).
 *  - Pages are aligned (`from` is rounded down to a multiple of PAGE), so a request does not reveal exactly how
 *    far a particular wallet has synced.
 *  - No request logging: no IPs, no URLs, no bodies. Only the indexer's own sync progress and errors are logged.
 *  - The post-quantum key directory (pqKeys.ts) is content addressed and looked up by hash-prefix BUCKET (every sender
 *    of a bucket downloads the same keys), so a lookup never names one address. Publishing stores the key only.
 *  - The only endpoints that take a user-linked input are the optional scanner helpers (`/v1/scan/approvals/:owner`
 *    takes a PUBLIC address, `/v1/scan/explain` a transaction the user is about to sign). Both can be computed
 *    client-side with the client library (`scanApprovals`, `explainCall`) against the user's own RPC; ADDRESS_ENDPOINTS=off
 *    disables them.
 *
 * Data API
 *   GET /v1/pools/:pool/commitments?from=N   leaves of the page containing N: { from, page, complete, commitments }
 *   GET /v1/pools/:pool/nullifiers?from=N    spent nullifiers in chain order:   { from, page, complete, nullifiers }
 *   GET /v1/stream                           server-sent events: every new leaf / nullifier, the same stream for all
 *   GET /v1/tokens                           every token seen in the vault / pools (symbol, decimals)
 *   GET /v1/vault                            vault counters;  GET /v1/vault/exits: queued large exits (public data)
 *   GET /v1/pq-keys, GET /v1/pq-keys/bucket/:bits/:bucket, POST /v1/pq-keys   ML-KEM key directory (pqKeys.ts)
 *
 * RPC (@sotto/rpc): INDEXER_RPC_URL or RPC_URL (primary), RPC_FALLBACK_URLS (default
 * the public Kinetiq RPC), INDEXER_RPC_WS_URL or RPC_WS_URL (optional). With a WebSocket the indexer subscribes to
 * its contracts' logs (RPC_WS_SUBSCRIBE=logs) and syncs the moment one arrives, plus every WS_POLL_MS (15 s) as a
 * heartbeat; without one (or while it is down) it polls every POLL_MS (1 s). Either way every pass reads eth_getLogs
 * from the persisted cursor, so a dropped socket or a restart misses nothing. One eth_getLogs per range covers the
 * hub, the vault and every pool. LOG_STEP (blocks per range) defaults to RPC_LOGS_MAX_RANGE (10,000); the transport
 * splits further for endpoints with a smaller cap (public Kinetiq: 1,900).
 */
import { SwrCache, WarmQueue, memeTokenPath } from './memeCache'
import { PqKeyDirectory, PublishLimiter, clientOf } from './pqKeys'
import { fetchImage, hlIconLoader, HL_ICON, ImageCache, FetchBudget, imageHeaders } from './imageProxy'
import { DatabaseSync } from 'node:sqlite'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPublicClient, getAddress, type Address } from 'viem'
import { installConsoleRedaction, rpcSettings, failoverFromSettings, rpcHealth, startStatsLog, statsEveryS, wsStatsDelta, BlockWaker, follow } from '@sotto/rpc'
import { fetchRange, topic0, addresses, syncPass } from './logs'
import { poolAbi, hubAbi, erc20Abi, vaultAbi, vaultExitsAbi, checkToken, checkDomain, scanApprovals, explainCall, montraHolderStats, memeList, memeDetails, memeRisk, simulateTrade, loadPhishingLists, MONTRA, EXPLORER_API, type MemeList } from '@sotto/client'

// --------------------------------------------------------------- config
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
const RPC = rpcSettings(process.env, { service: 'indexer' })
const DEPLOYMENT = resolve(process.env.DEPLOYMENT ?? '../../packages/client/deployments/99901.json')
const DB_PATH = process.env.DB_PATH ?? './indexer.sqlite'
const PORT = Number(process.env.PORT ?? 8081)
const LOG_STEP = process.env.LOG_STEP?.trim() ? BigInt(process.env.LOG_STEP) : RPC.logsMaxRange
const POLL_MS = Number(process.env.POLL_MS || 1000)
/** while the WebSocket subscription is up: heartbeat sync (cursor / SSE freshness, safety net) */
const WS_POLL_MS = Number(process.env.WS_POLL_MS || 15_000)
const MONTRA_API = process.env.MONTRA_API ?? MONTRA.api
const EXPLORER = process.env.EXPLORER_API ?? EXPLORER_API
const ADDRESS_ENDPOINTS = (process.env.ADDRESS_ENDPOINTS ?? 'on') !== 'off'
const MAX_STREAMS = Number(process.env.MAX_STREAMS ?? 5000)
/** post-quantum key directory: on unless PQ_KEYS=off; publishes per client per hour; max keys stored */
const PQ_KEYS = (process.env.PQ_KEYS ?? 'on') !== 'off'
const PQ_PUBLISH_PER_HOUR = Number(process.env.PQ_PUBLISH_PER_HOUR || 20)
const PQ_KEYS_MAX = Number(process.env.PQ_KEYS_MAX || 1_000_000)
const TRUST_PROXY = ['1', 'true', 'yes', 'on'].includes(String(process.env.TRUST_PROXY ?? '').toLowerCase())
/** rows per page of /commitments and /nullifiers. Fixed: it is part of every cache key (client: INDEXER_PAGE) */
const PAGE = 1000

const dep = JSON.parse(readFileSync(DEPLOYMENT, 'utf8'))
const HUB = getAddress(dep.hub)
const VAULT = dep.vault ? getAddress(dep.vault) : undefined
const START = BigInt(dep.deployBlock ?? 0)
const rpc = failoverFromSettings(RPC, (l) => console.error(l), 'indexer')
const client = createPublicClient({ transport: rpc.transport })
const vaultEvents = [...vaultAbi, ...vaultExitsAbi]

// --------------------------------------------------------------- db
const db = new DatabaseSync(DB_PATH)
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS pools (pool TEXT PRIMARY KEY, token TEXT, symbol TEXT, decimals INTEGER, enabled INTEGER);
  CREATE TABLE IF NOT EXISTS commitments (pool TEXT, idx INTEGER, commitment TEXT, enc TEXT, block INTEGER, PRIMARY KEY (pool, idx));
  CREATE TABLE IF NOT EXISTS shield_amounts (pool TEXT, idx INTEGER, amount TEXT, PRIMARY KEY (pool, idx));
  CREATE TABLE IF NOT EXISTS nullifiers (pool TEXT, nullifier TEXT, block INTEGER, PRIMARY KEY (pool, nullifier));
  CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, symbol TEXT, decimals INTEGER, enabled INTEGER, blocked INTEGER);
  CREATE TABLE IF NOT EXISTS exits (id INTEGER PRIMARY KEY, token TEXT, recipient TEXT, amount TEXT, release_at INTEGER,
    stopped INTEGER, done INTEGER, block INTEGER, tx TEXT, stopped_until INTEGER DEFAULT 0);
`)
// v2: transaction hashes (history exports); v3: nullifier sequence numbers (paged download of ALL nullifiers)
for (const [t, c] of [['commitments', 'tx TEXT'], ['nullifiers', 'tx TEXT'], ['nullifiers', 'seq INTEGER'], ['tokens', 'deposits INTEGER DEFAULT 0']]) {
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`) } catch {}
}
{
  // older databases: number the existing nullifiers of each pool in insertion (= chain) order
  const pending = db.prepare('SELECT DISTINCT pool FROM nullifiers WHERE seq IS NULL').all() as { pool: string }[]
  for (const { pool } of pending) {
    const base = Number((db.prepare('SELECT COALESCE(MAX(seq), -1) AS m FROM nullifiers WHERE pool = ?').get(pool) as any).m) + 1
    const rows = db.prepare('SELECT rowid AS r FROM nullifiers WHERE pool = ? AND seq IS NULL ORDER BY block, rowid').all(pool) as { r: number }[]
    const upd = db.prepare('UPDATE nullifiers SET seq = ? WHERE rowid = ?')
    rows.forEach((x, i) => upd.run(base + i, x.r))
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS nullifier_seq ON nullifiers (pool, seq)')
}
const pqKeys = new PqKeyDirectory(db, { maxKeys: PQ_KEYS_MAX })
const pqLimiter = new PublishLimiter(PQ_PUBLISH_PER_HOUR)
const getMeta = db.prepare('SELECT v FROM meta WHERE k = ?')
const setMeta = db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
const upPool = db.prepare(
  'INSERT INTO pools (pool, token, symbol, decimals, enabled) VALUES (?, ?, ?, ?, ?) ON CONFLICT(pool) DO UPDATE SET enabled = excluded.enabled',
)
const insC = db.prepare('INSERT OR IGNORE INTO commitments (pool, idx, commitment, enc, block, tx) VALUES (?, ?, ?, ?, ?, ?)')
const insS = db.prepare('INSERT OR IGNORE INTO shield_amounts (pool, idx, amount) VALUES (?, ?, ?)')
const insN = db.prepare('INSERT OR IGNORE INTO nullifiers (pool, nullifier, block, tx, seq) VALUES (?, ?, ?, ?, ?)')
const allPools = db.prepare('SELECT pool, token, symbol, decimals FROM pools WHERE enabled = 1')
const countC = db.prepare('SELECT COUNT(*) AS n FROM commitments WHERE pool = ?')
const countN = db.prepare('SELECT COUNT(*) AS n FROM nullifiers WHERE pool = ?')
const maxSeq = db.prepare('SELECT COALESCE(MAX(seq), -1) AS m FROM nullifiers WHERE pool = ?')
const pageC = db.prepare(
  'SELECT c.idx, c.commitment, c.enc, s.amount, c.block, c.tx FROM commitments c LEFT JOIN shield_amounts s ON s.pool = c.pool AND s.idx = c.idx WHERE c.pool = ? AND c.idx >= ? AND c.idx < ? ORDER BY c.idx',
)
const pageN = db.prepare('SELECT seq, nullifier, block, tx FROM nullifiers WHERE pool = ? AND seq >= ? AND seq < ? ORDER BY seq')
const getToken = db.prepare('SELECT token FROM tokens WHERE token = ?')
const upToken = db.prepare(
  'INSERT INTO tokens (token, symbol, decimals, enabled, blocked) VALUES (?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET enabled = COALESCE(excluded.enabled, enabled), blocked = COALESCE(excluded.blocked, blocked)',
)
const allTokens = db.prepare('SELECT token, symbol, decimals, enabled, blocked, deposits FROM tokens ORDER BY token')
const countDeposit = db.prepare('UPDATE tokens SET deposits = COALESCE(deposits, 0) + 1 WHERE token = ?')
const insExit = db.prepare('INSERT OR IGNORE INTO exits (id, token, recipient, amount, release_at, stopped, done, block, tx) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)')
const setExit = db.prepare('UPDATE exits SET stopped = COALESCE(?, stopped), done = COALESCE(?, done) WHERE id = ?')
const setExitUntil = db.prepare('UPDATE exits SET stopped_until = ? WHERE id = ?')
const allExits = db.prepare('SELECT id, token, recipient, amount, release_at, stopped, stopped_until, done, block, tx FROM exits ORDER BY id')

const cursor = () => BigInt((getMeta.get('cursor') as { v: string } | undefined)?.v ?? START - 1n)
const nextSeq = new Map<string, number>()
const seqFor = (pool: string) => {
  if (!nextSeq.has(pool)) nextSeq.set(pool, Number((maxSeq.get(pool) as any).m) + 1)
  return nextSeq.get(pool)!
}

// --------------------------------------------------------------- sync
async function tokenMeta(token: Address) {
  try {
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
    ])
    return { symbol, decimals: Number(decimals) }
  } catch {
    return { symbol: '?', decimals: 18 }
  }
}

/** what one sync step added (pushed to every /v1/stream subscriber) */
interface Update {
  commitments: { pool: string; index: number; commitment: string; encryptedOutput: string; shieldAmount?: string; block: number; tx?: string }[]
  nullifiers: { pool: string; seq: number; nullifier: string; block: number; tx?: string }[]
  exits: boolean
}

const enabledPools = () => (allPools.all() as { pool: Address }[]).map((p) => p.pool)
const sources = () => ({ hub: HUB, hubAbi, vault: VAULT, vaultAbi: vaultEvents, pools: enabledPools(), poolAbi })

async function syncRange(from: bigint, to: bigint, request: (a: { method: string; params?: unknown }) => Promise<unknown>): Promise<Update> {
  const up: Update = { commitments: [], nullifiers: [], exits: false }
  // ONE eth_getLogs for hub + vault + pools. Pools registered on the hub in this range are recorded first (a pool
  // can be created and used in one range: fetchRange then also reads the new pool's logs of this range)
  const { logs } = await fetchRange((a) => request(a), sources(), from, to, async (poolLogs) => {
    for (const l of poolLogs) {
      const { token, pool, enabled } = l.args as { token: Address; pool: Address; enabled: boolean }
      const m = await tokenMeta(token)
      upPool.run(getAddress(pool), getAddress(token), m.symbol, m.decimals, enabled ? 1 : 0)
      upToken.run(getAddress(token), m.symbol, m.decimals, null, null)
      console.log(`pool ${m.symbol} ${pool} ${enabled ? 'enabled' : 'disabled'}`)
    }
    if (poolLogs.length) waker.setFilter(wsFilter())
    return enabledPools()
  })
  // token metadata first: network calls stay outside the database transaction
  const meta = new Map<string, { symbol: string; decimals: number }>()
  for (const l of logs) {
    const t = (l.args as any)?.token as Address | undefined
    if (!t || !VAULT || getAddress(l.address) !== VAULT || !/^(Shielded|Unshielded|TokenSet|ExitQueued)$/.test(l.eventName)) continue
    const k = getAddress(t)
    if (!meta.has(k) && !getToken.get(k)) meta.set(k, await tokenMeta(k))
  }
  // a Shielded event is immediately followed (same tx, same pool) by the NewCommitment of the shielded note
  const pendingShield = new Map<string, bigint>()
  db.exec('BEGIN')
  try {
    for (const [k, m] of meta) upToken.run(k, m.symbol, m.decimals, null, null)
    for (const l of logs) {
      const pool = getAddress(l.address)
      const tag = `${l.transactionHash}:${pool}`
      const block = Number(l.blockNumber)
      const tx: string | undefined = l.transactionHash ?? undefined
      const a = l.args as any
      if (l.eventName === 'Shielded') {
        pendingShield.set(tag, a.amount)
        // public deposits per token (anonymity-set hint for wallets); adapter re-shields of swap outputs count too
        if (VAULT && pool === VAULT && a.token) countDeposit.run(getAddress(a.token))
      } else if (l.eventName === 'NewCommitment') {
        const r = insC.run(pool, Number(a.index), a.commitment, a.encryptedOutput, block, tx ?? null)
        const amt = pendingShield.get(tag)
        if (amt !== undefined) {
          insS.run(pool, Number(a.index), amt.toString())
          pendingShield.delete(tag)
        }
        if (r.changes) {
          up.commitments.push({ pool, index: Number(a.index), commitment: a.commitment, encryptedOutput: a.encryptedOutput, shieldAmount: amt?.toString(), block, tx })
        }
      } else if (l.eventName === 'NewNullifier') {
        const n = String(a.nullifier).toLowerCase()
        const seq = seqFor(pool)
        const r = insN.run(pool, n, block, tx ?? null, seq)
        if (r.changes) {
          nextSeq.set(pool, seq + 1)
          up.nullifiers.push({ pool, seq, nullifier: n, block, tx })
        }
      } else if (l.eventName === 'TokenSet') {
        upToken.run(getAddress(a.token), '?', 18, a.enabled ? 1 : 0, a.blocked ? 1 : 0)
      } else if (l.eventName === 'ExitQueued') {
        insExit.run(Number(a.id), getAddress(a.token), getAddress(a.recipient), a.amount.toString(), Number(a.releaseAt), block, tx ?? null)
        up.exits = true
      } else if (l.eventName === 'ExitStopped' || l.eventName === 'ExitResumed') {
        setExit.run(l.eventName === 'ExitStopped' ? 1 : 0, null, Number(a.id))
        if (l.eventName === 'ExitStopped') setExitUntil.run(Number(a.until), Number(a.id))
        up.exits = true
      } else if (l.eventName === 'ExitReleased') {
        setExit.run(null, 1, Number(a.id))
        up.exits = true
      }
    }
    setMeta.run('cursor', to.toString())
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    nextSeq.clear()
    throw e
  }
  return up
}

let head = 0n
let lastSyncAt = 0
/**
 * one pass: from the persisted cursor to the head, LOG_STEP blocks per range (a restart or a dropped socket resumes here).
 * The head and every eth_getLogs of the pass come from ONE endpoint (rpc.pinned(), security review 3 M-10): a lagging
 * fallback can never answer logs for blocks it has not seen while the head came from the primary. A failure of that
 * endpoint aborts the pass; the cursor stays at the last range committed (each one fully served by that endpoint).
 */
async function syncToHead(): Promise<bigint> {
  const r = await syncPass({
    pin: () => rpc.pinned(),
    cursor,
    step: LOG_STEP,
    range: async (from, to, request) => {
      const up = await syncRange(from, to, request)
      publish(up, to)
    },
  })
  if (r.head > head) head = r.head
  lastSyncAt = Date.now()
  return r.cursor
}

const wsFilter = () => ({ address: addresses(sources()), topics: [topic0(sources())] })
const waker = new BlockWaker({
  wsUrl: RPC.wsUrl, mode: RPC.wsSubscribe, filter: wsFilter(), pollMs: POLL_MS, connectedPollMs: WS_POLL_MS,
  minIntervalMs: RPC.wsSubscribe === 'heads' ? POLL_MS : 0, name: 'indexer ws',
})
startStatsLog(rpc, 'indexer', statsEveryS(process.env), undefined, waker.useWs ? wsStatsDelta(() => waker.stats()) : undefined)
function loop() {
  waker.start()
  return follow({ waker, step: () => syncToHead(), onError: (e) => console.error('sync error:', (e as Error).message.split('\n')[0]) })
}

// --------------------------------------------------------------- live stream (SSE): the same bytes for every client
const streams = new Set<ServerResponse>()
function counters() {
  const out: Record<string, { leaves: number; nullifiers: number }> = {}
  for (const p of [...(allPools.all() as any[]).map((x) => x.pool as string), ...(VAULT ? [VAULT] : [])]) {
    out[p] = { leaves: Number((countC.get(p) as any).n), nullifiers: Number((countN.get(p) as any).n) }
  }
  return out
}
function publish(up: Update, block: bigint) {
  if (!streams.size) return
  const msg = !up.commitments.length && !up.nullifiers.length && !up.exits
    ? `event: head\ndata: ${JSON.stringify({ syncedBlock: block.toString() })}\n\n` // freshness heartbeat
    : `event: update\ndata: ${JSON.stringify({ syncedBlock: block.toString(), pools: counters(), ...up })}\n\n`
  for (const s of streams) s.write(msg)
}
setInterval(() => { for (const s of streams) s.write(': keep-alive\n\n') }, 20_000).unref()

// --------------------------------------------------------------- http
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' }
function send(res: ServerResponse, code: number, body: unknown, cache = 'no-store') {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': cache, ...CORS })
  res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
}
/** full pages never change: cache them; the tail page changes with every block */
const pageCache = (complete: boolean) => (complete ? 'public, max-age=86400, immutable' : 'public, max-age=1')

async function readBody(req: IncomingMessage) {
  let s = ''
  for await (const c of req) {
    s += c
    if (s.length > 1_000_000) throw new Error('body too large')
  }
  return JSON.parse(s || '{}')
}

// --------------------------------------------------------------- meme terminal data (cached)
const swr = new SwrCache()
const cache = swr.map
function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>, o: { staleMs?: number } = {}): Promise<T> {
  return swr.get(key, ttlMs, fn, o)
}
const scanOf = (token: Address) => cached(`scan:${token}`, 600_000, () => checkToken(client as any, token))
const WHYPE = dep.WHYPE ? getAddress(dep.WHYPE) : null
/** buy -> transfer -> sell simulation (honeypot + real taxes), mainnet venues only */
const simulationOf = (token: Address) =>
  cached(`sim:${token}`, 300_000, async () =>
    WHYPE && token !== WHYPE ? simulateTrade(client as any, token, { whype: WHYPE, v3Quoter: dep.v3Quoter }) : null)
const linkCache = new Map<string, any>() // funding sources never change: kept for the process lifetime
const holdersOf = (token: Address, supply: bigint, creator?: Address | null) =>
  cached(`holders:${token}`, 60_000, () => memeRisk(token, supply, {
    creator, explorer: EXPLORER, sottoPools: [...poolByToken().values(), ...(VAULT ? [VAULT] : [])],
    links: true, linkCache, nonceOf: (a) => client.getTransactionCount({ address: a }),
    isContract: async (a) => ((await client.getCode({ address: a })) ?? '0x') !== '0x',
    balanceOf: (a) => client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>,
  }))

// public phishing lists (MetaMask + ScamSniffer), refreshed every 6 h
let phishing: Awaited<ReturnType<typeof loadPhishingLists>> | null = null
async function refreshPhishing() {
  try {
    const l = await loadPhishingLists()
    if (l.blocked.size > 0) phishing = l
    console.log('phishing lists', l.sources)
  } catch (e) {
    console.log('phishing lists failed', (e as Error).message)
  }
}
refreshPhishing()
setInterval(refreshPhishing, 6 * 3600_000)
const poolByToken = () => new Map((allPools.all() as any[]).map((p) => [String(p.token).toLowerCase(), p.pool as string]))

const warm = new WarmQueue((token) => memeToken(token as Address), { concurrency: Number(process.env.MEME_WARM_CONCURRENCY ?? 2), maxQueued: 60, everyMs: 5 * 60_000 })

/** token -> upstream image URL, learned from the meme lists (the wallet loads logos through /v1/memes/:token/image) */
const memeImageSources = new Map<string, string>()
const images = new ImageCache()
// new Hyperliquid icon names fetched upstream per minute, in total (review-3 L-4: no request amplification)
const hlIconBudget = new FetchBudget()
function sendImage(res: ServerResponse, img: { type: string; body: Buffer } | null) {
  if (!img) return void res.writeHead(404, { 'cache-control': 'public, max-age=600', ...CORS }).end()
  res.writeHead(200, { ...imageHeaders(img.type), ...CORS })
  res.end(img.body)
}

async function memesPage(list: MemeList, page: number) {
  const l = await cached(`list:${list}:${page}`, 10_000, () => memeList(list, page, { api: MONTRA_API }))
  const pools = poolByToken()
  for (const t of l.tokens) if (t.imageUrl) memeImageSources.set(t.address.toLowerCase(), t.imageUrl)
  if (memeImageSources.size > 20_000) memeImageSources.clear()
  const tokens = await Promise.all(l.tokens.map(async (t) => {
    // verdict only if already scanned; scans for the rest start in the background (first view may show null)
    const key = `scan:${t.address}`
    const hit = cache.get(key)
    let scan: string | null = null
    if (hit) scan = await hit.value.then((r: any) => r.verdict as string).catch(() => null)
    else scanOf(t.address).catch(() => {})
    // warm the detail page of the first page's tokens, a few at a time (WarmQueue bounds the RPC / explorer load)
    if (page === 1 && !swr.has(`meme:${t.address}`, 60_000)) warm.add(t.address)
    // `…Pool` field name: part of the indexer API that deployed clients read, kept unchanged
    return { ...t, lethePool: VAULT ?? pools.get(t.address.toLowerCase()) ?? null, scan }
  }))
  return { ...l, tokens }
}

async function memeToken(token: Address) {
  // an expired entry is served at once (refreshed in the background) for up to 30 min: cold details took 40-57 s
  return cached(`meme:${token}`, 60_000, async () => {
    // the simulation needs neither the details nor the scan: start it with them
    const sim = simulationOf(token).catch((e) => ({ error: (e as Error).message }))
    const [details, scan] = await Promise.all([memeDetails(token, { api: MONTRA_API }).catch(() => null), scanOf(token)])
    const supply = details?.supply ?? BigInt(scan.totalSupply ?? 0)
    const [risk, simulation] = await Promise.all([
      holdersOf(token, supply, details?.creator).catch((e) => ({ error: (e as Error).message })),
      sim,
    ])
    const pools = poolByToken()
    return {
      details: details && { ...details, supply: details.supply.toString(), burned: details.burned.toString() },
      lethePool: VAULT ?? pools.get(token.toLowerCase()) ?? null, scan, risk, simulation,
    }
  }, { staleMs: 30 * 60_000 })
}

const notFound = (res: ServerResponse) => send(res, 404, { error: 'not found' })

createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    const url = new URL(req.url ?? '/', 'http://x')
    const parts = url.pathname.split('/').filter(Boolean)

    if (url.pathname === '/health') {
      return send(res, 200, {
        ok: true, head: head.toString(), cursor: cursor().toString(), lag: (head - cursor()).toString(),
        // seconds since the last completed sync pass (a stuck loop shows here even when lag looks fine)
        syncAgeS: lastSyncAt ? Math.round((Date.now() - lastSyncAt) / 1000) : null,
        rpc: { ...rpcHealth(rpc), ws: waker.stats().ws },
      })
    }

    // ---- live stream of new leaves / nullifiers (identical for every subscriber, takes no parameters)
    if (url.pathname === '/v1/stream') {
      if (streams.size >= MAX_STREAMS) return send(res, 503, { error: 'too many streams, poll /commitments instead' })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', connection: 'keep-alive', ...CORS })
      res.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ syncedBlock: cursor().toString(), pools: counters(), page: PAGE })}\n\n`)
      streams.add(res)
      req.on('close', () => streams.delete(res))
      return
    }

    // ---- Sotto Scanner (free for everyone)
    if (url.pathname.startsWith('/v1/scan/token/')) {
      const token = getAddress(parts[3])
      const report = await scanOf(token)
      const [montra, simulation, holders] = await Promise.all([
        montraHolderStats(token).catch(() => null),
        simulationOf(token).catch((e) => ({ error: (e as Error).message })),
        holdersOf(token, BigInt(report.totalSupply ?? 0)).catch((e) => ({ error: (e as Error).message })),
      ])
      // the simulation's findings (honeypot, taxes) join the static ones and can raise the verdict
      const extra = simulation && 'findings' in simulation ? simulation.findings : []
      const findings = [...report.findings, ...extra]
      const rank = { safe: 0, caution: 1, danger: 2 } as const
      const verdict = findings.reduce((w, f) => (rank[f.level] > rank[w] ? f.level : w), report.verdict)
      return send(res, 200, { ...report, verdict, findings, simulation, holders, montra }, 'public, max-age=60')
    }
    if (url.pathname === '/v1/scan/domain') {
      const r = checkDomain(url.searchParams.get('url') ?? '', phishing?.blocked ?? [], [], phishing?.allowed)
      return send(res, 200, { ...r, lists: phishing ? { ...phishing.sources, loadedAt: phishing.loadedAt } : null })
    }
    // the full phishing lists, so a wallet / extension can check domains locally (nothing sent per visited site)
    if (url.pathname === '/v1/scan/phishing-lists') {
      if (!phishing) return send(res, 503, { error: 'lists not loaded yet' })
      return send(res, 200, { blocked: [...phishing.blocked], allowed: [...(phishing.allowed ?? [])], sources: phishing.sources, loadedAt: phishing.loadedAt }, 'public, max-age=3600')
    }
    // OPTIONAL, takes a public address. Prefer scanApprovals() from the client library against the user's own RPC.
    if (url.pathname.startsWith('/v1/scan/approvals/')) {
      if (!ADDRESS_ENDPOINTS) return notFound(res)
      const owner = getAddress(parts[3])
      const from = BigInt(url.searchParams.get('fromBlock') ?? START.toString())
      return send(res, 200, { owner, approvals: await scanApprovals(client as any, owner, from, LOG_STEP) })
    }
    // OPTIONAL, takes the transaction to explain. explainCall() from the client library does the same locally (pure function).
    if (url.pathname === '/v1/scan/explain' && req.method === 'POST') {
      if (!ADDRESS_ENDPOINTS) return notFound(res)
      const b = await readBody(req)
      return send(res, 200, explainCall({ to: getAddress(b.to), data: b.data, value: b.value ? BigInt(b.value) : 0n }))
    }

    // ---- meme terminal: lists, and per token: Montra stats + scanner + holder distribution + early buyers
    if (url.pathname === '/v1/memes') {
      const list = (url.searchParams.get('list') ?? 'new') as MemeList
      if (!['new', 'trending', 'graduated'].includes(list)) return send(res, 400, { error: 'list = new | trending | graduated' })
      const page = Math.max(1, Math.min(100, Number(url.searchParams.get('page') ?? 1)))
      return send(res, 200, await memesPage(list, page), 'public, max-age=5')
    }
    // token logos for the wallet (imageProxy.ts): the user's browser never contacts the image hosts
    if (parts.length === 4 && parts[0] === 'v1' && parts[1] === 'memes' && parts[3] === 'image') {
      const token = getAddress(parts[2]).toLowerCase()
      const src = memeImageSources.get(token)
      return sendImage(res, src ? await images.get(`m:${token}`, () => fetchImage(src)) : null)
    }
    if (parts.length === 4 && parts[0] === 'v1' && parts[1] === 'icons' && parts[2] === 'hl') {
      const name = decodeURIComponent(parts[3])
      if (!HL_ICON.test(name)) return notFound(res)
      return sendImage(res, await images.get(`hl:${name}`, hlIconLoader(name, hlIconBudget)))
    }
    const memePath = memeTokenPath(parts)
    if (memePath) {
      return send(res, 200, await memeToken(getAddress(memePath)), 'public, max-age=30')
    }

    // ---- post-quantum key directory (pqKeys.ts): bucketed lookups, content-addressed publishing
    if (parts[0] === 'v1' && parts[1] === 'pq-keys') {
      if (!PQ_KEYS) return notFound(res)
      if (parts.length === 2 && req.method === 'GET') return send(res, 200, pqKeys.info(), 'public, max-age=60')
      if (parts.length === 5 && parts[2] === 'bucket' && req.method === 'GET') {
        const bits = Number(parts[3])
        const bucket = Number(parts[4])
        return send(res, 200, { bits, bucket, keys: pqKeys.bucket(bits, bucket) }, 'public, max-age=60')
      }
      if (parts.length === 2 && req.method === 'POST') {
        if (!pqLimiter.allow(clientOf(req, TRUST_PROXY))) return send(res, 429, { error: 'too many keys published, try later' })
        const b = await readBody(req)
        return send(res, 200, pqKeys.publish(b.key))
      }
      return notFound(res)
    }

    // ---- wallet data: everything, for everyone
    if (url.pathname === '/v1/tokens') {
      const tokens = (allTokens.all() as any[]).map((t) => ({
        token: t.token, symbol: t.symbol, decimals: t.decimals, enabled: t.enabled === null ? null : !!t.enabled, blocked: !!t.blocked, deposits: Number(t.deposits ?? 0),
      }))
      return send(res, 200, { tokens }, 'public, max-age=30')
    }
    if (url.pathname === '/v1/vault') {
      if (!VAULT) return send(res, 404, { error: 'no vault in this deployment' })
      return send(res, 200, {
        vault: VAULT, leaves: Number((countC.get(VAULT) as any).n), nullifiers: Number((countN.get(VAULT) as any).n),
        syncedBlock: cursor().toString(), page: PAGE,
      }, 'public, max-age=1')
    }
    if (url.pathname === '/v1/vault/exits') {
      const now = Math.floor(Date.now() / 1000)
      const exits = (allExits.all() as any[]).map((e) => ({
        id: e.id, token: e.token, recipient: e.recipient, amount: e.amount, releaseAt: e.release_at,
        // a guardian stop expires on its own (STOP_MAX = 24 h)
        stopped: !!e.stopped && now < Number(e.stopped_until ?? 0), stoppedUntil: Number(e.stopped_until ?? 0),
        done: !!e.done, block: e.block, tx: e.tx ?? undefined,
      }))
      return send(res, 200, { exits, syncedBlock: cursor().toString() }, 'public, max-age=5')
    }
    if (url.pathname === '/v1/pools') {
      const pools = (allPools.all() as any[]).map((p) => ({ ...p, leaves: Number((countC.get(p.pool) as any).n) }))
      return send(res, 200, { pools, syncedBlock: cursor().toString() }, 'public, max-age=5')
    }
    if (parts[0] === 'v1' && parts[1] === 'pools' && parts[2] && req.method === 'GET') {
      const pool = getAddress(parts[2])
      const from = Math.floor(Math.max(0, Number(url.searchParams.get('from') ?? 0) || 0) / PAGE) * PAGE
      if (parts[3] === 'commitments') {
        const rows = pageC.all(pool, from, from + PAGE) as any[]
        const complete = rows.length === PAGE
        return send(res, 200, {
          from, page: PAGE, complete,
          commitments: rows.map((r) => ({ index: r.idx, commitment: r.commitment, encryptedOutput: r.enc, shieldAmount: r.amount ?? undefined, block: r.block, tx: r.tx ?? undefined })),
          ...(complete ? {} : { syncedBlock: cursor().toString() }),
        }, pageCache(complete))
      }
      if (parts[3] === 'nullifiers') {
        const rows = pageN.all(pool, from, from + PAGE) as any[]
        const complete = rows.length === PAGE
        return send(res, 200, {
          from, page: PAGE, complete,
          nullifiers: rows.map((r) => ({ seq: r.seq, nullifier: r.nullifier, block: r.block, tx: r.tx ?? undefined })),
          ...(complete ? {} : { syncedBlock: cursor().toString() }),
        }, pageCache(complete))
      }
    }
    // removed on purpose: POST /v1/pools/:pool/spent and POST /v1/pools/:pool/nullifiers (they told the server which
    // nullifiers belong to one user). Download /nullifiers and check locally.
    if (parts[0] === 'v1' && parts[1] === 'pools' && (parts[3] === 'spent' || parts[3] === 'nullifiers') && req.method === 'POST') {
      return send(res, 410, { error: 'removed for privacy: download GET /v1/pools/:pool/nullifiers and check locally (client >= this version)' })
    }
    notFound(res)
  } catch (e) {
    send(res, 400, { error: (e as Error).message })
  }
}).listen(PORT, () => console.log(`sotto indexer on :${PORT}, hub ${HUB}, vault ${VAULT ?? '-'}, from block ${START}, rpc ${rpc.endpoints().map((e) => `${e.label} ${e.url}`).join(', ')}, ws ${waker.stats().url ?? 'off'} (${waker.stats().mode}), ${LOG_STEP} blocks per range`))

loop()
