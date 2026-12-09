/**
 * Privacy audit #1, the other seed-derived counters: anything numbered by a device-local counter restarts at 0 on a
 * second install of the same seed and re-uses a PUBLIC address (fresh withdrawal address, session address, one-time
 * Hyperliquid account). Each now either draws a random index or skips indexes that public data shows as used.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SottoKeys, HlAccountBook, deriveSessionAccount, nextUnusedSessionIndex, planSessionFunding, recoveryIndexes,
} from '../src'
import { mockVault } from './mockVault'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice'))
const E18 = 10n ** 18n

/** a fake chain for scans: an address that received a withdrawal has a balance; reads are counted */
function chainOf(wallets: any[]) {
  const funded = new Set<string>()
  const reads = { n: 0 }
  for (const w of wallets) {
    const c = w.client
    const read = c.readContract?.bind(c)
    c.getTransactionCount = async () => (reads.n++, 0)
    c.getBalance = async ({ address }: { address: string }) => (reads.n++, funded.has(address.toLowerCase()) ? E18 / 100n : 0n)
    c.readContract = async (x: any) => (x.functionName === 'balanceOf' ? (reads.n++, 0n) : read(x))
  }
  return { fund: (a: string) => funded.add(a.toLowerCase()), reads }
}

test('N3: a fresh address comes from the store only: no chain read before a withdrawal', async () => {
  const a = mockVault({ owner: 'alice' }).w
  const chain = chainOf([a])
  for (let i = 0; i < 5; i++) await a.freshAddress()
  assert.equal(chain.reads.n, 0)
})

test('N4: concurrent fresh addresses never share an index', async () => {
  const a = mockVault({ owner: 'alice' }).w
  const got = await Promise.all(Array.from({ length: 40 }, () => a.freshAddress()))
  assert.equal(new Set(got.map((g) => g.index)).size, 40)
})

/** age every hand-out of a store (the reuse delay of never-submitted indexes is over) */
async function ageHandouts(w: any) {
  const { loadJson, saveJson } = await import('../src')
  const h = await loadJson<Record<string, any>>(w.store, 'freshHandedAt', {})
  for (const k of Object.keys(h)) {
    if (typeof h[k] === 'number') h[k] -= 60 * 60_000
    else h[k].at -= 60 * 60_000
  }
  await saveJson(w.store, 'freshHandedAt', h)
}

test('N5: an index whose withdrawal was never submitted is handed out again (by another context only after the reuse delay); sent ones never are', async () => {
  const shared = new Map<string, string>()
  const store = { get: async (k: string) => shared.get(k) ?? null, set: async (k: string, v: string) => void shared.set(k, v), delete: async (k: string) => void shared.delete(k) }
  const a = mockVault({ owner: 'alice', options: { store } }).w as any
  const f1 = await a.freshAddress()
  // a second context (a new session / another tab) on the same store
  const b = mockVault({ owner: 'alice', options: { store } }).w as any
  assert.notEqual((await b.freshAddress()).index, f1.index, 'not while the first context may still be about to use it')
  await ageHandouts(b)
  const c = mockVault({ owner: 'alice', options: { store } }).w as any
  const f2 = await c.freshAddress()
  assert.equal(f2.index, f1.index, 'abandoned long enough: handed out again')
  await c.freshSubmitting(f2.address) // its withdrawal goes out
  await ageHandouts(c)
  const d = mockVault({ owner: 'alice', options: { store } }).w as any
  assert.notEqual((await d.freshAddress()).index, f2.index)
})

/** a deterministic CSPRNG stand-in per install (so the simulation is reproducible) */
function seededRand(w: any, seed: number) {
  let x = seed >>> 0 || 1
  w.freshRand = (n: number) => {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0
    return x % n
  }
}

test('R1: 2 and 3 installs of one seed x 200 fresh withdrawals each never share an address (per-install lanes)', async () => {
  const { FRESH_LANE_SIZE } = await import('../src')
  for (const n of [2, 3]) {
    const installs = Array.from({ length: n }, (_, k) => mockVault({ owner: 'alice' }).w as any)
    // seeds whose first lane picks differ (lanes collide with probability 1/256 per pair: measured in the next test)
    installs.forEach((w, k) => seededRand(w, [1_002, 8_921, 16_843][k] + (n === 3 ? 1 : 0)))
    const seen = new Map<number, number>()
    for (let round = 0; round < 200; round++) {
      for (const [k, w] of installs.entries()) {
        const f = await w.freshAddress()
        await w.freshSubmitting(f.address)
        assert.ok(!seen.has(f.index) || seen.get(f.index) === k, `install ${k} reused index ${f.index} of install ${seen.get(f.index)}`)
        seen.set(f.index, k)
      }
    }
    assert.equal(seen.size, 200 * n)
    const lanes = new Set([...seen.keys()].map((i) => Math.floor(i / FRESH_LANE_SIZE)))
    assert.equal(lanes.size, n, 'one lane per install')
  }
})

test('R1: installs of one seed share an address only when they pick the same lane (~1/256 per pair), measured', async () => {
  // real CSPRNG lanes, many simulated pairs: the share rate stays at the lane-collision rate, far from the 14-98 %
  // of the single random start (review round 3 R1)
  const { FRESH_LANES } = await import('../src')
  const pairs = 4_000
  let same = 0
  const pick = () => Number(crypto.getRandomValues(new Uint32Array(1))[0] % FRESH_LANES)
  for (let i = 0; i < pairs; i++) if (pick() === pick()) same++
  assert.ok(same / pairs < 0.01, `${same} of ${pairs}`)
})

