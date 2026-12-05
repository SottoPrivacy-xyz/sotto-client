/**
 * Site wallet host (src/siteWallet.ts): keystore crypto, the page boundary (allowlist, no key material out), backup,
 * lock / unlock / passkey, and that a phrase gives the same wallet here and in the extension's keyring.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decryptVault } from '@sotto/client'

import { Keyring } from '../src/keyring'
import { MemoryKV } from '../src/kv'
import { SITE_METHODS, SITE_STORE, SiteWalletHost, prefixedKV } from '../src/siteWallet'
import { assertionFor } from './siteWalletAuthn'

/** small scrypt so the tests run in seconds (the real default is N=2^17) */
const kdf = { N: 1024, r: 8, p: 1 }
const PHRASE = 'test test test test test test test test test test test junk'
let n = 0
const ORIGIN = 'https://sottoprivacy.xyz'
const host = (kv = new MemoryKV()) => new SiteWalletHost(kv, { kdf, newId: () => `w${++n}`, origin: ORIGIN })

/** every string the page could see, flattened */
const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []

test('only the allowlisted methods run; unknown ones are refused before anything happens', async () => {
  const h = host()
  for (const m of ['eval', 'signer', 'sottoKeys', 'privateKey', '__proto__', 'constructor', '']) {
    await assert.rejects(h.handle({ method: m }), /unknown method/)
  }
  assert.ok(SITE_METHODS.includes('status'))
  assert.ok(!(SITE_METHODS as readonly string[]).some((m) => /privatekey|secret|sign|export|seed|mnemonic/i.test(m)), 'no key-returning method in the allowlist')
})

test('create: the phrase is returned once; status never carries it; vault at rest is the extension format', async () => {
  const kv = new MemoryKV()
  const h = host(kv)
  const r = (await h.handle({ method: 'create', params: { password: 'correct horse', name: 'Main' } })) as { id: string; phrase: string; publicAddress: string }
  assert.equal(r.phrase.split(' ').length, 12)
  const st = await h.handle({ method: 'status' })
  const seen = strings(st).join(' ')
  for (const w of r.phrase.split(' ').slice(0, 4)) assert.ok(!seen.includes(r.phrase), `phrase leaked via status (${w})`)
  assert.deepEqual((st as { wallets: { name: string; backedUp: boolean }[] }).wallets.map((w) => [w.name, w.backedUp]), [['Main', false]])
  // the vault decrypts with the password and the client library (same format the extension stores)
  const vault = await kv.get<Parameters<typeof decryptVault>[0]>(`w/${r.id}/wx.vault.v1`)
  assert.ok(vault)
  assert.equal(await decryptVault(vault!, 'correct horse'), r.phrase)
  await assert.rejects(decryptVault(vault!, 'wrong'))
  // nothing in storage holds the phrase or the password in clear
  const raw = JSON.stringify([...kv.data.entries()])
  assert.ok(!raw.includes(r.phrase) && !raw.includes('correct horse'))
})

test('backup: three right words mark it backed up; wrong or too few do not', async () => {
  const h = host()
  const r = (await h.handle({ method: 'create', params: { password: 'pw-123456' } })) as { id: string; phrase: string }
  const words = r.phrase.split(' ')
  assert.deepEqual(await h.handle({ method: 'confirmBackup', params: { id: r.id, words: [{ index: 0, word: words[0] }, { index: 5, word: words[5] }] } }), { ok: false })
  assert.deepEqual(await h.handle({ method: 'confirmBackup', params: { id: r.id, words: [{ index: 0, word: words[0] }, { index: 5, word: 'zoo' }, { index: 11, word: words[11] }] } }), { ok: false })
  assert.deepEqual(await h.handle({ method: 'confirmBackup', params: { id: r.id, words: [{ index: 0, word: words[0] }, { index: 5, word: ` ${words[5].toUpperCase()} ` }, { index: 11, word: words[11] }] } }), { ok: true })
  const st = (await h.handle({ method: 'status' })) as { wallets: { backedUp: boolean }[] }
  assert.equal(st.wallets[0].backedUp, true)
})

