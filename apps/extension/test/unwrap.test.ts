/**
 * Unwrap to HYPE in the extension: the popup's form rules (popup/whype.ts) and the worker's actions
 * (background/unwrap.ts, on wallet-core unwrapWhype.ts) against a mock JSON-RPC server. Nothing reaches a real chain.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createPublicClient, decodeFunctionData, getAddress, http, keccak256, parseTransaction, recoverTransactionAddress, type Hex } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'

import { unwrapActions } from '../src/background/unwrap'
import { UI_USER_ACTIONS } from '../src/background/autolock'
import { checkUnwrap, maxUnwrap, publicWhype, UNWRAP_NO_GAS, WHYPE_ARRIVES } from '../src/popup/whype'
import { unwrapCalldata, UnwrapError } from '@sotto/wallet-core/unwrapWhype'
import type { NetworkConfig } from '../src/shared/networks'

const E18 = 10n ** 18n
const WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81'
const GP = 500_000_000n
const EST = 35_420n
const hex = (n: bigint) => '0x' + n.toString(16)
const withdrawAbi = [{ type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] }] as const
// the public Hardhat / Foundry test phrase: a throwaway key for the mock chain only
const account = mnemonicToAccount('test test test test test test test test test test test junk')

// ------------------------------------------------------------------ the popup's form (pure)

test('amount: empty says nothing, junk / 0 / too many decimals / more than held are refused, a comma is a point', () => {
  const held = 2n * E18
  const native = E18 / 100n
  assert.deepEqual(checkUnwrap('', held, native), { ok: false, error: null })
  assert.deepEqual(checkUnwrap('   ', held, native), { ok: false, error: null })
  assert.match((checkUnwrap('abc', held, native) as any).error, /Enter the amount as a number/)
  assert.match((checkUnwrap('1.2.3', held, native) as any).error, /Enter the amount as a number/)
  assert.match((checkUnwrap('-1', held, native) as any).error, /Enter the amount as a number/)
  assert.match((checkUnwrap('0', held, native) as any).error, /above 0/)
  assert.match((checkUnwrap('0.0', held, native) as any).error, /above 0/)
  assert.match((checkUnwrap('0.' + '0'.repeat(18) + '1', held, native) as any).error, /at most 18 decimals/)
  assert.match((checkUnwrap('2.000000000000000001', held, native) as any).error, /More than the 2 WHYPE this public address holds/)
  assert.deepEqual(checkUnwrap('1,5', held, native), { ok: true, wei: 15n * E18 / 10n })
  assert.deepEqual(checkUnwrap('.5', held, native), { ok: true, wei: E18 / 2n })
  assert.deepEqual(checkUnwrap(' 2 ', held, native), { ok: true, wei: held })
  assert.deepEqual(checkUnwrap('0.000000000000000001', held, native), { ok: true, wei: 1n })
})

test('Max is the whole WHYPE balance to the last wei (the fee is paid in HYPE, not WHYPE)', () => {
  for (const held of [1n, E18, 1_234_567_890_123_456_789n, 37n * E18 + 5n]) {
    const c = checkUnwrap(maxUnwrap(held), held, 1n)
    assert.deepEqual(c, { ok: true, wei: held })
  }
  assert.equal(maxUnwrap(1_500_000_000_000_000_000n), '1.5')
})

test('no native HYPE on the public address: the form says it needs gas, whatever the amount', () => {
  for (const typed of ['', '1', 'abc']) assert.deepEqual(checkUnwrap(typed, E18, 0n), { ok: false, error: UNWRAP_NO_GAS, noGas: true })
  assert.match(UNWRAP_NO_GAS, /needs a little HYPE/)
})

test('Home reads the public WHYPE and HYPE from the portfolio rows (not the private side, not other tokens)', () => {
  const rows = [
    { token: 'native', symbol: 'HYPE', public: '7', private: '0' },
    { token: WHYPE, symbol: 'WHYPE', public: '123', private: '999' },
    { token: '0x' + '11'.repeat(20), symbol: 'USDC', public: '5', private: '0' },
  ]
  assert.deepEqual(publicWhype(rows), { held: 123n, native: 7n })
  assert.deepEqual(publicWhype(rows.slice(2)), { held: 0n, native: 0n })
  assert.deepEqual(publicWhype(null), { held: 0n, native: 0n })
})

test('the Send page note points at the extension\'s own unwrap, short and plain', () => {
  assert.match(WHYPE_ARRIVES, /^Arrives as WHYPE \(wrapped HYPE, 1:1\)\./)
  assert.match(WHYPE_ARRIVES, /Unwrap to HYPE on Home/)
  assert.doesNotMatch(WHYPE_ARRIVES, /Account page/)
  assert.ok(WHYPE_ARRIVES.length <= 160)
})

test('the calldata is WHYPE.withdraw(amount)', () => {
  const d = decodeFunctionData({ abi: withdrawAbi, data: unwrapCalldata(12_345n) })
  assert.deepEqual([d.functionName, d.args[0]], ['withdraw', 12_345n])
  assert.equal(unwrapCalldata(E18).slice(0, 10), '0x2e1a7d4d') // withdraw(uint256)
})

test('unwrapping is a user action (it extends the auto-lock window); the quote is not', () => {
  assert.equal(UI_USER_ACTIONS.has('unwrapWhype'), true)
  assert.equal(UI_USER_ACTIONS.has('unwrapQuote'), false)
})

// ------------------------------------------------------------------ the worker's actions (mock chain)

async function chain(o: { held: bigint; native: bigint; revert?: boolean }) {
  const log = { estimates: [] as any[], sent: [] as { raw: Hex; tx: any }[] }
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
          transactionHash: keccak256(s.raw), transactionIndex: '0x0', blockHash: block.hash, blockNumber: '0x10', from: account.address, to: WHYPE,
          cumulativeGasUsed: hex(EST), gasUsed: hex(EST), effectiveGasPrice: hex(GP), contractAddress: null, logs: [], logsBloom: block.logsBloom,
          status: o.revert ? '0x0' : '0x1', type: '0x2',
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
  const net: NetworkConfig = {
    chainId: 99901, name: 'Elysium', rpcUrl: url, currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    tokens: [{ symbol: 'WHYPE', address: WHYPE, decimals: 18 }], builtin: true, private: { deployment: { WHYPE } },
  }
  const activity: any[] = []
  let kept = 0
  const actions = unwrapActions({
    network: async () => net,
    client: (n) => createPublicClient({ transport: http(n.rpcUrl) }),
    address: () => account.address,
    signer: () => account,
    log: async (x) => { activity.push(x) },
    keepAlive: async (fn) => { kept++; return fn() },
  })
  return { actions, log, activity, kept: () => kept, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()) }) }
}

test('worker: the quote checks and prices the unwrap without signing anything', async () => {
  const c = await chain({ held: 2n * E18, native: E18 / 100n })
  try {
    const q = await c.actions.unwrapQuote({ amount: '1.5' })
    assert.equal(q.ok, true)
    if (!q.ok) return
    assert.equal(q.amount, (15n * E18 / 10n).toString())
    assert.equal(q.held, (2n * E18).toString())
    assert.equal(q.maxFee, ((EST + EST / 4n) * 2n * GP).toString())
    assert.equal(getAddress(q.whype), WHYPE)
    assert.equal(getAddress(q.from), account.address)
    assert.equal(c.log.sent.length, 0)
    assert.equal(c.activity.length, 0)
    // refusals come back as data the popup shows
    const more = await c.actions.unwrapQuote({ amount: '3' })
    assert.equal(more.ok === false && more.reason, 'AMOUNT')
    const junk = await c.actions.unwrapQuote({ amount: 'one' })
    assert.equal(junk.ok === false && junk.reason, 'AMOUNT')
    assert.equal(c.log.sent.length, 0)
  } finally {
    await c.close()
  }
})

test('worker: unwrapWhype signs WHYPE.withdraw(amount) from the selected public account, gas + fee as the site, logs Activity', async () => {
  const c = await chain({ held: 2n * E18, native: E18 / 100n })
  try {
    const hash = await c.actions.unwrapWhype({ amount: '1.000000000000000005' })
    assert.equal(c.log.sent.length, 1)
    const { raw, tx } = c.log.sent[0]
    assert.equal(hash, keccak256(raw))
    assert.equal(getAddress(tx.to), WHYPE)
    const d = decodeFunctionData({ abi: withdrawAbi, data: tx.data })
    assert.deepEqual([d.functionName, d.args[0]], ['withdraw', E18 + 5n])
    assert.equal(tx.value ?? 0n, 0n)
    assert.equal(tx.gas, EST + EST / 4n)
    assert.equal(tx.maxFeePerGas, 2n * GP)
    assert.equal(tx.maxPriorityFeePerGas ?? 0n, 0n)
    assert.equal(tx.chainId, 99901)
    assert.equal(await recoverTransactionAddress({ serializedTransaction: raw as never }), account.address)
    assert.equal(c.kept(), 1, 'the worker is kept up while it waits for the receipt')
    assert.deepEqual(c.activity.map((x) => [x.kind, x.status, x.hash, x.amount]), [['unwrap', 'confirmed', hash, '1.000000000000000005 WHYPE']])
  } finally {
    await c.close()
  }
})

test('worker: no native HYPE for gas -> NO_GAS, nothing signed or sent (quote and unwrap)', async () => {
  const c = await chain({ held: E18, native: 0n })
  try {
    const q = await c.actions.unwrapQuote({ amount: '1' })
    assert.equal(q.ok, false)
    if (q.ok) return
    assert.equal(q.reason, 'NO_GAS')
    assert.match(q.message, /needs a little HYPE for gas/)
    assert.ok(BigInt(q.needWei!) > 0n)
    await assert.rejects(c.actions.unwrapWhype({ amount: '1' }), (e: unknown) => e instanceof UnwrapError && e.data.reason === 'NO_GAS')
    assert.equal(c.log.sent.length, 0)
    assert.equal(c.activity.length, 0)
  } finally {
    await c.close()
  }
})

test('worker: a reverted unwrap is an error and shows as failed in Activity', async () => {
  const c = await chain({ held: E18, native: E18, revert: true })
  try {
    await assert.rejects(c.actions.unwrapWhype({ amount: '1' }), /unwrap reverted/)
    assert.equal(c.log.sent.length, 1)
    assert.deepEqual(c.activity.map((x) => [x.kind, x.status]), [['unwrap', 'failed']])
  } finally {
    await c.close()
  }
})
