// Post-quantum notes to other users: hybrid X25519 + ML-KEM-768 encryption, the address with its ML-KEM key hash, the key directory
// lookup (content addressed: a substituted key is refused) and the v1 <-> v2 send flows through the mocked vault.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ml_kem768 } from '@noble/post-quantum/ml-kem'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { sha3_256 } from '@noble/hashes/sha3'
import { utf8ToBytes } from '@noble/hashes/utils'
import type { Hex } from 'viem'
import {
  SottoKeys, Note, assetOf, encodeAddress, decodeAddress, isAddressString, withPqPubkey, pqPubkeyOf, accountsFromMnemonic, encodePaymentLink, decodePaymentLink, openNote, noteKeysOf,
  encryptNote, decryptNote, encryptNoteHybrid, decryptNoteHybrid, decryptNoteAny, hybridNoteNoise, isHybridNote,
  pqKeyHash, pqBucketBits, pqBucketOf, isValidPqPublicKey, pqKeyModulusOk, bytesToHex, hexToBytes,
  KEY_DOMAINS, ADDRESS_PREFIX, HYBRID_NOTE_OVERHEAD, LEGACY_NOTE_OVERHEAD, MLKEM768_PUBLIC_KEY_BYTES,
  PQ_MIN_BUCKET,
} from '../src'
import { mockVault, seed, WHYPE, E18, GWEI, relayerFee } from './mockVault'

const keysOf = (s: string) => new SottoKeys(seed(s))
const alice = keysOf('alice')
const bob = keysOf('bob')
const carol = keysOf('carol')
const pt = (n: number) => Uint8Array.from({ length: n }, (_, i) => i)
const flip = (h: string, byte: number) => {
  const b = hexToBytes(h)
  b[byte] ^= 1
  return bytesToHex(b)
}
const hex32 = (x: bigint) => ('0x' + x.toString(16).padStart(64, '0')) as Hex

// ------------------------------------------------------------------ keys

test('ML-KEM keypair: deterministic from the seed, HKDF(seed, pqKem) -> FIPS 203 KeyGen, independent of the viewing key', () => {
  assert.equal(bytesToHex(alice.pq.keyHash), '0x3eada903a003afc942fcde6a488913f40d99c51bd1e604add135c90fade146a8') // pinned: never changes
  const again = keysOf('alice')
  assert.deepEqual(again.pq.publicKey, alice.pq.publicKey)
  assert.deepEqual(again.pq.secretKey, alice.pq.secretKey)
  assert.notDeepEqual(bob.pq.publicKey, alice.pq.publicKey)
  // the documented derivation, computed independently
  const d = hkdf(sha256, seed('alice'), undefined, utf8ToBytes(KEY_DOMAINS.pqKem), 64)
  assert.deepEqual(ml_kem768.keygen(d).publicKey, alice.pq.publicKey)
  assert.deepEqual(alice.pq.keyHash, sha3_256(alice.pq.publicKey))
  assert.equal(alice.pq.publicKey.length, MLKEM768_PUBLIC_KEY_BYTES)
  // a seed restore (mnemonic) gives the same post-quantum key and address
  const m = 'test test test test test test test test test test test junk'
  assert.equal(encodeAddress(accountsFromMnemonic(m).keys.address), encodeAddress(accountsFromMnemonic(m).keys.address))
  // the secret stays hidden
  assert.ok(!JSON.stringify(alice).includes('pq'))
  assert.ok(!Object.keys(alice).some((k) => k.includes('pq')))
})

// ------------------------------------------------------------------ hybrid encryption

test('hybrid note: round trip, only the recipient reads it, layout 0x02 | eph | ML-KEM ct | AEAD', () => {
  const r = { encryptionPubkey: bob.encryptionPubkey, pqPubkey: bob.pq.publicKey }
  for (const n of [67, 87]) {
    const c = encryptNoteHybrid(r, pt(n))
    const b = hexToBytes(c)
    assert.equal(b.length, HYBRID_NOTE_OVERHEAD + n)
    assert.equal(b[0], 0x02)
    assert.ok(isHybridNote(b))
    assert.deepEqual(decryptNoteHybrid(bob, c), pt(n))
    assert.deepEqual(decryptNoteAny(bob, c), pt(n))
    assert.equal(decryptNoteAny(alice, c), null)
    assert.equal(decryptNote(bob.viewingKey, c), null, 'the x25519 part alone does not open it')
  }
  assert.equal(HYBRID_NOTE_OVERHEAD + 87, 1224)
  assert.equal(LEGACY_NOTE_OVERHEAD + 87, 159)
  // fresh per note
  assert.notEqual(encryptNoteHybrid(r, pt(87)), encryptNoteHybrid(r, pt(87)))
})

