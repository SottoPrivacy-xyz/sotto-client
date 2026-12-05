import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { encodeFunctionData, keccak256, toHex, hexToString, parseAbi, recoverTypedDataAddress, recoverMessageAddress, decodeAbiParameters, type Address, type Hex } from 'viem'
import {
  SottoKeys, Note, BRIDGE_DOMAIN, BRIDGE_PRODUCT, outSalt, inSalt, forwardDigest, forwardTypedData, signForward,
  bridgeTransferKeys, planFunding, planReturn, relayQuoteRequest, checkRelayQuote, splitIntoNominals, randomDelaySec,
  fundingTotal, keeperOutJob, keeperInJob, parseOut, parseIn, forwarderAddress, RELAY, BRIDGE_NOMINALS_USDC, aliasIdOf, aliasSinkData,
  relayWithdrawalMessage, relayWithdrawalDigest, signRelayWithdrawal, stableStringify, BRIDGE_OUT_ABI, fetchRelayQuote,
  type PlannedTransfer,
} from '../src'

const here = dirname(fileURLToPath(import.meta.url))
const keys = new SottoKeys(new TextEncoder().encode('alice'.padEnd(32, '_')))
const a = (n: number) => ('0x' + n.toString(16).padStart(40, '0')) as Address
const ends = { elysiumBridge: a(0xe1), elysiumCodeHash: keccak256('0x01'), hyperBridge: a(0x41), hyperCodeHash: keccak256('0x02') }
const ALIAS = aliasIdOf(a(0xa11a5))
const NOW = 1_800_000_000

test('domain strings come from one constant and match ProductNames.sol / BridgeConstants.sol', () => {
  // a sotto-contracts checkout when SOTTO_CONTRACTS_DIR is set, else the copies in test/fixtures/contracts
  const dir = process.env.SOTTO_CONTRACTS_DIR ? join(process.env.SOTTO_CONTRACTS_DIR, 'contracts') : join(here, 'fixtures/contracts')
  const names = readFileSync(join(dir, 'ProductNames.sol'), 'utf8')
  const bridge = readFileSync(join(dir, 'bridge/BridgeConstants.sol'), 'utf8')
  const get = (sol: string, name: string) => sol.match(new RegExp(`${name} = "([^"]*)"`))?.[1]
  assert.equal(get(names, 'BRIDGE_EIP712_NAME'), BRIDGE_DOMAIN.eip712Name)
  assert.equal(get(bridge, 'EIP712_VERSION'), BRIDGE_DOMAIN.eip712Version)
  assert.equal(get(names, 'BRIDGE_OUT_TAG'), BRIDGE_DOMAIN.outTag)
  assert.equal(get(names, 'BRIDGE_IN_TAG'), BRIDGE_DOMAIN.inTag)
  assert.match(bridge, /EIP712_NAME = ProductNames\.BRIDGE_EIP712_NAME;/)
  assert.match(bridge, /OUT_TAG = ProductNames\.BRIDGE_OUT_TAG;/)
  assert.match(bridge, /IN_TAG = ProductNames\.BRIDGE_IN_TAG;/)
  for (const v of Object.values(BRIDGE_DOMAIN)) {
    if (v !== BRIDGE_DOMAIN.eip712Version) assert.ok(v.toLowerCase().includes(BRIDGE_PRODUCT.toLowerCase()), v)
  }
})

