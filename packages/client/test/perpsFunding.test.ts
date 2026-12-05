import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  encodeFunctionData, keccak256, toHex, parseAbi, decodeAbiParameters, recoverTypedDataAddress, decodeFunctionData,
  type Address, type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  SottoKeys, PRODUCT_TAG, MAIN_KEY_INDEX, RELAY, BRIDGE_OUT_ABI, bridgeAbi, forwarderAddress, outSalt, inSalt, parseOut, parseIn,
  stealthAccount, bridgeTransferKeys, forwardTypedData,
  PERPS_DOMAINS, PERPS_FUNDING_DEFAULTS, HYPERCORE, perpsAccount, perpsTransferKeys, perpsTransferNote, fundingHeadroom,
  assertFundingAllowed, schedulePerpsFunding, schedulePerpsReturn, planPerpsFunding, planPerpsReturn, planGasDrop,
  perpsFundingQuoteRequest, perpsReturnQuoteRequest, gasDropQuoteRequest, relayOrderId, checkPerpsFundingQuote,
  checkHyperCoreQuote, checkPerpsReturnQuote, checkGasDropQuote, parseDecimal, parseDecimalFloor, formatUsdc,
  signHyperCoreUserAction, USD_SEND_TYPES, USD_CLASS_TRANSFER_TYPES, SEND_ASSET_TYPES, signHyperCoreDeposit,
  nonceMappingTypedData, submitHyperCoreDeposit, perpsFundingKeeperJob, perpsReturnKeeperJob, signPerpsFunding,
  perpsCompleteCall, perpsRefundCall, perpsAccountBalance, scanPerpsAccounts, perpsFundingCosts, perpsReturnNoteAmount,
  fetchPerpsQuote, type PerpsFundingPlan, type PerpsReturnPlan,
} from '../src'

const LIVE = JSON.parse(readFileSync(new URL('./fixtures-relay-hypercore.json', import.meta.url), 'utf8'))
const HLV = JSON.parse(readFileSync(new URL('./fixtures-hyperliquid.json', import.meta.url), 'utf8'))
const keys = new SottoKeys(new TextEncoder().encode('alice'.padEnd(32, '_')))
const a = (n: number) => ('0x' + n.toString(16).padStart(40, '0')) as Address
const ends = { elysiumBridge: a(0xe1), elysiumCodeHash: keccak256('0x01') }
const NOW = 1_800_000_000
/** when the live Relay quotes were taken (ms; the return quote's HyperCore nonce) */
const QUOTED_AT = 1796067109089
/**
 * live Relay quotes carry refund minimumAmount 0 and ~7 day deadlines: the default order policy (L-3) refuses them,
 * these tests relax it to check everything else against real data
 */
const LIVE_POLICY = { refundMarginBps: 10_000, maxDeadlineSec: 8 * 86_400, now: QUOTED_AT }
const U = 1_000_000n
const DEAD = '0x000000000000000000000000000000000000dEaD' as Address
const ONES = '0x1111111111111111111111111111111111111111' as Address
const TWOS = '0x2222222222222222222222222222222222222223' as Address
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

// ------------------------------------------------------------------ keys

test('one-time account: product tag, deterministic, per index, per seed, unrelated to v0 and bridge keys', () => {
  assert.ok(PERPS_DOMAINS.account.startsWith(`${PRODUCT_TAG}/`) && PERPS_DOMAINS.transfer.startsWith(`${PRODUCT_TAG}/`))
  const a0 = perpsAccount(keys, 0)
  assert.equal(a0.address, perpsAccount(keys, 0).address)
  assert.notEqual(a0.address, perpsAccount(keys, 1).address)
  assert.notEqual(a0.address, perpsAccount(new SottoKeys(new TextEncoder().encode('bob'.padEnd(32, '_'))), 0).address)
  assert.notEqual(a0.address, stealthAccount(keys, 0).address)
  assert.notEqual(a0.address, bridgeTransferKeys(keys, 0).signer.address)
  const k = perpsTransferKeys(keys, 0, 0), k2 = perpsTransferKeys(keys, 0, 1), k3 = perpsTransferKeys(keys, 1, 0)
  const roles = [k.signer.address, k.fallback.address, k.helper.address, a0.address]
  assert.equal(new Set(roles).size, 4)
  assert.notEqual(k.signer.address, k2.signer.address)
  assert.notEqual(k.signer.address, k3.signer.address)
  assert.notEqual(k.noteKeyIndex, MAIN_KEY_INDEX)
  assert.ok(k.noteBlinding < 1n << 248n)
  const n = perpsTransferNote(keys, 0, 0, RELAY.usdc[99901], 5n)
  assert.equal(n.keyIndex, k.noteKeyIndex)
  assert.equal(n.blinding, k.noteBlinding)
})

// ------------------------------------------------------------------ amounts / cap / schedule

