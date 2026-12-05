/**
 * Review-3 regression tests (relayer speed changes), formerly PoCs that asserted the weakness. Mocked RPC only.
 *  SRV-1 (M-6) sender + @sotto/rpc failover: the primary takes the signed tx and then times out; the fallback (lagging)
 *         answers "nonce too low" and does not know the hash yet. Fixed: the hash is looked up primary-first, the
 *         original is the result; when nobody can confirm it, the send is "outcome unknown" and NEVER re-signed.
 *  SRV-2 (M-7) circuit breaker: reverts of transactions whose notes were spent by another transaction (a client
 *         front-running its own requests with the relayer's calldata) are not counted; one client's genuine reverts
 *         throttle that client only, never pause relaying for everyone.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, keccak256, parseTransaction, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createFailover } from '@sotto/rpc'
import { VAULT_GAS, bucketUp } from '@sotto/client'
import { createSender, SendOutcomeUnknown } from '../src/sender'
import { createRelayer, relayerConfig, type RelayerPublicClient } from '../src/relayer'

const CHAIN_ID = 31337
const GP = 1_000_000_000n
const account = privateKeyToAccount(('0x' + '11'.repeat(32)) as Hex)
const addr = (n: number) => getAddress('0x' + n.toString(16).padStart(40, '0'))
const [HUB, WHYPE, USDC, VAULT, ADAPTER] = [0x1001, 0x1002, 0x1003, 0x1004, 0x1005].map(addr)
const ZERO = addr(0)
const ENC = ('0x' + '00'.repeat(1224)) as Hex
const h32 = (n: bigint | number) => ('0x' + BigInt(n).toString(16).padStart(64, '0')) as Hex

function srv1(o: { primaryLookupFails?: boolean } = {}) {
  // the sequencer's view (what really got accepted)
  let chainNonce = 7
  const accepted: { nonce: number; hash: Hex; via: string }[] = []
  let primaryTimesOut = true
  const json = (id: number, result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200 })
  const rpcErr = (id: number, message: string) => new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }), { status: 200 })
  const fakeFetch = (async (url: string, init: any) => {
    const b = JSON.parse(init.body)
    const primary = url.startsWith('https://primary')
    switch (b.method) {
      case 'eth_sendRawTransaction': {
        const raw = b.params[0] as Hex
        const t = parseTransaction(raw) as any
        if (Number(t.nonce) < chainNonce) return rpcErr(b.id, `nonce too low: next nonce ${chainNonce}, tx nonce ${t.nonce}`)
        if (primary) {
          accepted.push({ nonce: Number(t.nonce), hash: keccak256(raw), via: 'primary' })
          chainNonce = Number(t.nonce) + 1
          if (primaryTimesOut) {
            primaryTimesOut = false
            // the primary forwarded the tx to the sequencer, then the HTTP answer timed out
            throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
          }
          return json(b.id, keccak256(raw))
        }
        accepted.push({ nonce: Number(t.nonce), hash: keccak256(raw), via: 'fallback' })
        chainNonce = Number(t.nonce) + 1
        return json(b.id, keccak256(raw))
      }
      case 'eth_getTransactionByHash':
        if (primary && o.primaryLookupFails) return new Response('{"error":"Too Many Requests"}', { status: 429 })
        // the fallback lags a few blocks behind: it does not know the hash yet
        return json(b.id, primary ? accepted.find((a) => a.hash === b.params[0]) ?? null : null)
      case 'eth_getTransactionCount':
        return json(b.id, '0x' + (primary ? chainNonce : 7).toString(16))
    }
    throw new Error('unexpected ' + b.method)
  }) as unknown as typeof fetch
  const f = createFailover({ urls: ['https://primary.example/v2/abcdefghijklmnop0123456789', 'https://fallback.example'], retryCount: 0, fetch: fakeFetch })
  const sender = createSender({ request: f.request, account, chainId: CHAIN_ID, maxFeePerGas: () => 2n * GP })
  return { sender, accepted }
}

test('review-3 regression SRV-1 (M-6): a failed-over send is resolved by the original hash, never re-signed at N+1', async () => {
  const { sender, accepted } = srv1()
  await sender.warm()
  const hash = await sender.send({ to: VAULT, data: '0xdeadbeef', gas: 4_000_000n })
  assert.equal(accepted.length, 1, JSON.stringify(accepted))
  assert.deepEqual(accepted.map((a) => a.nonce), [7])
  assert.equal(hash, accepted[0].hash, 'the original transaction is the result')
  // the next send uses the next nonce (the nonce manager follows the chain)
  const h2 = await sender.send({ to: VAULT, data: '0xbeef', gas: 4_000_000n })
  assert.deepEqual(accepted.map((a) => a.nonce), [7, 8])
  assert.equal(h2, accepted[1].hash)
})

test('review-3 regression SRV-1 (M-6): when nobody can confirm the hash, the outcome is unknown and nothing is sent again', async () => {
  const { sender, accepted } = srv1({ primaryLookupFails: true })
  await sender.warm()
  await assert.rejects(sender.send({ to: VAULT, data: '0xdeadbeef', gas: 4_000_000n }), (e: any) => e instanceof SendOutcomeUnknown && e.hash === accepted[0].hash)
  assert.equal(accepted.length, 1, 'never a second copy of the same request')
})

// ---------------------------------------------------------------- SRV-2
function fakeChain(status: () => 'success' | 'reverted', spent = new Set<string>()) {
  let nonce = 0
  const mined = new Set<string>()
  const pub = {
    getGasPrice: async () => GP,
    getBalance: async () => 10n ** 21n,
    getCode: async () => undefined,
    getBlockNumber: async () => 1n,
    readContract: async ({ functionName, args }: { functionName: string; args?: any[] }) => (functionName === 'isSpent' ? spent.has(String(args?.[0]).toLowerCase()) : 18),
    call: async () => ({ data: undefined }),
    createAccessList: async () => ({ accessList: [], gasUsed: 2_710_000n }),
    estimateGas: async () => 2_710_000n,
    request: async ({ method, params }: { method: string; params?: any[] }) => {
      if (method === 'eth_getTransactionCount') return '0x' + nonce.toString(16)
      if (method === 'eth_sendRawTransaction') { nonce++; const h = keccak256(params![0]); mined.add(h); return h }
      if (method === 'eth_getTransactionReceipt') return mined.has(params![0]) ? { status: status() === 'success' ? '0x1' : '0x0', blockNumber: '0x2', logs: [] } : null
      if (method === 'eth_getTransactionByHash') return null
      throw new Error(method)
    },
  }
  return pub as unknown as RelayerPublicClient
}
const fee = bucketUp((VAULT_GAS.transfer * GP * 13_000n) / 10_000n)
let seq = 1
const body = () => ({
  proof: { proof: ('0x' + 'ab'.repeat(64)) as Hex, root: h32(1), inputNullifiers: [h32(++seq), h32(++seq), h32(++seq)], outputCommitments: [h32(4), h32(5), h32(6)], publicAmount: '0', extDataHash: h32(7) },
  extData: {
    recipient: addr(0xbeef), extAmount: '0', token: WHYPE, relayer: account.address, fee: '0', gasToken: WHYPE, gasFee: String(fee),
    encryptedOutput1: ENC, encryptedOutput2: ENC, encryptedGasOutput: ENC, adapterData: '0x',
  },
})

test('review-3 regression SRV-2 (M-7): front-run reverts (notes spent by another tx) do not pause relaying for everyone', async () => {
  let attacker = true
  const spent = new Set<string>()
  const pub = fakeChain(() => (attacker ? 'reverted' : 'success'), spent)
  const config = { ...relayerConfig({ RATE_LIMIT_PER_MIN: '0' }, { hub: HUB, WHYPE, USDC, vault: VAULT, ticketSwapAdapter: ADAPTER }, CHAIN_ID) }
  assert.equal(config.maxRevertsPerHour, 5, 'production default')
  const relayer = createRelayer({ pub, account, config, fetch: (async () => new Response('', { status: 404 })) as any })
  // attacker: 5 cheap transfers of its own dust notes; each one it also submits directly on-chain right after the
  // relayer's simulation (same calldata): its notes are spent by that copy, the relayer's copy reverts
  for (let i = 0; i < 5; i++) {
    const b = body()
    await relayer.vaultTransact(b)
    for (const n of b.proof.inputNullifiers) spent.add(n.toLowerCase())
  }
  await relayer.idle()
  attacker = false
  // an honest user with unrelated notes is served
  const r = await relayer.vaultTransact(body())
  assert.ok(r.hash)
  assert.equal(relayer.stats().raced, 5, 'classified as front-run races')
  assert.equal(relayer.stats().paused.vault, null)
  await relayer.idle()
  relayer.stop()
  void ZERO
})

test('review-3 regression SRV-2 (M-7): one client\'s genuine reverts throttle that client only (429), never a global 503', async () => {
  let attacker = true
  const pub = fakeChain(() => (attacker ? 'reverted' : 'success'))
  const config = { ...relayerConfig({ RATE_LIMIT_PER_MIN: '0', TRUST_PROXY: '1' }, { hub: HUB, WHYPE, USDC, vault: VAULT, ticketSwapAdapter: ADAPTER }, CHAIN_ID) }
  const relayer = createRelayer({ pub, account, config, fetch: (async () => new Response('', { status: 404 })) as any })
  const server: Server = createServer(relayer.handle)
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = async (ip: string) => {
    const r = await fetch(`${base}/v1/vault/transact`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body()) })
    return { status: r.status, body: (await r.json()) as any }
  }
  try {
    const codes: number[] = []
    for (let i = 0; i < 6; i++) {
      codes.push((await post('203.0.113.7')).status)
      await relayer.idle()
    }
    assert.deepEqual(codes, [200, 200, 200, 429, 429, 429], 'the reverting client is refused after RELAY_MAX_REVERTS_PER_CLIENT_HOUR (3)')
    attacker = false
    const honest = await post('198.51.100.9')
    assert.equal(honest.status, 200, JSON.stringify(honest.body))
    assert.equal(relayer.stats().paused.vault, null, 'one client never pauses the kind')
    await relayer.idle()
  } finally {
    relayer.stop()
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})