test('salts and EIP-712 digest match the Solidity vectors (test/bridge/BridgeVectors.t.sol)', () => {
  const o = { chainId: 99901n, token: a(1), amount: 100_000_000n, keeperFee: 200_000n, signer: a(2), deadline: 1800001200n, fallbackRecipient: a(3), sinkHash: keccak256(toHex('sink')) }
  const i = { chainId: 999n, token: a(1), minAmount: 90_000_000n, keeperFee: 50_000n, openUntil: 1800007200n, fallbackRecipient: a(3), sinkHash: keccak256(toHex('sink')) }
  assert.equal(outSalt(o), '0x8e7939901ef2da64de1e0bd5640bf73ae4257bf2b73eb575b592f4d9c46ed556')
  assert.equal(inSalt(i), '0x589a7e95924430d33414eb947a5181704bff635466cbe9327fdcd115efe9fcc4')
  assert.equal(forwardDigest(a(0xb12d), 99901, a(4), a(5), '0xdeadbeef'), '0xf32907e1aa44e564f59b0ffef04d6db18cafc24746827266d92b5b71afcebe38')
})

test('one-time keys are deterministic, distinct per transfer and per role', () => {
  const k0 = bridgeTransferKeys(keys, 0), k0b = bridgeTransferKeys(keys, 0), k1 = bridgeTransferKeys(keys, 1)
  assert.equal(k0.signer.address, k0b.signer.address)
  assert.equal(k0.noteBlinding, k0b.noteBlinding)
  assert.notEqual(k0.signer.address, k1.signer.address)
  assert.notEqual(k0.signer.address, k0.fallback.address)
  assert.notEqual(k0.noteKeyIndex, k1.noteKeyIndex)
  const other = bridgeTransferKeys(new SottoKeys(new TextEncoder().encode('bob'.padEnd(32, '_'))), 0)
  assert.notEqual(other.signer.address, k0.signer.address)
})

function fakeQuote(t: PlannedTransfer, over: { recipient?: Address; refund?: Address; minOut?: bigint; calls?: unknown[]; amount?: bigint; depositor?: Address } = {}) {
  const orderId = keccak256(toHex('order'))
  const data = encodeFunctionData({
    abi: parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']),
    args: [over.depositor ?? t.outAddress, t.out.token, over.amount ?? t.out.amount, orderId],
  })
  const refund = (chainId: string) => ({ chainId, recipient: over.refund ?? t.outAddress, currency: t.out.token, minimumAmount: '0', deadline: NOW + 604800 })
  return {
    requestId: keccak256(toHex('req')),
    steps: [
      { id: 'approve', kind: 'transaction', items: [{ data: { to: t.out.token, data: '0x095ea7b3', value: '0', chainId: Number(t.out.chainId) } }] },
      { id: 'deposit', kind: 'transaction', requestId: keccak256(toHex('req')), items: [{ data: { to: RELAY.depository, data, value: '0', chainId: Number(t.out.chainId) } }] },
    ],
    protocol: { v2: {
      orderId,
      orderData: {
        inputs: [{ payment: { chainId: 'elysium', currency: t.out.token, amount: t.out.amount.toString() }, refunds: [refund('elysium'), refund('hyperevm')] }],
        output: { chainId: 'hyperevm', payments: [{ recipient: over.recipient ?? t.inAddress, currency: t.in.token, minimumAmount: String(over.minOut ?? 97_831_885n), expectedAmount: '99828454' }], calls: over.calls ?? [] },
      },
      paymentDetails: { chainId: 'elysium', depository: RELAY.depository, currency: t.out.token, amount: t.out.amount.toString() },
    } },
  }
}

test('funding plan: Out on Elysium refunds into a note, In on HyperEVM credits the alias', () => {
  const t = planFunding(keys, 3, ends, { amount: 100_000_000n, aliasId: ALIAS, minArrival: 95_000_000n, now: NOW })
  assert.equal(t.out.chainId, 99901n)
  assert.equal(t.in.chainId, 999n)
  assert.equal(t.out.token, RELAY.usdc[99901])
  assert.equal(t.in.token, RELAY.usdc[999])
  assert.equal(t.out.deadline, BigInt(NOW + 1200))
  assert.equal(t.outAddress, forwarderAddress(ends.elysiumBridge, ends.elysiumCodeHash, outSalt(t.out)))
  assert.equal(t.inAddress, forwarderAddress(ends.hyperBridge, ends.hyperCodeHash, inSalt(t.in)))
  assert.equal(t.out.sinkHash, keccak256(t.outSinkData))
  assert.equal(fundingTotal(t.out, 15n), 100_000_000n + 200_000n + 150_000n)

  const q = relayQuoteRequest(t)
  assert.equal(q.user, t.outAddress)
  assert.equal(q.refundTo, t.outAddress)
  assert.equal(q.recipient, t.inAddress)
  assert.equal(q.originChainId, 99901)
  assert.equal(q.amount, '100000000')
})

