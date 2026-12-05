/**
 * Security review #3 (extension v2): the PoCs, turned into regression tests. Run: cd apps/extension && node --import tsx --test test/poc-review3.test.ts
 *
 * EXT-DERIV  account 0's private keys are byte-identical to the f73c41c derivation (holds), accounts > 0 changed;
 *            L-11 recovery: the legacy identity of every account is account 0's, its queues tick in the background,
 *            and a wallet with accounts > 0 gets a one-time notice
 * EXT-1      (L-7) a lock that arrives while a restarted worker is still restoring the session is NOT lost
 * EXT-2      (M-5) a site's EIP-1193 polling, Sotto reads, keep-alive pings and the popup's background refreshes do NOT
 *            extend the auto-lock; only real user actions do
 * M-4 / L-8  a HyperEVM send / a withdrawal goes out only for the exact quoted / previewed recipient, amount and token
 * L-10       every password check shares one throttle (also while locked, also across worker restarts)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mnemonicToSeedSync } from '../../../packages/client/node_modules/@scure/bip39/index.js'
import { keccak_256 } from '@noble/hashes/sha3'
import { concatBytes, utf8ToBytes, bytesToHex } from '@noble/hashes/utils'
import { accountsFromMnemonic, encodeAddress, SottoKeys } from '@sotto/client'
import { KEY_DOMAINS } from '../../../packages/client/src/domains'
import { MemoryKV, type KV } from '@sotto/wallet-core/kv'
import { WalletSet } from '@sotto/wallet-core/walletSet'
import { WalletSession } from '@sotto/wallet-core/walletSession'
import { extendsSession } from '../src/background/autolock'
import { legacyIdentityIndex, backgroundAccounts, identityNotice, IDENTITY_NOTICE_FLAG } from '../src/background/legacy'
import { bridgeSendMismatch, withdrawMismatch, type BridgeQuoteRecord } from '../src/background/sendBinding'

const PHRASE = 'test test test test test test test test test test test junk'
const kdf = { N: 1024, r: 8, p: 1 }

/** the f73c41c derivation of the Sotto keys, re-implemented from that commit (label = KEY_DOMAINS.mnemonicSeed, index ignored) */
function oldSottoKeys(mnemonic: string) {
  const seed = mnemonicToSeedSync(mnemonic, '')
  return new SottoKeys(keccak_256(concatBytes(utf8ToBytes(KEY_DOMAINS.mnemonicSeed), seed)))
}

test('review-3 regression EXT-DERIV: account 0 private keys unchanged vs f73c41c; account i>0 has its own identity', () => {
  const old = oldSottoKeys(PHRASE)
  const a0 = accountsFromMnemonic(PHRASE, { accountIndex: 0 }).keys
  assert.equal(bytesToHex(a0.viewingKey), bytesToHex(old.viewingKey))
  assert.equal(encodeAddress(a0.address), encodeAddress(old.address))
  const a1 = accountsFromMnemonic(PHRASE, { accountIndex: 1 }).keys
  assert.notEqual(encodeAddress(a1.address), encodeAddress(old.address))
  assert.equal(accountsFromMnemonic(PHRASE, { accountIndex: 1 }).evm.address, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8')
})

test('review-3 regression L-11: the legacy identity of every account is found, kept ticking, and announced once', () => {
  const old = encodeAddress(oldSottoKeys(PHRASE).address)
  // the legacy (pre-1.0) private identity of accounts 1..4 = what the old keyring used for them = today's account 0
  for (const i of [1, 2, 3, 4]) {
    const legacy = accountsFromMnemonic(PHRASE, { accountIndex: legacyIdentityIndex(i) }).keys
    assert.equal(encodeAddress(legacy.address), old, `account ${i}'s old funds are found under the legacy identity`)
  }
  // account 0's queues (perps fundings / returns started under any account before 1.0) tick whatever is selected
  assert.deepEqual(backgroundAccounts(2, []), [0])
  assert.deepEqual(backgroundAccounts(0, []), [])
  // L-9: the account of every pending HL spot buy too
  assert.deepEqual(backgroundAccounts(1, [3, undefined, 1]), [0, 3])
  // the one-time notice: only for a wallet with accounts > 0 that has not seen it
  const state = { accounts: [{ index: 0, name: 'Account 1' }, { index: 1, name: 'Account 2' }] }
  assert.match(identityNotice(state)!, /Account 2.*Account 1's private balance/)
  assert.equal(identityNotice({ ...state, [IDENTITY_NOTICE_FLAG]: 1 }), null)
  assert.equal(identityNotice({ accounts: [{ index: 0, name: 'Account 1' }] }), null)
})

/** chrome.storage-like KV whose reads take a few event-loop turns (real chrome.storage is IPC) */
function slowKV(inner: KV, turns = 3): KV {
  const wait = async () => { for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r)) }
  return {
    get: async (k) => { await wait(); return inner.get(k) },
    set: async (k, v) => { await wait(); return inner.set(k, v) },
    remove: async (k) => { await wait(); return inner.remove(k) },
  }
}