test('standard amounts and the per-account cap are enforced', () => {
  assert.equal(PERPS_FUNDING_DEFAULTS.accountCap, 5000n * U)
  assert.equal(fundingHeadroom(4500n * U), 500n * U)
  assert.equal(fundingHeadroom(6000n * U), 0n)
  assert.doesNotThrow(() => assertFundingAllowed(500n * U, 4500n * U))
  assert.throws(() => assertFundingAllowed(1000n * U, 4500n * U), /cap/)
  assert.throws(() => assertFundingAllowed(123n * U, 0n), /standard/)
  assert.doesNotThrow(() => assertFundingAllowed(123n * U, 0n, { allowNonStandard: true }))
  assert.throws(() => assertFundingAllowed(10_000n * U, 0n, { allowNonStandard: true }), /cap/)
  assert.doesNotThrow(() => assertFundingAllowed(10_000n * U, 0n, { accountCap: 20_000n * U, nominals: [10_000n * U] }))
  assert.throws(() => planPerpsFunding(keys, ends, { accountIndex: 0, transferIndex: 0, amount: 5000n * U, now: NOW, fundedSoFar: 100n * U }), /cap/)
})

test('schedule: standard parts under the cap, random increasing times inside the windows', () => {
  const now = 1_000_000
  const s = schedulePerpsFunding(7_650n * U, { now })
  assert.deepEqual(s.parts.map((p) => p.amount), [5000n * U])
  assert.equal(s.overCap, 2_650n * U)
  const s2 = schedulePerpsFunding(1_650n * U, { now, fundedSoFar: 3_000n * U })
  assert.deepEqual(s2.parts.map((p) => p.amount), [1000n * U, 500n * U, 100n * U])
  assert.equal(s2.remainder, 50n * U)
  assert.equal(s2.overCap, 0n)
  let prev = now
  for (const p of s2.parts) {
    const d = p.notBefore - prev
    assert.ok(d >= PERPS_FUNDING_DEFAULTS.fundDelay.minMs && d <= PERPS_FUNDING_DEFAULTS.fundDelay.maxMs, String(d))
    prev = p.notBefore
  }
  const r = schedulePerpsReturn({ now })
  assert.ok(r - now >= PERPS_FUNDING_DEFAULTS.returnDelay.minMs && r - now <= PERPS_FUNDING_DEFAULTS.returnDelay.maxMs)
})

// ------------------------------------------------------------------ plans

test('funding plan: Out forwarder on Elysium, refund into a one-time note, vault amount and adapterData', () => {
  const p = planPerpsFunding(keys, ends, { accountIndex: 2, transferIndex: 7, amount: 500n * U, now: NOW })
  assert.equal(p.account, perpsAccount(keys, 2).address)
  assert.equal(p.out.chainId, 99901n)
  assert.equal(p.out.token, RELAY.usdc[99901])
  assert.equal(p.out.keeperFee, 200_000n)
  assert.equal(p.out.deadline, BigInt(NOW + 20 * 60))
  assert.equal(p.out.signer, perpsTransferKeys(keys, 2, 7).signer.address)
  assert.equal(p.out.sinkHash, keccak256(p.outSinkData))
  assert.equal(p.outAddress, forwarderAddress(ends.elysiumBridge, ends.elysiumCodeHash, outSalt(p.out)))
  assert.equal(p.vaultAmount, 500n * U + 200_000n + 250_000n, 'amount + keeper fee + 0.05% bridge fee')
  const [decoded] = decodeAbiParameters([BRIDGE_OUT_ABI], p.adapterData)
  assert.equal(decoded.amount, p.out.amount)
  // 97% - 0.10 USDC, in HyperCore units (8 decimals)
  assert.equal(p.minArrival8, (485n * U - 100_000n - 1_300_000n) * 100n, '97% - 0.10 USDC slack - 1.3 USDC new-account fee')
  const body = perpsFundingQuoteRequest(p)
  assert.deepEqual(body, {
    user: p.outAddress, recipient: p.account, refundTo: p.outAddress, originChainId: 99901, destinationChainId: 1337,
    originCurrency: p.out.token, destinationCurrency: HYPERCORE.perpsUsdc, amount: '500000000', tradeType: 'EXACT_INPUT',
  })
  assert.equal(perpsFundingQuoteRequest({ ...p, destination: 'spot' }).destinationCurrency, HYPERCORE.spotUsdc)
})

