/**
 * HTTP clients for the Sotto indexer and relayer.
 *
 * Privacy model: the indexer never learns which notes, nullifiers, keys or addresses belong to a user. Every client
 * downloads the SAME data (all commitments + encrypted outputs, all nullifiers, all tokens) in aligned, cacheable
 * pages, and every check ("is my note spent?", "which tokens do I hold?") runs locally. `spent()` and
 * `nullifierSpends()` keep their old signatures but no longer send nullifiers anywhere.
 *
 * Runs in browsers, MV3 service workers and node: only `fetch`, no DOM / window / EventSource. Pass `fetch` to route
 * requests through your own transport (an onion service, an OHTTP relay, a proxy)
 */
import type { ExtData, ProofArgs } from './transaction'
import type { VaultExtData, VaultProofArgs } from './vaultTx'
import { pqBucketBits, pqBucketOf, pqKeyHash, sameBytes, MLKEM768_PUBLIC_KEY_BYTES } from './pq'
import { bytesToHex, hexToBytes } from './utils'

export interface IndexedCommitment {
  index: number
  commitment: string
  encryptedOutput: string
  /** set for proofless shields: the public deposited amount */
  shieldAmount?: string
  /** block and transaction that created the leaf (tx may be missing on databases indexed before v2) */
  block?: number
  tx?: string
}

export interface IndexedNullifier {
  /** position in the pool's nullifier stream (0, 1, 2 ... in chain order) */
  seq: number
  nullifier: string
  block: number
  tx?: string
}

export interface PoolInfo {
  pool: `0x${string}`
  token: `0x${string}`
  symbol: string
  decimals: number
  leaves: number
}

export interface TokenInfo {
  token: `0x${string}`
  symbol: string
  decimals: number
  enabled: boolean | null
  blocked: boolean
  /** number of public deposits of this token into the vault (anonymity hint) */
  deposits?: number
}

export interface QueuedExit {
  id: number
  token: `0x${string}`
  recipient: `0x${string}`
  amount: string
  releaseAt: number
  /** held by the guardian right now (a stop expires on its own at `stoppedUntil`) */
  stopped: boolean
  /** unix seconds; 0 = never stopped. A stop holds an exit at most 24 h and only once */
  stoppedUntil: number
  done: boolean
  block: number
  tx?: string
}

/** one push from /v1/stream: what the indexer just added (the same message goes to every subscriber) */
export interface StreamUpdate {
  syncedBlock: string
  pools?: Record<string, { leaves: number; nullifiers: number }>
  commitments?: (IndexedCommitment & { pool: string })[]
  nullifiers?: (IndexedNullifier & { pool: string })[]
  exits?: boolean
}

export interface ClientOptions {
  /** custom transport (Tor / OHTTP / proxy). Defaults to globalThis.fetch */
  fetch?: typeof fetch
  /** extra headers (e.g. an API key of a self-hosted proxy). Never put user data here. */
  headers?: Record<string, string>
  /**
   * a read without a complete answer after this time fails (default: no limit). Not for submissions and the wait for an
   * inclusion, which have limits of their own
   */
  timeoutMs?: number
  /**
   * relayer: a submission without a word that it was sent after this time fails (it may still be sent; default: no limit,
   * except for calls with limits of their own)
   */
  answerMs?: number
}

/** page size of the indexer's /commitments and /nullifiers (fixed by the server) */
export const INDEXER_PAGE = 1000

const j = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x))

/** `ask`, or the error `late` after `ms`: the body of the answer counts too, and a custom fetch may ignore the signal */
export async function bounded<T>(ask: (signal: AbortSignal) => Promise<T>, ms: number, late: string): Promise<T> {
  const c = new AbortController()
  let t: ReturnType<typeof setTimeout> | undefined
  const end = new Promise<never>((_, no) => {
    t = setTimeout(() => {
      no(new Error(late))
      c.abort()
    }, ms)
  })
  try {
    return await Promise.race([ask(c.signal), end])
  } finally {
    clearTimeout(t)
  }
}

/** Indexer: serves every commitment, encrypted note and nullifier to everyone. It never learns which are yours. */
export class IndexerClient {
  private readonly f: typeof fetch
  private readonly headers: Record<string, string>
  /** local copy of each pool's nullifier stream (downloaded once, then incrementally) */
  private nulls = new Map<string, { rows: IndexedNullifier[]; byValue: Map<string, IndexedNullifier> }>()

  private readonly timeoutMs?: number

