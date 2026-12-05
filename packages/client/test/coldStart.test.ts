/**
 * Cold start: the synced state kept on the device (syncCache.ts), the incremental vault tree (tree.ts VaultTreeCache),
 * the start-up sync of only the delta, background preparations from the cached state, and quick swaps kept across a
 * restart (quickTrade.ts persist / restore).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address, type Hex } from 'viem'
import {
  buildVaultTree, VaultTreeCache, EncryptedStore, MemoryStore, SyncCache, IndexerClient, SottoKeys, Note, QuickTrades, assetOf,
  toBase64, fromBase64, type QuickPrepared, type QuickTradeHost, type Route,
} from '../src'
import { mockVault, seed, WHYPE, MEME, E18, LAUNCHPAD } from './mockVault'

const leavesOf = (n: number, salt = 7919n) => Array.from({ length: n }, (_, i) => BigInt(i + 1) * salt)
const rootOf = (l: bigint[]) => String(buildVaultTree(l).root)

test('vault tree cache: extends, cuts and restores to exactly the tree built from scratch', () => {
  const l = leavesOf(2100)
  const c = new VaultTreeCache()
  assert.equal(String(c.treeFor(l.slice(0, 1030)).root), rootOf(l.slice(0, 1030)))
  const t = c.treeFor(l.slice(0, 1040))
  assert.equal(String(t.root), rootOf(l.slice(0, 1040)), 'extended in place')
  assert.equal(c.size, 1040)
  const cut = c.treeFor(l.slice(0, 1001))
  assert.equal(String(cut.root), rootOf(l.slice(0, 1001)), 'a shorter list gets a cut copy')
  assert.equal(c.size, 1040, 'the kept tree is not changed by a cut copy')
  assert.deepEqual(cut.path(999).pathElements.map(String), buildVaultTree(l.slice(0, 1001)).path(999).pathElements.map(String))
  // another history: rebuilt
  const other = leavesOf(1040, 31n)
  assert.equal(String(c.treeFor(other).root), rootOf(other))
  // chunks: full ones + the last partial one; restore = same tree, also cut to fewer leaves
  c.treeFor(l)
  const chunks = Array.from({ length: c.chunks }, (_, i) => c.chunk(i))
  assert.equal(chunks.length, 3)
  assert.equal(VaultTreeCache.restore(chunks).root, rootOf(l))
  assert.equal(VaultTreeCache.restore(chunks, { leaves: 2049 }).root, rootOf(l.slice(0, 2049)))
  const bad = chunks.map((x) => x.slice())
  bad[0][1] = 0 // a full chunk that claims 0 leaves
  assert.throws(() => VaultTreeCache.restore(bad))
})

test('vault tree cache: extend() yields while it hashes and ends at the same root', async () => {
  const l = leavesOf(700)
  const c = new VaultTreeCache()
  let ticks = 0
  const t = setInterval(() => ticks++, 0)
  await c.extend(l, 64)
  clearInterval(t)
  assert.equal(c.root, rootOf(l))
  assert.ok(ticks > 0, 'the event loop ran meanwhile')
})

test('encrypted store: binary values round-trip (base64 of nonce + ciphertext), other keys cannot read them', async () => {
  const inner = new MemoryStore()
  const s = new EncryptedStore(inner, new SottoKeys(seed('alice')))
  const b = Uint8Array.from({ length: 1000 }, (_, i) => (i * 37) & 255)
  await s.setBytes('x', b)
  assert.deepEqual(await s.getBytes('x'), b)
  assert.equal(await s.getBytes('missing'), null)
  const raw = [...(inner as any).m.values()][0] as string
  assert.ok(raw.startsWith('b64:') && raw.length < 1000 * 1.5, 'stored compactly')
  await assert.rejects(() => new EncryptedStore(inner, new SottoKeys(seed('bob'))).getBytes('x').then((v) => (v === null ? Promise.reject(new Error('ns')) : v)))
  for (const n of [0, 1, 2, 3, 31, 32, 33]) {
    const x = Uint8Array.from({ length: n }, (_, i) => (i * 91 + 7) & 255)
    assert.deepEqual(fromBase64(toBase64(x)), x)
  }
})

test('sync cache: saves in chunks, loads back verified; a wrong root or a note that does not match its leaf discards it', async () => {
  const keys = new SottoKeys(seed('alice'))
  const store = new EncryptedStore(new MemoryStore(), keys)
  const VAULT = '0x0000000000000000000000000000000000005a17'
  const note = new Note({ owner: keys, keyIndex: 1000, amount: 5n * E18, asset: assetOf(WHYPE), index: 1500 })
  const l = leavesOf(2500)
  l[1500] = note.commitment
  const tree = new VaultTreeCache()
  tree.treeFor(l)
  const nulls = Array.from({ length: 1030 }, (_, i) => '0x' + (i + 1).toString(16).padStart(64, '0'))
  const c = new SyncCache(store, VAULT)
  await c.save({ tree, leaves: 2500, nullifiers: nulls, notes: [note] })
  const r = await new SyncCache(store, VAULT).load(keys)
  assert.ok(r)
  assert.equal(r.tree.root, rootOf(l))
  assert.deepEqual(r.leaves, l.map(String))
  assert.deepEqual(r.nullifiers, nulls)
  assert.equal(r.notes.length, 1)
  assert.equal(r.notes[0].commitment, note.commitment)
  assert.equal(r.notes[0].nullifier, note.nullifier)
  // another account cannot read it (namespaced, other key)
  assert.equal(await new SyncCache(new EncryptedStore((store as any).inner, new SottoKeys(seed('bob'))), VAULT).load(new SottoKeys(seed('bob'))), null)
  // a tree that grew beyond the meta (save interrupted after a chunk) is cut back to the meta
  tree.treeFor([...l, 1n, 2n])
  await store.setBytes(`sync/v1/${VAULT.toLowerCase()}/tree/2`, tree.chunk(2))
  assert.equal((await new SyncCache(store, VAULT).load(keys))?.tree.root, rootOf(l))
  // a note that does not match its leaf: the whole cache goes
  const meta = JSON.parse((await store.get(`sync/v1/${VAULT.toLowerCase()}/meta`))!)
  meta.notes[0].i = 7
  await store.set(`sync/v1/${VAULT.toLowerCase()}/meta`, JSON.stringify(meta))
  assert.equal(await new SyncCache(store, VAULT).load(keys), null)
  assert.equal(await store.get(`sync/v1/${VAULT.toLowerCase()}/meta`), null, 'removed')
})

test('indexer: nullifiers restored from a cache are checked against the indexer (overlap row), another history is downloaded again', async () => {
  const nul = (i: number) => '0x' + i.toString(16).padStart(64, '0')
  let rows = Array.from({ length: 5 }, (_, i) => ({ seq: i, nullifier: nul(i + 1), block: 1 }))
  const froms: number[] = []
  const f = (async (u: string) => {
    const from = Number(new URL(u).searchParams.get('from'))
    froms.push(from)
    return new Response(JSON.stringify({ nullifiers: rows.filter((r) => r.seq >= from), complete: false }), { status: 200 })
  }) as unknown as typeof fetch
  const ix = new IndexerClient('http://idx', { fetch: f })
  assert.equal(ix.restoreNullifiers('0xV', [nul(1), nul(2), nul(3)]), true)
  assert.equal(ix.restoreNullifiers('0xV', [nul(9)]), false, 'only into an empty stream')
  assert.equal(await ix.syncNullifiers('0xV', { verify: true }), 5)
  assert.deepEqual(froms, [0], 'pages are aligned (from 0); the overlap row is the local last one')
  assert.deepEqual(ix.nullifierValues('0xV'), rows.map((r) => r.nullifier))
  // another history: the local set is dropped and downloaded again
  const ix2 = new IndexerClient('http://idx', { fetch: f })
  ix2.restoreNullifiers('0xV', [nul(1), nul(77)])
  ix2.markSpentLocally('0xV', [nul(500)])
  assert.equal(await ix2.syncNullifiers('0xV', { verify: true }), 5)
  assert.deepEqual(ix2.spentLocal('0xV', [nul(77), nul(5), nul(500)]), [false, true, true], 'own local marks are kept')
  rows = []
})

/** a wallet on `store` over the same mocked vault rows as `rows` */
const walletOn = (store: MemoryStore, rows?: any[]) =>
  mockVault({ notes: rows ? [] : [{ amount: E18, token: WHYPE }, { amount: 2n * E18, token: MEME }], env: rows ? { rows } : {}, options: { store } })

