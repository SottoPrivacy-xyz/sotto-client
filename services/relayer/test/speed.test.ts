/**
 * Click-to-inclusion speed (feat/speed) against a mocked RPC: one eth_sendRawTransaction per send (in-memory nonce,
 * cached fees, local signature), nonce resync on nonce errors, caches that never block the click path, fast polling
 * of the relayer's own receipts, streamed submit (?stream=1), stage timings in /v1/metrics, and simulations that do
 * not queue behind each other.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { getAddress, keccak256, parseTransaction, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { VAULT_GAS, GAS_DROP_UNITS, bucketUp } from '@sotto/client'
import { createRelayer, relayerConfig, SIM_GAS_PRICE_FACTOR, type RelayerConfig, type RelayerPublicClient } from '../src/relayer'
import { createSender } from '../src/sender'

const CHAIN_ID = 31337
const GP = 1_000_000_000n
const account = privateKeyToAccount(('0x' + '11'.repeat(32)) as Hex)
const RELAYER = account.address
const addr = (n: number) => getAddress('0x' + n.toString(16).padStart(40, '0'))
const ZERO = addr(0)
const [HUB, WHYPE, USDC, VAULT, ADAPTER] = [0x1001, 0x1002, 0x1003, 0x1004, 0x1005].map(addr)
const MEME = addr(0x1007)
const USER = addr(0xbeef)
const ENC = ('0x' + '00'.repeat(1224)) as Hex
const h32 = (n: bigint | number) => ('0x' + BigInt(n).toString(16).padStart(64, '0')) as Hex
let seq = 5000
const fresh = () => h32(++seq)
const vaultQuote = (kind: string) => bucketUp((VAULT_GAS[kind] * GP * 13_000n) / 10_000n)
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

// ---------------------------------------------------------------- fake chain
interface Opts {
  /** a sent tx gets its receipt this long after eth_sendRawTransaction (null = never) */
  includeAfterMs: number | null
  status: 'success' | 'reverted'
  /** first pending nonce of the relayer */
  nonce: number
}
function fakeChain(init: Partial<Opts> = {}) {
  const o: Opts = { includeAfterMs: 0, status: 'success', nonce: 0, ...init }
  const log = {
    rpc: [] as string[], // every raw JSON-RPC method, in order
    sent: [] as any[],
    receiptPolls: 0,
    gasPrice: 0,
    balance: 0,
    call: [] as any[],
  }
  const mined = new Map<string, number>() // hash -> available at
  const pub = {
    getGasPrice: async () => (log.gasPrice++, GP),
    getBalance: async () => (log.balance++, 10n ** 21n),
    getCode: async () => undefined,
    getBlockNumber: async () => 1n,
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'isSpent' ? false : 18),
    call: async (a: any) => (log.call.push(a), { data: undefined }),
    createAccessList: async () => ({ accessList: [], gasUsed: 2_710_000n }),
    estimateGas: async () => 2_710_000n,
    getTransactionReceipt: async () => { throw new Error('the own receipt poll uses raw eth_getTransactionReceipt') },
    request: async ({ method, params }: { method: string; params?: any[] }) => {
      log.rpc.push(method)
      switch (method) {
        case 'eth_getTransactionCount': return '0x' + o.nonce.toString(16)
        case 'eth_sendRawTransaction': {
          const raw = params![0] as Hex
          const t = parseTransaction(raw) as any
          log.sent.push({ ...t, to: t.to ? getAddress(t.to) : undefined, at: Date.now() })
          o.nonce = Math.max(o.nonce, Number(t.nonce) + 1)
          const hash = keccak256(raw)
          if (o.includeAfterMs !== null) mined.set(hash, Date.now() + o.includeAfterMs)
          return hash
        }
        case 'eth_getTransactionByHash': return null
        case 'eth_estimateGas': return '0x52ae' // the gas drop's limit (Nitro: 21000 + L1 poster gas)
        case 'eth_getTransactionReceipt': {
          log.receiptPolls++
          const at = mined.get(String(params![0]).toLowerCase())
          if (at === undefined || Date.now() < at) return null
          return {
            status: o.status === 'success' ? '0x1' : '0x0', blockNumber: '0x2a',
            logs: [{ address: VAULT, topics: [h32(9)], data: '0x01', logIndex: '0x3' }],
          }
        }
      }
      throw new Error(`unexpected request ${method}`)
    },
  }
  return { o, log, pub: pub as unknown as RelayerPublicClient, raw: pub }
}
const dep = { hub: HUB, WHYPE, USDC, vault: VAULT, ticketSwapAdapter: ADAPTER }
const fakeFetch = (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch
function setup(init: Partial<Opts> = {}, cfg: Partial<RelayerConfig> = {}) {
  const chain = fakeChain(init)
  const config = { ...relayerConfig({ RATE_LIMIT_PER_MIN: '0' }, dep, CHAIN_ID), ...cfg }
  return { ...chain, relayer: createRelayer({ pub: chain.pub, account, config, fetch: fakeFetch }) }
}
function body(o: { nullifiers?: Hex[]; gasFee?: bigint; extAmount?: bigint; token?: Address; fee?: bigint; gasDrop?: boolean } = {}) {
  return {
    proof: {
      proof: ('0x' + 'ab'.repeat(64)) as Hex, root: h32(1), inputNullifiers: o.nullifiers ?? [fresh(), fresh(), fresh()],
      outputCommitments: [h32(4), h32(5), h32(6)], publicAmount: '0', extDataHash: h32(7),
    },
    extData: {
      recipient: USER, extAmount: String(o.extAmount ?? 0n), token: o.token ?? MEME, relayer: RELAYER, fee: String(o.fee ?? 0n),
      gasToken: (o.gasFee ?? vaultQuote('transfer')) > 0n ? WHYPE : ZERO, gasFee: String(o.gasFee ?? vaultQuote('transfer')),
      encryptedOutput1: ENC, encryptedOutput2: ENC, encryptedGasOutput: ENC, adapterData: '0x',
    },
    ...(o.gasDrop ? { gasDrop: true } : {}),
  }
}
async function serve(handle: Parameters<typeof createServer>[1]) {
  const server: Server = createServer(handle)
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()) }) }
}
/** POST and read an ndjson stream line by line, with the arrival time of each line */
async function postStream(url: string, b: unknown, signal?: AbortSignal) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b), signal })
  const lines: { at: number; v: any }[] = []
  if (!(r.headers.get('content-type') ?? '').includes('ndjson')) return { r, lines, json: await r.json() as any }
  const reader = r.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push({ at: Date.now(), v: JSON.parse(buf.slice(0, i)) })
      buf = buf.slice(i + 1)
    }
  }
  return { r, lines, json: undefined as any }
}