async function unlockedSession() {
  const local = new MemoryKV()
  const session = new MemoryKV()
  const wallets = new WalletSet(local, { kdf, externalLock: true })
  const s = new WalletSession(wallets, session)
  await wallets.active.create(PHRASE, 'pw-123456')
  await s.started()
  return { local, session }
}

test('review-3 regression EXT-1 (L-7): a lock during the worker-start restore is not lost', async () => {
  for (const turns of [0, 1, 3, 6, 12]) {
    const { local, session } = await unlockedSession()
    // a NEW worker: restore races the screen-lock handler (the lock not even awaiting `ready`, as before the fix)
    const wallets = new WalletSet(slowKV(local), { kdf, externalLock: true })
    const s = new WalletSession(wallets, slowKV(session))
    const ready = (async () => { await wallets.load(); return s.restore() })()
    const idle = (async () => {
      await slowKV(local, turns).get('wx.settings.v1') // deviceSettings() read
      s.lock()
    })()
    await Promise.all([ready, idle])
    assert.equal(s.unlocked, false, `locked after the race (lock after ${turns} turns)`)
    assert.equal(await session.get('wx.session.v1'), undefined, 'and the session record is gone')
  }
})

test('review-3 regression EXT-1: a password unlock after such a lock works again', async () => {
  const { local, session } = await unlockedSession()
  const wallets = new WalletSet(local, { kdf, externalLock: true })
  const s = new WalletSession(wallets, session)
  s.lock()
  assert.equal(await s.restore(), false)
  await s.unlock('pw-123456')
  assert.equal(s.unlocked, true)
})

test('review-3 regression EXT-2 (M-5): site polling, reads, keep-alive pings and background refreshes never extend the auto-lock', async () => {
  let t = 1_700_000_000_000
  const now = () => t
  const wallets = new WalletSet(new MemoryKV(), { kdf, externalLock: true, now })
  const s = new WalletSession(wallets, new MemoryKV(), { now, touchWriteMs: 0 })
  await wallets.active.create(PHRASE, 'pw-123456')
  await s.started()
  // a (non-connected) site polls eth_chainId every 10 s, the official site polls its reads, the side panel pings and
  // refreshes, a send form warms: 2 hours; default auto-lock 20 min
  const events = [
    { from: 'site', method: 'eth_chainId' }, { from: 'site', method: 'eth_accounts' }, { from: 'site', method: 'eth_requestAccounts' },
    { from: 'site', method: 'sotto_getState' }, { from: 'site', method: 'sotto_getBalances' }, { from: 'site', method: 'sotto_warm' },
    { from: 'site', method: 'sotto_watchQuotes' }, { from: 'site', method: 'sotto_quote' }, { from: 'site', method: 'sotto_prepare' },
    { from: 'uiPort' }, { from: 'ui', action: 'status' }, { from: 'ui', action: 'portfolio' }, { from: 'ui', action: 'warm' },
    { from: 'ui', action: 'swapQuote' }, { from: 'ui', action: 'perpsState' }, { from: 'ui', action: 'exitPreview' },
  ] as const
  for (let i = 0; i < 720; i++) {
    t += 10_000
    for (const e of events) if (s.unlocked && extendsSession(e)) s.touch()
    s.check()
  }
  assert.equal(s.unlocked, false, 'locked: nobody used the wallet')
  // what does extend it: input in the wallet's own pages, approvals, the user's own value-moving clicks
  for (const e of [{ from: 'ui', action: 'userActive' }, { from: 'ui', action: 'approvalResolve' }, { from: 'ui', action: 'bridgeSend' }, { from: 'site', method: 'sotto_swap' }] as const)
    assert.equal(extendsSession(e), true, JSON.stringify(e))
})