test('wallet: a restart reads the device cache and downloads only the delta (from the last known leaf, which must match)', async () => {
  const store = new MemoryStore()
  const a = walletOn(store)
  assert.equal(await a.w.balance(WHYPE), E18)
  await a.w.saveSync()
  // restart: same device store, same chain
  const b = walletOn(store, a.env.rows)
  b.env.requests.length = 0
  await b.w.start()
  assert.equal(b.w.localBalance(WHYPE), E18)
  assert.equal(b.w.localBalance(MEME), 2n * E18)
  // one page: the one holding the last cached leaf (pages are aligned; that leaf is compared, nothing is scanned)
  assert.equal(b.env.requests.filter((r) => r.includes('/commitments')).length, 1)
  assert.equal((b.w as any).stateKnown, true)
  // a new leaf (a note sent to us) arrives: only the delta is scanned
  const keys = new SottoKeys(seed('alice'))
  const n = new Note({ owner: keys, keyIndex: 2000, amount: 3n * E18, asset: assetOf(WHYPE) })
  b.env.rows.push({ index: b.env.rows.length, commitment: ('0x' + n.commitment.toString(16).padStart(64, '0')) as Hex, encryptedOutput: n.encrypt() as Hex })
  assert.equal(await b.w.balance(WHYPE), 4n * E18)
})