  constructor(readonly url: string, o: ClientOptions = {}) {
    this.f = o.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a))
    this.headers = o.headers ?? {}
    this.timeoutMs = o.timeoutMs
  }

  async pools(): Promise<PoolInfo[]> {
    return (await this.get('/v1/pools')).pools
  }

  /** every token the indexer has seen (symbol, decimals): look tokens up locally instead of asking an RPC */
  async tokens(): Promise<TokenInfo[]> {
    return (await this.get('/v1/tokens')).tokens
  }

  async vault(): Promise<{ vault: string; leaves: number; nullifiers: number; syncedBlock: string }> {
    return this.get('/v1/vault')
  }

  /** every queued large exit of the vault (public data; filter for your recipients locally) */
  async exits(): Promise<QueuedExit[]> {
    return (await this.get('/v1/vault/exits')).exits
  }

  /** all leaves from index `from` on (pages are aligned on the server; rows before `from` are dropped here) */
  async commitments(pool: string, from = 0): Promise<IndexedCommitment[]> {
    const out: IndexedCommitment[] = []
    for (let page = Math.floor(from / INDEXER_PAGE) * INDEXER_PAGE; ; page += INDEXER_PAGE) {
      const r = await this.get(`/v1/pools/${pool}/commitments?from=${page}`)
      for (const c of r.commitments as IndexedCommitment[]) if (c.index === from + out.length) out.push(c)
      if (!r.complete) return out
    }
  }

  /** the leaves from index `from` to the end of its page (pages are aligned on the server); `complete`: more may follow */
  async commitmentsPage(pool: string, from: number): Promise<{ rows: IndexedCommitment[]; complete: boolean }> {
    const r = await this.get(`/v1/pools/${pool}/commitments?from=${Math.floor(from / INDEXER_PAGE) * INDEXER_PAGE}`)
    return { rows: (r.commitments as IndexedCommitment[]).filter((c) => c.index >= from), complete: !!r.complete }
  }

  /** all nullifiers spent in `pool` from stream position `from` on */
  async nullifiers(pool: string, from = 0): Promise<IndexedNullifier[]> {
    const out: IndexedNullifier[] = []
    for (let page = Math.floor(from / INDEXER_PAGE) * INDEXER_PAGE; ; page += INDEXER_PAGE) {
      const r = await this.get(`/v1/pools/${pool}/nullifiers?from=${page}`)
      for (const n of r.nullifiers as IndexedNullifier[]) if (n.seq === from + out.length) out.push(n)
      if (!r.complete) return out
    }
  }

  private setOf(k: string) {
    let s = this.nulls.get(k)
    if (!s) this.nulls.set(k, (s = { rows: [] as IndexedNullifier[], byValue: new Map<string, IndexedNullifier>() }))
    return s
  }

  /**
   * bring the local nullifier set of `pool` up to date (downloads only what is new). `verify`: the local set came from
   * a device cache: the download starts one row earlier and that row must be the local last one, else the set is
   * downloaded again from the start (another indexer history).
   */
  async syncNullifiers(pool: string, o: { verify?: boolean } = {}): Promise<number> {
    const k = pool.toLowerCase()
    const s = this.setOf(k)
    if (o.verify && s.rows.length) {
      const got = await this.nullifiers(pool, s.rows.length - 1)
      if (got[0]?.nullifier.toLowerCase() === s.rows[s.rows.length - 1].nullifier.toLowerCase()) {
        this.addNullifiers(pool, got.slice(1))
        return s.rows.length
      }
      this.resetNullifiers(pool)
    }
    this.addNullifiers(pool, await this.nullifiers(pool, s.rows.length))
    return s.rows.length
  }

  /** the contiguous local nullifier stream of `pool` (lower-case hex, stream order), e.g. for a device cache */
  nullifierValues(pool: string): string[] {
    return this.setOf(pool.toLowerCase()).rows.map((n) => n.nullifier.toLowerCase())
  }

  /**
   * start the local set of `pool` from a device cache (`values` in stream order). Only into an empty stream (nullifiers
   * marked spent locally are kept). Block / tx of these rows are unknown (0 / none).
   */
  restoreNullifiers(pool: string, values: string[]): boolean {
    const s = this.setOf(pool.toLowerCase())
    if (s.rows.length) return false
    this.addNullifiers(pool, values.map((nullifier, seq) => ({ seq, nullifier, block: 0 })))
    return true
  }

  /** forget the local stream of `pool` (local marks of the wallet's own spends are kept) */
  resetNullifiers(pool: string) {
    const s = this.setOf(pool.toLowerCase())
    for (const n of s.rows) if (s.byValue.get(n.nullifier.toLowerCase()) === n) s.byValue.delete(n.nullifier.toLowerCase())
    s.rows = []
  }

  /** add nullifiers learned elsewhere (the live stream, a receipt): only contiguous rows are taken */
  addNullifiers(pool: string, rows: IndexedNullifier[]) {
    const k = pool.toLowerCase()
    const s = this.setOf(k)
    for (const n of rows) {
      if (n.seq !== s.rows.length) continue
      s.rows.push(n)
      s.byValue.set(n.nullifier.toLowerCase(), n)
    }
  }

  /** take back a local mark that came from transaction `tx` (what the indexer served stays) */
  unmarkSpentLocally(pool: string, nullifiers: string[], tx: string) {
    const s = this.setOf(pool.toLowerCase())
    for (const n of nullifiers) {
      const r = s.byValue.get(n.toLowerCase())
      if (r?.seq === -1 && r.tx === tx) s.byValue.delete(n.toLowerCase())
    }
  }

  /** mark nullifiers as spent locally right after our own transaction (before the indexer has seen it) */
  markSpentLocally(pool: string, nullifiers: string[], block = 0, tx?: string) {
    const k = pool.toLowerCase()
    const s = this.setOf(k)
    for (const n of nullifiers) {
      const v = n.toLowerCase()
      if (!s.byValue.has(v)) s.byValue.set(v, { seq: -1, nullifier: v, block, tx })
    }
  }

  /** spent status from the local set only (no network: call syncNullifiers first) */
  spentLocal(pool: string, nullifiers: string[]): boolean[] {
    const s = this.setOf(pool.toLowerCase())
    return nullifiers.map((n) => s.byValue.has(n.toLowerCase()))
  }

  /** Is each nullifier spent? Checked against the locally synced set: nothing about them is sent. */
  async spent(pool: string, nullifiers: string[]): Promise<boolean[]> {
    await this.syncNullifiers(pool)
    const s = this.nulls.get(pool.toLowerCase())!
    return nullifiers.map((n) => s.byValue.has(n.toLowerCase()))
  }

  /** where each nullifier was spent: { block, tx } or null if unspent (local lookup) */
  async nullifierSpends(pool: string, nullifiers: string[]): Promise<({ block: number; tx: string | null } | null)[]> {
    await this.syncNullifiers(pool)
    const s = this.nulls.get(pool.toLowerCase())!
    return nullifiers.map((n) => {
      const r = s.byValue.get(n.toLowerCase())
      return r ? { block: r.block, tx: r.tx ?? null } : null
    })
  }

  /**
   * where each nullifier was spent, WITH its transaction where the indexer knows it: rows restored from a device cache
   * carry none, so their pages (the same for everyone) are read again, once per page. null = unspent.
   */
  async nullifierTxs(pool: string, nullifiers: string[]): Promise<({ block: number; tx: string | null } | null)[]> {
    await this.syncNullifiers(pool)
    const s = this.setOf(pool.toLowerCase())
    const pages = new Map<number, Promise<IndexedNullifier[]>>()
    const page = (seq: number) => {
      const p = Math.floor(seq / INDEXER_PAGE) * INDEXER_PAGE
      if (!pages.has(p)) pages.set(p, this.get(`/v1/pools/${pool}/nullifiers?from=${p}`).then((r) => r.nullifiers as IndexedNullifier[]))
      return pages.get(p)!
    }
    return Promise.all(nullifiers.map(async (n) => {
      const r = s.byValue.get(n.toLowerCase())
      if (!r) return null
      if (!r.tx && r.seq >= 0) {
        const hit = (await page(r.seq)).find((x) => x.nullifier.toLowerCase() === r.nullifier.toLowerCase())
        if (hit?.tx) {
          r.tx = hit.tx
          if (!r.block) r.block = hit.block
        }
      }
      return { block: r.block, tx: r.tx ?? null }
    }))
  }

  /** the block and transaction that created each leaf (`indexes`), read from the indexer's pages (once per page) */
  async commitmentTxs(pool: string, indexes: number[]): Promise<Map<number, { block: number | null; tx: string | null }>> {
    const pages = new Map<number, Promise<IndexedCommitment[]>>()
    const out = new Map<number, { block: number | null; tx: string | null }>()
    await Promise.all(indexes.map(async (i) => {
      const p = Math.floor(i / INDEXER_PAGE) * INDEXER_PAGE
      if (!pages.has(p)) pages.set(p, this.get(`/v1/pools/${pool}/commitments?from=${p}`).then((r) => r.commitments as IndexedCommitment[]))
      const row = (await pages.get(p)!).find((c) => c.index === i)
      out.set(i, { block: row?.block ?? null, tx: row?.tx ?? null })
    }))
    return out
  }

  /**
   * The transaction that spent the first spent one of `nullifiers` (as the indexer says: check its receipt), or null when
   * none is spent. Rows restored from a device cache have no transaction: their page (the same for everyone) is read again.
   */
  async spentBy(pool: string, nullifiers: string[]): Promise<{ nullifier: string; tx: string | null } | null> {
    await this.syncNullifiers(pool)
    const s = this.setOf(pool.toLowerCase())
    const hit = nullifiers.map((n) => s.byValue.get(n.toLowerCase())).find((r) => r !== undefined)
    if (!hit) return null
    if (!hit.tx && hit.seq >= 0) {
      const r = await this.get(`/v1/pools/${pool}/nullifiers?from=${Math.floor(hit.seq / INDEXER_PAGE) * INDEXER_PAGE}`)
      hit.tx = (r.nullifiers as IndexedNullifier[]).find((n) => n.nullifier.toLowerCase() === hit.nullifier.toLowerCase())?.tx
    }
    return { nullifier: hit.nullifier, tx: hit.tx ?? null }
  }

  /** Meme terminal: a page of New / Trending / Graduated (Montra), with Sotto pool + scanner verdict per token */
  async memes(list: 'new' | 'trending' | 'graduated' = 'new', page = 1) {
    return this.get(`/v1/memes?list=${list}&page=${page}`)
  }

  /** Meme terminal: Montra stats, scanner report, holder distribution (bubble map) and early buyers for a token */
  async meme(token: string) {
    return this.get(`/v1/memes/${token}`)
  }

  /** public phishing lists, to check domains locally (an extension should not send every visited site anywhere) */
  async phishingLists(): Promise<{ blocked: string[]; allowed: string[]; loadedAt?: string }> {
    return this.get('/v1/scan/phishing-lists')
  }

  /**
   * Live stream of new leaves and nullifiers (server-sent events over fetch, so it also works in MV3 service workers
   * where EventSource does not exist). The stream takes no parameters: every subscriber gets the same bytes.
   * Reconnects by itself; call close() to stop.
   */
  stream(onUpdate: (u: StreamUpdate, event: 'hello' | 'update' | 'head') => void, o: { onError?: (e: unknown) => void; retryMs?: number } = {}) {
    let closed = false
    let ctrl: AbortController | null = null
    const run = async () => {
      while (!closed) {
        try {
          ctrl = new AbortController()
          const r = await this.f(this.url + '/v1/stream', { headers: { accept: 'text/event-stream', ...this.headers }, signal: ctrl.signal })
          if (!r.ok || !r.body) throw new Error(`indexer stream ${r.status}`)
          const reader = r.body.getReader()
          const dec = new TextDecoder()
          let buf = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buf += dec.decode(value, { stream: true })
            let i: number
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i)
              buf = buf.slice(i + 2)
              let event = 'message'
              let data = ''
              for (const line of block.split('\n')) {
                if (line.startsWith('event:')) event = line.slice(6).trim()
                else if (line.startsWith('data:')) data += line.slice(5).trim()
              }
              if (data && (event === 'hello' || event === 'update' || event === 'head')) onUpdate(JSON.parse(data), event)
            }
          }
        } catch (e) {
          if (closed) return
          o.onError?.(e)
        }
        if (!closed) await new Promise((r) => setTimeout(r, o.retryMs ?? 2000))
      }
    }
    void run()
    return {
      close() {
        closed = true
        ctrl?.abort()
      },
    }
  }

  // ----------------------------------------------------------------- post-quantum key directory (pq.ts)

  private pqKeys = new Map<string, Uint8Array>()

  /** number of ML-KEM keys in the directory (sets the bucket size of a lookup) */
  async pqKeyCount(): Promise<number> {
    return Number((await this.get('/v1/pq-keys')).count)
  }

  /**
   * The ML-KEM-768 public key whose SHA3-256 is `keyHash` (a `sotto2` address's last part). Downloads the whole bucket
   * of keys sharing the hash's first pqBucketBits(count) bits (the same URL for every sender of that bucket) and picks
   * the match locally, so the indexer does not learn which address is paid. Only a key hashing to `keyHash` is
   * returned (the directory cannot substitute one); throws if none does (not published, or withheld).
   */
  async pqKey(keyHash: Uint8Array): Promise<Uint8Array> {
    const id = bytesToHex(keyHash)
    const hit = this.pqKeys.get(id)
    if (hit) return hit
    const bits = pqBucketBits(await this.pqKeyCount())
    const r = await this.get(`/v1/pq-keys/bucket/${bits}/${pqBucketOf(keyHash, bits)}`)
    for (const k of (r.keys ?? []) as string[]) {
      if (typeof k !== 'string' || k.length !== 2 + 2 * MLKEM768_PUBLIC_KEY_BYTES) continue
      const pk = hexToBytes(k)
      if (sameBytes(pqKeyHash(pk), keyHash)) {
        this.pqKeys.set(id, pk)
        return pk
      }
    }
    throw new Error("the recipient's post-quantum key is not in the key directory: they must open their wallet once to publish it (or send to their sotto1 address)")
  }

  /**
   * Publish an ML-KEM-768 public key (content addressed: anyone may publish any key, it is checked by its hash).
   * An HTTP request, never a transaction: no public wallet is linked to it. Route it through `fetch` (Tor / OHTTP)
   * to hide the IP from the indexer.
   */
  async publishPqKey(publicKey: Uint8Array): Promise<{ hash: string; added: boolean }> {
    const r = await this.f(this.url + '/v1/pq-keys', {
      method: 'POST', headers: { 'content-type': 'application/json', ...this.headers }, body: JSON.stringify({ key: bytesToHex(publicKey) }),
    })
    if (!r.ok) throw new Error(`indexer ${r.status}: ${await r.text()}`)
    return r.json()
  }

  private async get(path: string) {
    const ask = async (signal?: AbortSignal) => {
      const r = await this.f(this.url + path, { headers: this.headers, ...(signal ? { signal } : {}) })
      if (!r.ok) throw new Error(`indexer ${r.status}: ${await r.text()}`)
      return r.json()
    }
    return this.timeoutMs ? bounded(ask, this.timeoutMs, `indexer: no answer in ${this.timeoutMs / 1000} s (timeout)`) : ask()
  }
}