test('funding plan: the new-account fee lowers the floor only for a NEW account, not for top-ups', () => {
  const plan = (o: { fundedSoFar?: bigint; newAccount?: boolean }) => planPerpsFunding(keys, ends, { accountIndex: 0, transferIndex: 1, amount: 500n * U, now: NOW, ...o })
  const full = (485n * U - 100_000n) * 100n
  const fresh = full - 1_300_000n * 100n
  assert.deepEqual([plan({}).minArrival8, plan({}).newAccount], [fresh, true], 'first funding (nothing funded yet): new account')
  assert.deepEqual([plan({ fundedSoFar: 1000n * U }).minArrival8, plan({ fundedSoFar: 1000n * U }).newAccount], [full, false], 'top-up: no new-account fee')
  assert.equal(plan({ fundedSoFar: 0n, newAccount: false }).minArrival8, full, 'the wallet knows the account exists')
  assert.equal(plan({ fundedSoFar: 100n * U, newAccount: true }).minArrival8, fresh, 'an earlier funding was refunded: still new')
  // a quote priced for a fresh account (new-account fee taken) passes a new-account plan, is refused for a top-up
  const live = livePlan()
  assert.ok(live.newAccount)
  checkPerpsFundingQuote(LIVE.fund, live, undefined, LIVE_POLICY)
  const topUp = { ...live, minArrival8: live.minArrival8 + PERPS_FUNDING_DEFAULTS.newAccountFee * 100n, newAccount: false }
  checkPerpsFundingQuote(LIVE.fund, topUp, undefined, LIVE_POLICY) // the fixture was quoted to an existing account: min 97.83
  // the same quote to a fresh account (live 2026-11-30: min 96.66 at 100 USDC)
  const freshQuote = clone(LIVE.fund)
  freshQuote.protocol.v2.orderData.output.payments[0].minimumAmount = '9666000000'
  resignFund(freshQuote)
  checkPerpsFundingQuote(freshQuote, live, undefined, LIVE_POLICY)
  assert.throws(() => checkPerpsFundingQuote(freshQuote, topUp, undefined, LIVE_POLICY), /minimum output too low/)
})

test('return plan: In forwarder on Elysium shields into a one-time note; late arrivals to a seed-derived fallback', () => {
  const p = planPerpsReturn(keys, ends, { accountIndex: 2, transferIndex: 8, amount: 812_345_678n, now: NOW })
  assert.equal(p.in.chainId, 99901n)
  assert.equal(p.in.minAmount, (812_345_678n * 9700n) / 10_000n - 100_000n)
  assert.equal(p.in.openUntil, BigInt(NOW + 2 * 3600))
  assert.equal(p.in.fallbackRecipient, perpsTransferKeys(keys, 2, 8).fallback.address)
  assert.equal(p.inAddress, forwarderAddress(ends.elysiumBridge, ends.elysiumCodeHash, inSalt(p.in)))
  assert.deepEqual(perpsReturnQuoteRequest(p), {
    user: p.account, recipient: p.inAddress, refundTo: p.account, originChainId: 1337, destinationChainId: 99901,
    originCurrency: HYPERCORE.perpsUsdc, destinationCurrency: RELAY.usdc[99901], amount: '81234567800', tradeType: 'EXACT_INPUT',
  })
  assert.throws(() => planPerpsReturn(keys, ends, { accountIndex: 0, transferIndex: 0, amount: 200_000n, now: NOW }), /too small/)
  // note math: (arrival - keeper fee) - 0.05%
  assert.equal(perpsReturnNoteAmount(100_200_000n, p), 100n * U - 50_000n)
  const g = planGasDrop(keys, { accountIndex: 2, transferIndex: 9 })
  assert.equal(g.helper, perpsTransferKeys(keys, 2, 9).helper.address)
  assert.equal(gasDropQuoteRequest(g).destinationCurrency, '0x0000000000000000000000000000000000000000')
  assert.equal(gasDropQuoteRequest(g).amount, '100000000')
})

// ------------------------------------------------------------------ Relay order id (live vectors)

test('relayOrderId recomputes the orderId of live Relay quotes (Elysium -> HyperCore, HyperCore -> Elysium, -> HYPE)', () => {
  for (const k of ['fund', 'return', 'gas']) {
    assert.equal(relayOrderId(LIVE[k].protocol.v2.orderData), LIVE[k].protocol.v2.orderId, k)
  }
  const o = clone(LIVE.fund.protocol.v2.orderData)
  o.output.payments[0].recipient = DEAD
  assert.notEqual(relayOrderId(o), LIVE.fund.protocol.v2.orderId)
  assert.throws(() => relayOrderId({ ...o, version: 'v2' }), /version/)
})

// ------------------------------------------------------------------ funding quote check

/** a plan whose one-time addresses are the dummies of the live quote */
function livePlan(): PerpsFundingPlan {
  const p = planPerpsFunding(keys, ends, { accountIndex: 0, transferIndex: 0, amount: 100n * U, now: NOW })
  return { ...p, outAddress: DEAD, account: ONES }
}