// ---------------------------------------------------------------- 1. fast send (src/sender.ts)
function rpcMock(script: Partial<Record<string, (params: any[]) => unknown>> = {}, startNonce = 5) {
  const calls: { method: string; params: any[] }[] = []
  let nonce = startNonce
  const request = async ({ method, params = [] }: { method: string; params?: any }) => {
    calls.push({ method, params })
    const f = script[method]
    if (f) return f(params)
    if (method === 'eth_getTransactionCount') return '0x' + nonce.toString(16)
    if (method === 'eth_sendRawTransaction') return keccak256(params[0])
    if (method === 'eth_getTransactionByHash') return null
    throw new Error(`unexpected ${method}`)
  }
  return { calls, request, setNonce: (n: number) => { nonce = n } }
}
const sentNonces = (calls: { method: string; params: any[] }[]) =>
  calls.filter((c) => c.method === 'eth_sendRawTransaction').map((c) => Number((parseTransaction(c.params[0]) as any).nonce))
const rpcError = (message: string) => Object.assign(new Error('RPC Request failed.'), { details: message, cause: { message } })

test('sender: nonce loaded once, counted locally; ONE eth_sendRawTransaction per send; EIP-1559 with cached fee, priority 0', async () => {
  const m = rpcMock()
  const s = createSender({ request: m.request, account, chainId: CHAIN_ID, maxFeePerGas: () => 2n * GP })
  const hashes = []
  for (let i = 0; i < 3; i++) hashes.push(await s.send({ to: VAULT, data: '0x1234', gas: 4_000_000n }))
  assert.deepEqual(m.calls.map((c) => c.method), ['eth_getTransactionCount', 'eth_sendRawTransaction', 'eth_sendRawTransaction', 'eth_sendRawTransaction'])
  assert.deepEqual(m.calls[0].params, [RELAYER, 'pending'])
  assert.deepEqual(sentNonces(m.calls), [5, 6, 7])
  const t = parseTransaction(m.calls[1].params[0]) as any
  assert.equal(t.type, 'eip1559')
  assert.equal(t.chainId, CHAIN_ID)
  assert.equal(t.maxFeePerGas, 2n * GP)
  assert.equal(t.maxPriorityFeePerGas ?? 0n, 0n)
  assert.equal(t.gas, 4_000_000n)
  assert.equal(getAddress(t.to), VAULT)
  assert.equal(hashes[0], keccak256(m.calls[1].params[0]))
  assert.equal(s.stats().nonce, 8)
})

