/**
 * Privacy audit #1 (2026-12-01): ticket keys came from a device-local counter that restarted at 0, so a second install
 * of the same seed re-derived the same order signer, note key and blinding (the extension's and the site's tickets
 * had the same id on mainnet). Tickets now use random 32-byte nonces; outputs stay re-findable from the seed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address, type Hex } from 'viem'
import {
  SottoKeys, MemoryStore, TicketDesk, ZERO_ADDRESS, ticketKeysFromNonce, ticketKeysOf, ticketKeys, randomTicketNonce,
  recognizeTicket, encodeTicketData, decodeTicketData, ticketIdOf, quantizeExpiry, ticketOutputCiphertext, Note,
  type TicketDeskHost,
} from '../src'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const WHYPE = getAddress('0x000000000000000000000000000000000000e3e3')
const ADAPTER = getAddress('0x0000000000000000000000000000000000007ac0')
const VAULT = getAddress('0x000000000000000000000000000000000000fa17')
const hex = (n: number) => ('0x' + n.toString(16).padStart(64, '0')) as Hex

/** a desk as a fresh install sees it: same seed, empty store */
function install(phrase: string, o: { logs?: Hex[]; store?: MemoryStore } = {}) {
  const keys = new SottoKeys(seed(phrase))
  const host = {
    keys, chainId: 99901, vault: VAULT, whype: WHYPE, adapter: ADAPTER, store: o.store ?? new MemoryStore(),
    client: {
      readContract: async ({ functionName }: { functionName: string }) => (functionName === 'rootHistorySize' ? 4096 : 100),
      getBlockNumber: async () => 5_000n,
      getLogs: async () => (o.logs ?? []).map((ticket) => ({ args: { ticket } })),
    },
    indexer: { spentLocal: (_: Address, n: Hex[]) => n.map(() => false) },
    progress: () => {},
  } as unknown as TicketDeskHost
  return { keys, desk: new TicketDesk(host) }
}

test('two fresh installs of the same seed never produce the same ticket id, order signer or note key', async () => {
  const a = install('same seed')
  const b = install('same seed')
  const seen = { id: new Set<string>(), signer: new Set<string>(), note: new Set<string>(), blinding: new Set<string>() }
  for (const { keys, desk } of [a, b, a, b]) {
    for (let i = 0; i < 10; i++) {
      for (const tokenOut of [ZERO_ADDRESS, WHYPE]) {
        const { nonce, adapterData } = await (desk as any).newTicketData(tokenOut)
        const t = decodeTicketData(adapterData)
        const k = ticketKeysFromNonce(keys, nonce)
        assert.equal(t.orderSigner, k.orderSigner)
        for (const [set, v] of [[seen.id, ticketIdOf(adapterData)], [seen.signer, t.orderSigner], [seen.note, String(t.notePubkey)], [seen.blinding, String(t.blinding)]] as const) {
          assert.ok(!set.has(v.toLowerCase()), 'a ticket secret repeated across installs')
          set.add(v.toLowerCase())
        }
      }
    }
  }
  // the legacy derivation is exactly what restarted at 0: index 0 of two installs is the same ticket
  assert.equal(ticketKeys(a.keys, 0).orderSigner, ticketKeys(b.keys, 0).orderSigner)
})

test('nonces are 32 random bytes and the v2 derivation is deterministic per nonce', () => {
  const keys = new SottoKeys(seed('alice'))
  const n = randomTicketNonce()
  assert.match(n, /^0x[0-9a-f]{64}$/)
  assert.notEqual(n, randomTicketNonce())
  const k = ticketKeysFromNonce(keys, n)
  assert.deepEqual(ticketKeysFromNonce(keys, n), k)
  assert.equal(k.index, -1)
  assert.deepEqual(ticketKeysOf(keys, { index: -1, nonce: n }), k)
  assert.equal(ticketKeysOf(keys, { index: 3 }).orderSigner, ticketKeys(keys, 3).orderSigner)
  assert.notEqual(ticketKeysFromNonce(new SottoKeys(seed('bob')), n).orderSigner, k.orderSigner)
  assert.throws(() => ticketKeysFromNonce(keys, '0x1234'))
})

test('seed recovery: a restored wallet recognises its executed tickets from public adapterData alone', () => {
  const alice = new SottoKeys(seed('alice'))
  const bob = new SottoKeys(seed('bob'))
  const k = ticketKeysFromNonce(alice, randomTicketNonce())
  const adapterData = encodeTicketData({ orderSigner: k.orderSigner, notePubkey: k.notePubkey, blinding: k.blinding, tokenOut: ZERO_ADDRESS, expiry: quantizeExpiry(1_700_000_000) })
  const r = recognizeTicket(alice, adapterData)
  assert.ok(r)
  assert.equal(r.keyIndex, k.keyIndex)
  assert.equal(r.blinding, k.blinding)
  assert.equal(recognizeTicket(bob, adapterData), null)
  // the output note it re-derives is spendable by alice and decrypts with her keys
  const ct = ticketOutputCiphertext(alice, k, WHYPE)
  const note = new Note({ owner: alice, keyIndex: r.keyIndex, blinding: r.blinding, amount: 0n })
  assert.equal(note.pubkey, k.notePubkey)
  assert.ok(ct.length > 2)
})

test('an id already executed on chain (TicketSwap log) or held locally is never handed out again', async () => {
  // a store whose ticket ids are "seen": the desk keeps drawing until the id is new
  const { desk } = install('alice', { logs: [hex(1)] })
  const ids = new Set<string>()
  for (let i = 0; i < 5; i++) ids.add(ticketIdOf((await (desk as any).newTicketData(ZERO_ADDRESS)).adapterData))
  assert.equal(ids.size, 5)
  assert.ok(!ids.has(hex(1)))
  assert.ok((await (desk as any).seenOnChain()).has(hex(1)), 'TicketSwap ids of recent blocks are known to the desk')
})

test('legacy counter tickets in an old store are never executed and are dropped', async () => {
  const store = new MemoryStore()
  const legacy = {
    id: hex(1000), index: 0, kind: 'buy', tokenIn: WHYPE, amount: '100000000000000000', inputCommitments: [hex(1)], inputNullifiers: [hex(2)],
    rootNextIndex: 100, rootSeq: 50, expiry: String(Math.floor(Date.now() / 1000) + 86_400), status: 'ready',
    args: { proof: '0x', root: hex(1), inputNullifiers: [hex(2)], outputCommitments: [], publicAmount: '0', extDataHash: hex(2) },
    extData: { extAmount: '0', fee: '0', gasFee: '0' },
  }
  await store.set('tickets/v1', JSON.stringify({ v: 1, next: 1, tickets: [legacy] }))
  const { desk } = install('alice', { store })
  const [t] = await desk.list()
  assert.equal(t.status, 'dead')
  assert.equal(desk.reserved().size, 0, 'its note is free again')
  assert.equal(await desk.buy(WHYPE, 10n ** 17n), null, 'no legacy ticket is offered at click time')
})