test('wallet: a cached history the indexer does not continue (other last leaf) is dropped: full sync from leaf 0', async () => {
  const store = new MemoryStore()
  const a = walletOn(store)
  await a.w.balance(WHYPE)
  await a.w.saveSync()
  // the chain / indexer now has another history of the same length (e.g. a cache from another deployment)
  const other = mockVault({ notes: [{ amount: E18, token: WHYPE }, { amount: 2n * E18, token: MEME }], owner: 'bob' })
  const b = walletOn(store, other.env.rows)
  b.env.requests.length = 0
  await b.w.start()
  // the page with the last cached leaf (it does not match), then everything again
  assert.equal(b.env.requests.filter((r) => r.includes('/commitments')).length, 2)
  // nothing of the old cache survives (the other history's notes belong to another account)
  assert.equal(b.w.localBalance(WHYPE), 0n)
})

test('wallet: background preparations use the known state while the start-up sync still runs; clicks wait for it', async () => {
  const store = new MemoryStore()
  const a = walletOn(store)
  await a.w.balance(WHYPE)
  await a.w.saveSync()
  const b = walletOn(store, a.env.rows)
  // the on-chain count arrives late: the start-up sync is in flight
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const read = b.client.readContract
  b.client.readContract = (async (x: any) => (x.functionName === 'nextIndex' ? (await gate, read(x)) : read(x))) as any
  const started = b.w.start()
  const cached = await (b.w as any).allNotes({ cached: true })
  assert.equal(cached.notes.length, 2, 'notes from the cache, without waiting')
  let fresh = false
  const click = (b.w as any).allNotes().then(() => (fresh = true))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(fresh, false, 'a click waits for the sync')
  release()
  await started
  await click
  assert.equal(fresh, true)
})

test('wallet: one sync at a time (concurrent callers share it); the tree is extended, not rebuilt, between proofs', async () => {
  const m = walletOn(new MemoryStore())
  await Promise.all([m.w.balance(WHYPE), m.w.balance(MEME), m.w.balances()])
  const pages = m.env.requests.filter((r) => r.includes('/commitments'))
  assert.equal(pages.length, 1, 'three callers, one download')
  const w = m.w as any
  const t1 = w.treeCache.treeFor(w.rows.map((r: any) => BigInt(r.commitment)))
  const t2 = w.treeCache.treeFor(w.rows.map((r: any) => BigInt(r.commitment)))
  assert.equal(t1, t2, 'the same kept tree')
})

