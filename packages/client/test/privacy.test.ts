import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SottoKeys, Note, assetOf, IndexerClient, RelayerClient, INDEXER_PAGE, defaultPrivacyConfig, splitStandard, randomDelayMs,
  checkWithdrawal, PrivacyQueue, MemoryStore, EncryptedStore,
} from '../src'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice'))
const bob = new SottoKeys(seed('bob'))
const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as const
const WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81' as const
const cfg = defaultPrivacyConfig({ WHYPE, USDC })
const usdc = (x: number) => BigInt(x) * 1_000_000n

// ------------------------------------------------------------------ a fake indexer that records every request

function fakeIndexer(leaves: number, nullifiers: string[]) {
  const requests: { url: string; method: string; body?: unknown }[] = []
  const f = (async (input: any, init?: any) => {
    const url = String(input)
    requests.push({ url, method: init?.method ?? 'GET', body: init?.body })
    const u = new URL(url)
    const from = Number(u.searchParams.get('from') ?? 0)
    assert.equal(from % INDEXER_PAGE, 0, 'pages are requested aligned')
    if (u.pathname.endsWith('/commitments')) {
      const rows = []
      for (let i = from; i < Math.min(leaves, from + INDEXER_PAGE); i++) rows.push({ index: i, commitment: '0x' + i.toString(16).padStart(64, '0'), encryptedOutput: '0x' })
      return new Response(JSON.stringify({ from, page: INDEXER_PAGE, complete: rows.length === INDEXER_PAGE, commitments: rows }))
    }
    if (u.pathname.endsWith('/nullifiers')) {
      const rows = nullifiers.slice(from, from + INDEXER_PAGE).map((n, k) => ({ seq: from + k, nullifier: n, block: 1, tx: '0xabc' }))
      return new Response(JSON.stringify({ from, page: INDEXER_PAGE, complete: rows.length === INDEXER_PAGE, nullifiers: rows }))
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  return { f, requests }
}

test('spent checks download all nullifiers and never send ours', async () => {
  const all = Array.from({ length: 2500 }, (_, i) => '0x' + (i + 1).toString(16).padStart(64, '0'))
  const { f, requests } = fakeIndexer(0, all)
  const ix = new IndexerClient('http://indexer', { fetch: f })
  const mine = [all[7], all[2400], '0x' + 'ff'.repeat(32)]
  assert.deepEqual(await ix.spent('0xVault', mine), [true, true, false])
  const spends = await ix.nullifierSpends('0xVault', mine)
  assert.equal(spends[0]?.tx, '0xabc')
  assert.equal(spends[2], null)
  for (const r of requests) {
    assert.equal(r.method, 'GET', 'no POST of nullifiers')
    assert.equal(r.body, undefined)
    for (const n of mine) assert.ok(!r.url.toLowerCase().includes(n.slice(2, 20)), 'a nullifier left the client')
  }
  // incremental: the second check only fetches the tail page
  const before = requests.length
  await ix.spent('0xVault', mine)
  assert.equal(requests.length - before, 1)
})

test('commitments: aligned pages, rows before `from` dropped locally', async () => {
  const { f, requests } = fakeIndexer(2345, [])
  const ix = new IndexerClient('http://indexer', { fetch: f })
  const rows = await ix.commitments('0xVault', 1500)
  assert.equal(rows.length, 845)
  assert.equal(rows[0].index, 1500)
  assert.ok(requests.every((r) => /from=(0|1000|2000)$/.test(r.url)))
})

test('relayer fee table is used for WHYPE / USDC (no per-token quote)', async () => {
  const urls: string[] = []
  const f = (async (input: any) => {
    urls.push(String(input))
    return new Response(JSON.stringify({
      relayer: '0x0000000000000000000000000000000000000001', vault: '0x0000000000000000000000000000000000000002', chainId: 1, validForSeconds: 60,
      fees: { transfer: { [WHYPE]: '1500000000000000', [USDC]: '50000' }, withdraw: {}, swap: {} },
    }))
  }) as typeof fetch
  const r = new RelayerClient('http://relayer', { fetch: f })
  assert.equal((await r.quoteVault(WHYPE.toLowerCase(), 'transfer')).fee, '1500000000000000')
  assert.equal((await r.quoteVault(USDC, 'transfer')).fee, '50000')
  assert.ok(urls.every((u) => u.endsWith('/v1/vault/fees')), 'only the shared table was requested')
  assert.equal(urls.length, 1, 'cached')
})

test('live stream parser (fetch-based SSE, works without EventSource)', async () => {
  const body = 'retry: 2000\nevent: hello\ndata: {"syncedBlock":"5"}\n\n: keep-alive\n\nevent: update\ndata: {"syncedBlock":"6","commitments":[{"pool":"0xv","index":0,"commitment":"0x1","encryptedOutput":"0x"}]}\n\n'
  const f = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close() } }))) as typeof fetch
  const got: string[] = []
  const ix = new IndexerClient('http://indexer', { fetch: f })
  await new Promise<void>((done) => {
    const s = ix.stream((u, ev) => {
      got.push(`${ev}:${u.syncedBlock}`)
      if (got.length === 2) { s.close(); done() }
    }, { retryMs: 10 })
  })
  assert.deepEqual(got, ['hello:5', 'update:6'])
})