test('sender: "nonce too low" resyncs from the chain and re-signs ONCE with the new nonce', async () => {
  let first = true
  const m = rpcMock({
    eth_sendRawTransaction: (p) => {
      if (first) { first = false; throw rpcError('nonce too low: next nonce 9, tx nonce 5') }
      return keccak256(p[0])
    },
  })
  const s = createSender({ request: m.request, account, chainId: CHAIN_ID, maxFeePerGas: () => GP })
  await s.warm()
  m.setNonce(9) // someone else used 5..8
  const h = await s.send({ to: VAULT, data: '0x12', gas: 100_000n })
  assert.deepEqual(sentNonces(m.calls), [5, 9])
  assert.ok(m.calls.some((c) => c.method === 'eth_getTransactionByHash'), 'checks first whether the rejected bytes are known')
  assert.equal(h, keccak256(m.calls.filter((c) => c.method === 'eth_sendRawTransaction')[1].params[0]))
  await s.send({ to: VAULT, gas: 100_000n })
  assert.deepEqual(sentNonces(m.calls), [5, 9, 10])
  assert.equal(s.stats().retries, 1)
})

test('sender: a nonce error whose bytes ARE known (or "already known") is the sent tx: no second tx', async () => {
  const known = rpcMock({
    eth_sendRawTransaction: () => { throw rpcError('nonce too low') },
    eth_getTransactionByHash: () => ({ hash: '0x..' }),
  })
  const a = createSender({ request: known.request, account, chainId: CHAIN_ID, maxFeePerGas: () => GP })
  const h = await a.send({ to: VAULT, gas: 50_000n })
  assert.deepEqual(sentNonces(known.calls), [5])
  assert.equal(h, keccak256(known.calls.find((c) => c.method === 'eth_sendRawTransaction')!.params[0]))
  assert.equal(a.stats().nonce, 6)

  const already = rpcMock({ eth_sendRawTransaction: () => { throw rpcError('already known') } })
  const b = createSender({ request: already.request, account, chainId: CHAIN_ID, maxFeePerGas: () => GP })
  await b.send({ to: VAULT, gas: 50_000n })
  assert.deepEqual(sentNonces(already.calls), [5])
  assert.equal(already.calls.filter((c) => c.method === 'eth_getTransactionCount').length, 1, 'no resync')
})