test('hybrid note: needs BOTH secrets (x25519 alone or ML-KEM alone opens nothing)', () => {
  // right ML-KEM key, wrong x25519 key / right x25519 key, wrong ML-KEM key
  const c1 = encryptNoteHybrid({ encryptionPubkey: carol.encryptionPubkey, pqPubkey: bob.pq.publicKey }, pt(87))
  assert.equal(decryptNoteAny(bob, c1), null)
  const c2 = encryptNoteHybrid({ encryptionPubkey: bob.encryptionPubkey, pqPubkey: carol.pq.publicKey }, pt(87))
  assert.equal(decryptNoteAny(bob, c2), null)
  assert.equal(decryptNoteAny(carol, c2), null)
  // keys without an ML-KEM part (an x25519-only viewing key) cannot read hybrid notes
  assert.equal(decryptNoteAny({ viewingKey: bob.viewingKey }, encryptNoteHybrid({ encryptionPubkey: bob.encryptionPubkey, pqPubkey: bob.pq.publicKey }, pt(87))), null)
})

test('tampered / truncated / garbage notes -> null, never a throw', () => {
  const c = encryptNoteHybrid({ encryptionPubkey: bob.encryptionPubkey, pqPubkey: bob.pq.publicKey }, pt(87))
  const len = hexToBytes(c).length
  // version, x25519 ephemeral key, ML-KEM ciphertext (start, middle, end), AEAD body, tag
  for (const i of [0, 1, 20, 33, 600, 33 + 1087, 33 + 1088, len - 20, len - 1]) {
    assert.equal(decryptNoteAny(bob, flip(c, i)), null, `byte ${i}`)
  }
  for (const bad of [c.slice(0, -2), c.slice(0, 2 + 2 * 1137), c + '00', '0x', '0x02', 'nothex', '0x' + 'zz'.repeat(1224), ('0x02' + '00'.repeat(1223))]) {
    assert.doesNotThrow(() => decryptNoteAny(bob, bad))
    assert.equal(decryptNoteAny(bob, bad), null, bad.slice(0, 12))
  }
  assert.equal(decryptNoteHybrid(bob, '0x1234'), null)
  // a legacy note with a flipped byte is refused as before
  const l = encryptNote(bob.encryptionPubkey, pt(87))
  assert.equal(decryptNoteAny(bob, flip(l, 100)), null)
})

test('decryptNoteAny: legacy x25519 notes still open; the length picks the decoder', () => {
  const l = encryptNote(bob.encryptionPubkey, pt(87))
  assert.equal(hexToBytes(l).length, 159)
  assert.ok(!isHybridNote(hexToBytes(l)))
  assert.deepEqual(decryptNoteAny(bob, l), pt(87))
  assert.deepEqual(decryptNote(bob.viewingKey, l), pt(87))
  // noise of a hybrid transaction: hybrid length, opens for nobody
  const z = hybridNoteNoise(87)
  assert.equal(hexToBytes(z).length, 1224)
  for (const k of [alice, bob, carol]) assert.equal(decryptNoteAny(k, z), null)
})

// ------------------------------------------------------------------ addresses

