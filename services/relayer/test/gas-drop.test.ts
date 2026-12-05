/**
 * Gas drop on a Nitro chain (production bug 2026-12-02): a plain HYPE transfer needs 21000 + the L1 "poster" gas, so
 * a drop sent with a limit of exactly 21000 was refused by the node with -32000 "intrinsic gas too low" (viem:
 * "Missing or invalid parameters.") on every withdrawal with gasDrop. The fake chain below refuses like Elysium does;
 * eth_estimateGas counts the poster gas only when a fee is given (as Nitro does).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, keccak256, parseTransaction, InvalidInputRpcError, RpcRequestError, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { VAULT_GAS, GAS_DROP_UNITS, bucketUp } from '@sotto/client'
import { createRelayer, relayerConfig, type RelayerConfig, type RelayerPublicClient } from '../src/relayer'

const CHAIN_ID = 31337
const GP = 1_000_000_000n
const account = privateKeyToAccount(('0x' + '22'.repeat(32)) as Hex)
const addr = (n: number) => getAddress('0x' + n.toString(16).padStart(40, '0'))
const ZERO = addr(0)
const [HUB, WHYPE, USDC, VAULT, ADAPTER] = [0x1001, 0x1002, 0x1003, 0x1004, 0x1005].map(addr)
// a recipient with no long run of zeros: its hex must never appear in a log line
const USER = getAddress('0xf18424d46f2889aa0e524235d3e0a4df2ac8fca9')
const ENC = ('0x' + '00'.repeat(1224)) as Hex
const h32 = (n: bigint | number) => ('0x' + BigInt(n).toString(16).padStart(64, '0')) as Hex
let seq = 9000
const fresh = () => h32(++seq)
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))
/** L1 poster gas of a plain transfer (Elysium, Dec 2026: eth_estimateGas with a fee = 0x52ae = 21166) */
const POSTER = 166n

/** the error viem's client.request makes of a JSON-RPC -32000 answer (buildRequest -> InvalidInputRpcError) */
function nodeError(method: string, params: unknown, message: string) {
  return new InvalidInputRpcError(new RpcRequestError({ body: { method, params }, url: 'https://rpc.example/v2/key', error: { code: -32000, message } }))
}