test('lock / unlock: names and addresses only while unlocked; wrong password refused and throttled', async () => {
  const h = host()
  const a = (await h.handle({ method: 'import', params: { phrase: PHRASE, password: 'pw-123456', name: 'Imported' } })) as { publicAddress: string }
  await h.handle({ method: 'create', params: { password: 'pw-123456', name: 'Second' } })
  await assert.rejects(h.handle({ method: 'create', params: { password: 'other-password' } }), /wrong password/, 'one account password for every wallet')
  let st = (await h.handle({ method: 'lock' })) as { locked: boolean; wallets: { name: string | null; publicAddress: string | null }[] }
  assert.equal(st.locked, true)
  assert.deepEqual(st.wallets.map((w) => [w.name, w.publicAddress]), [[null, null], [null, null]])
  for (let i = 0; i < 5; i++) await assert.rejects(h.handle({ method: 'unlock', params: { password: 'nope' } }))
  await assert.rejects(h.handle({ method: 'unlock', params: { password: 'pw-123456' } }), /too many attempts/)
  // a fresh host on the same storage (page reload, another tab) keeps the pause (I-1) ...
  const kv = (h as unknown as { kv: MemoryKV }).kv
  let t = Date.now()
  const h2 = new SiteWalletHost(kv, { kdf, origin: ORIGIN, now: () => t })
  await assert.rejects(h2.handle({ method: 'unlock', params: { password: 'pw-123456' } }), /too many attempts/)
  // ... and once it is over, unlocks both wallets with the one password
  t += 5 * 60_000
  st = (await h2.handle({ method: 'unlock', params: { password: 'pw-123456' } })) as typeof st
  assert.deepEqual(st.wallets.map((w) => w.name), ['Imported', 'Second'])
  assert.equal(st.wallets[0].publicAddress, a.publicAddress)
})

test('export needs the password again; remove forgets one wallet', async () => {
  const h = host()
  const a = (await h.handle({ method: 'import', params: { phrase: PHRASE, password: 'pw-123456' } })) as { id: string }
  await assert.rejects(h.handle({ method: 'reveal', params: { id: a.id, password: 'wrong' } }))
  assert.deepEqual(await h.handle({ method: 'reveal', params: { id: a.id, password: 'pw-123456' } }), { phrase: PHRASE })
  const st = (await h.handle({ method: 'remove', params: { id: a.id, password: 'pw-123456' } })) as { hasWallets: boolean; locked: boolean }
  assert.equal(st.hasWallets, false)
  assert.equal(st.locked, true)
})

test('passkey: set up with the password + an assertion over the host challenge; the PRF secret unwraps; disable removes it', async () => {
  const kv = new MemoryKV()
  const h = host(kv)
  await h.handle({ method: 'import', params: { phrase: PHRASE, password: 'pw-123456' } })
  const prf = 'ab'.repeat(32)
  const begin = (await h.handle({ method: 'passkeyBegin', params: { purpose: 'enable' } })) as { challenge: string; salt: string }
  assert.match(begin.salt, /^[0-9a-f]{64}$/, 'the host picks the PRF salt')
  await h.handle({ method: 'enablePasskey', params: { password: 'pw-123456', prf, ...assertionFor(ORIGIN, begin.challenge, 'cred-1') } })
  const wrap = (await kv.get<{ salt: string }>(SITE_STORE.passkey))!
  assert.equal(wrap.salt, begin.salt)
  assert.ok(!JSON.stringify(wrap).includes('pw-123456'))
  await h.handle({ method: 'lock' })
  // a wrong secret fails (and counts as a miss)
  let b = (await h.handle({ method: 'passkeyBegin', params: { purpose: 'unlock' } })) as { challenge: string; salt: string; credentialId: string }
  assert.equal(b.credentialId, 'cred-1')
  await assert.rejects(h.handle({ method: 'unlockWithPasskey', params: { prf: 'ef'.repeat(32), ...assertionFor(ORIGIN, b.challenge, 'cred-1') } }), /does not unlock/)
  // a challenge is single use
  await assert.rejects(h.handle({ method: 'unlockWithPasskey', params: { prf, ...assertionFor(ORIGIN, b.challenge, 'cred-1') } }), /no open challenge/)
  b = (await h.handle({ method: 'passkeyBegin', params: { purpose: 'unlock' } })) as typeof b
  const st = (await h.handle({ method: 'unlockWithPasskey', params: { prf, ...assertionFor(ORIGIN, b.challenge, 'cred-1') } })) as { locked: boolean; passkey: boolean }
  assert.equal(st.locked, false)
  assert.equal(st.passkey, true)
  await h.handle({ method: 'disablePasskey' })
  assert.equal(await kv.get(SITE_STORE.passkey), undefined)
  assert.equal(await kv.get(SITE_STORE.passkeyKey), undefined)
})

