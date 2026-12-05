import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { keccak256, getAddress, type Hex } from 'viem'
import { secp256k1 } from '@noble/curves/secp256k1'
import {
  SottoKeys, Note, assetOf, vaultCommitment, ZERO_ADDRESS, DOMAINS, TICKET_EIP712, PRODUCT_TAG,
  deriveSecp256k1Key, ticketKeys, encodeTicketData, decodeTicketData, ticketIdOf, quantizeExpiry,
  buildTicketOrder, ticketDomain, hashTicketOrder, signTicketOrder, recoverTicketOrderSigner, ticketOutputCiphertext,
  minOutFromQuote, ticketHealth, selectTicket, markSpent, spendOrder, reservedCommitments, planTicketInventory,
  roundDownSignificant, planSellTickets, TICKET_DEFAULTS, encryptTicketStore, decryptTicketStore, buyTicketTx, sellTicketTx,
  encodeTicketExecute, rootAge, rootsLeft, readyToProve, TICKET_SIZES, type TicketRecord, type TicketOrder,
} from '../src'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice'))
const bob = new SottoKeys(seed('bob'))
const WHYPE = getAddress('0x000000000000000000000000000000000000e3e3')
const MEME = getAddress('0x000000000000000000000000000000000000b0b0')
const ADAPTER = getAddress('0x0000000000000000000000000000000000007ac0')
const E18 = 10n ** 18n
const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures/tickets.json'), 'utf8'))

const hex = (n: number) => ('0x' + n.toString(16).padStart(64, '0')) as Hex
function rec(p: Partial<TicketRecord> & { index: number }): TicketRecord {
  return {
    id: hex(1000 + p.index), kind: 'buy', tokenIn: WHYPE, amount: E18, inputCommitments: [hex(p.index)], inputNullifiers: [hex(500 + p.index)],
    rootNextIndex: 0, expiry: 10_000_000n, status: 'ready', args: {} as any, extData: {} as any, ...p,
  }
}

test('domain strings all come from PRODUCT_TAG', () => {
  for (const v of Object.values(DOMAINS)) assert.ok(v.startsWith(`${PRODUCT_TAG}/`), v)
  assert.ok(TICKET_EIP712.name.startsWith(PRODUCT_TAG))
  assert.equal(fixture.eip712.name, TICKET_EIP712.name) // the contract test deploys with the same name
})

test('order keys: deterministic, per index and per tag, valid secp256k1 scalars', () => {
  const k0 = deriveSecp256k1Key(alice, DOMAINS.ticketOrderKey, 0)
  assert.equal(k0, deriveSecp256k1Key(alice, DOMAINS.ticketOrderKey, 0))
  assert.notEqual(k0, deriveSecp256k1Key(alice, DOMAINS.ticketOrderKey, 1))
  assert.notEqual(k0, deriveSecp256k1Key(alice, DOMAINS.sessionKey, 0))
  assert.notEqual(k0, deriveSecp256k1Key(bob, DOMAINS.ticketOrderKey, 0))
  const n = BigInt(k0)
  assert.ok(n > 0n && n < secp256k1.CURVE.n)
  assert.throws(() => deriveSecp256k1Key(alice, DOMAINS.ticketOrderKey, -1))
})

test('ticket output secrets fit a note and re-derive the same note key', () => {
  for (let i = 0; i < 20; i++) {
    const t = ticketKeys(alice, i)
    assert.ok(t.keyIndex >= 0 && t.keyIndex < 0xfffffff0)
    assert.ok(t.blinding < 2n ** 248n)
    assert.equal(t.notePubkey, alice.pubkeyFor(t.keyIndex))
  }
  assert.equal(ticketKeys(alice, 0).orderSigner, fixture.ticketA.orderSigner)
})

test('ticket data: abi round trip, id = keccak(adapterData)', () => {
  const t = ticketKeys(alice, 3)
  const d = { orderSigner: t.orderSigner, notePubkey: t.notePubkey, blinding: t.blinding, tokenOut: WHYPE, expiry: 1234n }
  const enc = encodeTicketData(d)
  assert.deepEqual(decodeTicketData(enc), d)
  assert.equal(ticketIdOf(enc), keccak256(enc))
  assert.equal(fixture.ticketA.ticketId, ticketIdOf(fixture.ticketA.extData.adapterData))
})