export interface RelayerQuote {
  relayer: `0x${string}`
  pool: `0x${string}`
  fee: string // in pool token units
  validForSeconds: number
}

/** `withdraw_gas`: a withdrawal whose fee also pays a small native HYPE "gas drop" to the (fresh) recipient */
export type VaultKind = 'transfer' | 'withdraw' | 'withdraw_gas' | 'swap' | 'ticket'

export interface RelayerVaultQuote {
  relayer: `0x${string}`
  vault: `0x${string}`
  token: `0x${string}`
  fee: string // in `token` units
  validForSeconds: number
}

/** the relayer's fee table: fees[kind][token] in token units, bucketed (the same numbers for every wallet) */
export interface RelayerFeeTable {
  relayer: `0x${string}`
  vault: `0x${string}` | null
  chainId: number
  fees: Record<VaultKind, Record<string, string>>
  /** wei of native HYPE a `withdraw_gas` withdrawal delivers to its recipient (the same for everybody) */
  gasDrop?: string
  validForSeconds: number
}

export interface RelayerStatus {
  status: 'pending' | 'success' | 'reverted'
  blockNumber?: string
  /** logs of the included transaction (vault / pool events), so the wallet can update its tree without the indexer */
  logs?: { address: string; topics: string[]; data: string; logIndex?: number }[]
}