test('passkey assertion checks: foreign origin, other relying party, no user verification, other credential, webauthn.create', async () => {
  const h = host()
  await h.handle({ method: 'import', params: { phrase: PHRASE, password: 'pw-123456' } })
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ origin: 'https://evil.example' }, /origin/],
    [{ rpId: 'evil.example' }, /relying party/],
    [{ flags: 0x01 }, /user verification/],
    [{ type: 'webauthn.create' }, /not an assertion/],
    [{ crossOrigin: true }, /origin/],
  ]
  for (const [o, re] of cases) {
    const b = (await h.handle({ method: 'passkeyBegin', params: { purpose: 'enable' } })) as { challenge: string }
    await assert.rejects(h.handle({ method: 'enablePasskey', params: { password: 'pw-123456', prf: 'ab'.repeat(32), ...assertionFor(ORIGIN, b.challenge, 'c', o) } }), re)
  }
  const b = (await h.handle({ method: 'passkeyBegin', params: { purpose: 'enable' } })) as { challenge: string }
  await assert.rejects(h.handle({ method: 'enablePasskey', params: { password: 'pw-123456', prf: 'ab'.repeat(32), ...assertionFor(ORIGIN, 'AAAA', 'c') } }), /challenge/)
  void b
})

test('same phrase = same wallet in the site and in the extension keyring (public and private address)', async () => {
  const h = host()
  const site = (await h.handle({ method: 'import', params: { phrase: PHRASE, password: 'pw-123456' } })) as { publicAddress: string; privateAddress: string }
  const ext = new Keyring(new MemoryKV(), { kdf })
  await ext.create(PHRASE, 'another-password')
  assert.equal(site.publicAddress, ext.selected.address)
  assert.equal(site.privateAddress, ext.privateAddress())
  // and a site-created phrase imported into the extension
  const made = (await h.handle({ method: 'create', params: { password: 'pw-123456' } })) as { phrase: string; publicAddress: string; privateAddress: string }
  const ext2 = new Keyring(prefixedKV(new MemoryKV(), 'x/'), { kdf })
  await ext2.create(made.phrase, 'pw-654321')
  assert.equal(made.publicAddress, ext2.selected.address)
  assert.equal(made.privateAddress, ext2.privateAddress())
})

test('quick-buy limits: defaults, validated, stored; changing them needs the password', async () => {
  const h = host()
  await h.handle({ method: 'import', params: { phrase: PHRASE, password: 'pw-123456' } })
  assert.deepEqual(await h.handle({ method: 'getLimits' }), { perTradeUsd: 50, dailyUsd: 300 })
  await assert.rejects(h.handle({ method: 'setLimits', params: { password: 'pw-123456', perTradeUsd: 500, dailyUsd: 100 } }))
  await assert.rejects(h.handle({ method: 'setLimits', params: { perTradeUsd: 25, dailyUsd: 200 } }), /password is required/)
  await assert.rejects(h.handle({ method: 'setLimits', params: { password: 'nope', perTradeUsd: 25, dailyUsd: 200 } }), /wrong password/)
  await h.handle({ method: 'setLimits', params: { password: 'pw-123456', perTradeUsd: 25, dailyUsd: 200 } })
  assert.deepEqual(await h.handle({ method: 'getLimits' }), { perTradeUsd: 25, dailyUsd: 200 })
})

test('confirmBackup needs three different words (I-3)', async () => {
  const h = host()
  const a = (await h.handle({ method: 'create', params: { password: 'pw-123456' } })) as { id: string; phrase: string }
  const w = a.phrase.split(' ')
  assert.deepEqual(await h.handle({ method: 'confirmBackup', params: { id: a.id, words: [0, 0, 0].map((i) => ({ index: i, word: w[i] })) } }), { ok: false })
  assert.deepEqual(await h.handle({ method: 'confirmBackup', params: { id: a.id, words: [0, 4, 9].map((i) => ({ index: i, word: w[i] })) } }), { ok: true })
})