test('expiry is quantized: tickets proved in the same bucket share it', () => {
  const a = quantizeExpiry(1_000_000, 86_400, 21_600)
  const b = quantizeExpiry(1_000_000 + 3_000, 86_400, 21_600)
  assert.equal(a, b)
  assert.equal(a % 21_600n, 0n)
  assert.ok(a >= 1_000_000n + 86_400n)
})

const orderOf = (o: any): TicketOrder => ({ ...o, minOut: BigInt(o.minOut), deadline: BigInt(o.deadline), amountOffset2: BigInt(o.amountOffset2) })

test('EIP-712: client digest and signature equal what the contract verified (fixture)', async () => {
  const f = fixture.sdkOrder
  const order = orderOf(f.order)
  const domain = ticketDomain(fixture.chainId, fixture.addresses.ticketAdapter)
  assert.equal(hashTicketOrder(domain, order), f.digest)
  assert.equal(await recoverTicketOrderSigner(domain, order, f.signature), fixture.ticketA.orderSigner)
  const sig = await signTicketOrder(ticketKeys(alice, 0).orderKey, domain, order)
  assert.equal(sig, f.signature) // RFC 6979: deterministic
  // any change to the order breaks the signature
  assert.notEqual(await recoverTicketOrderSigner(domain, { ...order, minOut: 1n }, f.signature), fixture.ticketA.orderSigner)
  // another chain or adapter: another digest
  assert.notEqual(hashTicketOrder(ticketDomain(1, ADAPTER), order), f.digest)
  assert.equal(order.mid, ZERO_ADDRESS) // single-leg order: empty leg 2
  assert.equal(order.callData2, '0x')
})

test('EIP-712: two-leg order (leg 2 fields) hashes like the contract (fixture)', async () => {
  const f = fixture.sdkOrder2
  const order = orderOf(f.order)
  assert.notEqual(order.mid, ZERO_ADDRESS)
  const domain = ticketDomain(fixture.chainId, fixture.addresses.ticketAdapter)
  assert.equal(hashTicketOrder(domain, order), f.digest)
  assert.equal(await recoverTicketOrderSigner(domain, order, f.signature), fixture.ticketA.orderSigner)
  // each leg-2 field is signed
  for (const change of [{ mid: MEME }, { target2: MEME }, { callData2: '0x1234' as Hex }, { amountOffset2: 68n }, { usePermit2Leg2: !order.usePermit2Leg2 }]) {
    assert.notEqual(hashTicketOrder(domain, { ...order, ...change }), f.digest)
  }
})

test('buildTicketOrder: short deadline with relayer headroom, minOut > 0 required', () => {
  const exec = { target: MEME, callData: '0x12' as Hex, nativeIn: false, nativeOut: false, usePermit2: false }
  const o = buildTicketOrder({ ticket: hex(1), exec, tokenOut: MEME, minOut: 5n, encryptedOutput: '0x', nowSec: 100 })
  assert.equal(o.deadline, 220n)
  // relayers refuse orders with less than 30 s left (review-2 M-4): the default leaves ample room for the round trip
  assert.ok(TICKET_DEFAULTS.orderTtlSec >= 120)
  assert.equal(buildTicketOrder({ ticket: hex(1), exec, tokenOut: MEME, minOut: 5n, encryptedOutput: '0x', nowSec: 100, ttlSec: 45 }).deadline, 145n)
  assert.equal(o.executor, ZERO_ADDRESS)
  assert.deepEqual([o.mid, o.target2, o.callData2, o.amountOffset2, o.usePermit2Leg2], [ZERO_ADDRESS, ZERO_ADDRESS, '0x', 0n, false])
  const two = buildTicketOrder({
    ticket: hex(1), exec: { ...exec, mid: WHYPE, target2: ADAPTER, callData2: '0xabcd', amountOffset2: 196n, usePermit2Leg2: true },
    tokenOut: MEME, minOut: 5n, encryptedOutput: '0x', nowSec: 100,
  })
  assert.deepEqual([two.mid, two.target2, two.callData2, two.amountOffset2, two.usePermit2Leg2], [WHYPE, ADAPTER, '0xabcd', 196n, true])
  assert.throws(() => buildTicketOrder({ ticket: hex(1), exec, tokenOut: MEME, minOut: 0n, encryptedOutput: '0x', nowSec: 100 }), /minOut/)
  assert.equal(minOutFromQuote(10_000n, 300), 9_700n)
  assert.throws(() => minOutFromQuote(1n, 10_000))
})

