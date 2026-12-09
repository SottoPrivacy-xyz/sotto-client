/**
 * Test double of a vault deployment for SottoVaultWallet unit tests: a mocked public client (the wallet's OWN RPC),
 * a mocked indexer + relayer behind one fetch, a fake prover. No network, no chain.
 */
import { encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex } from 'viem'
import { SottoKeys, SottoVaultWallet, Note, assetOf, bucketUp, VAULT_GAS, pqKeyHash, pqBucketBits, pqBucketOf, hexToBytes, vaultAbi, type VaultDeployment } from '../src'

export const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
export const WHYPE = getAddress('0x000000000000000000000000000000000000e3e3')
export const USDC = getAddress('0x000000000000000000000000000000000000c5dc')
export const MEME = getAddress('0x000000000000000000000000000000000000b0b0')
export const VAULT = getAddress('0x0000000000000000000000000000000000005a17')
export const ADAPTER = getAddress('0x0000000000000000000000000000000000007ac0')
export const TICKET_ADAPTER = getAddress('0x0000000000000000000000000000000000007ac1')
export const LAUNCHPAD = getAddress('0x0000000000000000000000000000000000001a1a')
export const RELAYER = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8')
export const EVIL = getAddress('0x000000000000000000000000000000000000dEaD')
export const E18 = 10n ** 18n
export const GWEI = 10n ** 9n
/** the transaction (of another device) that spent MockEnv.spentNullifiers */
export const OTHER_TX = ('0x' + 'ee'.repeat(32)) as Hex
export const TX_HASH = ('0x' + 'ab'.repeat(32)) as Hex

/** what the real relayer quotes: bucketUp(gas x gasPrice x 1.3) */
export const relayerFee = (kind: keyof typeof VAULT_GAS, gp: bigint) => bucketUp((VAULT_GAS[kind] * gp * 13_000n) / 10_000n)

const hex32 = (x: bigint) => ('0x' + x.toString(16).padStart(64, '0')) as Hex

export interface MockLog { address: string; topics: string[]; data: string; logIndex?: number }

export interface MockEnv {
  /** gas price the wallet's own RPC reports */
  gasPrice: bigint
  /** relayer fee table: fees[kind][token] */
  fees: Record<string, Record<string, bigint>>
  /** address the relayer reports */
  relayerReports: Address
  /** logs the relayer's /v1/status returns */
  relayerLogs: MockLog[]
  /** receipt of the wallet's own RPC (null: not available) */
  receipt: { status: 'success' | 'reverted'; blockNumber: bigint; logs: MockLog[] } | null
  submitted: { path: string; body: any }[]
  /** the relayer answers submissions with this error (e.g. 409 NOTES_COOLDOWN) */
  submitError?: { status: number; body: unknown }
  /** like submitError, for the next submission only */
  submitErrorOnce?: { status: number; body: unknown }
  /** nullifiers the indexer reports spent (e.g. by another device of the same seed), hex */
  spentNullifiers?: string[]
  /**
   * streamed submits (?stream=1): 'included' = sent + included lines, 'reverted' = sent + included (reverted),
   * 'pending' = sent + pending, 'cut' = sent and the stream ends; unset = plain JSON (an older relayer)
   */
  stream?: 'included' | 'pending' | 'cut' | 'reverted'
  requests: string[]
  /** proofs the fake prover built */
  proofs: number
  rows: { index: number; commitment: Hex; encryptedOutput: Hex }[]
  /** the indexer's post-quantum key directory (ML-KEM public keys, hex); POST /v1/pq-keys adds to it */
  pqKeys: Hex[]
}