test('refund note decrypts with the on-chain shield amount (placeholder in the ciphertext)', () => {
  const t = planFunding(keys, 4, ends, { amount: 100_000_000n, aliasId: ALIAS, minArrival: 95_000_000n, now: NOW })
  const k = bridgeTransferKeys(keys, 4)
  const real = new Note({ owner: keys, keyIndex: k.noteKeyIndex, blinding: k.noteBlinding, asset: t.out.token, amount: 99_700_000n })
  const placeholder = new Note({ owner: keys, keyIndex: k.noteKeyIndex, blinding: k.noteBlinding, asset: t.out.token, amount: 100_000_000n })
  const found = Note.tryDecrypt(keys, placeholder.encrypt(), real.commitment, 12, 99_700_000n)
  assert.ok(found)
  assert.equal(found!.amount, 99_700_000n)
  assert.equal(Note.tryDecrypt(keys, placeholder.encrypt(), real.commitment, 12), null)
})

test('relay quote check accepts the real shape and rejects every redirect', () => {
  const t = planFunding(keys, 5, ends, { amount: 100_000_000n, aliasId: ALIAS, minArrival: 95_000_000n, now: NOW })
  const ok = checkRelayQuote(fakeQuote(t), t)
  assert.equal(ok.target.toLowerCase(), RELAY.depository)
  assert.equal(ok.minOut, 97_831_885n)

  assert.throws(() => checkRelayQuote(fakeQuote(t, { recipient: a(0xbad) }), t), /payout is not the In forwarder/)
  assert.throws(() => checkRelayQuote(fakeQuote(t, { refund: a(0xbad) }), t), /refund option/)
  assert.throws(() => checkRelayQuote(fakeQuote(t, { minOut: 1n }), t), /minimum output/)
  assert.throws(() => checkRelayQuote(fakeQuote(t, { calls: ['0x'] }), t), /destination calls/)
  assert.throws(() => checkRelayQuote(fakeQuote(t, { amount: 1n }), t), /wrong token or amount/)
  assert.throws(() => checkRelayQuote(fakeQuote(t, { depositor: a(0xbad) }), t), /depositor/)
  assert.throws(() => checkRelayQuote(fakeQuote(t), t, [a(0x1234)]), /target not allowed/)
})

test('forward signature recovers to the one-time signer over exactly this call', async () => {
  const t = planFunding(keys, 6, ends, { amount: 500_000_000n, aliasId: ALIAS, minArrival: 490_000_000n, now: NOW })
  const q = checkRelayQuote(fakeQuote(t, { minOut: 491_000_000n }), t)
  const sig = await signForward(t.keys.signer, ends.elysiumBridge, 99901, t.outAddress, q.target, q.data)
  const td = forwardTypedData(ends.elysiumBridge, 99901, t.outAddress, q.target, q.data)
  assert.equal(await recoverTypedDataAddress({ ...td, signature: sig }), t.out.signer)
  const other = forwardTypedData(ends.elysiumBridge, 99901, t.outAddress, q.target, '0x00')
  assert.notEqual(await recoverTypedDataAddress({ ...other, signature: sig }), t.out.signer)

  const job = keeperOutJob(t, q, sig, NOW + 60)
  const back = JSON.parse(JSON.stringify(job))
  assert.deepEqual(parseOut(back.out), t.out)
  assert.deepEqual(parseIn(JSON.parse(JSON.stringify(keeperInJob(t))).in), t.in)
})

