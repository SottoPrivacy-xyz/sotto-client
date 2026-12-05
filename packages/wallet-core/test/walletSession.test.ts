/** Auto-lock of the extension (src/walletSession.ts) on a fake clock, including service-worker restarts. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MemoryKV } from '../src/kv'
import { WalletSet } from '../src/walletSet'
import { WalletSession } from '../src/walletSession'
import { DEFAULT_AUTOLOCK_MINUTES } from '../src/constants'

const kdf = { N: 1024, r: 8, p: 1 }
const MAIN = 'test test test test test test test test test test test junk'
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const MIN = 60_000

/** one "browser": disk (local) + RAM (session); `worker()` = a fresh service worker on the same storage */
function browser() {
  let t = 1_700_000_000_000
  const clock = { now: () => t, advance: (ms: number) => { t += ms } }
  const local = new MemoryKV()
  let session = new MemoryKV()
  const worker = () => {
    const wallets = new WalletSet(local, { kdf, externalLock: true, now: clock.now, newId: () => 'second' })
    return { wallets, s: new WalletSession(wallets, session, { now: clock.now, touchWriteMs: 0 }) }
  }
  return { clock, local, get session() { return session }, closeBrowser: () => { session = new MemoryKV() }, worker }
}

async function setup() {
  const b = browser()
  const w = b.worker()
  await w.wallets.active.create(MAIN, 'pw-123456')
  await w.s.started()
  return { b, w }
}

test('default is 20 minutes; the window survives a worker restart without the password', async () => {
  assert.equal(DEFAULT_AUTOLOCK_MINUTES, 20)
  const { b, w } = await setup()
  const pub = w.wallets.active.selected.address
  const priv = w.wallets.active.privateAddress()
  b.clock.advance(19 * MIN)
  w.s.check()
  assert.equal(w.s.unlocked, true)
  // Chrome stops the idle worker; the popup opens 19 min after the last use: a new worker, same session storage
  const w2 = b.worker()
  assert.equal(await w2.s.restore(), true, 'no password inside the window')
  assert.equal(w2.wallets.active.selected.address, pub)
  assert.equal(w2.wallets.active.privateAddress(), priv)
  // the restored window keeps the ORIGINAL last-use time: 2 more minutes and it is over
  b.clock.advance(2 * MIN)
  w2.s.check()
  assert.equal(w2.s.unlocked, false)
  assert.equal(await b.session.get('wx.session.v1'), undefined, 'lock wipes the session record')
})

test('activity extends the window; after it passes a restarted worker stays locked and wipes the record', async () => {
  const { b, w } = await setup()
  b.clock.advance(15 * MIN)
  w.s.touch()
  b.clock.advance(15 * MIN)
  w.s.check()
  assert.equal(w.s.unlocked, true, '15 + 15 min with use in between')
  b.clock.advance(6 * MIN) // 21 min since the last use; the worker was asleep (no alarm ran)
  const w2 = b.worker()
  assert.equal(await w2.s.restore(), false)
  assert.equal(w2.s.unlocked, false)
  assert.equal(await b.session.get('wx.session.v1'), undefined)
})

test('every choice: 5 / 10 / 20 min, 1 h, 4 h', async () => {
  for (const m of [5, 10, 20, 60, 240]) {
    const { b, w } = await setup()
    await w.s.setAutoLock(m)
    b.clock.advance(m * MIN - 1_000)
    assert.equal(await b.worker().s.restore(), true, `${m} min: still open just before`)
    b.clock.advance(2_000)
    assert.equal(await b.worker().s.restore(), false, `${m} min: locked just after`)
  }
})

test('"when the browser closes": no time limit, but a browser restart locks', async () => {
  const { b, w } = await setup()
  await w.s.setAutoLock(0)
  b.clock.advance(30 * 24 * 60 * MIN)
  w.s.check()
  assert.equal(w.s.unlocked, true)
  assert.equal(await b.worker().s.restore(), true)
  b.closeBrowser() // chrome.storage.session is gone
  assert.equal(await b.worker().s.restore(), false)
})

test('all wallets come back; the phrase never reaches disk; Lock ends the window at once', async () => {
  const { b, w } = await setup()
  await w.wallets.add(OTHER, 'pw-123456', 'Second')
  await w.s.started()
  const sel = w.wallets.active.selected.address
  const w2 = b.worker()
  assert.equal(await w2.s.restore(), true)
  assert.equal(w2.wallets.active.selected.address, sel, 'selected (second) wallet restored')
  assert.deepEqual((await w2.wallets.list()).map((x) => x.name), ['Main wallet', 'Second'])
  const disk = JSON.stringify([...b.local.data.entries()])
  for (const word of ['junk', 'sausage', 'yellow']) assert.ok(!disk.includes(word), 'no phrase in chrome.storage.local')
  w2.s.lock()
  assert.equal(w2.s.unlocked, false)
  assert.equal(await b.worker().s.restore(), false)
})

test('a broken or foreign session record is refused and wiped', async () => {
  const { b } = await setup()
  await b.session.set('wx.session.v1', { v: 1, secrets: { main: OTHER }, lastActive: b.clock.now(), autoLockMs: 20 * MIN })
  const w = b.worker()
  assert.equal(await w.s.restore(), false, 'a phrase that does not open this device\'s wallet')
  assert.equal(await b.session.get('wx.session.v1'), undefined)
})