test('ticket output ciphertext: the wallet finds the note from the Shielded amount', () => {
  const t = ticketKeys(alice, 5)
  const enc = ticketOutputCiphertext(alice, t, MEME)
  const out = 1_994n * 10n ** 15n
  const commitment = vaultCommitment(out, t.notePubkey, t.blinding, assetOf(MEME))
  const n = Note.tryDecrypt(alice, enc, commitment, 14, out)
  assert.ok(n)
  assert.equal(n!.amount, out)
  assert.equal(n!.asset, assetOf(MEME))
  assert.equal(Note.tryDecrypt(bob, enc, commitment, 14, out), null)
})

test('health: root window, expiry, spent nullifiers', () => {
  const t = rec({ index: 1, rootNextIndex: 100 })
  const pol = { rootWindow: 1000, refreshAtShare: 0.6, safetyRoots: 40, refreshBeforeExpirySec: 7200 }
  assert.equal(rootAge(t, 100 + 2 * 10), 10)
  assert.equal(rootsLeft(t, 100 + 2 * 10, 1000), 990)
  assert.equal(ticketHealth(t, { nextIndex: 100 + 2 * 100, nowSec: 0 }, pol), 'ok')
  assert.equal(ticketHealth(t, { nextIndex: 100 + 2 * 600, nowSec: 0 }, pol), 'refresh')
  assert.equal(ticketHealth(t, { nextIndex: 100 + 2 * 960, nowSec: 0 }, pol), 'stale')
  assert.equal(ticketHealth(t, { nextIndex: 100, nowSec: 10_000_000 - 3600 }, pol), 'refresh') // expires within 2 h
  assert.equal(ticketHealth(t, { nextIndex: 100, nowSec: 10_000_000 }, pol), 'expired')
  assert.equal(ticketHealth(t, { nextIndex: 100, nowSec: 0, spentNullifiers: new Set([hex(501)]) }, pol), 'spent')
  assert.equal(ticketHealth({ ...t, status: 'used' }, { nextIndex: 100, nowSec: 0 }, pol), 'spent')
})

test('selectTicket: oldest usable ticket of the size, never a stale one', () => {
  const W = TICKET_DEFAULTS.rootWindow
  const v = { nextIndex: 2 * W, nowSec: 0 }
  const ts = [
    rec({ index: 1, rootNextIndex: 0 }), // age W: stale
    rec({ index: 2, rootNextIndex: Math.round(0.9 * W) }), // age 0.55 W: ok
    rec({ index: 3, rootNextIndex: Math.round(1.5 * W) }), // age 0.25 W: ok
    rec({ index: 4, rootNextIndex: Math.round(0.9 * W), amount: 5n * E18 }),
  ]
  assert.equal(selectTicket(ts, { kind: 'buy', amount: E18 }, v)?.index, 2)
  assert.equal(selectTicket(ts, { kind: 'buy', amount: 5n * E18 }, v)?.index, 4)
  assert.equal(selectTicket(ts, { kind: 'sell' }, v), null)
})

test('a normal spend may use a ticket note (kills only that ticket); free notes are preferred', () => {
  const ts = [rec({ index: 1 }), rec({ index: 2 })]
  const notes = [{ commitment: 1n }, { commitment: 7n }, { commitment: 2n }]
  assert.deepEqual(spendOrder(notes, ts).map((n) => n.commitment), [7n, 1n, 2n])
  assert.equal(reservedCommitments(ts).size, 2)
  const after = markSpent(ts, [hex(1)])
  assert.deepEqual(after.map((t) => t.status), ['dead', 'ready'])
})