/** the relayer's own stage timings of a streamed submit */
export interface RelayerStreamTimings {
  checkMs?: number
  simMs?: number
  sendMs?: number
  includeMs?: number
  totalMs?: number
}

/** inclusion of a submitted transaction: from the relayer's stream (`via: 'stream'`) or its long poll (`'poll'`) */
export interface RelayerInclusion extends RelayerStatus {
  timings?: RelayerStreamTimings
  via: 'stream' | 'poll'
}

/**
 * A submit whose transaction the relayer has sent (hash known). `inclusion()` resolves when it is included: straight
 * from the same HTTP response when the relayer streams (`streamed`), else (old relayer, `pending` after 30 s, a cut
 * stream) through the status long poll `wait()`.
 */
export interface RelayerSubmitted {
  hash: `0x${string}`
  gasDrop?: string
  /** relayer timings up to the send (checkMs / simMs / sendMs); streamed relayers only */
  timings?: RelayerStreamTimings
  streamed: boolean
  inclusion(timeoutMs?: number): Promise<RelayerInclusion>
}

/** a streamed submit silent this long after 'sent' falls back to the status long poll (the relayer says 'pending' at 30 s) */
const STREAM_SILENCE_MS = 35_000
/** a status long poll may take this much longer than it was asked to wait */
const STATUS_GRACE_MS = 10_000

