/**
 * Speed report 2, round 2: make private waited up to three receipts with viem's default wait (one ask, then new block
 * number, transaction, ask again; 4 s between misses on a chain without a block time). waitReceipt asks for the receipt
 * every 200 ms and hands over to viem's wait after the fast window. Local sim (bench/deposit.ts, RTT 275 ms, inclusion
 * 0.34 s): HYPE -> private 6.9 -> 5.3 s; with a 1.2 s inclusion 18.9 -> 7.7 s.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Hex } from 'viem'
import { waitReceipt } from '../src/receipt'

const H = `0x${'ab'.repeat(32)}` as Hex
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('waitReceipt: asks again without waiting for a block and returns the receipt the node has', async () => {
  const t0 = Date.now()
  let asks = 0
  let waited = 0
  const client = {
    async getTransactionReceipt() { asks++; await sleep(30); if (Date.now() - t0 < 250) throw new Error('not found'); return { status: 'success', transactionHash: H } },
    async waitForTransactionReceipt() { waited++; return new Promise(() => {}) },
  }
  const r = await waitReceipt(client, H, { everyMs: 50 })
  assert.equal(r.status, 'success')
  assert.ok(Date.now() - t0 < 600, `took ${Date.now() - t0} ms`)
  assert.ok(asks >= 4)
  assert.equal(waited, 0)
  const before = asks
  await sleep(150)
  assert.equal(asks, before, 'no asks after the answer')
})

test('waitReceipt: after the fast window viem\'s own wait decides (a revert or a timeout is not swallowed)', async () => {
  let pollingInterval: number | undefined
  const client = {
    async getTransactionReceipt(): Promise<any> { throw new Error('not found') },
    async waitForTransactionReceipt(a: { pollingInterval?: number }) { pollingInterval = a.pollingInterval; throw new Error('timed out') },
  }
  await assert.rejects(waitReceipt(client, H, { everyMs: 20, fastMs: 100 }), /timed out/)
  assert.equal(pollingInterval, 500)
  const reverted = { status: 'reverted' }
  const late = {
    async getTransactionReceipt(): Promise<any> { throw new Error('rate limited') },
    async waitForTransactionReceipt() { return reverted },
  }
  assert.equal(await waitReceipt(late, H, { everyMs: 20, fastMs: 60 }), reverted)
})

test('waitReceipt: a client without getTransactionReceipt (test stubs) uses its wait', async () => {
  const r = { status: 'success' }
  assert.equal(await waitReceipt({ waitForTransactionReceipt: async () => r }, H), r)
})