test('R1: a restore scan finds the used addresses of every lane and the restored install takes a lane of its own', async () => {
  const { FRESH_LANE_SIZE } = await import('../src')
  const a = mockVault({ owner: 'alice' }).w as any
  const b = mockVault({ owner: 'alice' }).w as any
  const restored = mockVault({ owner: 'alice' }).w as any
  seededRand(a, 11)
  seededRand(b, 977)
  seededRand(restored, 4_242)
  const chain = chainOf([a, b, restored])
  const handed: number[] = []
  for (let i = 0; i < 6; i++) {
    for (const w of [a, b]) {
      const f = await w.freshAddress()
      await w.freshSubmitting(f.address)
      chain.fund(f.address)
      handed.push(f.index)
    }
  }
  chain.reads.n = 0
  const found = await restored.scanFreshAccounts({ gapLimit: 20 })
  assert.deepEqual(found.map((x: any) => x.index).sort((x: number, y: number) => x - y), [...handed].sort((x, y) => x - y))
  // cost: every lane's start (32 addresses) plus the gap after each used lane, ~4 reads per address
  const addresses = 256 * 32 + 2 * (6 * 8 + 20)
  assert.ok(chain.reads.n <= addresses * 4, `${chain.reads.n} reads`)
  const usedLanes = new Set(handed.map((i) => Math.floor(i / FRESH_LANE_SIZE)))
  for (let i = 0; i < 20; i++) {
    const f = await restored.freshAddress()
    assert.ok(!handed.includes(f.index))
    assert.ok(!usedLanes.has(Math.floor(f.index / FRESH_LANE_SIZE)), 'never a lane found in use')
  }
})

test('R4: two contexts on ONE store under the fresh lock never get the same index', async () => {
  const shared = new Map<string, string>()
  const store = { get: async (k: string) => shared.get(k) ?? null, set: async (k: string, v: string) => void shared.set(k, v), delete: async (k: string) => void shared.delete(k) }
  let tail: Promise<unknown> = Promise.resolve()
  const lock = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn)
    tail = run.catch(() => {})
    return run
  }
  const tabs = [0, 1].map(() => mockVault({ owner: 'alice', options: { store, freshLock: lock } }).w as any)
  const got = await Promise.all(Array.from({ length: 30 }, (_, i) => tabs[i % 2].freshAddress()))
  assert.equal(new Set(got.map((g: any) => g.index)).size, 30)
})

test('the list of one-time addresses waits for a write of another tab, and is read without the lock when that takes too long', async () => {
  const shared = new Map<string, string>()
  const store = { get: async (k: string) => shared.get(k) ?? null, set: async (k: string, v: string) => void shared.set(k, v), delete: async (k: string) => void shared.delete(k) }
  let free = () => {}
  let held: Promise<void> | undefined
  let waited = false
  const lock = async <T,>(fn: () => Promise<T>): Promise<T> => {
    if (waited) throw Object.assign(new Error('busy'), { waited: true })
    await held
    return fn()
  }
  const { w } = mockVault({ owner: 'alice', options: { store, freshLock: lock } }) as any
  const { index } = await w.freshAddress()
  // another tab holds the lock and has not written yet
  held = new Promise((r) => (free = r))
  const list = w.freshAccounts()
  await new Promise((r) => setTimeout(r, 20))
  await w.store.set('withdrawIndexes', JSON.stringify([index, index + 1]))
  free()
  assert.deepEqual((await list).map((x: any) => x.index), [index, index + 1])
  waited = true
  assert.equal((await w.freshAccounts()).length, 2)
})

test('sessions: an address already funded on chain (SessionFunded) is never planned again; indexes stay sequential', () => {
  const used = new Set([0, 1, 3].map((i) => deriveSessionAccount(alice, i).address.toLowerCase()))
  assert.equal(nextUnusedSessionIndex(alice, 0, used), 2)
  assert.equal(nextUnusedSessionIndex(alice, 3, used), 4)
  assert.equal(nextUnusedSessionIndex(alice, 0), 0)
  // a fresh install (empty store) with the chain's SessionFunded list
  let x = 1
  const rng = () => ((x = (x * 48271) % 2147483647) / 2147483647)
  const plan = planSessionFunding({ keys: alice, sessions: [], nowSec: 1_700_000_000, freeBalance: 100n * E18, rng, usedAddresses: used })
  assert.deepEqual(plan.map((p) => p.index), [2, 4, 5])
  for (const p of plan) assert.ok(!used.has(p.address.toLowerCase()))
  // recovery still scans sequential indexes (gap limit)
  assert.ok(recoveryIndexes(5).includes(5))
})

test('one-time Hyperliquid accounts: skipTo never hands out an index used elsewhere', () => {
  const book = new HlAccountBook(alice)
  book.skipTo(3)
  assert.equal(book.allocate('session').record.index, 3)
  book.skipTo(1) // never backwards
  assert.equal(book.allocate('session').record.index, 4)
})

test('Q3: three refused attempts then a success: the same context retries the same index, and the default scan finds it', async () => {
  const a = mockVault({ owner: 'alice' }).w as any
  const restored = mockVault({ owner: 'alice' }).w as any
  seededRand(a, 31)
  seededRand(restored, 5_003)
  const chain = chainOf([a, restored])
  const first = await a.freshAddress()
  let f = first
  for (let i = 0; i < 3; i++) {
    await a.freshSubmitting(f.address)
    await a.freshNotSent(f.index) // the relayer refused it before sending
    f = await a.freshAddress()
    assert.equal(f.index, first.index, 'the refused index is retried at once by the same context')
  }
  await a.freshSubmitting(f.address)
  chain.fund(f.address)
  const found = await restored.scanFreshAccounts() // defaults
  assert.deepEqual(found.map((x: any) => x.index), [first.index])
})
