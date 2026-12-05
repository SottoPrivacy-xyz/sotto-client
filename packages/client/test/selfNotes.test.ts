/**
 * Quantum-resistant self-notes (encryption.ts): the notes a wallet makes for itself are encrypted with a symmetric key
 * from the seed (HKDF, KEY_DOMAINS.selfNote) instead of x25519, in exactly the shape of an x25519 note.
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { x25519 } from '@noble/curves/ed25519'
import { randomBytes } from '@noble/hashes/utils'
import {
  SottoKeys, Note, assetOf, accountsFromMnemonic, encryptNote, decryptNote, encryptSelfNote, decryptSelfNote, decryptNoteAny,
  openNote, deriveSelfNoteKey, setSelfNoteWrites, selfNoteWritesEnabled, NOTE_FORMATS, SELF_NOTE_WRITES_DEFAULT, KEY_DOMAINS,
  exportSelfNoteKey, exportViewingKey, EncryptedStore, MemoryStore, noteKeysOf,
} from '../src'
import { bytesToHex, hexToBytes } from '../src/utils'
import { mockVault, relayerFee, WHYPE, USDC, VAULT, E18, GWEI } from './mockVault'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice'))
const bob = new SottoKeys(seed('bob'))
const asset = assetOf(WHYPE)
const hex32 = (x: bigint) => ('0x' + x.toString(16).padStart(64, '0')) as `0x${string}`

afterEach(() => setSelfNoteWrites(SELF_NOTE_WRITES_DEFAULT))

// ------------------------------------------------------------------ key derivation

test('self-note key: HKDF of the seed, 32 bytes, per seed, independent of the viewing key', () => {
  assert.equal(KEY_DOMAINS.selfNote, 'sotto/self-note/v1')
  assert.equal(alice.selfNoteKey.length, 32)
  assert.deepEqual(alice.selfNoteKey, deriveSelfNoteKey(seed('alice')))
  assert.deepEqual(new SottoKeys(seed('alice')).selfNoteKey, alice.selfNoteKey, 'same seed, same key (restore)')
  assert.notDeepEqual(alice.selfNoteKey, bob.selfNoteKey)
  assert.notDeepEqual(alice.selfNoteKey, alice.viewingKey)
  // pinned vectors (HKDF-SHA256, no salt, info "sotto/self-note/v1", computed with @noble/hashes directly): changing
  // the label or the KDF would hide every self-note already on chain
  assert.equal(bytesToHex(deriveSelfNoteKey(new Uint8Array(32))), '0xfed939b2d26fceb3f07b87050692e6cbbe64918e372aba54f068a084298cc05b')
  assert.equal(bytesToHex(alice.selfNoteKey), '0x4ff4da29a1c26636d3f4655b88dfffd6e7a711acd140f33cd93c0cc2d1e22a51')
  assert.throws(() => deriveSelfNoteKey(new Uint8Array(16)))
  // the key never shows in logs / JSON
  assert.ok(!JSON.stringify(alice).includes(bytesToHex(alice.selfNoteKey).slice(2)))
})

// ------------------------------------------------------------------ round trip, shape

test('round trip: encryptSelfNote -> decryptSelfNote / decryptNoteAny (kind self)', () => {
  for (const len of [0, 1, 67, 87, 200]) {
    const pt = randomBytes(len)
    const enc = encryptSelfNote(alice.selfNoteKey, pt)
    assert.deepEqual(decryptSelfNote(alice.selfNoteKey, enc), pt)
    const o = openNote({ viewingKey: alice.viewingKey, selfKey: alice.selfNoteKey }, enc)
    assert.equal(o?.kind, 'self')
    assert.deepEqual(o?.plaintext, pt)
    assert.deepEqual(decryptNoteAny({ selfKey: alice.selfNoteKey }, hexToBytes(enc)), pt)
    // not for anyone else, and not with the viewing key alone
    assert.equal(decryptSelfNote(bob.selfNoteKey, enc), null)
    assert.equal(decryptNoteAny({ viewingKey: bob.viewingKey, selfKey: bob.selfNoteKey }, enc), null)
    assert.equal(decryptNoteAny({ viewingKey: alice.viewingKey }, enc), null)
    assert.equal(decryptNote(alice.viewingKey, enc), null)
  }
  // x25519 notes still open through the same entry point
  const x = encryptNote(bob.encryptionPubkey, Uint8Array.of(1, 2, 3))
  assert.equal(openNote({ viewingKey: bob.viewingKey, selfKey: bob.selfNoteKey }, x)?.kind, 'x25519')
  assert.equal(decryptNoteAny({ viewingKey: alice.viewingKey, selfKey: alice.selfNoteKey }, x), null)
  assert.deepEqual(NOTE_FORMATS.map((f) => f.kind), ['self-long', 'hybrid', 'self', 'x25519'])
})

test('a self-note has exactly the length of an x25519 note (raw and as Note ciphertexts of every size)', () => {
  for (const len of [67, 87]) {
    const pt = randomBytes(len)
    assert.equal(encryptSelfNote(alice.selfNoteKey, pt).length, encryptNote(bob.encryptionPubkey, pt).length)
    assert.equal(hexToBytes(encryptSelfNote(alice.selfNoteKey, pt)).length, 32 + 24 + len + 16)
  }
  setSelfNoteWrites(true)
  const lengths = new Set([
    new Note({ amount: 5n, owner: alice, asset }).encrypt().length, // self-note (change)
    new Note({ amount: 10n ** 30n, recipient: bob.address, asset }).encrypt().length, // transfer
    new Note({ asset }).encrypt().length, // dummy output
    new Note({ amount: 0n, owner: alice, keyIndex: 77, asset }).encrypt().length, // swap-output placeholder
  ])
  assert.equal(lengths.size, 1, 'every vault ciphertext has one length')
  const v1 = new Set([new Note({ amount: 5n, owner: alice }).encrypt().length, new Note({ amount: 5n, recipient: bob.address }).encrypt().length, new Note().encrypt().length])
  assert.equal(v1.size, 1, 'v1 pool ciphertexts too')
})

// ------------------------------------------------------------------ indistinguishability

const P = 2n ** 255n - 19n
const powmod = (b: bigint, e: bigint, m: bigint) => {
  let r = 1n
  b %= m
  for (; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m
  return r
}
const le = (b: Uint8Array) => b.reduceRight((acc, x) => (acc << 8n) | BigInt(x), 0n)
/** u is the x-coordinate of a point on Curve25519 (not its twist): u^3 + A u^2 + u is a square mod p */
const onCurve = (u: bigint) => {
  const v = (((u * u) % P) * u + 486662n * ((u * u) % P) + u) % P
  return v === 0n || powmod(v, (P - 1n) / 2n, P) === 1n
}