test('sender: same nonce after resync, or a second nonce error -> surfaces (never two txs knowingly on one nonce)', async () => {
  const same = rpcMock({ eth_sendRawTransaction: () => { throw rpcError('replacement transaction underpriced') } })
  const a = createSender({ request: same.request, account, chainId: CHAIN_ID, maxFeePerGas: () => GP })
  await assert.rejects(a.send({ to: VAULT, gas: 50_000n }), /RPC Request failed/)
  assert.deepEqual(sentNonces(same.calls), [5], 'the chain still says 5: no re-sign on the same nonce')

  const twice = rpcMock({ eth_sendRawTransaction: () => { twice.setNonce(twice.calls.length + 20); throw rpcError('nonce too high') } })
  const b = createSender({ request: twice.request, account, chainId: CHAIN_ID, maxFeePerGas: () => GP })
  await assert.rejects(b.send({ to: VAULT, gas: 50_000n }))
  assert.equal(sentNonces(twice.calls).length, 2, 'one retry only')
})

test('sender: an ambiguous failure (timeout) surfaces and the nonce is reloaded before the next send', async () => {
  let fail = true
  const m = rpcMock({
    eth_sendRawTransaction: (p) => {
      if (fail) { fail = false; throw Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' }) }
      return keccak256(p[0])
    },
  })
  const s = createSender({ request: m.request, account, chainId: CHAIN_ID, maxFeePerGas: () => GP })
  // review 3 M-6: the outcome is unknown -> the ORIGINAL hash is handed back (watched by the relayer), never re-signed
  const first = m.calls.length
  await assert.rejects(s.send({ to: VAULT, gas: 50_000n }), (e: any) => e.name === 'SendOutcomeUnknown' && /too long/.test(e.cause?.message)
    && e.hash === keccak256(m.calls.slice(first).find((c) => c.method === 'eth_sendRawTransaction')!.params[0]))
  assert.equal(sentNonces(m.calls).length, 1, 'not re-signed')
  m.setNonce(6) // the timed-out tx did reach the node
  await s.send({ to: VAULT, gas: 50_000n })
  assert.deepEqual(sentNonces(m.calls), [5, 6])
  assert.equal(m.calls.filter((c) => c.method === 'eth_getTransactionCount').length, 2)
})

// ---------------------------------------------------------------- 1b. the relayer's send path
test('relayer: a relayed tx costs ONE eth_sendRawTransaction (no nonce / fee lookups per send); gas drop uses the same sender', async () => {
  const { relayer, log } = setup()
  await relayer.start()
  relayer.stop()
  const before = log.rpc.length
  assert.deepEqual(log.rpc, ['eth_getTransactionCount'], 'start() loads the nonce once')
  const r = await relayer.vaultTransact(body())
  assert.ok(r.hash)
  const after = log.rpc.slice(before).filter((m) => m !== 'eth_getTransactionReceipt')
  assert.deepEqual(after, ['eth_sendRawTransaction'])
  const t = log.sent[0]
  assert.equal(t.gas, (VAULT_GAS.transfer * 15_000n) / 10_000n, 'the simulated limit')
  assert.equal(t.maxFeePerGas, GP * SIM_GAS_PRICE_FACTOR, 'the simulation headroom')
  assert.equal(log.call[0].gasPrice, t.maxFeePerGas)
  assert.equal(t.nonce, 0)
  // a withdrawal with a gas drop: the drop is the next nonce, after the withdrawal is included
  const fee = bucketUp(((VAULT_GAS.withdraw * GP + 21_000n * GP) * 13_000n) / 10_000n + bucketUp(GAS_DROP_UNITS * GP))
  const w = await relayer.vaultTransact(body({ extAmount: -(10n ** 18n), token: WHYPE, fee, gasFee: 0n, gasDrop: true }))
  assert.ok(w.gasDrop)
  for (let i = 0; i < 100 && log.sent.length < 3; i++) await sleep(5)
  assert.equal(log.sent.length, 3)
  assert.deepEqual(log.sent.map((x) => x.nonce), [0, 1, 2])
  assert.equal(log.sent[2].to, USER)
  assert.equal(log.sent[2].gas, 21_166n + 21_166n / 4n + 1000n)
  await relayer.idle()
})

// ---------------------------------------------------------------- 2. caches never block the click path
test('gas price and balance caches: a hanging eth_gasPrice / eth_getBalance refresh does not hold a request', async () => {
  const { relayer, log, raw } = setup({}, { feeRefreshMs: 50 })
  assert.ok((await relayer.vaultTransact(body())).hash) // first use awaits the caches
  await relayer.idle()
  await sleep(80) // gas price now older than the refresh interval
  const gpCalls = log.gasPrice
  raw.getGasPrice = () => new Promise<never>(() => {})
  raw.getBalance = () => new Promise<never>(() => {})
  const t0 = Date.now()
  const r = await relayer.vaultTransact(body())
  assert.ok(r.hash)
  assert.ok(Date.now() - t0 < 500, `${Date.now() - t0} ms`)
  assert.ok(log.gasPrice >= gpCalls, 'a background refresh was started')
  assert.equal(log.sent[1].maxFeePerGas, GP * SIM_GAS_PRICE_FACTOR, 'the cached value is used')
  await relayer.idle()
})

test('start(): warms gas price, balance, nonce and WHYPE decimals; the loop refreshes the gas price in the background', async () => {
  const { relayer, log } = setup({}, { feeRefreshMs: 100, idleRefreshMs: 100 })
  await relayer.start()
  assert.equal(log.gasPrice, 1)
  assert.equal(log.balance, 1)
  await sleep(350)
  relayer.stop()
  assert.ok(log.gasPrice >= 3, `${log.gasPrice} refreshes`)
  const n = log.gasPrice
  await sleep(250)
  assert.equal(log.gasPrice, n, 'stop() ends the loop')
})

// ---------------------------------------------------------------- 3. fast inclusion detection
test('own receipts: polled every ~25 ms (included 120 ms after the send -> seen well before the next 100 ms block poll)', async () => {
  const { relayer, log } = setup({ includeAfterMs: 120 })
  const s = await serve(relayer.handle)
  const { r, lines } = await postStream(`${s.base}/v1/vault/transact?stream=1`, body())
  await s.close()
  assert.equal(r.status, 200)
  const inc = lines[1].v
  assert.equal(inc.event, 'included')
  // timer granularity / a busy test process add some ms; a 100 ms block-time poll would be >= 200
  assert.ok(inc.timings.includeMs >= 120 && inc.timings.includeMs < 250, `includeMs ${inc.timings.includeMs}`)
  assert.ok(log.receiptPolls >= 2 && log.receiptPolls <= 10, `${log.receiptPolls} polls`)
  assert.equal(relayer.stats().ownPolling, 0)
})

test('own receipts: after 3 s the poll backs off (250 ms, 500 ms, ...), concurrent txs share one loop', async () => {
  const { relayer, log } = setup({ includeAfterMs: null })
  await relayer.vaultTransact(body())
  await relayer.vaultTransact(body())
  await sleep(3_000)
  const fastPolls = log.receiptPolls
  // 2 txs x (3000 / 25) at most
  assert.ok(fastPolls >= 2 * 40 && fastPolls <= 2 * 121, `${fastPolls} polls in the first 3 s`)
  await sleep(800)
  const slow = log.receiptPolls - fastPolls
  assert.ok(slow <= 2 * 3, `${slow} polls in the next 800 ms`)
  assert.equal(relayer.stats().ownPolling, 2)
})

// ---------------------------------------------------------------- 5. streamed submit
test('stream: line 1 "sent" at once, line 2 "included" with receipt + timings; then the response ends', async () => {
  const { relayer } = setup({ includeAfterMs: 300 })
  const s = await serve(relayer.handle)
  const t0 = Date.now()
  const { r, lines } = await postStream(`${s.base}/v1/vault/transact?stream=1`, body())
  await s.close()
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'application/x-ndjson')
  assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.equal(r.headers.get('x-accel-buffering'), 'no')
  assert.equal(r.headers.get('access-control-allow-origin'), '*')
  assert.equal(lines.length, 2)
  const [sent, inc] = lines.map((l) => l.v)
  assert.equal(sent.event, 'sent')
  assert.match(sent.hash, /^0x[0-9a-f]{64}$/)
  assert.deepEqual(Object.keys(sent.timings).sort(), ['checkMs', 'sendMs', 'simMs'])
  assert.equal(sent.gasDrop, undefined)
  assert.ok(lines[0].at - t0 < 250, 'the sent line is flushed before the receipt exists')
  assert.ok(lines[1].at - lines[0].at >= 200)
  assert.deepEqual(inc, {
    event: 'included', status: 'success', blockNumber: '42',
    logs: [{ address: VAULT, topics: [h32(9)], data: '0x01', logIndex: 3 }],
    timings: inc.timings,
  })
  assert.ok(inc.timings.includeMs >= 300 && inc.timings.totalMs >= inc.timings.includeMs)
})

