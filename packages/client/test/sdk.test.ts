import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SottoKeys, Note, encodeAddress, decodeAddress, buildTree, ZERO_VALUE, poseidon } from '../src'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))

test('addresses round-trip', () => {
  const k = new SottoKeys(seed('alice'))
  const s = encodeAddress(k.address)
  assert.match(s, /^sotto1[0-9a-f]{192}$/)
  const d = decodeAddress(s)
  assert.equal(d.notePubkey, k.notePubkey)
  assert.deepEqual(d.encryptionPubkey, k.encryptionPubkey)
  assert.deepEqual(d.pqKeyHash, k.pq.keyHash)
})

test('note encryption: only the recipient decrypts, commitment checked', () => {
  const alice = new SottoKeys(seed('alice'))
  const bob = new SottoKeys(seed('bob'))
  const n = new Note({ amount: 123n, recipient: bob.address })
  const enc = n.encrypt()
  const got = Note.tryDecrypt(bob, enc, n.commitment, 5)
  assert.ok(got)
  assert.equal(got!.amount, 123n)
  assert.equal(got!.index, 5)
  assert.equal(Note.tryDecrypt(alice, enc, n.commitment, 5), null)
  assert.equal(Note.tryDecrypt(bob, enc, n.commitment + 1n, 5), null)
})

test('one-time keys differ from the main key and are recoverable', () => {
  const k = new SottoKeys(seed('carol'))
  const n = new Note({ amount: 1n, owner: k, keyIndex: 7 })
  assert.notEqual(n.pubkey, k.notePubkey)
  const got = Note.tryDecrypt(k, n.encrypt(), n.commitment, 0)
  assert.equal(got!.keyIndex, 7)
  assert.equal(got!.pubkey, n.pubkey)
})

test('empty tree root matches the contract zeros(23)', () => {
  const t = buildTree([])
  // MerkleTreeWithHistory.zeros(23)
  assert.equal(BigInt(t.root), 0x2784f8220b1c963e468f590f137baaa1625b3b92a27ad9b6e84eb0d3454d9962n)
  assert.equal(poseidon([ZERO_VALUE, ZERO_VALUE]), 0x13e37f2d6cb86c78ccc1788607c2b199788c6bb0a615a21f2e7a8e88384222f8n)
})