test('review-3 regression M-4: a HyperEVM send goes only to the quoted recipient, amount and token', () => {
  const now = 1_000_000
  const A = '0x00000000000000000000000000000000000000aA'
  const B = '0x00000000000000000000000000000000000000bB'
  const USDC = '0x00000000000000000000000000000000000000c1'
  const q: BridgeQuoteRecord = { to: A, recipient: A, amount: '25', token: USDC, chainId: 1, at: now }
  const nextFresh = () => B
  assert.equal(bridgeSendMismatch(q, { to: A.toLowerCase(), amount: '25', token: USDC, chainId: 1 }, { now, nextFresh }), null)
  // the user changed the address to B (or switched to "New account") after quoting A: refused
  assert.match(bridgeSendMismatch(q, { to: B, amount: '25', token: USDC, chainId: 1 }, { now, nextFresh })!, /changed/)
  assert.match(bridgeSendMismatch(q, { to: 'fresh', amount: '25', token: USDC, chainId: 1 }, { now, nextFresh })!, /changed/)
  assert.match(bridgeSendMismatch(q, { to: A, amount: '250', token: USDC, chainId: 1 }, { now, nextFresh })!, /changed/)
  assert.match(bridgeSendMismatch(undefined, { to: A, amount: '25', token: USDC, chainId: 1 }, { now, nextFresh })!, /expired/)
  assert.match(bridgeSendMismatch(q, { to: A, amount: '25', token: USDC, chainId: 1 }, { now: now + 11 * 60_000, nextFresh })!, /expired/)
  // a "new account" quote whose account was meanwhile taken by another one
  const f: BridgeQuoteRecord = { ...q, to: 'fresh', recipient: B }
  assert.equal(bridgeSendMismatch(f, { to: 'fresh', amount: '25', token: USDC, chainId: 1 }, { now, nextFresh }), null)
  assert.match(bridgeSendMismatch(f, { to: 'fresh', amount: '25', token: USDC, chainId: 1 }, { now, nextFresh: () => A })!, /accounts changed/)
})

test('review-3 regression L-8: a withdrawal sends only the previewed token and amount', () => {
  const now = 5_000
  const T = '0x00000000000000000000000000000000000000d1'
  const p = { token: T, amount: '1000000', decimals: 6, chainId: 1, at: now }
  assert.equal(withdrawMismatch(p, { token: T, amount: 1_000_000n, decimals: 6, chainId: 1 }, now), null)
  assert.match(withdrawMismatch(p, { token: '0x00000000000000000000000000000000000000d2', amount: 1_000_000n, decimals: 6, chainId: 1 }, now)!, /changed/)
  assert.match(withdrawMismatch(p, { token: T, amount: 2_000_000n, decimals: 6, chainId: 1 }, now)!, /changed/)
  assert.match(withdrawMismatch(undefined, { token: T, amount: 1_000_000n, decimals: 6, chainId: 1 }, now)!, /preview/)
})

test('review-3 regression L-10: every password check shares one throttle, also while locked and across worker restarts', async () => {
  let t = 1_700_000_000_000
  const now = () => t
  const local = new MemoryKV()
  const wallets = new WalletSet(local, { kdf, externalLock: true, now })
  await wallets.active.create(PHRASE, 'right-password')
  wallets.lockAll()
  // 5 wrong guesses through "show phrase" / "reset" (revealMnemonic), while LOCKED
  for (let i = 0; i < 5; i++) await assert.rejects(wallets.active.revealMnemonic(`guess-${i}`))
  // the 6th check of any kind waits, even with the right password, and even unlock
  await assert.rejects(wallets.active.revealMnemonic('right-password'), /too many attempts/)
  await assert.rejects(wallets.unlockAll('right-password'), /too many attempts/)
  await assert.rejects(wallets.add(PHRASE, 'right-password'), /too many attempts/)
  // a restarted worker (new WalletSet on the same storage) still waits
  const again = new WalletSet(local, { kdf, externalLock: true, now })
  await assert.rejects(again.unlockAll('right-password'), /too many attempts/)
  t += 2_000
  await again.unlockAll('right-password')
  assert.equal(again.active.unlocked, true)
})
