/**
 * Review-2 regression tests (M-4, relayer time-dependent reverts). Mocked RPC only. Each keeps the attack sequence of
 * the original PoC and asserts the FIXED behaviour:
 *  A) a ticket whose signed order deadline is now+1 s used to be accepted, simulated (passes at `latest`) and SENT,
 *     then failed on-chain (`block.timestamp <= o.deadline`) at the relayer's cost. Now: refused, nothing simulated
 *     or sent (order deadline needs RELAY_MIN_DEADLINE_SEC of headroom).
 *  B) a reverted relayed tx used to ban its nullifiers only for RELAY_BAN_TTL_SEC and only in memory: after the TTL or
 *     a restart the SAME unspent notes were relayed and paid for again. Now: the ban holds after the TTL and across a
 *     restart (a new instance on the same RELAY_STATE_DIR) until the notes are seen spent: only 1 send.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAddress, parseTransaction, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { VAULT_GAS, bucketUp, encodeTicketData, ticketIdOf, signTicketOrder, ticketDomain, type TicketOrder } from '@sotto/client'
import { createRelayer, relayerConfig, type RelayerConfig, type RelayerPublicClient } from '../src/relayer'

const CHAIN_ID = 31337
const GP = 1_000_000_000n
const account = privateKeyToAccount(('0x' + '11'.repeat(32)) as Hex)
const addr = (n: number) => getAddress('0x' + n.toString(16).padStart(40, '0'))
const ZERO = addr(0)
const [HUB, WHYPE, USDC, VAULT, ADAPTER] = [0x1001, 0x1002, 0x1003, 0x1004, 0x1005].map(addr)
const MEME = addr(0x1007)
const ENC = ('0x' + '00'.repeat(1224)) as Hex
const h32 = (n: bigint | number) => ('0x' + BigInt(n).toString(16).padStart(64, '0')) as Hex
const fee = bucketUp((VAULT_GAS.ticket * GP * 13_000n) / 10_000n)

function chain(status: 'success' | 'reverted') {
  const sent: any[] = []
  const calls: any[] = []
  const pub = {
    getGasPrice: async () => GP,
    getBalance: async () => 10n ** 21n,
    getCode: async () => undefined,
    getBlockNumber: async () => 1n,
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'isSpent' ? false : 18),
    call: async (a: any) => (calls.push(a), { data: undefined }), // simulation at `latest` passes
    createAccessList: async () => ({ accessList: [], gasUsed: 3_000_000n }),
    estimateGas: async () => 3_000_000n,
    getTransactionReceipt: async () => ({ status, logs: [], blockNumber: 1n }),
    // the relayer's own sends + receipt polls (raw JSON-RPC, src/sender.ts)
    request: async ({ method, params }: { method: string; params?: any[] }) => {
      if (method === 'eth_getTransactionCount') return '0x' + sent.length.toString(16)
      if (method === 'eth_sendRawTransaction') return wallet.sendTransaction(parseTransaction(params![0]))
      if (method === 'eth_getTransactionReceipt') return { status: status === 'success' ? '0x1' : '0x0', logs: [], blockNumber: '0x1' }
      throw new Error(`unexpected request ${method}`)
    },
  }
  const wallet = { sendTransaction: async (a: any) => (sent.push(a), h32(0xa000 + sent.length)) }
  return { sent, calls, pub: pub as unknown as RelayerPublicClient }
}
function relayer(c: ReturnType<typeof chain>, cfg: Partial<RelayerConfig> = {}) {
  const config = { ...relayerConfig({ RATE_LIMIT_PER_MIN: '0' }, { hub: HUB, WHYPE, USDC, vault: VAULT, ticketSwapAdapter: ADAPTER }, CHAIN_ID), ...cfg }
  return createRelayer({ pub: c.pub, account, config, fetch: (async () => new Response('{}', { status: 404 })) as any })
}

async function ticket(deadlineIn: bigint, nullifiers: Hex[]) {
  const orderKey = ('0x' + '22'.repeat(32)) as Hex
  const now = BigInt(Math.floor(Date.now() / 1000))
  const adapterData = encodeTicketData({ orderSigner: privateKeyToAccount(orderKey).address, notePubkey: 1n, blinding: 2n, tokenOut: ZERO, expiry: now + 3600n })
  const order: TicketOrder = {
    ticket: ticketIdOf(adapterData), executor: ZERO, target: addr(0x2001), callData: '0x1234', nativeIn: false, nativeOut: false,
    usePermit2: false, tokenOut: MEME, minOut: 1n, deadline: now + deadlineIn, encryptedOutput: ENC,
    mid: ZERO, target2: ZERO, callData2: '0x', amountOffset2: 0n, usePermit2Leg2: false,
  }
  const signature = await signTicketOrder(orderKey, ticketDomain(CHAIN_ID, ADAPTER), order)
  return {
    proof: { proof: ('0x' + 'ab'.repeat(64)) as Hex, root: h32(1), inputNullifiers: nullifiers, outputCommitments: [h32(4), h32(5), h32(6)], publicAmount: '0', extDataHash: h32(7) },
    extData: {
      recipient: ADAPTER, extAmount: String(-(10n ** 17n)), token: WHYPE, relayer: ADAPTER, fee: String(fee), gasToken: ZERO, gasFee: '0',
      encryptedOutput1: ENC, encryptedOutput2: ENC, encryptedGasOutput: ENC, adapterData,
    },
    order: { ...order, minOut: '1', deadline: String(order.deadline), amountOffset2: '0' },
    signature,
  }
}

test('r2 PoC A fixed: an order deadline of now+1 s is refused before simulation, nothing is sent', async () => {
  const c = chain('success')
  const r = relayer(c)
  await assert.rejects(r.vaultTicket(await ticket(1n, [h32(0x51), h32(0x52), h32(0x53)])), /order deadline expired or too close/)
  await r.idle()
  assert.equal(c.calls.length, 0, 'not even simulated')
  assert.equal(c.sent.length, 0, 'nothing sent')
  assert.equal(r.stats().inflight, 0, 'the notes are not held')
  // with the headroom the same ticket goes through (the client library default order TTL is 120 s)
  await r.vaultTicket(await ticket(120n, [h32(0x51), h32(0x52), h32(0x53)]))
  assert.equal(c.sent.length, 1)
  await r.idle()
})

test('r2 PoC B fixed: after a revert the same notes stay refused after the ban TTL and after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sotto-relayer-'))
  try {
    const nulls = [h32(0x61), h32(0x62), h32(0x63)]
    const c = chain('reverted')
    const r = relayer(c, { banTtlMs: 50, stateDir: dir })
    await r.vaultTicket(await ticket(60n, nulls))
    await r.idle()
    await assert.rejects(r.vaultTicket(await ticket(60n, nulls)), /reverted on-chain/)
    await new Promise((ok) => setTimeout(ok, 80))
    // the old in-memory TTL has passed: the same unspent notes are still refused
    await assert.rejects(r.vaultTicket(await ticket(60n, nulls)), /reverted on-chain/)
    // restart: a fresh instance on the same state directory still refuses them
    const r2 = relayer(c, { stateDir: dir })
    await assert.rejects(r2.vaultTicket(await ticket(60n, nulls)), /reverted on-chain/)
    await r2.idle()
    assert.equal(c.sent.length, 1, 'one reverting send for one set of notes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