test('inventory: split a big note, prove exact notes, respect the reserve budget, refresh and drop', () => {
  const feeOf = () => E18 / 100n
  const v = { nextIndex: 0, nowSec: 0 }
  // only one big note: split it (2-output transfer = ticket note + change)
  let a = planTicketInventory({ tickets: [], freeWhype: [{ commitment: hex(1), amount: 20n * E18 }, { commitment: hex(2), amount: E18 / 10n }], feeOf, view: v })
  const split = a.find((x) => x.type === 'split')
  assert.ok(split && split.type === 'split')
  assert.equal(split.outputs[0], E18 / 10n + E18 / 100n) // smallest size first
  assert.equal(split.outputs[0] + split.outputs[1], 20n * E18)
  // exact ticket notes become tickets directly; one free note is always kept (gas)
  a = planTicketInventory({
    tickets: [], feeOf, view: v, targets: { [String(E18)]: 2 },
    freeWhype: [{ commitment: hex(1), amount: E18 + E18 / 100n }, { commitment: hex(2), amount: E18 + E18 / 100n }, { commitment: hex(3), amount: 3n * E18 }],
  })
  assert.deepEqual(a.filter((x) => x.type === 'prove').map((x) => (x as any).note), [hex(1), hex(2)])
  // budget: at most 60% of the balance in tickets
  a = planTicketInventory({ tickets: [], freeWhype: [{ commitment: hex(1), amount: 2n * E18 }, { commitment: hex(9), amount: E18 / 1000n }], feeOf, view: v })
  const reserved = a.reduce((s, x) => s + (x.type === 'split' ? x.outputs[0] : 0n), 0n)
  assert.ok(reserved <= (2n * E18 * 6n) / 10n)
  // stale ticket -> reprove on the same note; expired -> drop
  a = planTicketInventory({
    tickets: [rec({ index: 1, rootNextIndex: 0 }), rec({ index: 2, expiry: 10n })], freeWhype: [], feeOf,
    view: { nextIndex: 2 * (TICKET_DEFAULTS.rootWindow - 10), nowSec: 100 }, targets: {},
  })
  assert.deepEqual(a.map((x) => x.type).sort(), ['drop', 'reprove'])
})

test('sell amounts are rounded so they do not repeat the buy output', () => {
  assert.equal(roundDownSignificant(1_994_000_000_000_000_000n, 3), 1_990_000_000_000_000_000n)
  assert.equal(roundDownSignificant(123n, 3), 123n)
  assert.equal(roundDownSignificant(0n), 0n)
  const s = planSellTickets(1_994_123_456_789_000_000n)
  assert.deepEqual(s.map((x) => x.fractionBps), [10_000, 5_000])
  assert.equal(s[0].amount, 1_990_000_000_000_000_000n)
  assert.equal(s[1].amount, 997_000_000_000_000_000n)
  for (const x of s) assert.equal(x.amount + x.change, 1_994_123_456_789_000_000n)
  assert.equal(BigInt(fixture.sell100.amount), s[0].amount - (s[0].amount % 10n ** 16n)) // fixture used the same rule
})

test('buy / sell ticket transaction arguments', () => {
  const n = new Note({ amount: E18 + E18 / 100n + 5n, owner: alice, asset: assetOf(WHYPE) })
  const b = buyTicketTx({ keys: alice, whype: WHYPE, adapter: ADAPTER, input: n, size: E18, fee: E18 / 100n, relayer: ADAPTER, adapterData: '0x' })
  assert.equal(b.outputs.length, 1)
  assert.equal(b.outputs[0].amount, 5n)
  assert.equal(b.recipient, ADAPTER)
  assert.throws(() => buyTicketTx({ keys: alice, whype: WHYPE, adapter: ADAPTER, input: n, size: 2n * E18, fee: 0n, relayer: ADAPTER, adapterData: '0x' }))
  const pos = new Note({ amount: 100n, owner: alice, asset: assetOf(MEME) })
  const g = new Note({ amount: 50n, owner: alice, asset: assetOf(WHYPE) })
  const s = sellTicketTx({ keys: alice, token: MEME, adapter: ADAPTER, position: pos, amount: 40n, gasNote: g, gasFee: 2n, relayer: ADAPTER, adapterData: '0x' })
  assert.equal(s.outputs[0].amount, 60n)
  assert.equal(s.gasInput, g)
  assert.throws(() => sellTicketTx({ keys: alice, token: MEME, adapter: ADAPTER, position: pos, amount: 101n, gasNote: g, gasFee: 2n, relayer: ADAPTER, adapterData: '0x' }))
})