export function mockVault(o: {
  notes?: { amount: bigint; token: Address }[]
  deployment?: Partial<VaultDeployment>
  relayers?: Address[]
  feeCap?: ConstructorParameters<typeof SottoVaultWallet>[0]['feeCap']
  env?: Partial<MockEnv>
  owner?: string
  /** more SottoVaultWallet constructor options (quoteClient, quoteBook, ...) */
  options?: Record<string, unknown>
} = {}) {
  const keys = new SottoKeys(seed(o.owner ?? 'alice'))
  const rows = (o.notes ?? []).map((n, index) => {
    const note = new Note({ owner: keys, keyIndex: 1000 + index, amount: n.amount, asset: assetOf(n.token) })
    return { index, commitment: hex32(note.commitment), encryptedOutput: note.encrypt() as Hex }
  })
  const env: MockEnv = {
    gasPrice: GWEI,
    fees: {},
    relayerReports: RELAYER,
    relayerLogs: [],
    receipt: { status: 'success', blockNumber: 7n, logs: [] },
    submitted: [],
    requests: [],
    proofs: 0,
    rows,
    pqKeys: [],
    ...(o.env ?? {}),
  }
  const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)), { status, headers: { 'content-type': 'application/json' } })
  const fetchMock = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url))
    env.requests.push(u.host + u.pathname + u.search)
    if (u.host === 'idx') {
      if (u.pathname.endsWith('/commitments')) return json({ commitments: env.rows.filter((r) => r.index >= Number(u.searchParams.get('from'))), complete: false })
      if (u.pathname.endsWith('/nullifiers')) {
        const from = Number(u.searchParams.get('from') ?? 0)
        const all = (env.spentNullifiers ?? []).map((nullifier, seq) => ({ seq, nullifier, block: 1, tx: OTHER_TX }))
        return json({ nullifiers: all.filter((n) => n.seq >= from), complete: false })
      }
      if (u.pathname === '/v1/tokens') return json({ tokens: [] })
      // post-quantum key directory (services/indexer/src/pqKeys.ts), without the validation
      if (u.pathname === '/v1/pq-keys' && init?.method === 'POST') {
        const key = JSON.parse(String(init.body)).key as Hex
        const added = !env.pqKeys.includes(key)
        if (added) env.pqKeys.push(key)
        return json({ hash: '0x' + Buffer.from(pqKeyHash(hexToBytes(key))).toString('hex'), added })
      }
      if (u.pathname === '/v1/pq-keys') return json({ count: env.pqKeys.length, bucketBits: pqBucketBits(env.pqKeys.length) })
      const pb = u.pathname.match(/^\/v1\/pq-keys\/bucket\/(\d+)\/(\d+)$/)
      if (pb) {
        const keys = env.pqKeys.filter((k) => pqBucketOf(pqKeyHash(hexToBytes(k)), Number(pb[1])) === Number(pb[2]))
        return json({ bits: Number(pb[1]), bucket: Number(pb[2]), keys })
      }
      return json({ error: 'not found' }, 404)
    }
    if (u.pathname === '/v1/vault/fees') {
      const fees: Record<string, Record<string, string>> = {}
      for (const [k, row] of Object.entries(env.fees)) fees[k] = Object.fromEntries(Object.entries(row).map(([t, v]) => [t, v.toString()]))
      return json({ relayer: env.relayerReports, vault: VAULT, chainId: 31337, fees, gasDrop: String(1_000_000n * env.gasPrice), validForSeconds: 60 })
    }
    if (u.pathname === '/v1/info') return json({ relayer: env.relayerReports, chainId: 31337, hub: VAULT, vault: VAULT, gasBalance: '1' })
    if (u.pathname === '/v1/vault/quote') {
      const t = u.searchParams.get('token')!
      const f = env.fees[u.searchParams.get('kind')!]?.[getAddress(t)]
      return f === undefined ? json({ error: 'cannot price' }, 400) : json({ relayer: env.relayerReports, vault: VAULT, token: t, fee: f.toString(), validForSeconds: 60 })
    }
    if (u.pathname === '/v1/vault/transact' || u.pathname === '/v1/vault/ticket') {
      env.submitted.push({ path: u.pathname, body: JSON.parse(String(init?.body)) })
      if (env.submitErrorOnce) {
        const e = env.submitErrorOnce
        env.submitErrorOnce = undefined
        return json(e.body, e.status)
      }
      if (env.submitError) return json(env.submitError.body, env.submitError.status)
      if (env.stream && u.searchParams.get('stream') === '1') {
        const lines: unknown[] = [{ event: 'sent', hash: TX_HASH, timings: { checkMs: 1, simMs: 2, sendMs: 3 } }]
        if (env.stream === 'included' || env.stream === 'reverted') {
          lines.push({
            event: 'included', status: env.stream === 'included' ? 'success' : 'reverted', blockNumber: '7', logs: env.relayerLogs,
            timings: { includeMs: 90, totalMs: 96 },
          })
        } else if (env.stream === 'pending') lines.push({ event: 'pending' })
        const body = lines.map((l) => JSON.stringify(l) + '\n').join('')
        return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
      }
      return json({ hash: TX_HASH })
    }
    if (u.pathname.startsWith('/v1/status/')) return json({ status: 'success', blockNumber: '7', logs: env.relayerLogs })
    return json({ error: 'not found' }, 404)
  }) as unknown as typeof fetch

  const client = {
    getGasPrice: async () => env.gasPrice,
    getChainId: async () => 31337,
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'nextIndex': return BigInt(env.rows.length)
        case 'rootCount': return 1n
        case 'rootHistorySize': return 4096
        case 'rootSeq': return 1n
        case 'decimals': return 6
        default: throw new Error(`mock readContract: ${functionName}`)
      }
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash === OTHER_TX) {
        const topics = encodeEventTopics({ abi: vaultAbi, eventName: 'NewNullifier' } as any)
        return { transactionHash: hash, status: 'success', blockNumber: 1n, logs: (env.spentNullifiers ?? []).map((n) => ({ address: VAULT, topics, data: encodeAbiParameters([{ type: 'bytes32' }], [n as Hex]) })) }
      }
      if (!env.receipt) throw new Error(`Transaction receipt with hash "${hash}" could not be found.`)
      return { transactionHash: hash, ...env.receipt }
    },
  }
  const prover = { prove: async () => (env.proofs++, { proof: new Uint8Array(32), timings: { witness: 0, prove: 0 } }) }
  const deployment: VaultDeployment = {
    chainId: 31337, hub: VAULT, registry: VAULT, vault: VAULT, vaultSwapAdapter: ADAPTER, WHYPE, USDC, relayer: RELAYER,
    ...(o.deployment ?? {}),
  } as VaultDeployment
  const w = new SottoVaultWallet({
    keys, publicClient: client as any, deployment, indexerUrl: 'http://idx', relayerUrl: 'http://rel',
    artifacts: { prover }, transport: { fetch: fetchMock }, relayers: o.relayers, feeCap: o.feeCap,
    receiptTimeoutMs: 50,
    ...(o.options ?? {}),
  } as any)
  return { w, env, keys, client }
}