// ------------------------------------------------------------------ standard amounts, delays, warnings

test('standard amounts: split, remainder', () => {
  const s = splitStandard(cfg, USDC, usdc(12_345))
  assert.deepEqual(s.parts.map((p) => Number(p / 1_000_000n)), [5000, 5000, 1000, 1000, 100, 100, 100, 10, 10, 10, 10])
  assert.equal(s.remainder, usdc(5))
  assert.ok(s.standardized)
  const w = splitStandard(cfg, WHYPE, 16_700000000000000000n) // 16.7 WHYPE
  assert.deepEqual(w.parts.map((p) => Number(p) / 1e18), [10, 5, 1, 0.5])
  assert.equal(w.remainder, 200000000000000000n)
  const meme = splitStandard(cfg, '0x000000000000000000000000000000000000dEaD', 123n)
  assert.equal(meme.standardized, false)
  assert.equal(meme.remainder, 123n)
})

test('random delays stay inside the window and after the deposit', () => {
  const w = { minMs: 3_600_000, maxMs: 86_400_000 }
  for (let i = 0; i < 200; i++) {
    const d = randomDelayMs(w, 0)
    assert.ok(d >= w.minMs && d <= w.maxMs)
  }
  assert.ok(randomDelayMs({ minMs: 0, maxMs: 10 }, 0, 50_000) >= 50_000, 'never before notBefore')
})

test('privacy warnings for a withdrawal', () => {
  const depositor = '0x00000000000000000000000000000000000000aa' as const
  const now = Date.now()
  const ws = checkWithdrawal(cfg, {
    token: USDC, amount: usdc(1000), recipient: depositor, publicDeposits: 3, when: now,
    deposits: [{ token: USDC, amount: usdc(1000).toString(), from: depositor, time: now - 600_000 }],
  })
  const codes = ws.map((w) => w.code).sort()
  assert.deepEqual(codes, ['AMOUNT_MATCHES_DEPOSIT', 'LOW_ANONYMITY', 'TIMING_NEAR_DEPOSIT', 'WITHDRAW_TO_DEPOSITOR'])
  assert.equal(checkWithdrawal(cfg, { token: USDC, amount: usdc(7), deposits: [], publicDeposits: 500 })[0].code, 'NON_STANDARD_AMOUNT')
})

// ------------------------------------------------------------------ client-side queue

test('privacy queue: encrypted on the device, run when due, cancel, retry', async () => {
  const raw = new MemoryStore()
  const q = new PrivacyQueue(new EncryptedStore(raw, alice))
  const [a, b] = await q.add([
    { kind: 'withdraw', token: USDC, amount: '1000', notBefore: 1_000, group: 'g1' },
    { kind: 'withdraw', token: USDC, amount: '2000', notBefore: 5_000, group: 'g1' },
  ])
  // nothing readable in the underlying storage, and keys do not name the account
  const dump = JSON.stringify([...(raw as any).m.entries()])
  // (the amount is looked for as a JSON value: a bare "2000" can occur by chance inside random hex ciphertext)
  assert.ok(!dump.includes('withdraw') && !dump.includes(USDC.slice(2)) && !dump.includes('"2000"'))
  assert.equal(await q.nextDueAt(), 1_000)
  const sent: string[] = []
  const ran = await q.runDue({ withdraw: async (i) => { sent.push(i.amount); return '0xhash' } }, 2_000)
  assert.equal(ran.length, 1)
  assert.deepEqual(sent, ['1000'])
  assert.equal(await q.cancel('g1'), 1, 'the waiting part of the request is cancelled')
  const list = await q.list()
  assert.equal(list.find((i) => i.id === a.id)?.status, 'done')
  assert.equal(list.find((i) => i.id === b.id)?.status, 'cancelled')
  // another account cannot read this account's queue
  assert.equal(await new PrivacyQueue(new EncryptedStore(raw, bob)).nextDueAt(), null)
  // failures are retried later, then marked failed
  const [c] = await q.add([{ kind: 'withdraw', token: USDC, amount: '3', notBefore: 0 }])
  for (let k = 0; k < 3; k++) await q.runDue({ withdraw: async () => { throw new Error('relayer down') } }, Number.MAX_SAFE_INTEGER)
  assert.equal((await q.list()).find((i) => i.id === c.id)?.status, 'failed')
})

// ------------------------------------------------------------------ constant ciphertext size

test('every encrypted vault output has the same length (relayer ENC_OUTPUT_BYTES = 1224)', () => {
  const asset = assetOf(USDC)
  const lens = new Set([
    new Note({ amount: 5n, owner: alice, asset }).encrypt().length,
    new Note({ amount: 10n ** 30n, recipient: bob.address, asset }).encrypt().length,
    new Note({ asset }).encrypt().length, // dummy output
    new Note({ amount: 0n, owner: alice, keyIndex: 77, asset: assetOf(WHYPE) }).encrypt().length,
  ])
  assert.equal(lens.size, 1)
  assert.equal(([...lens][0] - 2) / 2, 1224)
})