test('address: sotto1 + note key + x25519 key + ML-KEM key hash; payment link carries the key; malformed refused', () => {
  const a = encodeAddress(alice.address)
  assert.equal(ADDRESS_PREFIX, 'sotto1')
  assert.match(a, /^sotto1[0-9a-f]{192}$/)
  assert.equal(a.length, 198)
  assert.ok(isAddressString(a))
  const d = decodeAddress(a)
  assert.equal(d.notePubkey, alice.notePubkey)
  assert.deepEqual(d.encryptionPubkey, alice.encryptionPubkey)
  assert.deepEqual(d.pqKeyHash, alice.pq.keyHash)
  assert.equal(d.pqPubkey, undefined, 'the key itself is not in the address')
  assert.equal(encodeAddress(d), a)
  assert.throws(() => decodeAddress(a.slice(0, 134)), /old Sotto address format, ask the recipient for their current address/)
  assert.throws(() => decodeAddress(a.slice(0, -2)), /invalid Sotto private address \(expected "sotto1" \+ 192/)
  assert.throws(() => decodeAddress('sotto2' + a.slice(6)), /invalid Sotto private address/)
  assert.throws(() => decodeAddress(a.slice(0, -1) + 'g'), /invalid Sotto private address/)
  assert.throws(() => encodeAddress({ notePubkey: 1n, encryptionPubkey: alice.encryptionPubkey } as any), /without its post-quantum key hash/)
  // payment link: the address, optionally with the full ML-KEM key (no key directory needed)
  assert.equal(encodePaymentLink(alice.address), 'sotto:' + a)
  const link = encodePaymentLink(alice.address, { withKey: true })
  assert.ok(link.length > 1700 && link.length < 1900, String(link.length))
  const l = decodePaymentLink(link)
  assert.deepEqual(l.pqPubkey, alice.pq.publicKey)
  assert.deepEqual(decodePaymentLink(a).pqKeyHash, alice.pq.keyHash)
  // a link whose key does not match its address is refused
  const forged = 'sotto:' + encodeAddress(bob.address) + link.slice(link.indexOf('?'))
  assert.throws(() => decodePaymentLink(forged), /does not match its address/)
})

test('withPqPubkey: takes the directory key only if it hashes to the address; never substitutes', async () => {
  const d = decodeAddress(encodeAddress(bob.address))
  const ok = await withPqPubkey(d, async () => bob.pq.publicKey)
  assert.deepEqual(ok.pqPubkey, bob.pq.publicKey)
  assert.deepEqual(pqPubkeyOf(ok), bob.pq.publicKey)
  // a lying directory: another valid key, a corrupted key, garbage
  await assert.rejects(withPqPubkey(d, async () => carol.pq.publicKey), /does not match the address/)
  const bad = bob.pq.publicKey.slice()
  bad[5] ^= 1
  await assert.rejects(withPqPubkey(d, async () => bad), /does not match/)
  await assert.rejects(withPqPubkey(d, async () => new Uint8Array(10)), /does not match/)
  await assert.rejects(withPqPubkey(d, async () => { throw new Error('not published') }), /not published/)
  // a key carried along (e.g. from a QR code) is checked too
  await assert.rejects(withPqPubkey({ ...d, pqPubkey: carol.pq.publicKey }, async () => carol.pq.publicKey), /does not match/)
  // an address that already carries its key needs no lookup
  assert.deepEqual((await withPqPubkey(bob.address, async () => { throw new Error('no lookup') })).pqPubkey, bob.pq.publicKey)
  assert.throws(() => pqPubkeyOf(d), /resolve the address first/)
  assert.throws(() => pqPubkeyOf({ ...d, pqPubkey: carol.pq.publicKey }), /does not match/)
  assert.ok(isValidPqPublicKey(bob.pq.publicKey, bob.pq.keyHash))
  assert.ok(!isValidPqPublicKey(bob.pq.publicKey, carol.pq.keyHash))
  // a key failing the FIPS 203 modulus check (coefficient 0xFFF >= q)
  const nonCanon = bob.pq.publicKey.slice()
  nonCanon[0] = 0xff
  nonCanon[1] |= 0x0f
  assert.ok(!isValidPqPublicKey(nonCanon))
  assert.ok(!pqKeyModulusOk(nonCanon))
  const q = bob.pq.publicKey.slice() // second coefficient = 3329 = q exactly
  q[1] = (q[1] & 0x0f) | 0x10
  q[2] = 0xd0
  assert.ok(!pqKeyModulusOk(q))
  assert.throws(() => encryptNoteHybrid({ encryptionPubkey: bob.encryptionPubkey, pqPubkey: nonCanon }, pt(87)), /bad ML-KEM-768 public key/)
})

test('directory buckets: everything while small, >= PQ_MIN_BUCKET keys per bucket on average once large', () => {
  assert.equal(pqBucketBits(0), 0)
  assert.equal(pqBucketBits(2 * PQ_MIN_BUCKET - 1), 0)
  assert.equal(pqBucketBits(2 * PQ_MIN_BUCKET), 1)
  assert.equal(pqBucketBits(1_000_000), 12)
  assert.equal(pqBucketBits(1e12), 16)
  for (const n of [256, 5000, 1_000_000, 50_000_000]) assert.ok(n / 2 ** pqBucketBits(n) >= PQ_MIN_BUCKET)
  const h = Uint8Array.of(0b1011_0110, 0b0101_0000, 7)
  assert.equal(pqBucketOf(h, 0), 0)
  assert.equal(pqBucketOf(h, 1), 1)
  assert.equal(pqBucketOf(h, 4), 0b1011)
  assert.equal(pqBucketOf(h, 12), 0b1011_0110_0101)
  assert.throws(() => pqBucketOf(h, 17))
})

// ------------------------------------------------------------------ notes

test('Note: to someone else -> hybrid, needs the fetched key; own notes long self-notes; dummies long noise; all 1224 bytes', () => {
  const asset = assetOf(WHYPE)
  const bare = decodeAddress(encodeAddress(bob.address))
  const n = new Note({ recipient: bare, amount: 5n, asset })
  assert.ok(n.needsHybrid)
  assert.throws(() => n.encrypt(), /resolve the address first/)
  assert.throws(() => n.encrypt({ long: false }), /always hybrid/)
  const r = new Note({ recipient: bob.address, amount: 5n, asset })
  const c = r.encrypt()
  assert.equal(hexToBytes(c).length, 1224)
  const got = Note.tryDecrypt(bob, c, r.commitment, 3)
  assert.equal(got?.amount, 5n)
  assert.equal(got?.index, 3)
  assert.equal(Note.tryDecrypt(alice, c, r.commitment, 3), null)
  // own notes: long self-notes (default) - 1224 bytes, hybrid-shaped, opened by the self-note key only
  const own = new Note({ owner: alice, amount: 9n, asset })
  assert.ok(!own.needsHybrid)
  const oc = own.encrypt()
  assert.equal(hexToBytes(oc).length, 1224)
  assert.ok(isHybridNote(hexToBytes(oc)), 'same first byte and length as a hybrid note')
  assert.equal(Note.tryDecrypt(alice, oc, own.commitment, 0)?.amount, 9n)
  assert.equal(decryptNoteAny({ viewingKey: alice.viewingKey, pq: alice.pq, encryptionPubkey: alice.encryptionPubkey }, oc), null, 'not a hybrid note to alice')
  // dummies match
  assert.equal(hexToBytes(new Note({ asset }).encrypt()).length, 1224)
  // the old short forms are still written on request (UNIFORM_NOTES off) and still read
  assert.equal(hexToBytes(own.encrypt({ long: false })).length, 159)
  assert.equal(Note.tryDecrypt(alice, own.encrypt({ long: false }), own.commitment, 0)?.amount, 9n)
})

// ------------------------------------------------------------------ send flows (mocked vault, indexer, relayer)

const fees = { transfer: { [WHYPE]: relayerFee('transfer', GWEI) } }
const outputsOf = (body: any): Hex[] => [body.extData.encryptedOutput1, body.extData.encryptedOutput2, body.extData.encryptedGasOutput]
const opened = (k: SottoKeys, outs: Hex[]) => outs.map((o) => decryptNoteAny(noteKeysOf(k), o)).filter((p): p is Uint8Array => !!p)
const amountOf = (p: Uint8Array) => BigInt(bytesToHex(p.slice(1, 32)))

test('send: every output 1224 bytes; bob reads his hybrid note; alice her long self-note change; carol nothing', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
  // bob's wallet publishes its key at start (as every wallet does)
  const pub = mockVault({ owner: 'bob' })
  pub.env.pqKeys = env.pqKeys // one indexer for both
  await pub.w.start()
  assert.ok(await pub.w.ensurePqKeyPublished())
  assert.equal(pub.w.pqKeyStatus, 'published')
  assert.deepEqual(env.pqKeys, [bytesToHex(bob.pq.publicKey)])
  assert.equal((await pub.w.publishPqKey()).added, false, 'idempotent')
  assert.ok(await pub.w.pqKeyPublished())
  // a second start does not publish again (remembered in the store)
  const before = pub.env.requests.filter((u) => u.includes('pq-keys')).length
  await pub.w.ensurePqKeyPublished()
  assert.equal(pub.env.requests.filter((u) => u.includes('pq-keys')).length, before)

  await w.send(WHYPE, encodeAddress(bob.address), E18 / 10n)
  assert.equal(env.submitted.length, 1)
  const outs = outputsOf(env.submitted[0].body)
  for (const o of outs) assert.equal(hexToBytes(o).length, 1224, 'one length for the whole transaction')
  const forBob = opened(bob, outs)
  assert.equal(forBob.length, 1)
  assert.equal(amountOf(forBob[0]), E18 / 10n)
  assert.equal(openNote(noteKeysOf(bob), outs.find((o) => decryptNoteAny(noteKeysOf(bob), o))!)?.kind, 'hybrid')
  const forAlice = opened(alice, outs)
  assert.ok(forAlice.length >= 1)
  for (const o of outs) { const k = openNote(noteKeysOf(alice), o)?.kind; if (k) assert.equal(k, 'self-long') }
  assert.equal(opened(carol, outs).length, 0)
  // the lookup asked for a bucket, never for bob's hash
  assert.ok(env.requests.some((u) => u.startsWith('idx/v1/pq-keys/bucket/0/0')))
  assert.ok(!env.requests.some((u) => u.includes(bytesToHex(bob.pq.keyHash).slice(2))))
})