test('return plan: Out on HyperEVM refunds to the alias, In on Elysium shields for 2 h then goes to the alias', () => {
  const own = a(0xa11a5)
  const t = planReturn(keys, 7, ends, { amount: 50_000_000n, aliasId: ALIAS, aliasFallback: own, minArrival: 48_000_000n, now: NOW })
  assert.equal(t.out.chainId, 999n)
  assert.equal(t.in.chainId, 99901n)
  assert.equal(t.in.openUntil, BigInt(NOW + 7200))
  assert.equal(t.in.fallbackRecipient, own)
  assert.equal(t.out.sinkHash, keccak256(t.outSinkData))
  assert.equal(t.inAddress, forwarderAddress(ends.elysiumBridge, ends.elysiumCodeHash, inSalt(t.in)))
})

test('standard amounts and random delays', () => {
  const { parts, rest } = splitIntoNominals(1_650_000_000n)
  assert.deepEqual(parts, [1000n, 500n, 100n].map((x) => x * 10n ** 6n))
  assert.equal(rest, 50_000_000n)
  assert.ok(parts.every((p) => BRIDGE_NOMINALS_USDC.includes(p)))
  for (let i = 0; i < 200; i++) {
    const d = randomDelaySec(15, 120)
    assert.ok(d >= 15 && d <= 120)
  }
  assert.throws(() => randomDelaySec(5, 1))
})

test('alias ids are EclipsePool account addresses (HyperBridge.aliasAccount)', () => {
  assert.equal(aliasIdOf(a(0xa11a5)), '0x00000000000000000000000000000000000000000000000000000000000a11a5')
  assert.equal(aliasSinkData(aliasIdOf(a(0xa11a5))).length, 66)
  assert.throws(() => aliasSinkData(keccak256(toHex('not an address'))), /alias address/)
  assert.throws(() => planFunding(keys, 9, ends, { amount: 1n, aliasId: keccak256(toHex('x')), minArrival: 1n, now: NOW }), /alias address/)
})

test('relay withdrawal message: stable JSON and sha256 digest match the Solidity vector (ForwarderSignature.t.sol)', () => {
  const bob = a(0xb0b0b)
  const m = relayWithdrawalMessage({
    chainId: 'hyperevm', currency: RELAY.usdc[999], amount: '49900000', ownerChainId: 'hyperevm', owner: bob, recipient: bob, nonce: '0x2a',
  })
  assert.equal(m, '{"amount":"49900000","chainId":"hyperevm","currency":"0xb88339cb7199b77e23db6e890353e22632ba630f","nonce":"0x2a","operation":"withdrawal","owner":"0x00000000000000000000000000000000000b0b0b","ownerChainId":"hyperevm","recipient":"0x00000000000000000000000000000000000b0b0b"}')
  assert.equal(relayWithdrawalDigest(m), '0xb5915b4c081d8374b67653466894db36ad594c4f23e3f65f68269403e6ec0dbd')
  assert.equal(stableStringify({ b: [1, { d: 2, c: undefined, a: 'x' }], a: null }), '{"a":null,"b":[1,{"a":"x","d":2}]}')
})