test('indistinguishable head: top bit always clear, always a curve point, no repeats (500 self-notes vs 500 x25519 notes)', () => {
  const N = 500
  const pt = new Uint8Array(87)
  const heads = (encs: string[]) => encs.map((e) => hexToBytes(e).slice(0, 32))
  const self = heads(Array.from({ length: N }, () => encryptSelfNote(alice.selfNoteKey, pt)))
  const x = heads(Array.from({ length: N }, () => encryptNote(bob.encryptionPubkey, pt)))
  for (const [name, hs] of [['self', self], ['x25519', x]] as const) {
    assert.ok(hs.every((h) => (h[31] & 0x80) === 0), `${name}: top bit of the last byte is clear (as in noble x25519 keys)`)
    assert.ok(hs.every((h) => le(h) < P), `${name}: canonical field element`)
    assert.ok(hs.every((h) => onCurve(le(h))), `${name}: on the curve`)
    assert.equal(new Set(hs.map((h) => bytesToHex(h))).size, N, `${name}: fresh every time`)
    // bit 254 (the top bit that may be set) is set about half the time in both
    const b254 = hs.filter((h) => h[31] & 0x40).length / N
    assert.ok(b254 > 0.4 && b254 < 0.6, `${name}: bit 254 balanced (${b254})`)
    // byte values of the head look uniform (mean ~127.5)
    const mean = hs.reduce((s, h) => s + h.slice(0, 31).reduce((a, v) => a + v, 0), 0) / (N * 31)
    assert.ok(Math.abs(mean - 127.5) < 3, `${name}: head bytes uniform (mean ${mean})`)
  }
  // control: why the head is a real public key and not "random bytes with the top bit cleared": about half of those are
  // not curve points, which would mark a self-note to anyone with one Legendre symbol
  const randomHeads = Array.from({ length: N }, () => { const h = randomBytes(32); h[31] &= 0x7f; return h })
  const off = randomHeads.filter((h) => !onCurve(le(h))).length / N
  assert.ok(off > 0.4 && off < 0.6, `random 255-bit strings: ${off} off-curve`)
})

