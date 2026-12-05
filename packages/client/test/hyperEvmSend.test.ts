/** Private send to HyperEVM (src/hyperEvmSend.ts): plan, Relay request and the quote check (mocked from the live fixture). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeFunctionData, encodeFunctionData, keccak256, parseAbi, type Address } from 'viem'
import {
  SottoKeys, RELAY, HYPEREVM, planHyperEvmSend, hyperEvmSendQuoteRequest, checkHyperEvmSendQuote, hyperEvmSendKeeperJob,
  hyperEvmSendCosts, signHyperEvmSend, relayOrderId, bridgeTransferKeys, forwardTypedData, minHypeFor,
} from '../src'
import { recoverTypedDataAddress } from 'viem'

const LIVE = JSON.parse(readFileSync(new URL('./fixtures-relay-hypercore.json', import.meta.url), 'utf8'))
const keys = new SottoKeys(new TextEncoder().encode('alice'.padEnd(32, '_')))
const ends = { elysiumBridge: '0x00000000000000000000000000000000000000e1' as Address, elysiumCodeHash: keccak256('0x01') }
const NOW = 1_800_000_000
const QUOTED_AT = 1796067109089
const POLICY = { now: QUOTED_AT }
const DEAD = '0x000000000000000000000000000000000000dEaD' as Address
const TO = '0x3333333333333333333333333333333333333333' as Address
const U = 1_000_000n
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const DEPOSIT = parseAbi(['function depositErc20(address,address,uint256,bytes32)'])

/** the live Elysium -> HyperCore funding quote turned into an Elysium -> HyperEVM USDC quote (what Relay answers) */
function evmQuote(o: { recipient?: string; min?: string; currency?: string } = {}) {
  const x = clone(LIVE.fund)
  const od = x.protocol.v2.orderData
  od.output.chainId = 'hyperevm'
  od.output.payments[0] = { recipient: o.recipient ?? TO, currency: o.currency ?? HYPEREVM.usdc, minimumAmount: o.min ?? '99500000', expectedAmount: '99830000' }
  od.inputs[0].refunds[1] = { ...od.inputs[0].refunds[1], chainId: 'hyperevm', recipient: o.recipient ?? TO, currency: o.currency ?? HYPEREVM.usdc }
  x.protocol.v2.orderId = relayOrderId(od)
  const d = decodeFunctionData({ abi: DEPOSIT, data: x.steps[1].items[0].data.data })
  x.steps[1].items[0].data.data = encodeFunctionData({ abi: DEPOSIT, args: [d.args[0], d.args[1], d.args[2], x.protocol.v2.orderId] })
  return x
}
/** a plan with the live quote's dummy forwarder address */
const livePlan = (amount = 100n * U) => ({ ...planHyperEvmSend(keys, ends, { transferIndex: 7, amount, recipient: TO, now: NOW }), outAddress: DEAD })

test('plan: one-time Out forwarder paid from the vault, refund into a one-time note, payout to the recipient on HyperEVM', () => {
  const p = planHyperEvmSend(keys, ends, { transferIndex: 7, amount: 250n * U, recipient: TO, now: NOW })
  assert.equal(p.out.token, RELAY.usdc[99901])
  assert.equal(p.out.signer, bridgeTransferKeys(keys, 7).signer.address)
  assert.equal(p.out.sinkHash, keccak256(p.outSinkData))
  assert.equal(p.vaultAmount, 250n * U + 200_000n + 125_000n, 'amount + keeper fee + 0.05% bridge fee')
  assert.equal(p.minArrival, (250n * U * 9_800n) / 10_000n - 100_000n)
  assert.deepEqual(hyperEvmSendQuoteRequest(p), {
    user: p.outAddress, recipient: TO, refundTo: p.outAddress, originChainId: 99901, destinationChainId: 999,
    originCurrency: RELAY.usdc[99901], destinationCurrency: HYPEREVM.usdc, amount: '250000000', tradeType: 'EXACT_INPUT',
  })
  assert.throws(() => planHyperEvmSend(keys, ends, { transferIndex: 1, amount: 1n * U, recipient: TO, now: NOW }), /at least/)
  assert.throws(() => planHyperEvmSend(keys, ends, { transferIndex: 1, amount: 50n * U, recipient: '0x0000000000000000000000000000000000000000', now: NOW }), /recipient/)
})