function nitroChain(o: { refuse?: (t: any) => string | null } = {}) {
  let nonce = 0
  const log = { sent: [] as any[], refused: [] as any[], estimates: [] as any[], rpc: [] as string[] }
  const pub = {
    getGasPrice: async () => GP,
    getBalance: async () => 10n ** 21n,
    getCode: async () => undefined,
    getBlockNumber: async () => 1n,
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'isSpent' ? false : 18),
    call: async () => ({ data: undefined }),
    createAccessList: async () => ({ accessList: [], gasUsed: 2_710_000n }),
    estimateGas: async () => 2_710_000n,
    getTransactionReceipt: async () => null,
    request: async ({ method, params }: { method: string; params?: any[] }) => {
      log.rpc.push(method)
      switch (method) {
        case 'eth_getTransactionCount': return '0x' + nonce.toString(16)
        case 'eth_estimateGas': {
          const a = params![0]
          log.estimates.push(a)
          // Nitro: the poster gas is only counted when the estimate is given a fee
          return '0x' + (21_000n + (a.maxFeePerGas ? POSTER : 0n)).toString(16)
        }
        case 'eth_sendRawTransaction': {
          const raw = params![0] as Hex
          const t = parseTransaction(raw) as any
          const plain = !t.data || t.data === '0x'
          if (Number(t.nonce) !== nonce) throw nodeError(method, params, `nonce too low: next nonce ${nonce}, tx nonce ${t.nonce}`)
          if (plain && t.gas < 21_000n + POSTER) throw nodeError(method, params, `err: intrinsic gas too low (supplied gas ${t.gas})`)
          const why = o.refuse?.(t)
          if (why) {
            log.refused.push(t)
            throw nodeError(method, params, why)
          }
          nonce++
          log.sent.push({ ...t, to: getAddress(t.to) })
          return keccak256(raw)
        }
        case 'eth_getTransactionByHash': return null
        case 'eth_getTransactionReceipt':
          return { status: '0x1', blockNumber: '0x2a', logs: [{ address: VAULT, topics: [h32(9)], data: '0x01', logIndex: '0x3' }] }
      }
      throw new Error(`unexpected request ${method}`)
    },
  }
  return { log, pub: pub as unknown as RelayerPublicClient }
}
const dep = { hub: HUB, WHYPE, USDC, vault: VAULT, ticketSwapAdapter: ADAPTER }
const fakeFetch = (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch
function setup(o: Parameters<typeof nitroChain>[0] = {}, cfg: Partial<RelayerConfig> = {}) {
  const chain = nitroChain(o)
  const config = { ...relayerConfig({ RATE_LIMIT_PER_MIN: '0' }, dep, CHAIN_ID), gasDropRetryMs: 10, ...cfg }
  return { ...chain, relayer: createRelayer({ pub: chain.pub, account, config, fetch: fakeFetch }) }
}
function withdrawal(recipient: Address = USER) {
  const fee = bucketUp(((VAULT_GAS.withdraw * GP + 21_000n * GP) * 13_000n) / 10_000n + bucketUp(GAS_DROP_UNITS * GP))
  return {
    proof: {
      proof: ('0x' + 'ab'.repeat(64)) as Hex, root: h32(1), inputNullifiers: [fresh(), fresh(), fresh()],
      outputCommitments: [h32(4), h32(5), h32(6)], publicAmount: '0', extDataHash: h32(7),
    },
    extData: {
      recipient, extAmount: String(-(10n ** 18n)), token: WHYPE, relayer: account.address, fee: String(fee),
      gasToken: ZERO, gasFee: '0', encryptedOutput1: ENC, encryptedOutput2: ENC, encryptedGasOutput: ENC, adapterData: '0x',
    },
    gasDrop: true,
  }
}
/** console.error lines while `fn` runs */
async function errors(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = []
  const orig = console.error
  console.error = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  try {
    await fn()
  } finally {
    console.error = orig
  }
  return lines
}

test('gas drop on Nitro: the limit covers the L1 poster gas (estimated with the fee), so the drop arrives', async () => {
  const { relayer, log } = setup()
  let w: any
  const lines = await errors(async () => {
    w = await relayer.vaultTransact(withdrawal())
    await relayer.idle()
  })
  assert.deepEqual(lines.filter((l) => l.includes('gas drop')), [], 'no gas drop failure')
  assert.equal(log.sent.length, 2, 'withdrawal + drop')
  const drop = log.sent[1]
  assert.equal(drop.to, USER)
  assert.equal(drop.value, BigInt(w.gasDrop))
  assert.ok(drop.gas >= 21_000n + POSTER, `limit ${drop.gas} covers 21000 + poster gas`)
  assert.equal(drop.gas, 21_166n + 21_166n / 4n + 1000n)
  // the estimate was asked with the fee the drop is sent with (without it Nitro leaves out the poster gas)
  assert.equal(log.estimates.length, 1)
  assert.equal(BigInt(log.estimates[0].maxFeePerGas), drop.maxFeePerGas)
  assert.equal(getAddress(log.estimates[0].from), account.address)
  assert.equal(relayer.stats().gasDrops.sent, 1)
})

test('gas drop: a refused drop is retried once; the log has the RPC method and the error chain, never the user', async () => {
  const { relayer, log } = setup({ refuse: (t) => (!t.data || t.data === '0x' ? `insufficient funds for gas * price + value: address ${USER} have 0 want ${t.value}` : null) })
  let w: any
  const lines = await errors(async () => {
    w = await relayer.vaultTransact(withdrawal())
    await relayer.idle()
  })
  assert.equal(log.sent.length, 1, 'only the withdrawal went through')
  assert.equal(log.refused.length, 2, 'the drop was tried twice')
  const failed = lines.filter((l) => l.startsWith('gas drop failed'))
  assert.equal(failed.length, 2)
  assert.match(failed[0], /attempt 1\/2, retrying/)
  assert.match(failed[1], /attempt 2\/2\)/)
  for (const l of failed) {
    assert.match(l, /at eth_sendRawTransaction/)
    assert.match(l, /Missing or invalid parameters/)
    assert.match(l, /insufficient funds for gas \* price \+ value/, 'the node message (details) is in the line')
    assert.ok(!l.toLowerCase().includes(USER.slice(2).toLowerCase()), 'no recipient address')
    assert.ok(!l.toLowerCase().includes(w.hash.slice(2, 20).toLowerCase()), 'no withdrawal hash')
    assert.ok(!/Request body|rpc\.example|key/.test(l), 'no request echo / URL')
  }
  assert.deepEqual({ ...relayer.stats().gasDrops }, { sent: 0, failed: 1, retried: 1, estimateFailed: 0 })
})

test('gas drop: a nonce-type refusal is not retried (the bytes may be known: no second drop)', async () => {
  const { relayer, log } = setup({ refuse: (t) => (!t.data || t.data === '0x' ? 'replacement transaction underpriced' : null) })
  const lines = await errors(async () => {
    await relayer.vaultTransact(withdrawal())
    await relayer.idle()
  })
  assert.equal(log.refused.length, 1)
  const failed = lines.filter((l) => l.startsWith('gas drop failed'))
  assert.equal(failed.length, 1)
  assert.match(failed[0], /attempt 1\/2\) at eth_sendRawTransaction: .*replacement transaction underpriced/)
  assert.equal(relayer.stats().gasDrops.failed, 1)
})

test('gas drop: a failed estimate falls back to a fixed limit that still covers the poster gas', async () => {
  const { relayer, log, pub } = setup()
  const raw = (pub as any).request
  ;(pub as any).request = async (a: { method: string; params?: any[] }) => {
    if (a.method === 'eth_estimateGas') throw nodeError(a.method, a.params, 'execution reverted')
    return raw(a)
  }
  const lines = await errors(async () => {
    await relayer.vaultTransact(withdrawal())
    await relayer.idle()
  })
  assert.equal(log.sent.length, 2)
  assert.equal(log.sent[1].gas, 50_000n)
  assert.equal(lines.filter((l) => l.includes('eth_estimateGas failed')).length, 1)
  assert.ok(lines.every((l) => !l.toLowerCase().includes(USER.slice(2).toLowerCase())))
  await sleep(0)
})