test('send: unpublished key or a substituting directory -> refused before anything is proved or sent', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
  const to = encodeAddress(bob.address)
  await assert.rejects(w.send(WHYPE, to, E18 / 10n), /not in the key directory/)
  // the directory serves carol's key in bob's bucket: it never matches bob's hash
  env.pqKeys.push(bytesToHex(carol.pq.publicKey))
  await assert.rejects(w.send(WHYPE, to, E18 / 10n), /not in the key directory/)
  assert.equal(env.submitted.length, 0)
  assert.equal(env.proofs, 0)
})

test('send by payment link (address + key): no key directory needed; an old-format address is refused', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
  await w.send(WHYPE, encodePaymentLink(carol.address, { withKey: true }), E18 / 4n)
  assert.ok(!env.requests.some((u) => u.includes('pq-keys')), 'no directory lookup')
  const outs = outputsOf(env.submitted[0].body)
  assert.equal(amountOf(opened(carol, outs)[0]), E18 / 4n)
  await assert.rejects(w.send(WHYPE, encodeAddress(carol.address).slice(0, 134), 1n), /old Sotto address format/)
  await assert.rejects(w.send(WHYPE, '@carol', 1n), /@names are not available yet/)
  assert.equal(env.submitted.length, 1)
})

test('receive: a wallet finds hybrid notes sent to its address next to legacy ones', async () => {
  const m = mockVault({ owner: 'bob', notes: [{ amount: E18, token: WHYPE }] })
  const asset = assetOf(WHYPE)
  const n = new Note({ recipient: decodeAddress(encodeAddress(bob.address)), amount: 3n * E18, asset })
  n.recipient = await withPqPubkey(n.recipient!, async () => bob.pq.publicKey)
  m.env.rows.push({ index: m.env.rows.length, commitment: hex32(n.commitment), encryptedOutput: n.encrypt() })
  // noise and a hybrid note for someone else in between
  m.env.rows.push({ index: m.env.rows.length, commitment: hex32(1n), encryptedOutput: hybridNoteNoise(87) })
  const other = new Note({ recipient: carol.address, amount: 7n, asset })
  m.env.rows.push({ index: m.env.rows.length, commitment: hex32(other.commitment), encryptedOutput: other.encrypt() })
  assert.equal(await m.w.balance(WHYPE), 4n * E18)
})

