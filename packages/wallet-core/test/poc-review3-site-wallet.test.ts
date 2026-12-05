/**
 * Security review #3 — site wallet findings SW-1 (M-1), SW-3 (L-1), SW-4 (L-2), as REGRESSION tests.
 * Same setups as the original PoCs; the assertions are inverted: each attack must now
 * FAIL. (Against 94f1597 every test here fails: the PoC's attack succeeded there.)
 *
 *   node --import tsx --test test/poc-review3-site-wallet.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'

import { MemoryKV } from '../src/kv'
import { PASSWORD_LOCK_AFTER, SITE_STORE, SiteWalletHost, touchesSession } from '../src/siteWallet'
import { assertionFor } from './siteWalletAuthn'

const kdf = { N: 1024, r: 8, p: 1 }
const ORIGIN = 'https://sottoprivacy.xyz'
let n = 0
const host = (kv = new MemoryKV(), now?: () => number) => new SiteWalletHost(kv, { kdf, newId: () => `poc${++n}`, origin: ORIGIN, now })

// SW-1a: an unlocked wallet + an attacker-chosen PRF no longer yields the password (and so the phrase).
test('review-3 regression SW-1a: enablePasskey with a page-chosen PRF/salt and no password is refused; a real wrap + PRF alone does not decrypt', async () => {
  const kv = new MemoryKV()
  const h = host(kv)
  await h.handle({ method: 'create', params: { password: 'victim-secret-pw', name: 'Main' } })

  // the attacker's exact call from the PoC (same-origin script, wallet unlocked): refused, nothing stored
  const PRF = '11'.repeat(32)
  const SALT = '22'.repeat(16)
  await assert.rejects(h.handle({ method: 'enablePasskey', params: { credentialId: 'attacker', prf: PRF, salt: SALT } }), /required/)
  assert.equal(await kv.get(SITE_STORE.passkey), undefined, 'no wrap was written')
  // without a challenge issued by the host, even with a guessed password shape the call cannot pass the assertion
  await assert.rejects(
    h.handle({ method: 'enablePasskey', params: { password: 'victim-secret-pw', prf: PRF, ...assertionFor(ORIGIN, 'AAAA', 'attacker') } }),
    /challenge/,
  )

  // the USER sets a passkey up (password + assertion over the host's challenge, host-chosen salt) ...
  const b = (await h.handle({ method: 'passkeyBegin', params: { purpose: 'enable' } })) as { challenge: string; salt: string }
  const userPrf = '33'.repeat(32)
  await h.handle({ method: 'enablePasskey', params: { password: 'victim-secret-pw', prf: userPrf, ...assertionFor(ORIGIN, b.challenge, 'cred') } })
  // ... and the attacker reads the wrap from IndexedDB and even learns the PRF: the PoC's unwrap no longer works
  const wrap = (await kv.get<{ salt: string; nonce: string; ciphertext: string }>(SITE_STORE.passkey))!
  const key = hkdf(sha256, hexToBytes(userPrf), hexToBytes(wrap.salt), utf8ToBytes('sotto/site-wallet/passkey-wrap/v1'), 32)
  assert.throws(() => xchacha20poly1305(key, hexToBytes(wrap.nonce)).decrypt(hexToBytes(wrap.ciphertext)), 'the wrap key also needs the non-extractable key')
})

// SW-1b: every password check is scrypt + the shared counter: the reveal oracle stops after a few guesses.
test('review-3 regression SW-1b: reveal with guesses hits the shared pause after 5 misses and locks after 10', async () => {
  let t = 1_800_000_000_000
  const h = host(new MemoryKV(), () => t)
  const created = (await h.handle({ method: 'create', params: { password: 'summer2026!', name: 'Main' } })) as { id: string; phrase: string }
  const dictionary = [...Array.from({ length: 5_000 }, (_, i) => `guess-${i}`), 'summer2026!']
  let found: string | null = null
  let tries = 0
  let paused = false
  for (const pw of dictionary) {
    tries++
    try {
      await h.handle({ method: 'reveal', params: { id: created.id, password: pw } })
      found = pw
      break
    } catch (e) {
      if (/too many attempts/.test((e as Error).message)) {
        paused = true
        break
      }
      assert.match((e as Error).message, /wrong password/)
    }
  }
  assert.equal(found, null)
  assert.ok(paused, 'the oracle is throttled')
  assert.ok(tries <= 6, `paused after ${tries} tries`)
  // keep guessing as the pauses run out: the wallet locks after PASSWORD_LOCK_AFTER misses in a row
  for (let i = 0; i < 20 && !h.locked; i++) {
    t += 10 * 60_000
    await h.handle({ method: 'reveal', params: { id: created.id, password: `more-${i}` } }).catch(() => {})
  }
  assert.equal(h.locked, true, `locked after ${PASSWORD_LOCK_AFTER} misses`)
  await assert.rejects(h.handle({ method: 'reveal', params: { id: created.id, password: 'summer2026!' } }), /locked/)
})

// SW-4: the quick-buy limits need the password now.
test('review-3 regression SW-4: setLimits without the password is refused (per trade 100k / day 1M)', async () => {
  const h = host()
  await h.handle({ method: 'create', params: { password: 'victim-secret-pw' } })
  await assert.rejects(h.handle({ method: 'setLimits', params: { perTradeUsd: 100_000, dailyUsd: 1_000_000 } }), /password is required/)
  await assert.rejects(h.handle({ method: 'setLimits', params: { password: 'guess', perTradeUsd: 100_000, dailyUsd: 1_000_000 } }), /wrong password/)
  assert.deepEqual(await h.handle({ method: 'getLimits' }), { perTradeUsd: 50, dailyUsd: 300 })
})

// SW-3: background calls (warm every 2 s while a form is open, balances, limits reads) no longer extend the auto-lock.
test('review-3 regression SW-3: 1 h of warm / background calls does not keep the wallet unlocked (auto-lock 5 min)', async (t) => {
  const h = host()
  await h.handle({ method: 'create', params: { password: 'victim-secret-pw' } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await h.handle({ method: 'setAutoLock', params: { minutes: 5 } })
  for (const [kind, m] of [['account', 'warm'], ['account', 'publicBalances'], ['account', 'usedToday'], ['account', 'prepareSend'], ['sotto', 'sotto_watchQuotes'], ['site', 'status'], ['site', 'getLimits']] as const) {
    assert.equal(touchesSession(kind, m), false, `${kind}.${m} must not extend the auto-lock`)
  }
  for (let s = 0; s < 3600 && !h.locked; s += 2) {
    // the worker's account() now touches only when touchesSession() says so; plus the page's background reads
    if (touchesSession('account', 'warm')) h.touch()
    await h.handle({ method: 'getLimits' })
    await h.handle({ method: 'status' })
    t.mock.timers.tick(2_000)
  }
  assert.equal(h.locked, true, 'locked by the auto-lock although the background kept calling')
  // a real user action (the page's throttled `touch` from input events) still extends it
  assert.equal(touchesSession('site', 'touch'), true)
})