/** what a relay submit answers: the old `{ hash }` (inclusion by long poll) or a RelayerSubmitted (streamed) */
export interface SubmitAnswer {
  hash: `0x${string}`
  gasDrop?: string
  timings?: RelayerStreamTimings
  inclusion?: (timeoutMs?: number) => Promise<RelayerInclusion>
}

/** NDJSON objects from a fetch body (browsers, node >= 18, MV3 service workers: only ReadableStream + TextDecoder) */
async function* ndjson(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<any> {
  const reader = body.getReader()
  signal?.addEventListener('abort', () => void reader.cancel().catch(() => {}))
  const dec = new TextDecoder()
  let buf = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        try {
          yield JSON.parse(line)
        } catch {}
      }
    }
    const last = (buf + dec.decode()).trim()
    if (last) {
      try {
        yield JSON.parse(last)
      } catch {}
    }
  } finally {
    // stopped early ('pending', an error): drop the rest of the body (a no-op after the end)
    reader.cancel().catch(() => {})
  }
}

/**
 * The relayer refuses these notes for a while because a transaction spending them reverted on-chain (HTTP 409, code
 * NOTES_COOLDOWN; escalating: 15 min, then 24 h, then until spent). Do not retry before `retryAfter`; then re-quote.
 */
export class RelayerCooldownError extends Error {
  readonly code = 'NOTES_COOLDOWN'
  /** unix seconds */
  readonly retryAfter: number
  constructor(retryAfter: number, detail?: string) {
    super(`temporarily refused after a failed attempt; retry after ${new Date(retryAfter * 1000).toLocaleTimeString()}${detail ? ` (${detail})` : ''}`)
    this.name = 'RelayerCooldownError'
    this.retryAfter = retryAfter
  }
}