test('relay withdrawal signature: one-time signer, back to the Out forwarder only', async () => {
  const t = planReturn(keys, 8, ends, { amount: 50_000_000n, aliasId: ALIAS, minArrival: 48_000_000n, now: NOW })
  const f = {
    chainId: 'hyperevm', currency: t.out.token, amount: '49900000', ownerChainId: 'hyperevm', owner: t.outAddress,
    recipient: t.outAddress, nonce: '0x2a', additionalData: { depositId: '0x01' },
  }
  const r = await signRelayWithdrawal(t, f)
  const [out, message, sig] = decodeAbiParameters([BRIDGE_OUT_ABI, { type: 'bytes' }, { type: 'bytes' }], r.signature)
  assert.equal(outSalt(out as any), outSalt(t.out))
  assert.equal(hexToString(message), r.message)
  assert.equal(await recoverMessageAddress({ message: { raw: r.digest }, signature: sig as Hex }), t.out.signer)

  await assert.rejects(signRelayWithdrawal(t, { ...f, recipient: a(0xbad) }), /recipient must be the Out forwarder/)
  await assert.rejects(signRelayWithdrawal(t, { ...f, owner: a(0xbad) }), /owner/)
  await assert.rejects(signRelayWithdrawal(t, { ...f, chainId: 'elysium' }), /own chain/)
  await assert.rejects(signRelayWithdrawal({ ...t, keys: bridgeTransferKeys(keys, 9) }, f), /signer/)
})

/** the same quote in the /quote/v3 shape: flat steps, requestId only at the top level */
function fakeQuoteV3(t: PlannedTransfer, over: Parameters<typeof fakeQuote>[1] = {}) {
  const q = fakeQuote(t, over) as any
  return { ...q, steps: q.steps.map((s: any) => ({ id: s.id, kind: s.kind, status: 'incomplete', data: s.items[0].data, check: { endpoint: `/intents/status/v3?requestId=${q.requestId}`, method: 'GET' } })) }
}

test('relay quote check accepts the /quote/v3 shape and still rejects redirects', () => {
  const t = planFunding(keys, 10, ends, { amount: 100_000_000n, aliasId: ALIAS, minArrival: 95_000_000n, now: NOW })
  const ok = checkRelayQuote(fakeQuoteV3(t), t)
  assert.equal(ok.requestId, keccak256(toHex('req')))
  assert.equal(ok.target.toLowerCase(), RELAY.depository)
  assert.throws(() => checkRelayQuote(fakeQuoteV3(t, { recipient: a(0xbad) }), t), /payout is not the In forwarder/)
  assert.throws(() => checkRelayQuote(fakeQuoteV3(t, { depositor: a(0xbad) }), t), /depositor/)
  const two = fakeQuoteV3(t)
  two.steps.push({ ...two.steps[1] })
  assert.throws(() => checkRelayQuote(two, t), /exactly one deposit step/)
})

test('fetchRelayQuote: through our proxy (no key in the client) or directly to /quote/v3', async () => {
  const t = planFunding(keys, 11, ends, { amount: 100_000_000n, aliasId: ALIAS, minArrival: 95_000_000n, now: NOW })
  const seen: { url: string; headers: Record<string, string>; body: any }[] = []
  const mock = (async (url: string, init: any) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return new Response(JSON.stringify(fakeQuoteV3(t)), { status: 200 })
  }) as unknown as typeof fetch

  const viaProxy = await fetchRelayQuote(t, { proxyUrl: 'https://keeper.example/', fetch: mock })
  assert.equal(seen[0].url, 'https://keeper.example/v1/bridge/quote')
  assert.equal(seen[0].headers['x-api-key'], undefined, 'no key from the wallet')
  assert.deepEqual(seen[0].body, JSON.parse(JSON.stringify(relayQuoteRequest(t))))
  assert.equal(checkRelayQuote(viaProxy, t).orderId, keccak256(toHex('order')))

  await fetchRelayQuote(t, { relayApi: 'https://relay.test', apiKey: 'k-test', fetch: mock })
  assert.equal(seen[1].url, 'https://relay.test/quote/v3')
  assert.equal(seen[1].headers['x-api-key'], 'k-test')

  const fail = (async () => new Response(JSON.stringify({ message: 'no', errorCode: 'UNAUTHORIZED_QUOTE' }), { status: 401 })) as unknown as typeof fetch
  await assert.rejects(fetchRelayQuote(t, { fetch: fail }), /UNAUTHORIZED_QUOTE/)
})