test('the head is bound as associated data: any changed byte (head, nonce, ciphertext, tag) -> null, never a throw', () => {
  const pt = randomBytes(87)
  const enc = hexToBytes(encryptSelfNote(alice.selfNoteKey, pt))
  for (const i of [0, 17, 31, 32, 55, 56, 100, enc.length - 1]) {
    const t = enc.slice()
    t[i] ^= 1
    assert.equal(decryptSelfNote(alice.selfNoteKey, t), null, `byte ${i}`)
    assert.equal(decryptNoteAny({ viewingKey: alice.viewingKey, selfKey: alice.selfNoteKey }, t), null, `byte ${i} (any)`)
  }
  // swapping in another self-note's head (same key) also fails: the head is authenticated
  const other = hexToBytes(encryptSelfNote(alice.selfNoteKey, pt))
  const spliced = Uint8Array.from([...other.slice(0, 32), ...enc.slice(32)])
  assert.equal(decryptSelfNote(alice.selfNoteKey, spliced), null)
  // garbage of every kind
  for (const g of ['0x', '0x00', '0xzz', 'nothex', '0x' + '00'.repeat(71), '0x' + '00'.repeat(200), bytesToHex(enc.slice(0, 71))]) {
    assert.equal(decryptNoteAny({ viewingKey: alice.viewingKey, selfKey: alice.selfNoteKey }, g), null, g)
  }
  assert.throws(() => encryptSelfNote(new Uint8Array(16), pt), /32 bytes/)
})

// ------------------------------------------------------------------ old notes, flag

/** written by release/1.0 (468cd92) Note.encrypt for alice: must decrypt forever */
const OLD = {
  v2: {
    enc: '0xd30db9f98b71e22d4e395436bb74894e6e56bc05f17566a2166cb23f2a28ab5d8a6c7476faf76a33b7f36f4d8ccec8ea093279a893ae752eb29a7bae84d87ce91bcb3abf9b881d2bc302da2a16d0ec88d6ed1d27bc02c5cf8888be5b3d0102221787b14be9ac79867093be560ff02fafa0a365226f2e7675270f05083379aaa5436500a4bc9ca80a4cd4c39c86cf58b2175aa90e837f605a9138c146252da7',
    c: 0x10db0409e5f7390600112bd741327dbd23a8366583912d031c7d16f27899e253n,
  },
  v1: {
    enc: '0x6cd36fcc18e015674ad085712febfcc4ee1e9ac3ae09c6ee17422a849709e64ad141186daf6543e0fbec02765e37c2263bbda6970853a39ad47aaaea0a1634af331d4a701e77cbf0da6663ad2d50407bd4e16f23b3fde9a281061cdefd48ec36837713d7957299d3880aaa9072f077013640b8486fbdfdb1afca747eb29a6cd28b29b9e2fedf400d7011b7',
    c: 0x202483fa95d5f441bb98112798d2a1c6102db312626c96e66c546ad9fe51bc5an,
  },
}

test('notes written by release 1.0 (x25519, no self-notes) still decrypt', () => {
  const v2 = Note.tryDecrypt(alice, OLD.v2.enc, OLD.v2.c, 4)
  assert.equal(v2?.amount, 123456789n)
  assert.equal(v2?.keyIndex, 7)
  assert.equal(v2?.blinding, 42n)
  assert.equal(v2?.asset, asset)
  const v1 = Note.tryDecrypt(alice, OLD.v1.enc, OLD.v1.c, 5)
  assert.equal(v1?.amount, 5n)
  assert.equal(v1?.asset, undefined)
  assert.equal(openNote({ viewingKey: alice.viewingKey, selfKey: alice.selfNoteKey }, OLD.v2.enc)?.kind, 'x25519')
  assert.equal(Note.tryDecrypt(bob, OLD.v2.enc, OLD.v2.c, 4), null)
})

test('write flag: ON by default (own notes are long self-notes); off -> own notes are hybrid to the own keys; notes to others always hybrid', () => {
  assert.equal(SELF_NOTE_WRITES_DEFAULT, true)
  assert.equal(selfNoteWritesEnabled(), true)
  const keyOf = (enc: string, k: SottoKeys) => openNote(noteKeysOf(k), enc)?.kind
  const own = () => new Note({ owner: alice, amount: 9n, asset, keyIndex: 3 })
  const n = own()
  const enc = n.encrypt()
  assert.equal(keyOf(enc, alice), 'self-long')
  const back = Note.tryDecrypt(alice, enc, n.commitment, 11)
  assert.equal(back?.amount, 9n)
  assert.equal(back?.keyIndex, 3)
  const t = new Note({ recipient: bob.address, amount: 9n, asset })
  assert.equal(keyOf(t.encrypt(), bob), 'hybrid', 'a transfer is for the recipient, hybrid')
  assert.equal(Note.tryDecrypt(bob, t.encrypt(), t.commitment, 1)?.amount, 9n)
  // proofless placeholder (swap / bridge output): the real amount comes from the Shielded event
  const out = new Note({ owner: alice, keyIndex: 77, amount: 0n, asset })
  const real = new Note({ owner: alice, keyIndex: 77, amount: 500n, blinding: out.blinding, asset })
  assert.equal(Note.tryDecrypt(alice, out.encrypt(), real.commitment, 2, 500n)?.amount, 500n)
  setSelfNoteWrites(false)
  assert.equal(keyOf(own().encrypt(), alice), 'hybrid', 'writes off: own notes are hybrid notes to the own keys')
  assert.equal(hexToBytes(own().encrypt()).length, 1224)
})

