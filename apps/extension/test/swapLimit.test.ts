/** the limit of the numbers on the Swap page goes worker -> popup -> worker unchanged, through the popup's real `call` */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { SwapLimit } from '@sotto/client'
import { toWire } from '../src/shared/json'
import { costRows, limitFromWire, limitToWire, quoteNoFeeFunds, upTo } from '../src/shared/swapLimit'
import { noFeeFunds } from '@sotto/wallet-core/connect'

const WHYPE = '0x5555555555555555555555555555555555555555'
const limits: SwapLimit[] = [
  // the fee comes from a private gas note, after two merges
  { amountIn: 30000000000000000n, minOut: 2863777397331234567890123n, cap: { feeToken: WHYPE, fee: 3_600_000_000_000_001n, merges: 2, cached: true } },
  // the token pays the fee
  { amountIn: 102000_000000n, minOut: 1n, cap: { feeToken: WHYPE, fee: 60_000n, merges: 0, cached: true } },
]

test('the swap limit survives both messages, and the popup passes it back as it came', async () => {
  let answer: unknown
  let got: any
  // like Chrome: what is sent is JSON (a bigint throws)
  ;(globalThis as any).chrome = { runtime: { sendMessage: async (m: unknown) => { got = JSON.parse(JSON.stringify(m)); return JSON.parse(JSON.stringify(answer)) } } }
  const { call } = await import('../src/popup/dom')
  for (const l of limits) {
    answer = { ok: true, result: toWire({ amountOut: 5n, limit: limitToWire(l) }) }
    const q = await call('swapQuote', {})
    answer = { ok: true, result: {} }
    await call('submitPrepared', { id: 'x', limit: q.limit })
    assert.deepEqual(limitFromWire(got.args.limit), l)
  }
  assert.equal(limitFromWire(undefined), undefined)
})

test('the Swap page says what leaves, the fee it can cost and how many transactions, never less than the limit', () => {
  const from = { token: WHYPE.toUpperCase().replace('0X', '0x'), symbol: 'WHYPE', decimals: 18 }
  const wire = limitToWire(limits[0])
  assert.deepEqual(costRows({ spent: limits[0].amountIn + limits[0].cap.fee, limit: wire }, from), [
    ['Leaves your private balance', 'up to 0.033601 WHYPE'], ['Network fee', 'up to 0.003601 WHYPE (included above)'], ['Transactions', 'up to 3: parts of your balance are joined first'],
  ])
  const usdc = { token: '0xb88339CB7199b77E23DB6E890353E22632Ba630f', symbol: 'USDC', decimals: 6 }
  assert.deepEqual(costRows({ spent: '30000000', limit: { ...wire, merges: 0 } }, usdc), [['Leaves your private balance', 'up to 30 USDC'], ['Network fee', 'up to 0.003601 HYPE from your private HYPE']])
  assert.deepEqual(costRows({ spent: '30000000', limit: { ...wire, fee: '0', merges: 0 } }, usdc), [['Leaves your private balance', 'up to 30 USDC']])
  assert.deepEqual([upTo(1n, 18), upTo(10n ** 18n, 18), upTo(5n, 2), upTo(0n, 6)], ['0.000001', '1', '0.05', '0'])
})

test('the popup quote says "no fee funds" before the click only when nothing can pay the relayer fee', async () => {
  const STOCK = '0x1126a6AfA1C0b3dE7dB2cB4C6b2D3a8c9e0F1234'
  const unpaidLimit: SwapLimit = { amountIn: 5n * 10n ** 18n, minOut: 1n, cap: { feeToken: STOCK, fee: 0n, merges: 0, cached: true } }
  const refuse = (m: string) => async () => { throw Object.assign(new Error(m), m.includes('UNPRICEABLE') ? { code: 'RELAYER_FEE_UNPRICEABLE' } : {}) }
  const asked: bigint[] = []
  // a stock and no private WHYPE note at all: the fee plan refuses -> said with the price (mainnet fork 2026-12-11, R4)
  assert.equal(await quoteNoFeeFunds({ spent: unpaidLimit.amountIn, limit: unpaidLimit }, async (x) => { asked.push(x); return refuse('[RELAYER_FEE_UNPRICEABLE] cannot bound a relayer fee in ' + STOCK)() }, noFeeFunds), true)
  assert.deepEqual(asked, [unpaidLimit.amountIn])
  // WHYPE only in a quick-buy ticket: the plan pays from it (no refusal) -> no warning
  assert.equal(await quoteNoFeeFunds({ spent: unpaidLimit.amountIn, limit: unpaidLimit }, async () => ({ via: 'gas-note' }), noFeeFunds), false)
  // a fee from a WHYPE note within the limit, or one taken in the input: never asked
  const never = async () => { throw new Error('not asked') }
  assert.equal(await quoteNoFeeFunds({ spent: limits[0].amountIn, limit: limits[0] }, never, noFeeFunds), false)
  assert.equal(await quoteNoFeeFunds({ spent: unpaidLimit.amountIn + 7n, limit: unpaidLimit }, never, noFeeFunds), false)
  assert.equal(await quoteNoFeeFunds({}, never, noFeeFunds), false)
  // another refusal (relayer down) is not "no fee funds"
  assert.equal(await quoteNoFeeFunds({ spent: unpaidLimit.amountIn, limit: unpaidLimit }, refuse('relayer 503'), noFeeFunds), false)
})