test('note: commitment / nullifier are remembered per field values and follow every change', () => {
  const keys = new SottoKeys(seed('alice'))
  const n = new Note({ owner: keys, amount: 5n, asset: assetOf(WHYPE), index: 3 })
  const c = n.commitment
  const nf = n.nullifier
  assert.equal(n.commitment, c)
  n.amount = 6n
  assert.notEqual(n.commitment, c)
  assert.equal(n.commitment, new Note({ owner: keys, amount: 6n, blinding: n.blinding, asset: assetOf(WHYPE), index: 3 }).commitment)
  n.amount = 5n
  assert.equal(n.nullifier, nf)
  n.index = 4
  assert.notEqual(n.nullifier, nf)
  assert.ok(!Object.keys(n).some((k) => k.includes('memo')), 'nothing extra on the object')
})

// ------------------------------------------------------------------ quick swaps across a restart

const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 1))
}

function fakePrepared(o: { amountIn?: bigint; verified?: boolean; check?: () => string | undefined } = {}) {
  let state = 'ready'
  let verified = o.verified
  const p: QuickPrepared & { cancelled: boolean } = {
    id: Math.random().toString(36), amountIn: o.amountIn ?? 10n ** 17n, amountOut: 5n, minOut: 4n, expiresAt: Date.now() + 600_000,
    get state() {
      return state
    },
    get verified() {
      return verified
    },
    ready: Promise.resolve(),
    stale: () => undefined,
    check: o.check,
    verify: o.verified === false ? async () => void (verified = true) : undefined,
    cancel() {
      state = 'cancelled'
      p.cancelled = true
    },
    cancelled: false,
    submitWith: async () => ({}),
  }
  return p
}

function quickHost(o: { restored?: QuickPrepared } = {}) {
  const calls = { prepare: 0, persist: [] as string[], forget: [] as string[], restore: 0 }
  const host: QuickTradeHost = {
    whype: WHYPE,
    prepareSwap: (_i, _o, amountIn, x) => (calls.prepare++, assert.equal(x.ttlMs, 600_000), fakePrepared({ amountIn })),
    position: () => ({ balance: 0n, key: '' }),
    persist: (t, side) => void calls.persist.push(`${t}:${side}`),
    forget: (t, side) => void calls.forget.push(`${t}:${side}`),
    restore: async () => (calls.restore++, o.restored),
  }
  return { host, calls }
}

test('quick trades: a ready prepared swap is kept on the device; after a restart the first preparation takes it back', async () => {
  const a = quickHost()
  const q = new QuickTrades(a.host, { tickMs: 0 })
  q.set(MEME, { buy: 10n ** 17n })
  await until(() => q.status(MEME).buy?.state === 'ready')
  assert.equal(q.status(MEME).buy?.state, 'ready')
  assert.deepEqual(a.calls.persist, [`${getAddress(MEME)}:buy`])
  assert.equal(a.calls.prepare, 1)
  // used: forgotten on the device too
  assert.ok(q.take(MEME, 'buy', { amount: 10n ** 17n }))
  assert.deepEqual(a.calls.forget, [`${getAddress(MEME)}:buy`])
  // restart: the kept one comes back, unverified (reported 'preparing') until a fresh quote confirmed it; no new proof
  const kept = fakePrepared({ verified: false })
  const b = quickHost({ restored: kept })
  const q2 = new QuickTrades(b.host, { tickMs: 0 })
  q2.set(MEME, { buy: 10n ** 17n })
  await until(() => q2.restoredCount > 0)
  assert.equal(b.calls.prepare, 0, 'nothing proved')
  assert.equal(q2.restoredCount, 1)
  await kept.verify!()
  assert.equal(q2.status(MEME).buy?.state, 'ready')
  assert.equal(q2.take(MEME, 'buy', { amount: 10n ** 17n }), kept)
})

test('quick trades: a prepared swap that became invalid (inputs spent, seen by the start-up sync) is prepared again at once', async () => {
  let reason: string | undefined
  const host = quickHost().host
  let made = 0
  host.prepareSwap = (_i, _o, amountIn) => (made++, fakePrepared({ amountIn, check: () => reason }))
  const q = new QuickTrades(host, { tickMs: 0, minIntervalMs: 60_000 })
  q.set(MEME, { buy: 10n ** 17n })
  await until(() => q.status(MEME).buy?.state === 'ready')
  assert.equal(made, 1)
  reason = 'an input note was spent'
  await q.tick()
  await until(() => made === 2)
  assert.equal(made, 2, 'not held back by the 60 s rate limit')
})