test('@name via SottoRegistryV2: a name with a PQ key hash is paid hybrid; one without, or no registry, fails clearly', async () => {
  const REG2 = '0x00000000000000000000000000000000000000a2' as `0x${string}`
  const { w, env, client } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees }, deployment: { registryV2: REG2 } })
  env.pqKeys.push(bytesToHex(bob.pq.publicKey))
  const entries: Record<string, [SottoKeys, boolean]> = { bob: [bob, true], carol: [carol, false] }
  const read = client.readContract
  ;(client as any).readContract = async (a: any) => {
    if (a.functionName !== 'resolve') return read(a)
    assert.equal(a.address, REG2)
    const e = entries[a.args[0]]
    if (!e) return { notePubkey: 0n, encryptionKey: hex32(0n), pqKeyHash: hex32(0n), controller: '0x0000000000000000000000000000000000000000' }
    return {
      notePubkey: e[0].notePubkey, encryptionKey: bytesToHex(e[0].encryptionPubkey), controller: '0x00000000000000000000000000000000000000c1',
      pqKeyHash: e[1] ? bytesToHex(e[0].pq.keyHash) : hex32(0n),
    }
  }
  const b = await w.resolve('@bob')
  assert.deepEqual(b.pqKeyHash, bob.pq.keyHash)
  assert.deepEqual(b.pqPubkey, bob.pq.publicKey)
  await assert.rejects(w.resolve('@carol'), /@carol has no post-quantum key yet/)
  await assert.rejects(w.resolve('@nobody'), /not registered/)
  await w.send(WHYPE, '@bob', E18 / 10n)
  const outs = outputsOf(env.submitted[0].body)
  for (const o of outs) assert.equal(hexToBytes(o).length, 1224)
  assert.equal(amountOf(opened(bob, outs)[0]), E18 / 10n)
  // without SottoRegistryV2 in the deployment: never an x25519-only fallback
  const none = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
  await assert.rejects(none.w.resolve('@bob'), /@names are not available yet/)
  await assert.rejects(none.w.register({ account: { address: '0x00000000000000000000000000000000000000c1' } } as any, 'bob'), /@names are not available yet/)
})