// ------------------------------------------------------------------ restore from seed

test('restore from the seed phrase finds self-notes (same mnemonic -> same self-note key, per account)', () => {
  const phrase = 'test test test test test test test test test test test junk'
  const a = accountsFromMnemonic(phrase).keys
  const restored = accountsFromMnemonic(phrase).keys
  const acc1 = accountsFromMnemonic(phrase, { accountIndex: 1 }).keys
  assert.deepEqual(restored.selfNoteKey, a.selfNoteKey)
  assert.notDeepEqual(acc1.selfNoteKey, a.selfNoteKey, 'each account is its own identity')
  setSelfNoteWrites(true)
  const n = new Note({ owner: a, amount: 77n, asset, keyIndex: 12345 })
  const enc = n.encrypt()
  assert.equal(Note.tryDecrypt(restored, enc, n.commitment, 0)?.amount, 77n)
  assert.equal(Note.tryDecrypt(acc1, enc, n.commitment, 0), null)
})

/** rows the mock chain gets from a submitted vault transaction */
function landed(body: any, from: number) {
  const ext = body.extData
  const encs = [ext.encryptedOutput1, ext.encryptedOutput2, ext.encryptedGasOutput]
  return (body.proof.outputCommitments as string[]).map((c, i) => ({ index: from + i, commitment: c as `0x${string}`, encryptedOutput: encs[i] as `0x${string}` }))
}

test('wallet flow (mock chain): deposit notes -> send to Bob -> withdraw, all own outputs are self-notes; Bob and a restored wallet find theirs; an old client misses the self-notes', async () => {
  setSelfNoteWrites(true)
  const fees = { transfer: { [WHYPE]: relayerFee('transfer', GWEI) }, withdraw: { [WHYPE]: relayerFee('withdraw', GWEI), [USDC]: 200_000n } }
  // deposits (owned notes written while the flag is on: self-notes)
  const m = mockVault({ notes: [{ amount: 2n * E18, token: WHYPE }, { amount: 10_000_000n, token: USDC }], env: { fees } })
  for (const r of m.env.rows) assert.equal(openNote({ selfKey: m.keys.selfNoteKey }, r.encryptedOutput)?.kind, 'self-long', 'deposit notes are long self-notes')
  assert.equal(await m.w.balance(WHYPE), 2n * E18)
  assert.equal(await m.w.balance(USDC), 10_000_000n)

  // private send to Bob: the payment is hybrid for Bob, the change and gas change are long self-notes
  const bobKeys = mockVault({ owner: 'bob' }).keys
  await m.w.send(WHYPE, bobKeys.address, E18 / 2n)
  const sent = landed(m.env.submitted.at(-1)!.body, m.env.rows.length)
  const kinds = sent.map((r) => openNote(noteKeysOf(m.keys), r.encryptedOutput)?.kind ?? null)
  const forBob = sent.filter((r) => openNote(noteKeysOf(bobKeys), r.encryptedOutput)?.kind === 'hybrid')
  assert.equal(forBob.length, 1, 'exactly one output is Bob\'s, hybrid')
  assert.ok(kinds.includes('self-long'), 'change is a long self-note')
  assert.ok(!kinds.includes('x25519') && !kinds.includes('hybrid'), 'nothing of Alice\'s own is x25519 or hybrid')
  assert.ok(new Set(sent.map((r) => r.encryptedOutput.length)).size === 1, 'all outputs one length')
  m.env.rows.push(...sent)

  // withdraw USDC to a public address: the change is a self-note
  await m.w.withdraw(USDC, 4_000_000n, '0x00000000000000000000000000000000000000f1', { gasDrop: false } as any)
  const wd = landed(m.env.submitted.at(-1)!.body, m.env.rows.length)
  m.env.rows.push(...wd)
  const spentNow = m.env.submitted.flatMap((s) => s.body.proof.inputNullifiers as string[]).map((x) => x.toLowerCase())
  m.env.spentNullifiers = spentNow

  // restore: a new wallet from the same seed, empty state, scans the chain
  const restored = mockVault({ owner: 'alice', env: { fees, rows: m.env.rows, spentNullifiers: spentNow } })
  const fee = fees.transfer[WHYPE]
  const wFee = fees.withdraw[WHYPE]
  const whype = await restored.w.balance(WHYPE)
  assert.ok(whype > 0n && whype <= 2n * E18 - E18 / 2n - fee, `restored WHYPE change found (${whype})`)
  assert.equal(whype, await m.w.balance(WHYPE), 'restored wallet = original wallet (WHYPE)')
  assert.equal(await restored.w.balance(USDC), 6_000_000n, 'restored USDC change found')
  assert.ok(wFee > 0n)

  // Bob finds his payment
  const bobW = mockVault({ owner: 'bob', env: { fees, rows: m.env.rows } })
  assert.equal(await bobW.w.balance(WHYPE), E18 / 2n)

  // an x25519-only client (or a quantum attacker with the x25519 secret) reads none of these notes
  const oldClient = m.env.rows.filter((r) => decryptNote(m.keys.viewingKey, r.encryptedOutput))
  assert.equal(oldClient.length, 0)
})