test('funding quote: the live quote passes; tampering fails', () => {
  const p = livePlan()
  const q = checkPerpsFundingQuote(LIVE.fund, p, undefined, LIVE_POLICY)
  assert.equal(q.target, RELAY.depository)
  assert.equal(q.orderId, LIVE.fund.protocol.v2.orderId)
  assert.equal(q.minOut8, 9_783_339_600n)
  assert.equal(q.expectedOut8, 9_982_999_600n)
  assert.equal(q.relayFee, 170_004n)
  const costs = perpsFundingCosts(p, q)
  assert.equal(costs.vaultOutflow, 100n * U + 200_000n + 50_000n) // amount + keeper fee + 0.05% bridge fee
  assert.equal(costs.expectedCredit, 99_829_996n)

  const bad = (f: (x: any) => void, re: RegExp) => { const x = clone(LIVE.fund); f(x); assert.throws(() => checkPerpsFundingQuote(x, p, undefined, LIVE_POLICY), re) }
  // payout to someone else, orderId left alone -> the recomputed id no longer matches
  bad((x) => { x.protocol.v2.orderData.output.payments[0].recipient = TWOS }, /orderId does not hash/)
  // a malicious proxy that also rewrites the orderId: the deposit id still names the original order
  bad((x) => { x.protocol.v2.orderData.output.payments[0].recipient = TWOS; x.protocol.v2.orderId = relayOrderId(x.protocol.v2.orderData) }, /deposit id is not the order/)
  // ...and one that rewrites the deposit calldata too: caught by the payout check
  bad((x) => {
    const o = x.protocol.v2.orderData
    o.output.payments[0].recipient = TWOS
    o.inputs[0].refunds[1].recipient = TWOS
    x.protocol.v2.orderId = relayOrderId(o)
    x.steps[1].items[0].data.data = encodeFunctionData({ abi: parseAbi(['function depositErc20(address,address,uint256,bytes32)']), args: [DEAD, p.out.token, p.out.amount, x.protocol.v2.orderId] })
  }, /payout goes elsewhere/)
  bad((x) => { x.steps[1].items[0].data.to = TWOS }, /target not allowed/)
  bad((x) => { x.steps[1].items[0].data.value = '1' }, /native value/)
  bad((x) => { x.steps[1].items[0].data.chainId = 999 }, /origin chain/)
  const resign = (x: any) => { x.protocol.v2.orderId = relayOrderId(x.protocol.v2.orderData); const d = decodeFunctionData({ abi: parseAbi(['function depositErc20(address,address,uint256,bytes32)']), data: x.steps[1].items[0].data.data }); x.steps[1].items[0].data.data = encodeFunctionData({ abi: parseAbi(['function depositErc20(address,address,uint256,bytes32)']), args: [d.args[0], d.args[1], d.args[2], x.protocol.v2.orderId] }) }
  bad((x) => { x.protocol.v2.orderData.inputs[0].refunds[0].recipient = TWOS; resign(x) }, /origin refund/)
  bad((x) => { x.protocol.v2.orderData.inputs[0].refunds[1].recipient = TWOS; resign(x) }, /destination refund/)
  bad((x) => { x.protocol.v2.orderData.inputs[0].refunds[1].chainId = 'base'; resign(x) }, /unexpected chain/)
  bad((x) => { x.protocol.v2.orderData.output.calls = ['0x1234']; resign(x) }, /destination calls/)
  bad((x) => { x.protocol.v2.orderData.output.payments[0].currency = HYPERCORE.spotUsdc; resign(x) }, /payout currency/)
  bad((x) => { x.protocol.v2.orderData.output.payments[0].minimumAmount = '100'; resign(x) }, /minimum output too low/)
  bad((x) => { x.protocol.v2.orderData.inputs[0].payment.amount = '99000000'; resign(x) }, /input amount/)
  bad((x) => { x.steps = x.steps.filter((s: any) => s.id !== 'deposit') }, /deposit step/)
  // wrong plan: another account
  assert.throws(() => checkPerpsFundingQuote(LIVE.fund, { ...p, account: TWOS }, undefined, LIVE_POLICY), /payout goes elsewhere/)
  assert.throws(() => checkPerpsFundingQuote(LIVE.fund, { ...p, destination: 'spot' }, undefined, LIVE_POLICY), /payout currency/)
})

test('funding: forward signature, keeper job and self-service calls', async () => {
  const p = planPerpsFunding(keys, ends, { accountIndex: 1, transferIndex: 3, amount: 1000n * U, now: NOW })
  const q = { target: RELAY.depository, data: '0xe8017952' as Hex, requestId: keccak256(toHex('r')), orderId: keccak256(toHex('o')), minOut8: 1n, expectedOut8: 1n }
  const sig = await signPerpsFunding(p, q)
  const rec = await recoverTypedDataAddress({ ...forwardTypedData(ends.elysiumBridge, 99901, p.outAddress, q.target, q.data), signature: sig })
  assert.equal(rec, p.out.signer)
  const job = perpsFundingKeeperJob(p, q, sig, 42)
  assert.equal(job.kind, 'out')
  assert.deepEqual(parseOut(job.out), p.out)
  assert.equal(job.notBefore, 42)
  const r = perpsRefundCall(p)
  assert.equal(r.to, ends.elysiumBridge)
  const d = decodeFunctionData({ abi: bridgeAbi, data: r.data })
  assert.equal(d.functionName, 'refund')
})