test('stream: reverted tx -> "included" with status reverted; not included in time -> "pending"', async () => {
  const rev = setup({ status: 'reverted' })
  const s1 = await serve(rev.relayer.handle)
  const a = await postStream(`${s1.base}/v1/vault/ticket?stream=1`, {}) // a pre-send error first (no ticket adapter body)
  assert.equal(a.r.status, 400)
  const b = await postStream(`${s1.base}/v1/vault/transact?stream=1`, body())
  await s1.close()
  assert.equal(b.lines[1].v.status, 'reverted')
  await rev.relayer.idle()

  const slow = setup({ includeAfterMs: null }, { streamWaitMs: 150 })
  const s2 = await serve(slow.relayer.handle)
  const c = await postStream(`${s2.base}/v1/vault/transact?stream=1`, body())
  await s2.close()
  assert.deepEqual(c.lines.map((l) => l.v.event), ['sent', 'pending'])
})

test('stream: errors BEFORE the send answer exactly as without ?stream=1 (status + JSON body)', async () => {
  const { relayer } = setup({ status: 'reverted' })
  const s = await serve(relayer.handle)
  const post = async (path: string, b: unknown) => {
    const r = await fetch(s.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    return { status: r.status, type: r.headers.get('content-type'), body: await r.json() as any }
  }
  // fee too low (400)
  const cheap = body({ gasFee: 1n })
  const x = await post('/v1/vault/transact', cheap)
  const y = await post('/v1/vault/transact?stream=1', { ...cheap, proof: { ...cheap.proof, inputNullifiers: [fresh(), fresh(), fresh()] } })
  assert.deepEqual([y.status, y.type], [400, 'application/json'])
  assert.deepEqual(Object.keys(y.body).sort(), Object.keys(x.body).sort())
  assert.match(y.body.error, /fee too low/)
  // a revert bans the notes: the replay is 409 NOTES_COOLDOWN in both modes
  const nulls = [fresh(), fresh(), fresh()]
  const first = await postStream(`${s.base}/v1/vault/transact?stream=1`, body({ nullifiers: nulls }))
  assert.equal(first.lines[1].v.status, 'reverted')
  await relayer.idle()
  const again = await post('/v1/vault/transact?stream=1', body({ nullifiers: nulls }))
  const plain = await post('/v1/vault/transact', body({ nullifiers: nulls }))
  assert.deepEqual([again.status, again.body.code], [409, 'NOTES_COOLDOWN'])
  assert.deepEqual([plain.status, plain.body.code], [409, 'NOTES_COOLDOWN'])
  assert.equal(typeof again.body.retryAfter, 'number')
  // legacy route: a bad body is the same 400 either way
  assert.equal((await post('/v1/transact?stream=1', { pool: 'x' })).status, 400)
  await s.close()
})

test('stream: a gas-drop withdrawal carries gasDrop in the sent line; a client that disconnects breaks nothing', async () => {
  const { relayer, log } = setup({ includeAfterMs: 200 })
  const s = await serve(relayer.handle)
  const fee = bucketUp(((VAULT_GAS.withdraw * GP + 21_000n * GP) * 13_000n) / 10_000n + bucketUp(GAS_DROP_UNITS * GP))
  const ac = new AbortController()
  const r = await fetch(`${s.base}/v1/vault/transact?stream=1`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: ac.signal,
    body: JSON.stringify(body({ extAmount: -(10n ** 18n), token: WHYPE, fee, gasFee: 0n, gasDrop: true })),
  })
  const reader = r.body!.getReader()
  const first = JSON.parse(new TextDecoder().decode((await reader.read()).value).split('\n')[0])
  assert.equal(first.event, 'sent')
  assert.equal(first.gasDrop, bucketUp(GAS_DROP_UNITS * GP).toString())
  ac.abort() // the wallet went away
  await relayer.idle()
  for (let i = 0; i < 100 && log.sent.length < 2; i++) await sleep(5)
  assert.equal(log.sent.length, 2, 'the gas drop still went out')
  // the server still answers, and the status of that hash comes from the own receipt tracking
  const st = await fetch(`${s.base}/v1/status/${first.hash}`).then((x) => x.json() as any)
  assert.equal(st.status, 'success')
  await s.close()
})

