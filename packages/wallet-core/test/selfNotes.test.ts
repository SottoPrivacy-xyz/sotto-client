/**
 * Self-notes (sdk encryption.ts) in the wallet core: the self-note key is derived from the seed phrase whenever the
 * keyring is unlocked (like the spending and viewing keys), never stored, and a restore from the phrase finds them.
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore, Note, assetOf, openNote, setSelfNoteWrites, SELF_NOTE_WRITES_DEFAULT, bytesToHex } from '@sotto/client'
import { Keyring } from '../src/keyring'
import { MemoryKV } from '../src/kv'
import { SiteConnect } from '../src/siteConnect'

const kdf = { N: 1024, r: 8, p: 1 }
const PHRASE = 'test test test test test test test test test test test junk'
const WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81'

afterEach(() => setSelfNoteWrites(SELF_NOTE_WRITES_DEFAULT))

test('keyring: self-note key from the phrase on unlock, same after lock/unlock and after a restore; never stored', async () => {
  const kv = new MemoryKV()
  const ring = new Keyring(kv, { kdf })
  await ring.create(PHRASE, 'pw-123456')
  const k0 = ring.sottoKeys()
  assert.equal(k0.selfNoteKey.length, 32)
  setSelfNoteWrites(true)
  const n = new Note({ owner: k0, amount: 123n, asset: assetOf(WHYPE), keyIndex: 4242 })
  const enc = n.encrypt()
  assert.equal(openNote({ viewingKey: k0.viewingKey, selfKey: k0.selfNoteKey }, enc)?.kind, 'self-long')

  ring.lock()
  assert.throws(() => ring.sottoKeys(), /locked/)
  await ring.unlock('pw-123456')
  assert.equal(Note.tryDecrypt(ring.sottoKeys(), enc, n.commitment, 0)?.amount, 123n, 'found again after unlock')

  // restore: the same phrase imported into a fresh install
  const restored = new Keyring(new MemoryKV(), { kdf })
  await restored.create(PHRASE, 'another-password')
  assert.equal(Note.tryDecrypt(restored.sottoKeys(), enc, n.commitment, 0)?.amount, 123n, 'restore from the phrase finds the self-note')

  // account 1 is its own identity
  await ring.addAccount('second')
  assert.equal(Note.tryDecrypt(ring.sottoKeys(1), enc, n.commitment, 0), null)

  // nothing derived is written to storage: the self-note key appears in no stored value
  const hex = bytesToHex(k0.selfNoteKey).slice(2)
  assert.ok(kv.data.size > 0)
  assert.ok(!JSON.stringify([...kv.data.entries()]).includes(hex))
})

test('Sotto Connect deposit notes (prepared for an external payer) are self-notes when writes are on, and the wallet finds them', async () => {
  setSelfNoteWrites(true)
  const ring = new Keyring(new MemoryKV(), { kdf })
  await ring.create(PHRASE, 'pw-123456')
  const sc = new SiteConnect({
    origin: 'http://localhost:3300', ring: () => ring,
    network: {
      chainId: 99901, name: 'Elysium', rpcUrl: 'http://127.0.0.1:1', currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
      tokens: [], builtin: true, private: { deployment: { vault: '0x1529da6884eF79aA8C585D91170c289931371aFc' } },
    } as never,
    prover: { prove: async () => { throw new Error('no prover in tests') } } as never,
    store: new MemoryStore(),
    approve: async () => true as never,
    emit: () => {},
  })
  await sc.request('sotto_connect', { wantBalances: true })
  const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'
  const r = (await sc.request('sotto_prepareDeposit', { token: USDC, amount: '25000000', from: '0x1111111111111111111111111111111111111111' })) as { notes: { amount: string; notePubkey: string; blinding: string; encryptedOutput: string }[] }
  const k = ring.sottoKeys()
  assert.equal(openNote({ viewingKey: k.viewingKey, selfKey: k.selfNoteKey }, r.notes[0].encryptedOutput)?.kind, 'self-long')
})
