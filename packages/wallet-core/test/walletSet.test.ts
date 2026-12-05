/** Several wallets in the extension (src/walletSet.ts): add / import, one password, switch, rename, remove, lock. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Keyring } from '../src/keyring'
import { MemoryKV } from '../src/kv'
import { SiteWalletHost } from '../src/siteWallet'
import { MAIN_WALLET, WalletSet } from '../src/walletSet'

const kdf = { N: 1024, r: 8, p: 1 }
const MAIN = 'test test test test test test test test test test test junk'
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
let n = 0

async function setup() {
  const kv = new MemoryKV()
  const set = new WalletSet(kv, { kdf, newId: () => `x${++n}` })
  await set.active.create(MAIN, 'pw-123456') // the existing (main) wallet, at the KV root like today
  return { kv, set }
}

test('the existing wallet stays the main one at the storage root; a second phrase is added with the same password', async () => {
  const { kv, set } = await setup()
  assert.ok(await kv.get('wx.vault.v1'), 'main vault unchanged at the root')
  await assert.rejects(set.add(OTHER, 'wrong-password'))
  const id = await set.add(OTHER, 'pw-123456', 'Site wallet')
  assert.ok(await kv.get(`w/${id}/wx.vault.v1`))
  const list = await set.list()
  assert.deepEqual(list.map((w) => [w.id, w.name, w.selected]), [[MAIN_WALLET, 'Main wallet', false], [id, 'Site wallet', true]])
  await assert.rejects(set.add(MAIN, 'pw-123456'), /already one of your wallets/)
})

test('switch / rename; lock locks all; one unlock opens all; the selection survives a restart', async () => {
  const { kv, set } = await setup()
  const id = await set.add(OTHER, 'pw-123456')
  const otherAddr = set.active.selected.address
  await set.select(MAIN_WALLET)
  assert.notEqual(set.active.selected.address, otherAddr)
  await set.rename(id, 'Trading')
  await set.select(id)
  let locked = 0
  set.onLock = () => locked++
  set.active.lock() // one ring locking (auto-lock) locks every wallet
  assert.equal(locked, 1)
  assert.equal((await set.list()).every((w) => w.name === null), true)
  // a restarted service worker: a fresh set on the same storage
  const again = new WalletSet(kv, { kdf })
  await again.unlockAll('pw-123456')
  assert.equal(again.active.selected.address, otherAddr, 'the selected wallet is restored')
  assert.deepEqual((await again.list()).map((w) => w.name), ['Main wallet', 'Trading'])
})

test('remove an added wallet (password); the main one cannot be removed here', async () => {
  const { kv, set } = await setup()
  const id = await set.add(OTHER, 'pw-123456')
  await assert.rejects(set.remove(MAIN_WALLET, 'pw-123456'), /Reset wallet/)
  await assert.rejects(set.remove(id, 'nope-nope-nope'))
  await set.remove(id, 'pw-123456')
  assert.equal(await kv.get(`w/${id}/wx.vault.v1`), undefined)
  assert.deepEqual((await set.list()).map((w) => [w.id, w.selected]), [[MAIN_WALLET, true]])
})

test('a site wallet phrase imported into the extension = the same public and private address', async () => {
  const site = new SiteWalletHost(new MemoryKV(), { kdf })
  const made = (await site.handle({ method: 'create', params: { password: 'site-pw-1234' } })) as { phrase: string; publicAddress: string; privateAddress: string }
  const { set } = await setup()
  await set.add(made.phrase, 'pw-123456', 'From the site')
  assert.equal(set.active.selected.address, made.publicAddress)
  assert.equal(set.active.privateAddress(), made.privateAddress)
  // and the main wallet is untouched
  const k = new Keyring(new MemoryKV(), { kdf })
  await k.create(MAIN, 'x-12345678')
  await set.select(MAIN_WALLET)
  assert.equal(set.active.selected.address, k.selected.address)
})

test('regression: a second wallet and a second account each change BOTH the public and the private address', async () => {
  const { set } = await setup()
  const main = { pub: set.active.selected.address, priv: set.active.privateAddress() }
  // a second account of the same phrase: its own public AND private address (it used to keep account 0's private one)
  await set.active.addAccount()
  const acc2 = { pub: set.active.selected.address, priv: set.active.privateAddress() }
  assert.notEqual(acc2.pub, main.pub)
  assert.notEqual(acc2.priv, main.priv, 'account 2 must not share the private address of account 1')
  assert.deepEqual(set.active.accounts().map((a) => a.privateAddress), [main.priv, acc2.priv])
  await set.active.select(0)
  assert.equal(set.active.privateAddress(), main.priv, 'switching back restores account 1 (its private address is unchanged)')
  // a second wallet (another phrase): both addresses differ from every account of the first
  await set.add(OTHER, 'pw-123456', 'Second')
  const w2 = { pub: set.active.selected.address, priv: set.active.privateAddress() }
  for (const x of [main, acc2]) {
    assert.notEqual(w2.pub, x.pub)
    assert.notEqual(w2.priv, x.priv)
  }
  // keys follow the selection, with no stale cache between wallets
  await set.select(MAIN_WALLET)
  assert.equal(set.active.privateAddress(), main.priv)
  assert.notEqual(set.active.sottoKeys().viewingKey, (await (async () => { await set.select((await set.list())[1].id); return set.active.sottoKeys().viewingKey })()))
})
