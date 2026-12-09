/** Two tabs, each with its own SiteWalletHost (its own worker), on one IndexedDB. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MemoryKV, type KV } from '../src/kv'
import { SiteWalletHost, type SiteStatus } from '../src/siteWallet'

const kdf = { N: 1024, r: 8, p: 1 }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** IndexedDB answers after a moment, so the steps of two tabs mix */
const slow = (kv: KV, vaultMs = 2): KV => ({
  get: async (k) => (await wait(2), structuredClone(await kv.get(k))) as never,
  set: async (k, v) => (await wait(/vault/.test(k) ? vaultMs : 2), kv.set(k, structuredClone(v))),
  remove: async (k) => (await wait(2), kv.remove(k)),
})
const tabs = () => {
  const kv = new MemoryKV()
  return { tab: (vaultMs?: number) => new SiteWalletHost(slow(kv, vaultMs), { kdf, origin: 'https://sottoprivacy.xyz' }) }
}
const ids = (s: SiteStatus) => s.wallets.map((w) => w.id).sort()

test('two tabs that add a wallet at the same time keep both', async () => {
  const t = tabs()
  const a = t.tab()
  await a.create('one password', 'Main')
  const b = t.tab()
  await b.unlock('one password')
  const [x, y] = await Promise.all([a.create('one password', 'A'), b.create('one password', 'B')])
  const later = t.tab()
  const s = await later.unlock('one password')
  assert.equal(s.wallets.length, 3)
  assert.ok(ids(s).includes(x.id) && ids(s).includes(y.id))
})

test('two tabs that make the first wallet at the same time: one password opens everything that was made', async () => {
  const t = tabs()
  const made = await Promise.allSettled([t.tab().create('password of tab A'), t.tab(800).create('password of tab B')])
  const ok = made.flatMap((m, i) => (m.status === 'fulfilled' ? [{ id: m.value.id, password: i ? 'password of tab B' : 'password of tab A' }] : []))
  assert.equal(ok.length, 1, 'the second one is told that its password is not the one of this browser')
  const s = await t.tab().unlock(ok[0].password)
  assert.deepEqual(ids(s), [ok[0].id])
})

test('a wallet that one tab removes while another tab adds one: the list holds what is left', async () => {
  const t = tabs()
  const a = t.tab()
  const first = await a.create('one password', 'Main')
  const second = await a.create('one password', 'Second')
  const b = t.tab()
  await b.unlock('one password')
  const [, added] = await Promise.all([a.remove(second.id, 'one password'), b.create('one password', 'New')])
  assert.deepEqual(ids(await t.tab().unlock('one password')), [first.id, added.id].sort())
})