// ------------------------------------------------------------------ HyperCore-origin quote check

const liveReturn = {
  ...LIVE_POLICY,
  account: ONES, amount8: 10_000_000_000n, source: 'perps' as const, recipient: TWOS, destinationChainId: 99901,
  destCurrency: RELAY.usdc[99901], minOut: 97_000_000n,
}

test('return quote: the live quote passes; mapping, sendAsset and order are bound together', () => {
  const q = checkHyperCoreQuote(LIVE.return, { ...liveReturn, now: LIVE.return.steps[0].items[0].data.sign.value.nonce })
  assert.equal(q.orderId, LIVE.return.protocol.v2.orderId)
  assert.equal(q.nonce, 1796067109089)
  assert.equal(q.sendAsset.destination, HYPERCORE.relayDepository)
  assert.equal(q.sendAsset.amount, '100.000000')
  assert.equal(q.authorize.domainChainId, 1)
  assert.equal(q.minOut, 97_958_062n)
  assert.equal(q.expectedOut, 99_957_206n)

  const bad = (f: (x: any) => void, re: RegExp, e: object = {}) => { const x = clone(LIVE.return); f(x); assert.throws(() => checkHyperCoreQuote(x, { ...liveReturn, ...e }), re) }
  const A = (x: any) => x.steps[0].items[0].data, D = (x: any) => x.steps[1].items[0].data
  const reid = (x: any) => { const id = relayOrderId(x.protocol.v2.orderData); x.protocol.v2.orderId = id; A(x).sign.value.id = id; A(x).post.body.id = id }
  bad((x) => { D(x).action.parameters.destination = TWOS }, /Relay's depository/)
  bad((x) => { D(x).action.parameters.amount = '1000.000000' }, /sendAsset amount/)
  bad((x) => { D(x).action.parameters.nonce = 5 }, /nonce differs/)
  bad((x) => { D(x).action.parameters.fromSubAccount = TWOS }, /sub-account/)
  bad((x) => { D(x).action.parameters.token = 'USDE:0x2e6d84f2d7ca82e6581e03523e4389f7' }, /not USDC/)
  bad((x) => { D(x).action.parameters.hyperliquidChain = 'Testnet' }, /Hyperliquid chain/)
  bad((x) => { D(x).action.parameters.sourceDex = 'xyz' }, /sourceDex is not the planned dex/)
  // L-d: the dexes are bound to the plan; '' / 'spot' are no longer interchangeable
  bad((x) => { D(x).action.parameters.sourceDex = 'spot' }, /sourceDex is not the planned dex/)
  bad((x) => { D(x).action.parameters.destinationDex = 'spot' }, /destinationDex is not the planned dex/)
  bad((x) => { D(x).action.parameters.destinationDex = 'xyz' }, /destinationDex is not the planned dex/)
  bad(() => {}, /sourceDex is not the planned dex/, { sourceDex: 'spot' }) // a plan that expects another balance
  bad(() => {}, /destinationDex is not the planned dex/, { destinationDex: 'spot' })
  bad((x) => { D(x).action.type = 'usdSend' }, /not a sendAsset/)
  bad((x) => { A(x).sign.value.id = keccak256(toHex('other')) }, /nonce mapping/)
  bad((x) => { A(x).sign.value.wallet = TWOS }, /nonce mapping/)
  bad((x) => { A(x).post.body.nonce = 7 }, /authorize body/)
  bad((x) => { A(x).post.body.signatureChainId = 42161 }, /authorize body/)
  bad((x) => { A(x).sign.domain.name = 'Other' }, /domain/)
  bad((x) => { A(x).post.endpoint = '/execute' }, /endpoint/)
  bad((x) => { x.protocol.v2.orderData.output.payments[0].recipient = DEAD; reid(x) }, /payout goes elsewhere/)
  bad((x) => { x.protocol.v2.orderData.inputs[0].refunds[0].recipient = DEAD; reid(x) }, /origin refund/)
  bad((x) => { x.protocol.v2.orderData.inputs[0].refunds[1].recipient = DEAD; reid(x) }, /destination refund/)
  bad(() => {}, /minimum output too low/, { minOut: 99_000_000n })
  bad(() => {}, /nonce outside/, { now: 1796067109089 + 3 * 86_400_000 })
  bad(() => {}, /Hyperliquid chain/, { mainnet: false })
})

test('gas drop quote: the live HYPE quote passes for the helper', () => {
  const g = { ...planGasDrop(keys, { accountIndex: 0, transferIndex: 0, amount: 2n * U }), account: ONES, helper: TWOS }
  const q = checkGasDropQuote(LIVE.gas, g, LIVE_POLICY)
  assert.ok(q.minOut >= 10n ** 15n)
  assert.throws(() => checkGasDropQuote(LIVE.gas, { ...g, minHype: 10n ** 17n }, LIVE_POLICY), /minimum output/)
})

// ------------------------------------------------------------------ order policy (L-3): refunds and deadlines

const DEPOSIT = parseAbi(['function depositErc20(address,address,uint256,bytes32)'])
/** recompute the order id and put it into the deposit calldata (as a consistent Relay answer would have it) */
function resignFund(x: any) {
  x.protocol.v2.orderId = relayOrderId(x.protocol.v2.orderData)
  const d = decodeFunctionData({ abi: DEPOSIT, data: x.steps[1].items[0].data.data })
  x.steps[1].items[0].data.data = encodeFunctionData({ abi: DEPOSIT, args: [d.args[0], d.args[1], d.args[2], x.protocol.v2.orderId] })
  return x
}

test('relay order policy: refunds give back (almost) the input, deadlines in the next hour', () => {
  const p = livePlan()
  const nowSec = Math.floor(QUOTED_AT / 1000)
  // the live quotes as Relay sends them today pass the defaults (~7-day deadlines, refund minimum 0) ...
  checkPerpsFundingQuote(LIVE.fund, p, undefined, { now: QUOTED_AT })
  checkHyperCoreQuote(LIVE.return, { ...liveReturn, refundMarginBps: undefined, maxDeadlineSec: undefined })
  // ... and a stricter policy chosen per call refuses them
  assert.throws(() => checkPerpsFundingQuote(LIVE.fund, p, undefined, { now: QUOTED_AT, maxDeadlineSec: 3600 }), /deadline is more than 3600 s away/)
  assert.throws(() => checkPerpsFundingQuote(LIVE.fund, p, undefined, { now: QUOTED_AT, refundMarginBps: 100 }), /refund minimum is below the input/)
  assert.throws(() => checkHyperCoreQuote(LIVE.return, { ...liveReturn, refundMarginBps: undefined, maxDeadlineSec: 3600 }), /deadline/)
  /** the live funding quote with full refunds and deadlines `ahead` seconds out */
  const tidy = (ahead = 1800, f: (o: any) => void = () => {}) => {
    const x = clone(LIVE.fund)
    const o = x.protocol.v2.orderData
    o.output.deadline = nowSec + ahead
    o.inputs[0].refunds[0].minimumAmount = String(p.out.amount)
    o.inputs[0].refunds[1].minimumAmount = String(p.minArrival8)
    for (const r of o.inputs[0].refunds) r.deadline = nowSec + ahead
    f(o)
    return resignFund(x)
  }
  // the strict per-call policy these checks exercise (the defaults accept Relay's real ~7-day / 0-refund quotes)
  const STRICT = { refundMarginBps: 100, maxDeadlineSec: 3600 }
  const ok = (x: any, pol: object = {}) => checkPerpsFundingQuote(x, p, undefined, { now: QUOTED_AT, ...STRICT, ...pol })
  const bad = (x: any, re: RegExp, pol: object = {}) => assert.throws(() => ok(x, pol), re)
  assert.equal(ok(tidy()).minOut8, 9_783_339_600n)
  // origin refund: within the 1% margin passes, below it fails; another currency fails
  ok(tidy(1800, (o) => { o.inputs[0].refunds[0].minimumAmount = String((p.out.amount * 9_950n) / 10_000n) }))
  bad(tidy(1800, (o) => { o.inputs[0].refunds[0].minimumAmount = String((p.out.amount * 9_800n) / 10_000n) }), /refund minimum is below the input/)
  ok(tidy(1800, (o) => { o.inputs[0].refunds[0].minimumAmount = String((p.out.amount * 9_800n) / 10_000n) }), { refundMarginBps: 300 })
  bad(tidy(1800, (o) => { o.inputs[0].refunds[0].currency = '0x000000000000000000000000000000000000dead' }), /another currency/)
  // destination refund: at least the minimum payout (minus the margin), in the payout currency
  bad(tidy(1800, (o) => { o.inputs[0].refunds[1].minimumAmount = '0' }), /below the minimum payout/)
  bad(tidy(1800, (o) => { o.inputs[0].refunds[1].currency = HYPERCORE.spotUsdc }), /another currency/)
  // deadlines: not passed, not more than maxDeadlineSec ahead (order and every refund)
  bad(tidy(7200), /more than 3600 s away/)
  ok(tidy(7200), { maxDeadlineSec: 7200 })
  bad(tidy(0), /deadline has passed/)
  bad(tidy(1800, (o) => { o.inputs[0].refunds[1].deadline = nowSec + 86_400 }), /refund deadline is more than/)
  bad(tidy(), /deadline has passed/, { now: QUOTED_AT + 3_600_000 })
  bad(tidy(), /refundMarginBps/, { refundMarginBps: 20_000 })

  // HyperCore origin (gas drop to native HYPE): the destination refund comes in Elysium USDC, >= the input's value
  const g = { ...planGasDrop(keys, { accountIndex: 0, transferIndex: 0, amount: 2n * U }), account: ONES, helper: TWOS }
  const gas = (f: (o: any) => void = () => {}) => {
    const x = clone(LIVE.gas)
    const o = x.protocol.v2.orderData
    o.output.deadline = nowSec + 600
    o.inputs[0].refunds[0].minimumAmount = o.inputs[0].payment.amount
    o.inputs[0].refunds[1].minimumAmount = String(2n * U)
    for (const r of o.inputs[0].refunds) r.deadline = nowSec + 600
    f(o)
    const id = relayOrderId(o)
    x.protocol.v2.orderId = id
    x.steps[0].items[0].data.sign.value.id = id
    x.steps[0].items[0].data.post.body.id = id
    return x
  }
  assert.ok(checkGasDropQuote(gas(), g, { now: QUOTED_AT }).minOut > 0n)
  assert.throws(() => checkGasDropQuote(gas((o) => { o.inputs[0].refunds[1].minimumAmount = String(U) }), g, { now: QUOTED_AT, ...STRICT }), /below the minimum payout/)
  assert.throws(() => checkGasDropQuote(gas((o) => { o.inputs[0].refunds[0].minimumAmount = '0' }), g, { now: QUOTED_AT, ...STRICT }), /below the input/)
  assert.throws(() => checkGasDropQuote(LIVE.gas, g, { now: QUOTED_AT, ...STRICT }), /deadline/)
})

// ------------------------------------------------------------------ signing

const w = privateKeyToAccount('0x0123456789012345678901234567890123456789012345678901234567890123')
const norm = (s: { r: string; s: string; v: number }) => ({ r: BigInt(s.r), s: BigInt(s.s), v: s.v })

test('HyperCore user-signed actions match the official SDK vectors (usdSend, usdClassTransfer)', async () => {
  const types: Record<string, [readonly { name: string; type: string }[], string]> = {
    usdSend: [USD_SEND_TYPES, 'HyperliquidTransaction:UsdSend'],
    usdClassTransfer: [USD_CLASS_TRANSFER_TYPES, 'HyperliquidTransaction:UsdClassTransfer'],
  }
  let n = 0
  for (const c of HLV.user) {
    if (!types[c.kind]) continue
    const [t, primary] = types[c.kind]
    const action = { ...c.input, hyperliquidChain: c.mainnet ? 'Mainnet' : 'Testnet' }
    const nonce = c.input.nonce ?? c.input.time
    const body = await signHyperCoreUserAction(w, action, t, primary, nonce)
    assert.deepEqual(norm(body.signature), norm(c.sig), c.kind)
    assert.equal(body.action.signatureChainId, '0x66eee')
    n++
  }
  assert.equal(n, 2)
})

test('signHyperCoreDeposit: nonce mapping and sendAsset both signed by the one-time account, same nonce', async () => {
  const acct = privateKeyToAccount(keccak256(toHex('one-time')))
  // the live return quote, re-pointed at this account (consistently, as Relay would have built it)
  const x = clone(LIVE.return)
  const A = x.steps[0].items[0].data
  const o = x.protocol.v2.orderData
  o.inputs[0].refunds[0].recipient = acct.address
  const id = relayOrderId(o)
  x.protocol.v2.orderId = id
  A.sign.value.id = id; A.post.body.id = id
  A.sign.value.wallet = A.sign.value.depositor = A.post.body.wallet = A.post.body.depositor = acct.address
  const q = checkHyperCoreQuote(x, { ...liveReturn, account: acct.address })
  const s = await signHyperCoreDeposit(acct, q)
  assert.equal(await recoverTypedDataAddress({ ...(nonceMappingTypedData(q, acct.address) as any), signature: s.authorize.signature }), acct.address)
  assert.equal(s.exchange.nonce, q.nonce)
  assert.equal(s.exchange.action.nonce, q.nonce)
  assert.equal(s.exchange.action.type, 'sendAsset')
  const sig = `0x${s.exchange.signature.r.slice(2).padStart(64, '0')}${s.exchange.signature.s.slice(2).padStart(64, '0')}${s.exchange.signature.v.toString(16)}` as Hex
  const message: Record<string, unknown> = {}
  for (const t of SEND_ASSET_TYPES) message[t.name] = t.type === 'uint64' ? BigInt(s.exchange.action[t.name] as number) : s.exchange.action[t.name]
  const rec = await recoverTypedDataAddress({
    domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: 0x66eee, verifyingContract: '0x0000000000000000000000000000000000000000' },
    types: { 'HyperliquidTransaction:SendAsset': SEND_ASSET_TYPES } as any, primaryType: 'HyperliquidTransaction:SendAsset', message, signature: sig,
  } as any)
  assert.equal(rec, acct.address)
  await assert.rejects(signHyperCoreDeposit(w, q), /another account/)
})