test('wallet: a ready quick swap survives a restart (encrypted store) and the click only relays it; spent inputs drop it', async () => {
  const fees = { swap: { [WHYPE]: 10n ** 16n }, transfer: { [WHYPE]: 10n ** 16n } }
  const store = new MemoryStore()
  const launch = (tokenIn: Address, tokenOut: Address, amountIn: bigint): Route[] => [{
    venue: 'montra', description: 'test launchpad', tokenIn, tokenOut, amountIn, amountOut: 10n * E18,
    build: (minOut, recipient, deadline) => ({ target: LAUNCHPAD, callData: '0x12345678', nativeIn: true, nativeOut: false, usePermit2: false }),
  } as Route]
  const mk = (rows?: any[]) => {
    const m = mockVault({ notes: rows ? [] : [{ amount: E18, token: WHYPE }, { amount: E18 / 10n, token: WHYPE }], deployment: { launchpad: LAUNCHPAD }, env: { fees, stream: 'included', ...(rows ? { rows } : {}) }, options: { store, quick: { tickMs: 0 }, quoteBook: { refreshMs: 0 } } })
    const w = m.w as any
    w.quoteRoutes = async (i: Address, o: Address, a: bigint) => launch(i, o, a)
    w.routeExecution = async (r: Route, minOut: bigint, adapter: Address, deadline: bigint) => r.build(minOut, adapter, deadline)
    return m
  }
  const a = mk()
  a.w.quick.set(MEME, { buy: E18 / 2n })
  await until(() => a.w.quick.status(MEME).buy?.state === 'ready')
  assert.equal(a.w.quick.status(MEME).buy?.state, 'ready')
  assert.equal(a.env.proofs, 1)
  await new Promise((r) => setTimeout(r, 20)) // the store write
  // restart within its TTL
  const b = mk(a.env.rows)
  b.w.quick.set(MEME, { buy: E18 / 2n })
  await until(() => b.w.quick.restoredCount > 0)
  assert.equal(b.w.quick.restoredCount, 1)
  assert.equal(b.env.proofs, 0, 'nothing proved after the restart')
  // another start meanwhile where those notes are known as spent (another device used them): not taken back
  const c = mk(a.env.rows)
  const mine = (await (c.w as any).allNotes()).notes as Note[]
  ;(c.w as any).indexer.markSpentLocally((c.w as any).vault, mine.map((n) => '0x' + n.nullifier.toString(16).padStart(64, '0')))
  c.w.quick.set(MEME, { buy: E18 / 2n })
  await until(() => c.w.quick.status(MEME).buy?.note !== undefined)
  assert.equal(c.w.quick.restoredCount, 0)
  // the click after the restart only relays the kept proof
  const r = await b.w.buyFast(MEME, E18 / 2n)
  assert.equal(r.path, 'prepared')
  assert.equal(b.env.proofs, 0, 'no proof at the click')
  assert.equal(b.env.submitted.length, 1)
  // used: removed from the device
  const d = mk(a.env.rows)
  d.w.quick.set(MEME, { buy: E18 / 2n })
  await until(() => d.w.quick.status(MEME).buy?.state === 'ready')
  assert.equal(d.w.quick.restoredCount, 0)
  assert.equal(d.env.proofs, 1, 'proved anew')
})

test('quick trades: taking back a kept swap does not wait behind a running preparation (e.g. the previous selection after a reload)', async () => {
  const kept = fakePrepared({ verified: true })
  let release!: () => void
  let calls = 0
  const host = quickHost().host
  host.prepareSwap = (_i, _o, amountIn) => {
    const p = fakePrepared({ amountIn })
    Object.defineProperty(p, 'ready', { value: new Promise<void>((r) => (release = r)) }) // a long proof
    Object.defineProperty(p, 'state', { get: () => 'preparing' })
    calls++
    return p
  }
  host.restore = async (_t, _side, want) => (want.amount === 5n ? kept : undefined)
  const q = new QuickTrades(host, { tickMs: 0 })
  q.set(MEME, { buy: 7n }) // the page's default size: being proved
  await new Promise((r) => setTimeout(r, 5))
  q.set(MEME, { buy: 5n }) // the size the user had: kept on the device
  await until(() => q.restoredCount > 0)
  assert.equal(q.status(MEME).buy?.state, 'ready')
  assert.equal(calls, 1, 'the first size was being proved meanwhile')
  release()
})
