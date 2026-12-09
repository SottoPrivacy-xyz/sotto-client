/** What two tabs of one origin share in the device store: the lease, the privacy queue. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore, PrivacyQueue, withLease, type KVStore } from '../src/index'

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const T = '0x0000000000000000000000000000000000000001' as const

/** a store that answers after a moment, so the steps of two tabs mix */
const slow = (m = new MemoryStore()): KVStore => ({
  id: m.id,
  get: async (k) => (await pause(1), m.get(k)),
  set: async (k, v) => (await pause(1), m.set(k, v)),
  delete: async (k) => (await pause(1), m.delete(k)),
})

test('a lease: one holder, nobody waits, and it is free again after an error', async () => {
  const name = `lease-${Math.random()}`
  let inside = 0
  let most = 0
  const work = async () => {
    most = Math.max(most, ++inside)
    await pause(20)
    inside--
    return 'mine'
  }
  const from = Date.now()
  const r = await Promise.all([1, 2, 3].map(() => withLease(name, work, () => 'busy')))
  assert.deepEqual(r.sort(), ['busy', 'busy', 'mine'])
  assert.equal(most, 1)
  assert.ok(Date.now() - from < 60)
  await assert.rejects(withLease(name, async () => { throw new Error('no') }, () => 'busy'), /no/)
  assert.equal(await withLease(name, work, () => 'busy'), 'mine')
})

test('a shared lease: several together, but not with one who needs it alone', async () => {
  const name = `lease-${Math.random()}`
  const work = async () => (await pause(20), 'mine')
  const many = [1, 2].map(() => withLease(name, work, () => 'busy', { shared: true }))
  assert.equal(await withLease(name, work, () => 'busy'), 'busy')
  assert.deepEqual(await Promise.all(many), ['mine', 'mine'])
  const alone = withLease(name, work, () => 'busy')
  assert.equal(await withLease(name, work, () => 'busy', { shared: true }), 'busy')
  assert.equal(await alone, 'mine')
})

test('the privacy queue in two tabs: each item is sent once, and nothing that a tab adds or cancels is lost', async () => {
  const store = slow()
  const [a, b] = [new PrivacyQueue(store), new PrivacyQueue(store)]
  const item = (amount: string, notBefore = 0) => ({ kind: 'withdraw', token: T, amount, notBefore })
  await Promise.all([a.add([item('1')]), b.add([item('2')]), a.add([item('3')]), b.add([item('4')])])
  assert.equal((await a.list()).length, 4)
  const [later] = await a.add([item('5', Date.now() + 1e9)])
  const sent: string[] = []
  const run = { withdraw: async (i: { amount: string }) => (await pause(10), sent.push(i.amount), `0x${i.amount}`) }
  await Promise.all([a.runDue(run), b.runDue(run), (async () => (await pause(15), b.cancel(later.id)))()])
  assert.deepEqual(sent.sort(), ['1', '2', '3', '4'])
  assert.deepEqual((await b.list()).map((i) => [i.amount, i.status]).sort(), [['1', 'done'], ['2', 'done'], ['3', 'done'], ['4', 'done'], ['5', 'cancelled']])
})