test('quote check: a correct HyperEVM quote passes; another recipient, currency, chain or a low minimum fails', async () => {
  const p = livePlan()
  const q = checkHyperEvmSendQuote(evmQuote(), p, undefined, POLICY)
  assert.equal(q.target, RELAY.depository)
  assert.equal(q.minOut8, 99_500_000n, 'USDC 6 decimals on HyperEVM')
  const c = hyperEvmSendCosts(p, q)
  assert.equal(c.vaultOutflow, 100n * U + 200_000n + 50_000n)
  assert.throws(() => checkHyperEvmSendQuote(evmQuote({ recipient: '0x4444444444444444444444444444444444444444' }), p, undefined, POLICY), /payout goes elsewhere/)
  assert.throws(() => checkHyperEvmSendQuote(evmQuote({ currency: '0x0000000000000000000000000000000000000000' }), p, undefined, POLICY), /payout currency/)
  assert.throws(() => checkHyperEvmSendQuote(evmQuote({ min: '90000000' }), p, undefined, POLICY), /minimum output too low/)
  assert.throws(() => checkHyperEvmSendQuote(LIVE.fund, p, undefined, POLICY), /wrong destination chain/, 'a HyperCore quote is not a HyperEVM one')
  // the one-time signer authorises exactly that deposit; the keeper job is a regular Out job
  const sig = await signHyperEvmSend(p, q)
  const signer = await recoverTypedDataAddress({ ...forwardTypedData(p.elysiumBridge, p.out.chainId, p.outAddress, q.target, q.data), signature: sig })
  assert.equal(signer, p.out.signer)
  const job = hyperEvmSendKeeperJob(p, q, sig)
  assert.equal(job.kind, 'out')
  assert.equal(job.out.amount, '100000000')
  assert.equal(job.sinkData, p.outSinkData)
})

test('HYPE payout: native HYPE to the recipient, least HYPE from the wallet\'s own price; a USDC payout or a low minimum fails', () => {
  // 100 USDC at $40 per HYPE = 2.5 HYPE; the wallet accepts at least 95% of it
  assert.equal(minHypeFor(100n * U, 40, 9_500n), 2_375_000_000_000_000_000n)
  assert.throws(() => minHypeFor(100n * U, 0, 9_500n), /no HYPE price/)
  assert.throws(() => planHyperEvmSend(keys, ends, { transferIndex: 7, amount: 100n * U, recipient: TO, now: NOW, asset: 'HYPE' }), /no HYPE price/)
  assert.throws(() => planHyperEvmSend(keys, ends, { transferIndex: 7, amount: 100n * U, recipient: TO, now: NOW, asset: 'ETH' as any }), /USDC or HYPE/)
  const base = planHyperEvmSend(keys, ends, { transferIndex: 7, amount: 100n * U, recipient: TO, now: NOW, asset: 'HYPE', hypePriceUsd: 40 })
  assert.equal(base.asset, 'HYPE')
  assert.equal(base.minArrival, 2_375_000_000_000_000_000n)
  assert.equal(base.out.token, RELAY.usdc[99901], 'the private balance still pays USDC')
  assert.equal(hyperEvmSendQuoteRequest(base).destinationCurrency, HYPEREVM.hype)
  const p = { ...base, outAddress: DEAD }
  const hypeQuote = (min: string) => {
    const x = evmQuote({ currency: HYPEREVM.hype, min })
    x.protocol.v2.orderData.output.payments[0].expectedAmount = '2480000000000000000'
    x.protocol.v2.orderId = relayOrderId(x.protocol.v2.orderData)
    const d = decodeFunctionData({ abi: DEPOSIT, data: x.steps[1].items[0].data.data })
    x.steps[1].items[0].data.data = encodeFunctionData({ abi: DEPOSIT, args: [d.args[0], d.args[1], d.args[2], x.protocol.v2.orderId] })
    return x
  }
  const q = checkHyperEvmSendQuote(hypeQuote('2430000000000000000'), p, undefined, POLICY)
  assert.equal(q.minOut8, 2_430_000_000_000_000_000n)
  const c = hyperEvmSendCosts(p, q)
  assert.equal(c.asset, 'HYPE')
  assert.equal(c.decimals, 18)
  assert.equal(c.expectedArrival, 2_480_000_000_000_000_000n)
  assert.ok(c.relayFee < 10n * U, 'the relay fee is USDC, never a HYPE-vs-USDC difference')
  assert.throws(() => checkHyperEvmSendQuote(hypeQuote('1000000000000000000'), p, undefined, POLICY), /minimum output too low/)
  assert.throws(() => checkHyperEvmSendQuote(evmQuote(), p, undefined, POLICY), /payout currency/, 'a USDC payout is not what was planned')
})