test('submitHyperCoreDeposit: authorize first (via the keeper proxy), then Hyperliquid; nothing sent if authorize fails', async () => {
  const calls: { url: string; body: any }[] = []
  const mk = (authOk: boolean) => (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) })
    const ok = url.includes('/exchange') || authOk
    return new Response(JSON.stringify(url.includes('/exchange') ? { status: 'ok', response: { type: 'default' } } : ok ? { ok: true } : { error: 'nope' }), { status: ok ? 200 : 400 })
  }) as unknown as typeof fetch
  const s = { requestId: '0x01' as Hex, authorize: { signature: '0xab' as Hex, body: { type: 'nonce-mapping' } }, exchange: { action: { type: 'sendAsset' }, nonce: 1, signature: { r: '0x1' as Hex, s: '0x2' as Hex, v: 27 } } }
  await submitHyperCoreDeposit(s, { proxyUrl: 'http://keeper/', hyperliquidApi: 'http://hl', fetch: mk(true) })
  assert.deepEqual(calls.map((c) => c.url), ['http://keeper/v1/bridge/authorize', 'http://hl/exchange'])
  assert.deepEqual(calls[0].body, { signature: '0xab', body: { type: 'nonce-mapping' } })
  calls.length = 0
  await submitHyperCoreDeposit(s, { relayApi: 'http://relay', apiKey: 'k', hyperliquidApi: 'http://hl', fetch: mk(true) })
  assert.equal(calls[0].url, 'http://relay/authorize?signature=0xab')
  calls.length = 0
  await assert.rejects(submitHyperCoreDeposit(s, { proxyUrl: 'http://keeper', fetch: mk(false) }), /relay authorize/)
  assert.equal(calls.length, 1, 'no sendAsset after a refused authorize')
})