test('execute calldata encodes the fixture ticket', () => {
  const t = fixture.ticketA
  const big = (x: any): any => (typeof x === 'string' && /^\d+$/.test(x) ? BigInt(x) : Array.isArray(x) ? x.map(big) : x)
  const args = Object.fromEntries(Object.entries(t.args).map(([k, v]) => [k, big(v)])) as any
  const ext = { ...t.extData, extAmount: BigInt(t.extData.extAmount), fee: BigInt(t.extData.fee), gasFee: BigInt(t.extData.gasFee) }
  const data = encodeTicketExecute(args, ext, orderOf(fixture.sdkOrder.order), fixture.sdkOrder.signature)
  assert.ok(data.startsWith('0x') && data.length > 2000)
})

test('encrypted ticket store: round trip with bigints, only the owner can open it', () => {
  const ts = [rec({ index: 1 }), rec({ index: 2, kind: 'sell', amount: 123n, sellFractionBps: 5000 })]
  const blob = encryptTicketStore(alice, ts)
  assert.deepEqual(decryptTicketStore(alice, blob), ts)
  assert.throws(() => decryptTicketStore(bob, blob))
  assert.notEqual(encryptTicketStore(alice, ts), blob) // fresh nonce
  assert.equal(TICKET_SIZES.length, 4)
})

test('root-age privacy rule: no proof on a root right after the input note appeared', () => {
  // position note at leaf 14 (insert covering leaves 14-15), tree now has 16 leaves: 0 inserts after it
  assert.equal(readyToProve([14, 2], 16, 30), false)
  assert.equal(readyToProve([14, 2], 16 + 2 * 29, 30), false)
  assert.equal(readyToProve([14, 2], 16 + 2 * 30, 30), true)
  assert.equal(readyToProve([15], 16 + 2 * 30, 30), true)
})

test('exact root age from the vault root counter (one root per transaction, whatever its leaf count)', async () => {
  const { rootAgeOf } = await import('../src/tickets')
  const t = rec({ index: 2, rootNextIndex: 100 })
  const pol = { rootWindow: 1000, refreshAtShare: 0.6, safetyRoots: 40, refreshBeforeExpirySec: 7200 }
  // 100 vault transactions (4 leaves each) since the proof: the leaf estimate says 200 roots, the counter says 100
  const v = { nextIndex: 100 + 4 * 100, rootCount: 600, nowSec: 0 }
  assert.equal(rootAgeOf({ ...t, rootSeq: 500 }, v), 100)
  assert.equal(rootAgeOf(t, v), 200) // no rootSeq recorded: conservative estimate
  assert.equal(ticketHealth({ ...t, rootSeq: 500 }, { ...v, rootCount: 500 + 599 }, pol), 'ok')
  assert.equal(ticketHealth({ ...t, rootSeq: 500 }, { ...v, rootCount: 500 + 600 }, pol), 'refresh')
  assert.equal(ticketHealth({ ...t, rootSeq: 500 }, { ...v, rootCount: 500 + 960 }, pol), 'stale')
})

test('root-age privacy rule with 4-leaf vault transactions', () => {
  // input at leaf 13 (transaction covering leaves 12-15): 30 later transactions = 120 more leaves
  assert.equal(readyToProve([13], 16 + 4 * 29, 30, 4), false)
  assert.equal(readyToProve([13], 16 + 4 * 30, 30, 4), true)
})

test('root window default = the vault deploy scripts (4096 roots), used when no policy is given', () => {
  assert.equal(TICKET_DEFAULTS.rootWindow, 4096)
  const t = { rootNextIndex: 0 } as TicketRecord
  assert.equal(rootsLeft(t, 2 * 100), 4096 - rootAge(t, 2 * 100))
})
