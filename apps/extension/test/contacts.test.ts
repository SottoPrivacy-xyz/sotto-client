/**
 * The popup's address book actions (src/background/contacts.ts) over the extension's wallets: the list is stored in the
 * active wallet's encrypted state, so it locks with the wallet, comes back after unlock (also in a new service worker),
 * and each wallet keeps its own list.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accountsFromMnemonic, encodeAddress } from '@sotto/client'
import { WalletSet, MAIN_WALLET } from '@sotto/wallet-core/walletSet'
import { contactsUi } from '../src/background/contacts'
import { MemoryKV } from '../src/background/storage'
import { STORE } from '../src/shared/constants'

const kdf = { N: 2 ** 10, r: 8, p: 1 }
const MAIN = 'test test test test test test test test test test test junk'
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const PRIV = encodeAddress(accountsFromMnemonic(OTHER, { accountIndex: 3 }).keys.address)
const PUB = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'

const setup = async (kv = new MemoryKV()) => {
  let n = 0
  const set = new WalletSet(kv, { kdf, newId: () => `w${++n}` })
  return { kv, set, ui: contactsUi(() => set.active) }
}

test('contacts are saved in the encrypted wallet state and survive lock / unlock', async () => {
  const { kv, set, ui } = await setup()
  await set.active.create(MAIN, 'pw-123456')
  assert.deepEqual(await ui.contactsList({}), [])
  await ui.contactsAdd({ name: 'Alice', address: PRIV })
  const list = (await ui.contactsAdd({ name: 'Exchange', address: PUB.toLowerCase() })) as any[]
  assert.deepEqual(list.map((c) => [c.name, c.kind, c.address]), [['Alice', 'private', PRIV], ['Exchange', 'public', PUB]])

  // at rest: only the encrypted state blob, no name or address in clear
  const state = JSON.stringify(await kv.get(STORE.state))
  assert.ok(!state.includes('Alice') && !state.includes(PRIV.slice(6, 50)) && !state.toLowerCase().includes(PUB.slice(2).toLowerCase()))
  assert.ok(![...kv.data.keys()].some((k) => /contact/i.test(k)), 'no separate plaintext record')

  set.lockAll()
  await assert.rejects(ui.contactsList({}), /locked/)
  await assert.rejects(ui.contactsAdd({ name: 'Bob', address: PUB }), /locked/)

  // a new service worker over the same storage, unlocked with the password
  const fresh = await setup(kv)
  await fresh.set.unlockAll('pw-123456')
  const back = (await fresh.ui.contactsList({})) as any[]
  assert.deepEqual(back.map((c) => c.name), ['Alice', 'Exchange'])
  const renamed = (await fresh.ui.contactsRename({ id: back[0].id, name: 'Alice (savings)' })) as any[]
  assert.equal(renamed[0].name, 'Alice (savings)')
  assert.deepEqual(((await fresh.ui.contactsRemove({ id: back[1].id })) as any[]).map((c) => c.name), ['Alice (savings)'])
  await assert.rejects(fresh.ui.contactsAdd({ name: 'Bad', address: '0x123' }), /40 characters/)
  await assert.rejects(fresh.ui.contactsAdd({ name: 'Alice (savings)', address: PUB }), /already a contact named/)
})

test('each wallet of the extension has its own contacts', async () => {
  const { set, ui } = await setup()
  await set.active.create(MAIN, 'pw-123456')
  await ui.contactsAdd({ name: 'Main friend', address: PUB })
  const id = await set.add(OTHER, 'pw-123456', 'Second') // selects the new wallet
  assert.deepEqual(await ui.contactsList({}), [], 'the new wallet starts empty')
  await ui.contactsAdd({ name: 'Second friend', address: PRIV })
  await set.select(MAIN_WALLET)
  assert.deepEqual(((await ui.contactsList({})) as any[]).map((c) => c.name), ['Main friend'])
  await set.select(id)
  assert.deepEqual(((await ui.contactsList({})) as any[]).map((c) => c.name), ['Second friend'])
})
