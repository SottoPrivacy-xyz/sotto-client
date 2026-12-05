/**
 * @names with post-quantum keys (src/names.ts) against an in-memory copy of SottoRegistry + SottoRegistryV2 (the same
 * rules as the contracts: only the legacy controller sets the hash; a hash applies only while the legacy entry is the
 * one it was set for).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keccak256, encodeAbiParameters, zeroAddress, type Address, type Hex } from 'viem'
import { SottoKeys } from '@sotto/client'
import { nameStatus, registerName, setNamePqKey, normalizeName } from '../src/names'

const keys = (s: string) => new SottoKeys(new TextEncoder().encode(s.padEnd(32, '_')))
const ME = '0x00000000000000000000000000000000000000aa' as Address
const OTHER = '0x00000000000000000000000000000000000000bb' as Address
const REG = '0x0000000000000000000000000000000000000001' as Address
const REG2 = '0x0000000000000000000000000000000000000002' as Address
const hex32 = (b: Uint8Array) => ('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')) as Hex

function chain() {
  const legacy = new Map<string, { notePubkey: bigint; encryptionKey: Hex; controller: Address }>()
  const pq = new Map<string, { hash: Hex; binding: Hex }>()
  const binding = (e: { notePubkey: bigint; encryptionKey: Hex; controller: Address }) =>
    keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32' }, { type: 'address' }], [e.notePubkey, e.encryptionKey, e.controller]))
  const empty = { notePubkey: 0n, encryptionKey: hex32(new Uint8Array(32)), controller: zeroAddress as Address }
  const sent: { address: Address; functionName: string; from: Address }[] = []
  const client = {
    readContract: async ({ address, functionName, args }: any) => {
      const n = args[0] as string
      const e = legacy.get(n) ?? empty
      if (address === REG && functionName === 'resolve') return e
      if (address === REG2 && functionName === 'pqKeyHashOf') {
        const p = pq.get(n)
        return [p?.hash ?? hex32(new Uint8Array(32)), !!p && e.controller !== zeroAddress && BigInt(p.hash) !== 0n && p.binding === binding(e)]
      }
      throw new Error(`read ${functionName}`)
    },
    waitForTransactionReceipt: async () => ({ status: 'success' }),
  }
  const walletOf = (from: Address) => ({
    writeContract: async ({ address, functionName, args }: any) => {
      sent.push({ address, functionName, from })
      const n = args[0] as string
      if (address === REG && functionName === 'register') {
        const cur = legacy.get(n)
        if (cur && cur.controller !== from) throw new Error('name taken')
        legacy.set(n, { notePubkey: args[1], encryptionKey: args[2], controller: from })
      } else if (address === REG2 && functionName === 'setPqKeyHash') {
        const e = legacy.get(n)
        if (!e) throw new Error('not registered')
        if (e.controller !== from) throw new Error('not the controller')
        pq.set(n, { hash: args[1], binding: binding(e) })
      } else throw new Error(`write ${functionName}`)
      return `0x${sent.length.toString(16).padStart(64, '0')}` as Hex
    },
  })
  return { client, walletOf, legacy, sent }
}
const reg = { registry: REG, registryV2: REG2 }

test('normalizeName: 3-20 a-z 0-9 _, @ and case ignored', () => {
  assert.equal(normalizeName(' @Alice_1 '), 'alice_1')
  for (const bad of ['ab', 'a'.repeat(21), 'al ice', 'al-ice', '']) assert.throws(() => normalizeName(bad), /invalid @name/)
})

test('free -> register (legacy register + setPqKeyHash, two txs from the controller) -> ok; payable', async () => {
  const c = chain()
  const k = keys('me')
  const s0 = await nameStatus(c.client as any, reg, '@Alice', k, ME)
  assert.equal(s0.state, 'free')
  assert.equal(s0.action, 'register')
  assert.match(s0.message, /two transactions/)
  const r = await registerName({ client: c.client as any, wallet: c.walletOf(ME), account: ME, chain: {} as any }, reg, '@Alice', k)
  assert.deepEqual(c.sent.map((x) => [x.address, x.functionName, x.from]), [[REG, 'register', ME], [REG2, 'setPqKeyHash', ME]])
  assert.equal(r.status.state, 'ok')
  assert.equal(r.status.action, null)
  assert.equal(r.hashes.length, 2)
})

test('a name registered without a post-quantum key: missing -> setNamePqKey -> ok; stale after the legacy keys change', async () => {
  const c = chain()
  const k = keys('me')
  // registered the old way (legacy registry only)
  c.legacy.set('bob', { notePubkey: k.notePubkey, encryptionKey: hex32(k.encryptionPubkey), controller: ME })
  const s = await nameStatus(c.client as any, reg, 'bob', k, ME)
  assert.equal(s.state, 'missing')
  assert.equal(s.action, 'set-pq-key')
  const r = await setNamePqKey({ client: c.client as any, wallet: c.walletOf(ME), account: ME, chain: {} as any }, reg, 'bob', k)
  assert.equal(r.status.state, 'ok')
  assert.equal(c.sent.length, 1, 'one transaction')
  await assert.rejects(setNamePqKey({ client: c.client as any, wallet: c.walletOf(ME), account: ME, chain: {} as any }, reg, 'bob', k), /can be paid/)
  // the controller re-registers other keys in the legacy registry: the hash no longer applies
  const k2 = keys('me-2')
  c.legacy.set('bob', { notePubkey: k2.notePubkey, encryptionKey: hex32(k2.encryptionPubkey), controller: ME })
  assert.equal((await nameStatus(c.client as any, reg, 'bob', k2, ME)).state, 'stale')
  assert.equal((await nameStatus(c.client as any, reg, 'bob', k, ME)).state, 'other-wallet', 'for the first wallet: the name points elsewhere now')
  assert.equal((await nameStatus(c.client as any, reg, 'bob', k, ME)).action, 'register')
})

test("someone else's name: taken, no action; the transactions refuse it; no registry v2: unavailable", async () => {
  const c = chain()
  const k = keys('me')
  const o = keys('other')
  c.legacy.set('carol', { notePubkey: o.notePubkey, encryptionKey: hex32(o.encryptionPubkey), controller: OTHER })
  const s = await nameStatus(c.client as any, reg, 'carol', k, ME)
  assert.equal(s.state, 'taken')
  assert.equal(s.action, null)
  await assert.rejects(registerName({ client: c.client as any, wallet: c.walletOf(ME), account: ME, chain: {} as any }, reg, 'carol', k), /belongs to another address/)
  // the owner's view of it: points to their wallet, key missing, but only they can act
  assert.equal((await nameStatus(c.client as any, reg, 'carol', o, ME)).action, null, 'not the controller: no action')
  assert.equal((await nameStatus(c.client as any, reg, 'carol', o, OTHER)).action, 'set-pq-key')
  const none = await nameStatus(c.client as any, { registry: REG }, 'carol', o, OTHER)
  assert.equal(none.state, 'unavailable')
  await assert.rejects(registerName({ client: c.client as any, wallet: c.walletOf(ME), account: ME, chain: {} as any }, { registry: REG }, 'dave', k), /not available yet/)
  assert.equal(c.sent.length, 0)
})

test('another wallet\'s ML-KEM key on a name that points here: other-key -> setNamePqKey', async () => {
  const c = chain()
  const k = keys('me')
  c.legacy.set('eve', { notePubkey: k.notePubkey, encryptionKey: hex32(k.encryptionPubkey), controller: ME })
  await setNamePqKey({ client: c.client as any, wallet: c.walletOf(ME), account: ME, chain: {} as any }, reg, 'eve', k)
  // same note / x25519 keys but a hash of someone else (set by hand)
  const w = c.walletOf(ME)
  await w.writeContract({ address: REG2, functionName: 'setPqKeyHash', args: ['eve', hex32(keys('x').pq.keyHash)] } as any)
  assert.equal((await nameStatus(c.client as any, reg, 'eve', k, ME)).state, 'other-key')
})
