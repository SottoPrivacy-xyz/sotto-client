import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accountsFromMnemonic, encodeAddress } from '@sotto/client'
import { Keyring } from '../src/background/keyring'
import { MemoryKV } from '../src/background/storage'
import { STORE } from '../src/shared/constants'

// Hardhat/anvil's public test phrase: well known, never holds real funds
const TEST_PHRASE = 'test test test test test test test test test test test junk'
const kdf = { N: 2 ** 10, r: 8, p: 1 } // fast scrypt for tests (production default N = 2^17)

const fresh = async (o: { now?: () => number } = {}) => {
  const kv = new MemoryKV()
  const k = new Keyring(kv, { kdf, ...o })
  await k.create(TEST_PHRASE, 'correct horse')
  return { kv, k }
}

test('import derives the standard BIP44 accounts (m/44\'/60\'/0\'/0/i)', async () => {
  const { k } = await fresh()
  assert.equal(k.accounts()[0].address, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266')
  const second = await k.addAccount()
  assert.equal(second.address, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8')
  assert.equal(second.index, 1)
  assert.equal(k.selected.index, 1)
  assert.deepEqual(k.accounts().map((a) => a.name), ['Account 1', 'Account 2'])
})

test('private keys come from the same seed (client accountsFromMnemonic): each account has its own private address', async () => {
  const { k } = await fresh()
  const ref = accountsFromMnemonic(TEST_PHRASE).keys
  assert.equal(k.privateAddress(), encodeAddress(ref.address), 'account 1 = the first-release derivation')
  await k.addAccount()
  await k.select(1)
  const ref1 = accountsFromMnemonic(TEST_PHRASE, { accountIndex: 1 }).keys
  assert.equal(k.sottoKeys().spendingKey, ref1.spendingKey)
  assert.equal(k.privateAddress(), encodeAddress(ref1.address))
  assert.notEqual(k.privateAddress(), encodeAddress(ref.address), 'a second account must not share the first private address')
})

test('nothing readable at rest: no phrase, no address, no site in storage', async () => {
  const { kv, k } = await fresh()
  await k.update((s) => { s.permissions['https://app.example'] = { accounts: [k.selected.address], grantedAt: 1, lastUsed: 1 } })
  const dump = JSON.stringify([...kv.data.entries()]).toLowerCase()
  for (const secret of ['test test', 'f39fd6e51aad88f6f4ce6ab8827279cfffb92266', 'app.example', 'account 1']) {
    assert.ok(!dump.includes(secret), `storage leaks "${secret}"`)
  }
  assert.ok(kv.data.has(STORE.vault) && kv.data.has(STORE.state))
})

test('lock wipes keys; unlock with the right password restores state; wrong password fails', async () => {
  const { kv, k } = await fresh()
  await k.addAccount('Trading')
  k.lock()
  assert.equal(k.unlocked, false)
  assert.throws(() => k.accounts(), /locked/)
  assert.throws(() => k.signer('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'), /locked/)
  await assert.rejects(k.unlock('wrong password'), /wrong password/)
  // a new Keyring on the same storage = a restarted service worker
  const k2 = new Keyring(kv, { kdf })
  assert.equal(k2.unlocked, false)
  await k2.unlock('correct horse')
  assert.deepEqual(k2.accounts().map((a) => a.name), ['Account 1', 'Trading'])
})

test('refuses to overwrite an existing wallet, rejects bad phrases and short passwords', async () => {
  const { k } = await fresh()
  await assert.rejects(k.create(TEST_PHRASE, 'another password'), /already exists/)
  const k2 = new Keyring(new MemoryKV(), { kdf })
  await assert.rejects(k2.create('not a valid phrase at all', 'password123'), /invalid seed phrase/)
  await assert.rejects(k2.create(TEST_PHRASE, 'short'), /too short/)
})

test('signer only for own accounts', async () => {
  const { k } = await fresh()
  const s = k.signer('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266') // any case
  assert.equal(s.address, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266')
  assert.throws(() => k.signer('0x70997970C51812dc3A010C7d01b50e0d17dc79C8'), /not an account/) // index 1 not added yet
  assert.equal(k.owns('0x70997970C51812dc3A010C7d01b50e0d17dc79C8'), false)
})

test('auto-lock: timer and alarm check', async () => {
  let t = 1_000_000
  const { k } = await fresh({ now: () => t })
  await k.setAutoLock(1)
  t += 30_000
  k.lockIfExpired()
  assert.equal(k.unlocked, true)
  k.touch() // activity resets the deadline
  t += 59_000
  k.lockIfExpired()
  assert.equal(k.unlocked, true)
  t += 2_000
  let locked = false
  k.onLock = () => { locked = true }
  k.lockIfExpired()
  assert.equal(k.unlocked, false)
  assert.equal(locked, true)
  await assert.rejects(k.setAutoLock(-1), /1..1440/)
  await assert.rejects(k.setAutoLock(2000), /1..1440/)
  await k.unlock('correct horse') // 0 = only when the browser closes: no timer of its own
  await k.setAutoLock(0)
  t += 10 * 24 * 3600_000
  k.lockIfExpired()
  assert.equal(k.unlocked, true)
})

test('unlock throttling after 5 wrong passwords', async () => {
  let t = 1_000_000
  const { k } = await fresh({ now: () => t })
  k.lock()
  for (let i = 0; i < 5; i++) await assert.rejects(k.unlock('nope'), /wrong password/)
  await assert.rejects(k.unlock('correct horse'), /too many attempts/)
  t += 2_000
  await k.unlock('correct horse')
  assert.equal(k.unlocked, true)
})

test('reveal and change password', async () => {
  const { kv, k } = await fresh()
  assert.equal(await k.revealMnemonic('correct horse'), TEST_PHRASE)
  await assert.rejects(k.revealMnemonic('bad'), /wrong password/)
  await k.changePassword('correct horse', 'battery staple')
  const k2 = new Keyring(kv, { kdf })
  await assert.rejects(k2.unlock('correct horse'), /wrong password/)
  await k2.unlock('battery staple')
  assert.equal(k2.accounts().length, 1)
})

test('generated phrases are valid 12/24 words', () => {
  assert.equal(Keyring.generate().split(' ').length, 12)
  assert.equal(Keyring.generate(256).split(' ').length, 24)
})