test('fetchPerpsQuote goes through the keeper proxy by default and returns the raw answer', async () => {
  let seen = ''
  const f = (async (url: string) => { seen = url; return new Response(JSON.stringify({ ok: 1 }), { status: 200 }) }) as unknown as typeof fetch
  assert.deepEqual(await fetchPerpsQuote({ a: 1 }, { proxyUrl: 'http://k', fetch: f }), { ok: 1 })
  assert.equal(seen, 'http://k/v1/bridge/quote')
})

// ------------------------------------------------------------------ return: jobs and self-completion

test('return: keeper job and the complete call anyone (or the helper) can send', () => {
  const p: PerpsReturnPlan = planPerpsReturn(keys, ends, { accountIndex: 0, transferIndex: 4, amount: 500n * U, now: NOW })
  const job = perpsReturnKeeperJob(p)
  assert.equal(job.kind, 'in')
  assert.deepEqual(parseIn(job.in), p.in)
  const c = perpsCompleteCall(p)
  const d = decodeFunctionData({ abi: bridgeAbi, data: c.data })
  assert.equal(d.functionName, 'complete')
  assert.equal((d.args as any)[1], p.inSinkData)
  assert.throws(() => checkPerpsReturnQuote(LIVE.return, p), /relay quote/)
})

// ------------------------------------------------------------------ helpers