export const isRelayerCooldown = (e: unknown): e is RelayerCooldownError =>
  e instanceof RelayerCooldownError || (e as { code?: unknown })?.code === 'NOTES_COOLDOWN'

/** a relayer error response as an Error (NOTES_COOLDOWN as RelayerCooldownError) */
async function relayerError(r: Response): Promise<Error> {
  const text = await r.text()
  try {
    const b = JSON.parse(text)
    if (b?.code === 'NOTES_COOLDOWN' && Number.isFinite(Number(b.retryAfter))) {
      return new RelayerCooldownError(Number(b.retryAfter), 'a transaction spending these notes reverted on-chain')
    }
  } catch {}
  return new Error(`relayer ${r.status}: ${text}`)
}

/** Relayer: submits your proof from its own address and pays gas; its fee comes out of the shielded inputs. */
/**
 * Content type of the JSON bodies POSTed to the relayer. text/plain is a CORS "simple" request: a browser (site
 * wallet worker, page) sends it without a preflight OPTIONS, which would cost one more round trip to the server at
 * the click (~0.27 s from Europe to the relayer). The relayer parses the body as JSON whatever the type says.
 */
export const RELAYER_POST_TYPE = 'text/plain;charset=UTF-8'

export class RelayerClient {
  private readonly f: typeof fetch
  private readonly headers: Record<string, string>
  private table?: { at: number; v: RelayerFeeTable }
  private readonly timeoutMs?: number
  private readonly answerMs?: number