test('auditor: the viewing key alone misses self-notes; viewing key + self-note key see them', () => {
  setSelfNoteWrites(true)
  const n = new Note({ owner: alice, amount: 1n, asset })
  const enc = n.encrypt()
  const vk = hexToBytes(exportViewingKey(alice).slice(2).padStart(64, '0'))
  assert.equal(decryptNoteAny({ viewingKey: vk }, enc), null)
  assert.ok(decryptNoteAny({ viewingKey: vk, selfKey: hexToBytes(exportSelfNoteKey(alice)) }, enc))
})

test('a quantum attacker with the x25519 secret (= viewing key) cannot open self-notes', () => {
  // the attacker recovers the x25519 secret from the published encryption key; model it by handing it over
  setSelfNoteWrites(true)
  const n = new Note({ owner: alice, amount: 1n, asset })
  const enc = n.encrypt()
  const stolen = alice.viewingKey
  assert.deepEqual(x25519.getPublicKey(stolen), alice.encryptionPubkey)
  assert.equal(decryptNoteAny({ viewingKey: stolen }, enc), null)
  assert.equal(Note.tryDecrypt({ viewingKey: stolen } as any, enc, n.commitment, 0), null)
})

test('sync cache from a client that could not read self-notes is discarded: the updated wallet re-scans and finds them', async () => {
  const store = new MemoryStore()
  const keys = new SottoKeys(seed('alice'))
  const VAULT_KEY = `sync/v1/${VAULT.toLowerCase()}/meta`
  // on chain: one old x25519 note of Alice, then a self-note another device of hers wrote (phase 2)
  const mk = (rows?: any[]) => mockVault({ notes: rows ? [] : [{ amount: E18, token: WHYPE }], env: rows ? { rows } : {}, options: { store } })
  const a = mk()
  setSelfNoteWrites(true)
  const self = new Note({ owner: keys, keyIndex: 5000, amount: 3n * E18, asset })
  a.env.rows.push({ index: a.env.rows.length, commitment: hex32(self.commitment), encryptedOutput: self.encrypt() as `0x${string}` })
  setSelfNoteWrites(false)
  assert.equal(await a.w.balance(WHYPE), 4n * E18)
  await a.w.saveSync()
  const enc = new EncryptedStore(store, keys)
  const meta = JSON.parse((await enc.get(VAULT_KEY))!)
  assert.deepEqual(meta.kinds, NOTE_FORMATS.map((f) => f.kind), 'the cache records which kinds its scan could read')
  // a current client trusts it: a restart reads only the delta page
  const b = mk(a.env.rows)
  b.env.requests.length = 0
  await b.w.start()
  assert.equal(b.w.localBalance(WHYPE), 4n * E18)
  assert.equal(b.env.requests.filter((r) => r.includes('/commitments')).length, 1)
  // what a release-1.0 client would have saved: no `kinds`, and without the self-note it could not decrypt
  const old = { ...meta, notes: meta.notes.filter((n: any) => n.k !== 5000) }
  delete old.kinds
  await enc.set(VAULT_KEY, JSON.stringify(old))
  const c = mk(a.env.rows)
  c.env.requests.length = 0
  await c.w.start()
  assert.equal(c.w.localBalance(WHYPE), 4n * E18, 'the self-note is found after the update (cache discarded, full scan)')
  assert.ok(c.env.requests.some((r) => r.includes('/commitments?from=0')), 'full sync from leaf 0')
})