test('without ?stream=1 the answer is unchanged ({ hash }) and /v1/status long-poll is answered by the own poll', async () => {
  const { relayer, raw } = setup({ includeAfterMs: 150 })
  let foreign = 0
  raw.getTransactionReceipt = async () => { foreign++; throw new Error('not found') }
  const s = await serve(relayer.handle)
  const r = await fetch(`${s.base}/v1/vault/transact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body()) })
  assert.equal(r.headers.get('content-type'), 'application/json')
  const j = await r.json() as any
  assert.deepEqual(Object.keys(j), ['hash'])
  const st = await fetch(`${s.base}/v1/status/${j.hash}?wait=5000`).then((x) => x.json() as any)
  await s.close()
  assert.deepEqual([st.status, st.blockNumber, st.logs[0].logIndex], ['success', '42', 3])
  assert.equal(foreign, 0)
})

// ---------------------------------------------------------------- 4. metrics
test('/v1/metrics: old fields kept, stage p50/p95 added (checkMs, simMs, sendMs, includeMs, totalMs); numbers only', async () => {
  // percentiles only from RELAY_METRICS_MIN_N samples on (review 3 I-11; the default 50 is tested below)
  const { relayer } = setup({ includeAfterMs: 50 }, { metricsMinSamples: 3 })
  const s = await serve(relayer.handle)
  const hashes: string[] = []
  for (let i = 0; i < 3; i++) {
    const { lines } = await postStream(`${s.base}/v1/vault/transact?stream=1`, body())
    hashes.push(lines[0].v.hash)
  }
  await relayer.idle()
  const m = await fetch(`${s.base}/v1/metrics`).then((x) => x.json() as any)
  await s.close()
  assert.deepEqual(Object.keys(m).sort(), ['gas', 'kinds', 'paused', 'queue', 'reverted'])
  const k = m.kinds.transfer
  assert.deepEqual(Object.keys(k).sort(), [
    'checkMs', 'includeMs', 'n', 'receivedToIncludedMs', 'receivedToSentMs', 'sendMs', 'sentToIncludedMs', 'simMs', 'totalMs',
  ])
  assert.equal(k.n, 3)
  for (const f of ['checkMs', 'simMs', 'sendMs', 'includeMs', 'totalMs', 'receivedToSentMs', 'sentToIncludedMs', 'receivedToIncludedMs']) {
    assert.equal(typeof k[f].p50, 'number', f)
    assert.equal(typeof k[f].p95, 'number', f)
  }
  assert.ok(k.includeMs.p50 >= 50)
  assert.ok(k.totalMs.p50 >= k.includeMs.p50)
  const text = JSON.stringify(m)
  for (const h of hashes) assert.ok(!text.includes(h.slice(2, 18)), 'no hash in the metrics')
})

// ---------------------------------------------------------------- 6. simulations are not serialized
test('a slow simulation does not hold another request: B simulates and is sent while A still simulates; sends stay in nonce order', async () => {
  const { relayer, log, raw } = setup()
  let releaseA!: () => void
  const gateA = new Promise<void>((ok) => { releaseA = ok })
  const calls: string[] = []
  raw.call = async (a: any) => {
    const slow = calls.length === 0
    calls.push(slow ? 'A' : 'B')
    if (slow) await gateA
    log.call.push(a)
    return { data: undefined }
  }
  const pA = relayer.vaultTransact(body())
  await sleep(20)
  const t0 = Date.now()
  const b = await relayer.vaultTransact(body())
  assert.ok(Date.now() - t0 < 300, 'B did not wait for A')
  assert.equal(log.sent.length, 1)
  releaseA()
  const a = await pA
  assert.equal(log.sent.length, 2)
  assert.deepEqual(log.sent.map((x) => x.nonce), [0, 1])
  assert.notEqual(a.hash, b.hash)
  await relayer.idle()
})

test('CORS preflight is cacheable (max-age), and a text/plain JSON body (CORS simple request) is accepted', async () => {
  const { relayer } = setup()
  const { base: url, close } = await serve(relayer.handle)
  try {
    const pre = await fetch(`${url}/v1/vault/transact`, { method: 'OPTIONS' })
    assert.equal(pre.headers.get('access-control-max-age'), '7200')
    const r = await fetch(`${url}/v1/vault/transact`, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: '{"proof":{},"extData":{}}' })
    assert.equal(r.status, 400) // parsed as JSON and refused on content, not on the type
    assert.equal(r.headers.get('access-control-max-age'), '7200')
  } finally {
    await close()
  }
})

test('review 3 I-11: /v1/metrics shows only the count of a kind below RELAY_METRICS_MIN_N samples (default 50)', async () => {
  const { relayer } = setup({ includeAfterMs: 5 })
  const s = await serve(relayer.handle)
  for (let i = 0; i < 3; i++) await postStream(`${s.base}/v1/vault/transact?stream=1`, body())
  await relayer.idle()
  const m = await fetch(`${s.base}/v1/metrics`).then((x) => x.json() as any)
  await s.close()
  assert.deepEqual(m.kinds.transfer, { n: 3 })
})

test('the RPC accepts the transaction and then stops answering: the request still answers with its hash and the notes stay in flight', async () => {
  for (const drop of [false, true]) {
    const { relayer, log, raw } = setup({ includeAfterMs: 300 })
    await relayer.start()
    relayer.stop()
    const { request, getGasPrice, getBalance } = raw
    const realNow = Date.now
    raw.request = async (a) => {
      const r = await request(a)
      if (a.method === 'eth_sendRawTransaction') {
        // it stays silent for longer than the cached gas price may be used
        Date.now = () => realNow() + 60_000
        raw.getGasPrice = raw.getBalance = async () => { throw new Error('rpc down') }
      }
      return r
    }
    try {
      const b = drop ? body({ extAmount: -(10n ** 18n), gasFee: 10n ** 18n, gasDrop: true }) : body()
      const r = await relayer.vaultTransact(b)
      assert.equal(log.sent.length, 1)
      assert.match(r.hash, /^0x[0-9a-f]{64}$/)
      assert.equal(!!r.gasDrop, drop)
      await assert.rejects(relayer.vaultTransact(b), /already being relayed/)
    } finally {
      Date.now = realNow
      Object.assign(raw, { request, getGasPrice, getBalance })
    }
    await relayer.idle()
  }
})