  constructor(readonly url: string, o: ClientOptions = {}) {
    this.timeoutMs = o.timeoutMs
    this.answerMs = o.answerMs
    this.f = o.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a))
    this.headers = o.headers ?? {}
  }

  async info(): Promise<{ relayer: `0x${string}`; chainId: number; hub: string; vault: string | null; gasBalance: string }> {
    return this.get('/v1/info')
  }

  async quote(pool: string, kind: 'transfer' | 'withdraw' | 'swap' | 'swap_new_pool' = 'withdraw'): Promise<RelayerQuote> {
    return this.get(`/v1/quote?pool=${pool}&kind=${kind}`)
  }

  async submit(pool: string, args: ProofArgs, extData: ExtData): Promise<{ hash: `0x${string}` }> {
    return this.post('/v1/transact', { pool, proof: args, extData })
  }

  /** forget the cached fee table (the next fees() / quoteVault() asks the relayer again) */
  dropFeeCache() {
    this.table = undefined
  }

  /** vault fee table for WHYPE / USDC and every kind (cached 15 s). Asking for it reveals nothing about you. */
  async fees(): Promise<RelayerFeeTable> {
    if (this.table && Date.now() - this.table.at < 15_000) return this.table.v
    const v = (await this.get('/v1/vault/fees')) as RelayerFeeTable
    this.table = { at: Date.now(), v }
    return v
  }

  /**
   * vault: relayer fee for `kind`, in units of `token`. WHYPE / USDC come from the shared fee table; other tokens are
   * quoted one by one, which tells the relayer the token, so the wallet only does that when the transaction names
   * the token anyway (fee paid from the main notes).
   */
  async quoteVault(token: string, kind: VaultKind = 'withdraw'): Promise<RelayerVaultQuote> {
    try {
      const t = await this.fees()
      const row = t.fees[kind] ?? {}
      const hit = Object.entries(row).find(([k]) => k.toLowerCase() === token.toLowerCase())
      if (hit && t.vault) return { relayer: t.relayer, vault: t.vault, token: token as `0x${string}`, fee: hit[1], validForSeconds: t.validForSeconds }
    } catch {}
    return this.get(`/v1/vault/quote?token=${token}&kind=${kind}`)
  }

  /** `gasDrop`: a withdrawal to a fresh address whose fee was quoted as `withdraw_gas` (see the relayer) */
  async submitVault(args: VaultProofArgs, extData: VaultExtData, o: { gasDrop?: boolean } = {}): Promise<{ hash: `0x${string}`; gasDrop?: string }> {
    return this.post('/v1/vault/transact', o.gasDrop ? { proof: args, extData, gasDrop: true } : { proof: args, extData })
  }

  /** pre-proved trade ticket + its signed click-time order */
  async submitTicket(args: VaultProofArgs, extData: VaultExtData, order: unknown, signature: `0x${string}`): Promise<{ hash: `0x${string}` }> {
    return this.post('/v1/vault/ticket', { proof: args, extData, order, signature })
  }

  /**
   * submitVault with a streamed answer (`?stream=1`): resolves as soon as the relayer has SENT the transaction, and
   * the returned `inclusion()` resolves at inclusion from the same response (no second round trip for a status
   * poll). Errors before the send are thrown exactly like submitVault (HTTP status + JSON body, NOTES_COOLDOWN as
   * RelayerCooldownError). An older relayer answers plain JSON: then `inclusion()` is the long poll `wait()`.
   * `timeoutMs`: give up when it has not said 'sent' by then (it may still send it); default: no limit.
   */
  async submitVaultStream(args: VaultProofArgs, extData: VaultExtData, o: { gasDrop?: boolean; timeoutMs?: number } = {}): Promise<RelayerSubmitted> {
    return this.postStream('/v1/vault/transact', o.gasDrop ? { proof: args, extData, gasDrop: true } : { proof: args, extData }, o.timeoutMs)
  }

  /** submitTicket with a streamed answer (see submitVaultStream) */
  async submitTicketStream(args: VaultProofArgs, extData: VaultExtData, order: unknown, signature: `0x${string}`, o: { timeoutMs?: number } = {}): Promise<RelayerSubmitted> {
    return this.postStream('/v1/vault/ticket', { proof: args, extData, order, signature }, o.timeoutMs)
  }

  /**
   * Keep the HTTP keep-alive connection to the relayer open (TLS + TCP set up before the click): one cheap GET of the
   * shared fee table (cached by the relayer, the same bytes for everyone; it also refreshes the local fee cache).
   * Never throws. Call it when a trade / send screen opens and on a timer (~every 20-30 s) while it is open.
   */
  async warm(): Promise<void> {
    try {
      const r = await this.f(this.url + '/v1/vault/fees', { headers: this.headers })
      if (!r.ok) {
        await r.text().catch(() => {})
        return
      }
      const v = (await r.json()) as RelayerFeeTable
      if (v && typeof v === 'object' && v.fees) this.table = { at: Date.now(), v }
    } catch {}
  }

  /** the fee table if one was fetched within the cache time (no network), else undefined */
  cachedFees(): RelayerFeeTable | undefined {
    return this.table && Date.now() - this.table.at < 15_000 ? this.table.v : undefined
  }

  private async postStream(path: string, body: unknown, timeoutMs = this.answerMs): Promise<RelayerSubmitted> {
    if (!timeoutMs) return this.openStream(path, body)
    // the message must not read like a refusal: nobody knows whether it was sent
    return bounded((signal) => this.openStream(path, body, signal), timeoutMs, `no answer: the submission got none within ${timeoutMs / 1000} s (timeout)`)
  }

  private async openStream(path: string, body: unknown, signal?: AbortSignal): Promise<RelayerSubmitted> {
    const r = await this.f(this.url + path + '?stream=1', {
      method: 'POST',
      headers: { 'content-type': RELAYER_POST_TYPE, accept: 'application/x-ndjson, application/json', ...this.headers },
      body: j(body),
      ...(signal ? { signal } : {}),
    })
    if (!r.ok) throw await relayerError(r)
    const poll = (hash: string) => (timeoutMs = 180_000) => this.wait(hash, timeoutMs).then((s): RelayerInclusion => ({ ...s, via: 'poll' }))
    if (!/ndjson/i.test(r.headers.get('content-type') ?? '') || !r.body) {
      // an older relayer: plain JSON { hash, gasDrop? }
      const v = (await r.json()) as { hash: `0x${string}`; gasDrop?: string }
      return { ...v, streamed: false, inclusion: poll(v.hash) }
    }
    const events = ndjson(r.body, signal)
    let sent: any
    try {
      for (;;) {
        const n = await events.next()
        if (n.done) throw new Error('relayer stream ended before the transaction was sent')
        const ev = n.value
        if (ev?.event === 'sent' && typeof ev.hash === 'string') {
          sent = ev
          break
        }
        if (ev?.error) throw new Error(`relayer: ${String(ev.error).slice(0, 300)}`)
      }
    } catch (e) {
      await events.return(undefined).catch(() => {})
      throw e
    }
    // the rest of the stream: 'included' (done), 'pending' (after 30 s) or the end / a cut connection (-> long poll)
    const rest = (async (): Promise<RelayerInclusion | null> => {
      for (;;) {
        const n = await events.next()
        if (n.done) return null
        const ev = n.value
        if (ev?.event === 'included' && (ev.status === 'success' || ev.status === 'reverted')) {
          return {
            status: ev.status, blockNumber: ev.blockNumber === undefined ? undefined : String(ev.blockNumber),
            logs: Array.isArray(ev.logs) ? ev.logs : undefined, timings: ev.timings, via: 'stream',
          }
        }
        if (ev?.event === 'pending') {
          await events.return(undefined).catch(() => {})
          return null
        }
      }
    })().catch(() => null)
    const hash = sent.hash as `0x${string}`
    return {
      hash,
      ...(sent.gasDrop !== undefined ? { gasDrop: String(sent.gasDrop) } : {}),
      ...(sent.timings ? { timings: sent.timings } : {}),
      streamed: true,
      inclusion: async (timeoutMs = 180_000) => {
        // a stream that neither ends nor says anything (a stuck proxy) must not hang the wallet: the relayer says
        // 'pending' after 30 s, so after STREAM_SILENCE_MS the long poll takes over
        let timer: ReturnType<typeof setTimeout> | undefined
        const silent = new Promise<null>((r) => (timer = setTimeout(() => r(null), Math.min(timeoutMs, STREAM_SILENCE_MS))))
        const t0 = Date.now()
        const x = await Promise.race([rest, silent]).finally(() => clearTimeout(timer))
        return x ?? poll(hash)(Math.max(1, timeoutMs - (Date.now() - t0)))
      },
    }
  }

  /** `waitMs` > 0: long poll, the relayer answers as soon as the transaction is included (or `pending` after waitMs) */
  async status(hash: string, waitMs = 0): Promise<RelayerStatus> {
    return this.get(`/v1/status/${hash}${waitMs ? `?wait=${waitMs}` : ''}`)
  }

  /** aggregate relayer latency (request -> sent -> included), per kind */
  async metrics(): Promise<unknown> {
    return this.get('/v1/metrics')
  }

  async wait(hash: string, timeoutMs = 120_000, pollMs = 100): Promise<RelayerStatus> {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      const t1 = Date.now()
      // long poll first (answers at inclusion); a relayer without it answers at once, then this is a 100 ms poll
      const ms = Math.min(20_000, Math.max(1, timeoutMs - (t1 - t0)))
      // a status request that never ends must not outlast the time limit
      const s = await bounded(() => this.status(hash, ms), ms + STATUS_GRACE_MS, 'relayer tx timeout')
      if (s.status !== 'pending') return s
      if (Date.now() - t1 < pollMs) await new Promise((r) => setTimeout(r, pollMs))
    }
    throw new Error('relayer tx timeout')
  }

  // ----------------------------------------------------------------- post-quantum key directory (pq.ts)

  private pqKeys = new Map<string, Uint8Array>()

  /** number of ML-KEM keys in the directory (sets the bucket size of a lookup) */
  async pqKeyCount(): Promise<number> {
    return Number((await this.get('/v1/pq-keys')).count)
  }

  /**
   * The ML-KEM-768 public key whose SHA3-256 is `keyHash` (a `sotto2` address's last part). Downloads the whole bucket
   * of keys sharing the hash's first pqBucketBits(count) bits (the same URL for every sender of that bucket) and picks
   * the match locally, so the indexer does not learn which address is paid. Only a key hashing to `keyHash` is
   * returned (the directory cannot substitute one); throws if none does (not published, or withheld).
   */
  async pqKey(keyHash: Uint8Array): Promise<Uint8Array> {
    const id = bytesToHex(keyHash)
    const hit = this.pqKeys.get(id)
    if (hit) return hit
    const bits = pqBucketBits(await this.pqKeyCount())
    const r = await this.get(`/v1/pq-keys/bucket/${bits}/${pqBucketOf(keyHash, bits)}`)
    for (const k of (r.keys ?? []) as string[]) {
      if (typeof k !== 'string' || k.length !== 2 + 2 * MLKEM768_PUBLIC_KEY_BYTES) continue
      const pk = hexToBytes(k)
      if (sameBytes(pqKeyHash(pk), keyHash)) {
        this.pqKeys.set(id, pk)
        return pk
      }
    }
    throw new Error("the recipient's post-quantum key is not in the key directory: they must open their wallet once to publish it (or send to their sotto1 address)")
  }

  /**
   * Publish an ML-KEM-768 public key (content addressed: anyone may publish any key, it is checked by its hash).
   * An HTTP request, never a transaction: no public wallet is linked to it. Route it through `fetch` (Tor / OHTTP)
   * to hide the IP from the indexer.
   */
  async publishPqKey(publicKey: Uint8Array): Promise<{ hash: string; added: boolean }> {
    const r = await this.f(this.url + '/v1/pq-keys', {
      method: 'POST', headers: { 'content-type': 'application/json', ...this.headers }, body: JSON.stringify({ key: bytesToHex(publicKey) }),
    })
    if (!r.ok) throw new Error(`indexer ${r.status}: ${await r.text()}`)
    return r.json()
  }

  private async get(path: string) {
    const ask = async (signal?: AbortSignal) => {
      const r = await this.f(this.url + path, { headers: this.headers, ...(signal ? { signal } : {}) })
      if (!r.ok) throw new Error(`relayer ${r.status}: ${await r.text()}`)
      return r.json()
    }
    return this.timeoutMs && !path.startsWith('/v1/status/') ? bounded(ask, this.timeoutMs, 'the relayer did not answer in time (timeout)') : ask()
  }

  private async post(path: string, body: unknown) {
    const r = await this.f(this.url + path, { method: 'POST', headers: { 'content-type': RELAYER_POST_TYPE, ...this.headers }, body: j(body) })
    if (!r.ok) throw await relayerError(r)
    return r.json()
  }
}