test('decimals: exact parse, floor parse, Hyperliquid formatting', () => {
  assert.equal(parseDecimal('100.000000', 8), 10_000_000_000n)
  assert.equal(parseDecimal('0.5', 8), 50_000_000n)
  assert.throws(() => parseDecimal('1.000000001', 8))
  assert.throws(() => parseDecimal('1e3', 8))
  assert.throws(() => parseDecimal(100, 8))
  assert.equal(parseDecimalFloor('12.3456789', 6), 12_345_678n)
  assert.equal(formatUsdc(12_500_000n), '12.5')
  assert.equal(formatUsdc(100n * U), '100')
  assert.equal(formatUsdc(1n), '0.000001')
})

test('reading HyperCore: balances and the recovery scan (gap)', async () => {
  const used = new Set([perpsAccount(keys, 0).address.toLowerCase(), perpsAccount(keys, 3).address.toLowerCase()])
  const info = async (b: any) => {
    if (b.type === 'clearinghouseState') return { withdrawable: '123.4567891' }
    if (b.type === 'spotClearinghouseState') return { balances: [{ coin: 'USDC', total: '10.5', hold: '0.25' }, { coin: 'HYPE', total: '1', hold: '0' }] }
    if (b.type === 'userNonFundingLedgerUpdates') return used.has(b.user) ? [{ delta: { type: 'send' } }] : []
  }
  assert.deepEqual(await perpsAccountBalance(info, perpsAccount(keys, 0).address), { perps: 123_456_789n, spot: 10_250_000n })
  const found = await scanPerpsAccounts(keys, info, { gap: 3 })
  assert.deepEqual(found.map((f) => f.index), [0, 3])
  const none = await scanPerpsAccounts(keys, info, { gap: 2 })
  assert.deepEqual(none.map((f) => f.index), [0])
})
