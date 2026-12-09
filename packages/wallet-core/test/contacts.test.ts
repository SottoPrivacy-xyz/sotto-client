/**
 * Address book (src/contacts.ts, src/contactBook.ts): address checks with the client library parsers, list rules, matching and
 * search, and storage — in a keyring's encrypted state (extension) and in a wallet's encrypted store (site wallet).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accountsFromMnemonic, encodeAddress, encodePaymentLink, EncryptedStore, type KVStore } from '@sotto/client'

import {
  addContact, cleanContactName, contactKey, contactKind, findContact, parseContacts, removeContact, renameContact, searchContacts,
  shortContactAddress, CONTACTS_MAX, type Contact,
} from '../src/contacts'
import { checkContactAddress, contactBook, contactCall } from '../src/contactBook'
import { Keyring } from '../src/keyring'
import { MemoryKV } from '../src/kv'

const kdf = { N: 1024, r: 8, p: 1 }
const PHRASE = 'test test test test test test test test test test test junk'
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const keysOf = (phrase: string, i = 0) => accountsFromMnemonic(phrase, { accountIndex: i }).keys
const PRIV = encodeAddress(keysOf(PHRASE, 1).address)
const LINK = encodePaymentLink(keysOf(PHRASE, 2).address, { withKey: true })
const PUB = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const OLD = 'sotto1' + 'ab'.repeat(64)

let seq = 0
const opts = { now: () => 1000 + seq, id: () => `id${++seq}` }

test('address check: private, payment link, public; old formats, bad checksums and @names refused', () => {
  assert.deepEqual(checkContactAddress(`  ${PRIV.toUpperCase().replace('SOTTO1', 'sotto1')}  `), { address: PRIV, kind: 'private' })
  const link = checkContactAddress(LINK)
  assert.equal(link.kind, 'private')
  assert.ok(link.address.startsWith(`sotto:${encodeAddress(keysOf(PHRASE, 2).address)}?pk=`), 'a link keeps its post-quantum key')
  assert.deepEqual(checkContactAddress(PUB.toLowerCase()), { address: PUB, kind: 'public' }, 'checksummed on save')
  assert.deepEqual(checkContactAddress('0x' + PUB.slice(2).toUpperCase()), { address: PUB, kind: 'public' })
  assert.throws(() => checkContactAddress(PUB.replace('C51812', 'c51812')), /checksum/)
  assert.throws(() => checkContactAddress(OLD), /old Sotto address format/)
  assert.throws(() => checkContactAddress(PRIV.slice(0, -2)), /not a valid private address/)
  assert.throws(() => checkContactAddress(LINK.slice(0, -6) + 'AAAAAA'), /damaged or altered|not a valid private address/, 'a link whose key does not match')
  assert.throws(() => checkContactAddress('0x1234'), /40 characters/)
  assert.throws(() => checkContactAddress('@alice'), /@name/)
  assert.throws(() => checkContactAddress('hello'), /Not an address/)
  assert.throws(() => checkContactAddress(''), /Enter an address/)
})

test('kind, key and matching: a link matches its bare address, any case; @names are not addresses', () => {
  assert.equal(contactKind(PRIV), 'private')
  assert.equal(contactKind(LINK), 'private')
  assert.equal(contactKind(PUB), 'public')
  assert.equal(contactKind('@alice'), null)
  assert.equal(contactKind(OLD), null)
  assert.equal(contactKey(LINK), encodeAddress(keysOf(PHRASE, 2).address))
  const list: Contact[] = [
    { id: 'a', name: 'Alice', address: LINK, kind: 'private', addedAt: 1 },
    { id: 'b', name: 'Bob', address: PUB, kind: 'public', addedAt: 2 },
  ]
  assert.equal(findContact(list, encodeAddress(keysOf(PHRASE, 2).address))?.name, 'Alice')
  assert.equal(findContact(list, ` ${PUB.toLowerCase()} `)?.name, 'Bob')
  assert.equal(findContact(list, PRIV), undefined)
  assert.equal(findContact(list, ''), undefined)
  assert.equal(shortContactAddress(LINK), `${contactKey(LINK)!.slice(0, 9)}…${contactKey(LINK)!.slice(-4)}`)
  assert.equal(shortContactAddress(PUB), '0x7099…79C8')
})

test('list rules: names cleaned, no repeated address or name, rename, remove, search by name and kind', () => {
  assert.equal(cleanContactName('  My   friend  '), 'My friend')
  assert.equal(cleanContactName('x'.repeat(60)).length, 40)
  assert.throws(() => cleanContactName('   '), /Enter a name/)
  let list: Contact[] = []
  list = addContact(list, { id: '1', name: 'Zed', address: PUB, kind: 'public', addedAt: 1 })
  list = addContact(list, { id: '2', name: 'alice', address: PRIV, kind: 'private', addedAt: 2 })
  assert.throws(() => addContact(list, { id: '3', name: 'Other', address: PUB.toLowerCase(), kind: 'public', addedAt: 3 }), /already saved as “Zed”/)
  assert.throws(() => addContact(list, { id: '3', name: 'ALICE', address: LINK, kind: 'private', addedAt: 3 }), /already a contact named/)
  assert.deepEqual(searchContacts(list).map((c) => c.name), ['alice', 'Zed'], 'sorted by name, case-insensitive')
  assert.deepEqual(searchContacts(list, 'ZE').map((c) => c.id), ['1'])
  assert.deepEqual(searchContacts(list, '', 'public').map((c) => c.id), ['1'])
  assert.deepEqual(searchContacts(list, PUB.toLowerCase()).map((c) => c.id), ['1'], 'a pasted address finds its contact')
  list = renameContact(list, '1', 'Exchange')
  assert.equal(list.find((c) => c.id === '1')?.name, 'Exchange')
  assert.throws(() => renameContact(list, '1', 'Alice'), /already a contact named/)
  assert.throws(() => renameContact(list, 'nope', 'X'), /no longer exists/)
  assert.deepEqual(removeContact(list, '2').map((c) => c.id), ['1'])
  const full = Array.from({ length: CONTACTS_MAX }, (_, i) => ({ id: `f${i}`, name: `n${i}`, address: `0x${i.toString(16).padStart(40, '0')}`, kind: 'public' as const, addedAt: i }))
  assert.throws(() => addContact(full, { id: 'x', name: 'x', address: PUB, kind: 'public', addedAt: 0 }), /full/)
})

test('stored data is read defensively: malformed entries and repeats are dropped', () => {
  const parsed = parseContacts([
    { id: 'a', name: 'Alice', address: PRIV, kind: 'public', addedAt: 5 }, // kind recomputed from the address
    { id: 'b', name: 'Dup', address: PRIV.toUpperCase().replace('SOTTO1', 'sotto1') },
    { id: 'c', name: '', address: PUB },
    { id: 'd', name: 'Bad', address: 'nope' },
    null, 'x', 42,
  ])
  assert.deepEqual(parsed.map((c) => [c.id, c.kind]), [['a', 'private']])
  assert.deepEqual(parseContacts(undefined), [])
  assert.deepEqual(parseContacts({ not: 'a list' }), [])
})

test('extension storage: contacts live in the keyring\'s encrypted state, survive lock / unlock, and are unreadable at rest', async () => {
  const kv = new MemoryKV()
  const ring = new Keyring(kv, { kdf })
  await ring.create(PHRASE, 'pw-123456')
  const book = contactBook({ read: async () => ring.state.contacts ?? [], write: (l) => ring.update((s) => void (s.contacts = l)) }, opts)
  await book.add({ name: 'Alice Private', address: PRIV })
  const after = await book.add({ name: 'Exchange', address: PUB.toLowerCase() })
  assert.deepEqual(after.map((c) => [c.name, c.kind]), [['Alice Private', 'private'], ['Exchange', 'public']])

  const raw = JSON.stringify([...kv.data.entries()])
  assert.ok(!raw.includes('Alice Private') && !raw.includes(PRIV.slice(6, 40)) && !raw.toLowerCase().includes(PUB.slice(2).toLowerCase()), 'nothing readable on disk')

  ring.lock()
  await assert.rejects(book.list(), /locked/)
  await assert.rejects(book.add({ name: 'X', address: PUB }), /locked/)

  const again = new Keyring(kv, { kdf }) // a fresh worker
  await again.unlock('pw-123456')
  const book2 = contactBook({ read: async () => again.state.contacts ?? [], write: (l) => again.update((s) => void (s.contacts = l)) }, opts)
  const list = await book2.list()
  assert.deepEqual(list.map((c) => [c.name, c.address]), [['Alice Private', PRIV], ['Exchange', PUB]])
  const renamed = await contactCall(book2, 'contactsRename', { id: list[1].id, name: 'Exchange deposit' })
  assert.equal(renamed?.[1].name, 'Exchange deposit')
  assert.deepEqual((await contactCall(book2, 'contactsRemove', { id: list[0].id }))?.map((c) => c.name), ['Exchange deposit'])
  assert.equal(contactCall(book2, 'toString'), undefined, 'only the four methods')
  await assert.rejects(async () => contactCall(book2, 'contactsAdd', { name: 'Bad', address: OLD }), /old Sotto address format/)
})

test('site storage: one list per wallet in its encrypted store; another wallet cannot read it', async () => {
  const mem = new Map<string, string>()
  const store: KVStore = { get: async (k) => mem.get(k) ?? null, set: async (k, v) => void mem.set(k, v), delete: async (k) => void mem.delete(k) }
  const siteBook = (phrase: string) => {
    const enc = new EncryptedStore(store, keysOf(phrase))
    return contactBook({ read: async () => JSON.parse((await enc.get('contacts.v1')) ?? '[]'), write: (l) => enc.set('contacts.v1', JSON.stringify(l)) }, opts)
  }
  await siteBook(PHRASE).add({ name: 'Carol', address: LINK })
  assert.deepEqual((await siteBook(PHRASE).list()).map((c) => c.name), ['Carol'], 'read back after a reload')
  assert.deepEqual(await siteBook(OTHER).list(), [], 'the other wallet has its own (empty) list')
  assert.ok(![...mem.values()].some((v) => v.includes('Carol')), 'encrypted at rest')
})

test('exclusive: changes run one at a time (two tabs adding at once keep both)', async () => {
  let saved: Contact[] = []
  let chain = Promise.resolve()
  const lock = <T>(fn: () => Promise<T>) => {
    const r = chain.then(fn)
    chain = r.then(() => {}, () => {})
    return r
  }
  const slowRead = async () => { await new Promise((r) => setTimeout(r, 5)); return saved }
  const a = contactBook({ read: slowRead, write: async (l) => void (saved = l), exclusive: lock }, opts)
  const b = contactBook({ read: slowRead, write: async (l) => void (saved = l), exclusive: lock }, opts)
  await Promise.all([a.add({ name: 'One', address: PUB }), b.add({ name: 'Two', address: PRIV })])
  assert.deepEqual(saved.map((c) => c.name).sort(), ['One', 'Two'])
})
