/**
 * SiteConnect.unwrapWhype: WHYPE on the site wallet's public account -> native HYPE (WHYPE.withdraw), against a mock
 * JSON-RPC server. The vault pays withdrawals out in WHYPE; wallets such as MetaMask show only native HYPE.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MemoryStore } from '@sotto/client'
import { decodeFunctionData, getAddress, keccak256, parseTransaction, recoverTransactionAddress, type Hex } from 'viem'

import { Keyring } from '../src/keyring'
import { MemoryKV } from '../src/kv'
import type { NetworkConfig } from '../src/networkTypes'
import { SiteConnect, UnwrapError } from '../src/siteConnect'

const kdf = { N: 1024, r: 8, p: 1 }
const PHRASE = 'test test test test test test test test test test test junk'
const WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81'
const GP = 500_000_000n
const EST = 35_420n
const E18 = 10n ** 18n
const hex = (n: bigint) => '0x' + n.toString(16)
const withdrawAbi = [{ type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] }] as const

async function chain(o: { held: bigint; native: bigint }) {
  const log = { methods: [] as string[], estimates: [] as any[], sent: [] as { raw: Hex; tx: any }[] }
  const block = {
    number: '0x10', hash: '0x' + '11'.repeat(32), parentHash: '0x' + '00'.repeat(32), timestamp: '0x6b108000', baseFeePerGas: hex(GP),
    gasLimit: '0x4000000000000', gasUsed: '0x0', miner: '0x' + '00'.repeat(20), extraData: '0x', logsBloom: '0x' + '00'.repeat(256),
    transactions: [], difficulty: '0x1', nonce: '0x0000000000000000', sha3Uncles: '0x' + '00'.repeat(32), size: '0x1', stateRoot: '0x' + '00'.repeat(32),
    receiptsRoot: '0x' + '00'.repeat(32), transactionsRoot: '0x' + '00'.repeat(32), uncles: [], mixHash: '0x' + '00'.repeat(32),
  }
  const answer = (method: string, params: any[]): unknown => {
    switch (method) {
      case 'eth_chainId': return hex(99901n)
      case 'eth_blockNumber': return '0x10'
      case 'eth_getBlockByNumber': return block
      case 'eth_gasPrice': return hex(GP)
      case 'eth_maxPriorityFeePerGas': return '0x0'
      case 'eth_getBalance': return hex(o.native)
      case 'eth_call': return '0x' + o.held.toString(16).padStart(64, '0')
      case 'eth_getTransactionCount': return '0x3'
      case 'eth_estimateGas':
        log.estimates.push(params[0])
        if (o.native === 0n) throw { code: -32000, message: 'insufficient funds for gas * price + value: balance 0' }
        return hex(EST)
      case 'eth_sendRawTransaction': {
        const raw = params[0] as Hex
        log.sent.push({ raw, tx: parseTransaction(raw) })
        return keccak256(raw)
      }
      case 'eth_getTransactionReceipt': {
        const s = log.sent[0]
        if (!s) return null
        return {
          transactionHash: keccak256(s.raw), transactionIndex: '0x0', blockHash: block.hash, blockNumber: '0x10', from: '0x' + '00'.repeat(20), to: WHYPE,
          cumulativeGasUsed: hex(EST), gasUsed: hex(EST), effectiveGasPrice: hex(GP), contractAddress: null, logs: [], logsBloom: block.logsBloom, status: '0x1', type: '0x2',
        }
      }
      case 'eth_getTransactionByHash': return null
    }
    throw { code: -32601, message: `method ${method} not mocked` }
  }
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const one = (r: { id: number; method: string; params?: any[] }) => {
        log.methods.push(r.method)
        try {
          return { jsonrpc: '2.0', id: r.id, result: answer(r.method, r.params ?? []) }
        } catch (e) {
          return { jsonrpc: '2.0', id: r.id, error: e }
        }
      }
      const q = JSON.parse(body)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)))
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, log, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()) }) }
}

async function setup(o: { held: bigint; native: bigint }) {
  const c = await chain(o)
  const ring = new Keyring(new MemoryKV(), { kdf })
  await ring.create(PHRASE, 'pw-123456')
  const NET: NetworkConfig = {
    chainId: 99901, name: 'Elysium', rpcUrl: c.url, currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    tokens: [{ symbol: 'WHYPE', address: WHYPE, decimals: 18 }], builtin: true, private: { deployment: { WHYPE } },
  }
  const sc = new SiteConnect({
    origin: 'http://localhost:3300', ring: () => ring, network: NET, prover: { prove: async () => { throw new Error('no prover') } } as never,
    store: new MemoryStore(), approve: async () => true as never, emit: () => {}, ordersIntervalMs: 0,
  })
  return { sc, ring, ...c }
}

test('unwrapWhype: WHYPE.withdraw(amount) from the public account, gas = estimate (with the fee) + 25%, no priority fee', async () => {
  const { sc, ring, log, close } = await setup({ held: 2n * E18, native: E18 / 100n })
  try {
    const hash = await sc.unwrapWhype(E18 + 5n)
    assert.equal(log.sent.length, 1)
    const { raw, tx } = log.sent[0]
    assert.equal(hash, keccak256(raw))
    assert.equal(getAddress(tx.to), WHYPE)
    const call = decodeFunctionData({ abi: withdrawAbi, data: tx.data })
    assert.deepEqual([call.functionName, call.args[0]], ['withdraw', E18 + 5n])
    assert.equal(tx.value ?? 0n, 0n)
    assert.equal(tx.gas, EST + EST / 4n)
    assert.equal(tx.maxFeePerGas, 2n * GP)
    assert.equal(tx.maxPriorityFeePerGas ?? 0n, 0n) // parseTransaction leaves a 0 field out
    assert.equal(tx.chainId, 99901)
    assert.equal(await recoverTransactionAddress({ serializedTransaction: raw as never }), getAddress(ring.selected.address))
    // the estimate carried the fee (Nitro only counts the L1 data gas then)
    assert.equal(BigInt(log.estimates[0].maxFeePerGas), 2n * GP)
    assert.equal(getAddress(log.estimates[0].from), getAddress(ring.selected.address))
  } finally {
    await close()
  }
})

test('unwrapWhype: no native HYPE for gas -> NO_GAS before anything is signed', async () => {
  const { sc, log, close } = await setup({ held: E18, native: 0n })
  try {
    await assert.rejects(sc.unwrapWhype(E18), (e: unknown) => e instanceof UnwrapError && e.data.reason === 'NO_GAS' && /needs a little HYPE for gas/.test(e.message))
    assert.equal(log.sent.length, 0)
  } finally {
    await close()
  }
})

test('unwrapWhype: too little native HYPE for the estimated gas -> NO_GAS with the amount needed', async () => {
  const need = (EST + EST / 4n) * 2n * GP
  const { sc, log, close } = await setup({ held: E18, native: need - 1n })
  try {
    await assert.rejects(sc.unwrapWhype(E18), (e: unknown) => e instanceof UnwrapError && e.data.reason === 'NO_GAS' && e.data.needWei === need.toString())
    assert.equal(log.sent.length, 0)
  } finally {
    await close()
  }
})

test('unwrapWhype: more than the WHYPE held, or 0 -> AMOUNT', async () => {
  const { sc, log, close } = await setup({ held: E18, native: E18 })
  try {
    await assert.rejects(sc.unwrapWhype(E18 + 1n), (e: unknown) => e instanceof UnwrapError && e.data.reason === 'AMOUNT')
    await assert.rejects(sc.unwrapWhype(0n), (e: unknown) => e instanceof UnwrapError && e.data.reason === 'AMOUNT')
    assert.equal(log.sent.length, 0)
  } finally {
    await close()
  }
})
