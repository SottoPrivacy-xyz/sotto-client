/**
 * Rewards task engine (rewards.ts): task completion, USD volume, station math, persistence in an encrypted text store,
 * the Sotto Connect hooks (onAction after a finished action, sotto_rewards behind the balances grant) and that nothing
 * goes to the network.
 *
 *   cd packages/wallet-core && node --import tsx --test test/rewards.test.ts
 */
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData, toFunctionSelector, type Address } from 'viem'

import {
  COUNTED_TASKS, REWARDS_CONFIG, REWARD_TASKS, RewardBook, applyAction, barProgress, claimCalldata, emptyProgress, parseProgress, parseRewardLevel, parseRewardStatus,
  rewardStatus, rewardsConnectMethods, REWARDS_METHOD, REWARDS_USER_ABI, REWARDS_ATTEST_PATH, attestRefusalMessage, parseAttestResult,
  parseRewardAttestation, requestRewardAttestation, stationClaimPhase, stationClaimPhases, CLAIM_STATE, type RewardProgress, type RewardTextStore,
} from '../src/rewards'
import { SottoConnect, type ConnectBackend, type ConnectGrants, type ConnectWallet } from '../src/connect'
import type { DoneAction } from '../src/actions'
import { REWARDS_DISCLOSE_METHOD, RewardClaimError, type RewardDisclosure } from '../src/rewardsProof'
import { EncryptedStore, SottoKeys } from '@sotto/client'
import { MemoryKV } from '../src/kv'

const T0 = 1_700_000_000_000
const run = (acts: DoneAction[], p: RewardProgress = emptyProgress(T0)) => acts.reduce((x, a, i) => applyAction(x, a, T0 + i + 1), p)

// ------------------------------------------------------------------ no network

const realFetch = globalThis.fetch
let fetched: string[] = []
beforeEach(() => {
  fetched = []
  globalThis.fetch = (async (u: unknown) => {
    fetched.push(String(u))
    throw new Error('no network in the rewards engine')
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  assert.deepEqual(fetched, [], 'the rewards engine made a network request')
})

// ------------------------------------------------------------------ tasks and points

test('the config: stations at 100 / 300 / 700 points, unique ids, short titles, volume titles name their target', () => {
  assert.deepEqual([...REWARDS_CONFIG.stations], [100, 300, 700])
  assert.equal(new Set(REWARD_TASKS.map((t) => t.id)).size, REWARD_TASKS.length)
  for (const t of REWARD_TASKS) {
    assert.ok(t.title.length <= 32, `short title: ${t.title}`)
    // only what the site can verify on chain gives points
    assert.equal(t.points > 0, t.verifiable, `${t.id}: points only when verifiable`)
    if (t.unit === 'usd') assert.ok(t.title.includes(`$${t.target}`), `the title names the volume: ${t.title}`)
  }
  const swapVol = REWARD_TASKS.find((t) => t.id === 'swap-volume')!
  assert.ok(swapVol.target >= 200 && swapVol.points === swapVol.target, '1 point per $1, $200 for the main volume task')
  // the ids stored progress refers to are all still there (the unverifiable ones at 0 points)
  assert.deepEqual(REWARD_TASKS.map((t) => t.id), [
    'make-private', 'private-send', 'private-swap', 'withdraw-fresh', 'meme-round', 'order-placed', 'order-filled', 'perps-round', 'hyperevm-send',
    'sotto-connect', 'use-extension', 'swap-volume', 'meme-volume', 'withdraw-volume',
  ])
  assert.deepEqual(REWARD_TASKS.filter((t) => !t.verifiable).map((t) => t.id), ['order-placed', 'order-filled', 'sotto-connect', 'use-extension'])
  assert.deepEqual(COUNTED_TASKS.map((t) => t.id), REWARD_TASKS.filter((t) => t.verifiable).map((t) => t.id))
  // a site-only user (no extension tasks) can still reach station 3, with verifiable tasks only
  const siteOnly = COUNTED_TASKS.filter((t) => t.site !== null).reduce((n, t) => n + t.points, 0)
  assert.ok(siteOnly >= REWARDS_CONFIG.stations[2], `site-only max ${siteOnly}`)
  assert.equal(COUNTED_TASKS.reduce((n, t) => n + t.points, 0), 1025)
})

test('station 1 after one deposit and one private send (two one-off tasks, 100 points)', () => {
  let s = rewardStatus(emptyProgress(T0))
  assert.equal(s.reached, -1)
  assert.equal(s.points, 0)
  assert.equal(barProgress(s), 0)
  const p = run([{ kind: 'shield' }])
  s = rewardStatus(p)
  assert.equal(s.points, 50)
  assert.equal(s.reached, -1)
  s = rewardStatus(run([{ kind: 'send', usd: 3 }], p))
  assert.equal(s.points, 100)
  assert.equal(s.reached, 0)
  assert.deepEqual(s.stations.map((x) => x.reached), [true, false, false])
  assert.ok(Math.abs(barProgress(s) - 100 / 700) < 1e-9)
})

test('volume tasks give points as volume accrues (1 point per $1, capped); one-offs give theirs when done', () => {
  const p = run([
    { kind: 'swap', usd: 40.004 },
    { kind: 'swap', usd: 20 },
    { kind: 'memeBuy', usd: 30 },
    { kind: 'memeSell', usd: 25.5 },
    { kind: 'withdraw', usd: 160, fresh: true },
    { kind: 'withdraw', usd: 500, fresh: false }, // back to an own address: never counts
  ])
  assert.equal(p.c.swapUsd, 60)
  assert.equal(p.c.memeUsd, 55.5)
  assert.equal(p.c.withdrawUsd, 160)
  const s = rewardStatus(p)
  const t = (id: string) => s.tasks.find((x) => x.id === id)!
  assert.deepEqual([t('swap-volume').value, t('swap-volume').points, t('swap-volume').done], [60, 60, false])
  assert.deepEqual([t('meme-volume').value, t('meme-volume').points], [55.5, 55])
  assert.deepEqual([t('withdraw-volume').value, t('withdraw-volume').points, t('withdraw-volume').done], [100, 100, true]) // capped
  assert.equal(t('private-swap').points, 100)
  assert.equal(t('meme-round').points, 100) // a buy and a sell
  assert.equal(t('withdraw-fresh').points, 100)
  assert.equal(s.points, 60 + 55 + 100 + 100 + 100 + 100)
  assert.equal(s.reached, 1) // 515 >= 300
  // a missing or bad USD value counts the action, adds no volume
  const q = run([{ kind: 'swap' }, { kind: 'swap', usd: Number.NaN }, { kind: 'swap', usd: -5 }])
  assert.equal(q.c.swap, 3)
  assert.equal(q.c.swapUsd, 0)
})

test('pairs: a meme round needs a buy AND a sell, a perps round an open AND a close', () => {
  let s = rewardStatus(run([{ kind: 'memeBuy', usd: 1 }, { kind: 'memeBuy', usd: 1 }, { kind: 'perpsFund', usd: 100 }, { kind: 'perpsOpen' }]))
  assert.equal(s.tasks.find((t) => t.id === 'meme-round')!.done, false)
  assert.equal(s.tasks.find((t) => t.id === 'perps-round')!.done, false)
  s = rewardStatus(run([{ kind: 'memeBuy', usd: 1 }, { kind: 'memeSell', usd: 1 }, { kind: 'perpsOpen' }, { kind: 'perpsClose' }]))
  assert.equal(s.tasks.find((t) => t.id === 'meme-round')!.done, true)
  assert.equal(s.tasks.find((t) => t.id === 'perps-round')!.done, true)
})

test('station 3 takes real use: every one-off a site user can do and ~$200 of volume', () => {
  const all: DoneAction[] = [
    { kind: 'shield' }, { kind: 'send', usd: 1 }, { kind: 'swap', usd: 100 }, { kind: 'memeBuy', usd: 25 }, { kind: 'memeSell', usd: 25 },
    { kind: 'withdraw', usd: 50, fresh: true }, { kind: 'orderPlaced' }, { kind: 'orderFilled' }, { kind: 'perpsOpen' }, { kind: 'perpsClose' },
  ]
  const s = rewardStatus(run(all))
  // 50 + 50 + 100 + 100 + 100 + 125 one-offs, $100 + $50 + $50 of volume; orders give nothing
  assert.equal(s.points, 725)
  assert.equal(s.reached, 2)
  assert.equal(barProgress(s), 1)
  // without the volume the one-offs alone stay below station 3
  const oneOffs = rewardStatus(run(all.map((a) => ('usd' in a ? { ...a, usd: 0 } : a)) as DoneAction[]))
  assert.ok(oneOffs.points < 700, `one-offs only: ${oneOffs.points}`)
  // without perps: all the volume tasks are needed ($400)
  const noPerps = rewardStatus(run(all.filter((a) => a.kind !== 'perpsOpen' && a.kind !== 'perpsClose')))
  assert.ok(noPerps.points < 700, `no perps: ${noPerps.points}`)
})

test('tasks without an on-chain trace give no points: orders, the connection, using the extension', () => {
  const p = applyAction(emptyProgress(T0), { kind: 'swap', usd: 1 }, T0, { extension: true })
  assert.equal(rewardStatus(p).tasks.find((t) => t.id === 'use-extension')!.done, true)
  assert.equal(rewardStatus(p).tasks.find((t) => t.id === 'use-extension')!.points, 0)
  const q = run([{ kind: 'connect' }, { kind: 'hyperEvm', usd: 5 }, { kind: 'orderPlaced' }, { kind: 'orderFilled' }])
  const s = rewardStatus(q)
  assert.equal(s.tasks.find((t) => t.id === 'sotto-connect')!.done, true)
  assert.equal(s.tasks.find((t) => t.id === 'hyperevm-send')!.done, true)
  assert.equal(s.tasks.find((t) => t.id === 'use-extension')!.done, false)
  assert.equal(s.points, 100, 'the HyperEVM send only')
})

test('a done task stays done (sticky), even if a later version raises the target', () => {
  const p = run([{ kind: 'swap', usd: 210 }])
  assert.equal(typeof p.done['swap-volume'], 'number')
  const raised = { ...p, c: { ...p.c, swapUsd: 10 } }
  const t = rewardStatus(raised).tasks.find((x) => x.id === 'swap-volume')!
  assert.deepEqual([t.done, t.points], [true, 200])
})

test('parseProgress: damaged or foreign records start over; unknown task ids and junk counters are dropped', () => {
  assert.deepEqual(parseProgress('not json', T0), emptyProgress(T0))
  assert.deepEqual(parseProgress({ v: 2 }, T0), emptyProgress(T0))
  const p = parseProgress(JSON.stringify({ v: 1, since: 5, c: { swapUsd: 12.5, send: 'x', extra: 9, shield: -1 }, done: { 'swap-volume': 7, nope: 1 } }), T0)
  assert.equal(p.since, 5)
  assert.equal(p.c.swapUsd, 12.5)
  assert.equal(p.c.send, 0)
  assert.equal(p.c.shield, 0)
  assert.ok(!('extra' in p.c))
  assert.deepEqual(p.done, { 'swap-volume': 7 })
})

test('parseRewardStatus accepts what rewardStatus makes, refuses anything else', () => {
  const s = rewardStatus(run([{ kind: 'shield' }, { kind: 'send' }]))
  assert.deepEqual(parseRewardStatus(JSON.parse(JSON.stringify(s))), s)
  assert.equal(parseRewardStatus(null), null)
  assert.equal(parseRewardStatus({ v: 1 }), null)
})

// ------------------------------------------------------------------ persistence

const memStore = (): RewardTextStore & { value: string | null; writes: number } => {
  const s = { value: null as string | null, writes: 0, get: async () => s.value, set: async (v: string) => { s.value = v; s.writes++ } }
  return s
}

test('RewardBook: the first read starts tracking; actions persist; concurrent records all count', async () => {
  let now = T0
  const store = memStore()
  const book = new RewardBook(store, () => now)
  const first = await book.read()
  assert.equal(first.since, T0)
  assert.ok(store.value)
  now += 10
  await Promise.all([book.record({ kind: 'swap', usd: 10 }), book.record({ kind: 'swap', usd: 15 }), book.record({ kind: 'shield' })])
  const again = new RewardBook(store, () => now + 1) // another tab / a worker restart reads the same record
  const p = await again.read()
  assert.equal(p.since, T0)
  assert.equal(p.c.swap, 2)
  assert.equal(p.c.swapUsd, 25)
  assert.equal(p.c.shield, 1)
  assert.equal((await again.status()).points, 25 + 100 + 50) // $25 of swaps, the first swap, the deposit
})

test('RewardBook: a failing store loses the count, never throws into the action', async () => {
  const book = new RewardBook({ get: async () => null, set: async () => { throw new Error('disk full') } })
  assert.equal(await book.record({ kind: 'shield' }), null)
})

test('the record is encrypted at rest in the site wallet store: no counter, task id or number in the clear', async () => {
  const kv = new MemoryKV()
  const raw = {
    get: async (k: string) => (await kv.get<string>(k)) ?? null,
    set: (k: string, v: string) => kv.set(k, v),
    delete: (k: string) => kv.remove(k),
  }
  const keys = new SottoKeys(new Uint8Array(32).fill(7))
  const enc = new EncryptedStore(raw, keys)
  const book = new RewardBook({ get: () => enc.get('rewards.v1'), set: (v) => enc.set('rewards.v1', v) }, () => T0)
  await book.record({ kind: 'swap', usd: 77 })
  // the values are ciphertext (the record's name is a namespaced key, like the wallet's activity and orders records)
  const dump = JSON.stringify([...kv.data.values()])
  for (const s of ['swap', 'swapUsd', 'since', 'done', 'shield', 'Usd']) assert.ok(!dump.includes(s), `"${s}" readable at rest`)
  assert.equal((await new RewardBook({ get: () => enc.get('rewards.v1'), set: (v) => enc.set('rewards.v1', v) }).read()).c.swapUsd, 77)
  // another wallet's viewing key has its own namespace: it never sees this record
  const other = new EncryptedStore(raw, new SottoKeys(new Uint8Array(32).fill(9)))
  assert.equal(await other.get('rewards.v1'), null)
})

test('V3: the per-station view (claims(user)) and its phases; 4 = claimed in an earlier pool', () => {
  assert.equal(toFunctionSelector(REWARDS_USER_ABI.find((x) => x.type === 'function' && x.name === 'claims')!), toFunctionSelector('claims(address)'))
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(stationClaimPhase), ['none', 'queued', 'paid', 'owed', 'earlier', 'none'])
  assert.equal(CLAIM_STATE.claimedEarlier, 4)
  // V3: each station on its own
  assert.deepEqual(stationClaimPhases({ claims: [2, 0, 4], claimedLevel: [true, 2], claimState: [2, 0, 0] }), ['paid', 'none', 'earlier'])
  // V2 (before the switch): one claim per address closes the other stations
  assert.deepEqual(stationClaimPhases({ claims: null, claimedLevel: [true, 1], claimState: [0, 1, 0] }), ['closed', 'queued', 'closed'])
  assert.deepEqual(stationClaimPhases({ claims: null, claimedLevel: [false, 0], claimState: [0, 0, 0] }), ['none', 'none', 'none'])
})

test('points never depend on the pool or on claims: the book has no pool, and counting goes on after every station is reached', async () => {
  // the record is one value per wallet / account (the stores name it without any contract address); switching the live
  // pool (V2 -> V3) changes nothing the book reads or writes
  let now = T0
  const store = memStore()
  const book = new RewardBook(store, () => now)
  await book.record({ kind: 'swap', usd: 200 })
  for (const k of ['shield', 'send', 'memeBuy', 'memeSell', 'orderPlaced', 'orderFilled', 'perpsOpen', 'perpsClose'] as const) await book.record({ kind: k } as DoneAction)
  await book.record({ kind: 'withdraw', fresh: true, usd: 100 })
  const before = await book.status()
  assert.equal(before.reached, 2, 'all three stations reached')
  const saved = store.value
  // "a pool-address change": a new book over the same store (what a reload with another `rewards` address does)
  now += 1_000
  const after = new RewardBook(store, () => now)
  assert.deepEqual(await after.status(), before)
  assert.equal(store.value, saved, 'reading wrote nothing')
  // and it keeps counting past the top station
  await after.record({ kind: 'memeBuy', usd: 50 })
  assert.ok((await after.status()).points > before.points)
  assert.ok(!(store.value ?? '').includes('0x'), 'no address in the record')
})

const SIG = `0x${'ab'.repeat(65)}` as const

test('claim calldata (V2: level, deadline, signature) and level parsing', () => {
  const data = claimCalldata({ level: 2, deadline: 1_800_000_000n, signature: SIG })
  const decoded = decodeFunctionData({ abi: REWARDS_USER_ABI, data })
  assert.equal(decoded.functionName, 'claim')
  assert.deepEqual(decoded.args, [2, 1_800_000_000n, SIG])
  assert.equal(data.slice(0, 10), toFunctionSelector('claim(uint8,uint256,bytes)'))
  assert.equal(parseRewardLevel(1), 1)
  assert.throws(() => parseRewardLevel(3))
  assert.throws(() => parseRewardLevel('1'))
})

test('attestation params from an account call are checked', () => {
  assert.deepEqual(parseRewardAttestation({ level: 1, deadline: '1800000000', signature: SIG }), { level: 1, deadline: 1_800_000_000n, signature: SIG })
  assert.equal(parseRewardAttestation({ level: 0, deadline: 1_800_000_000, signature: SIG }).deadline, 1_800_000_000n)
  assert.throws(() => parseRewardAttestation({ level: 1, deadline: '-1', signature: SIG }))
  assert.throws(() => parseRewardAttestation({ level: 1, deadline: '1800000000', signature: '0x1234' }))
  assert.throws(() => parseRewardAttestation({ level: 1, signature: SIG }))
  assert.throws(() => parseRewardAttestation({ level: 5, deadline: '1', signature: SIG }))
})

const NUMS = { heldCents: 0, requiredCents: 0, points: 0, requiredPoints: 0 }
const DISCLOSURE: RewardDisclosure = { v: 1, chainId: 99901, vault: '0x00000000000000000000000000000000000000Bb', claimant: '0x00000000000000000000000000000000000000aA', held: [], actions: [] }

test('refusal messages say plainly what is missing', () => {
  assert.equal(
    attestRefusalMessage({ ...NUMS, level: 1, reason: 'low-held', heldCents: 4_099, requiredCents: 60_000 }),
    'Hold $600 in your private balance; you hold $40.',
  )
  assert.equal(attestRefusalMessage({ ...NUMS, level: 2, reason: 'low-held', requiredCents: 10_000 }), 'Hold $100 in your private balance; you hold $0.')
  assert.equal(
    attestRefusalMessage({ ...NUMS, level: 2, reason: 'low-points', points: 450, requiredPoints: 700, missing: ['perps-round', 'withdraw-volume'] }),
    'Station 3 needs 700 points from private actions Sotto can check; yours count 450. Not verified yet: Fund perps and bring it back, Withdrawals: $100.',
  )
  assert.match(
    attestRefusalMessage({ ...NUMS, level: 2, reason: 'low-points', missing: ['make-private', 'private-send', 'private-swap', 'withdraw-fresh', 'meme-round', 'swap-volume'] }),
    /Not verified yet: Make funds private, Send privately, Swap privately, Withdraw to a fresh address and 2 more\.$/,
  )
  assert.match(attestRefusalMessage({ ...NUMS, level: 0, reason: 'bound' }), /another address\. Each can back one address only\.$/)
  assert.equal(attestRefusalMessage({ ...NUMS, level: 0, reason: 'claimed' }), 'This address has already claimed station 1.')
  assert.equal(attestRefusalMessage({ ...NUMS, level: 2, reason: 'claimed' }), 'This address has already claimed station 3.')
})

const fakeFetch = (status: number, body: unknown, seen?: { url?: string; init?: RequestInit }) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    if (seen) Object.assign(seen, { url: String(url), init })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

test('requestRewardAttestation: signed, refused, server error, garbage', async () => {
  const seen: { url?: string; init?: RequestInit } = {}
  const ok = await requestRewardAttestation(
    'https://sottoprivacy.xyz',
    '0x00000000000000000000000000000000000000aa',
    2,
    { turnstileToken: 'tok', disclosure: DISCLOSURE, fetchImpl: fakeFetch(200, { data: { ok: true, level: 2, deadline: '1800000000', signature: SIG, heldCents: 62_000, requiredCents: 60_000, points: 720, requiredPoints: 700 } }, seen) },
  )
  assert.equal(seen.url, `https://sottoprivacy.xyz${REWARDS_ATTEST_PATH}`)
  assert.equal(seen.init?.method, 'POST')
  // the address, the level, the human-check token and the wallet's disclosure (its own local points never)
  assert.deepEqual(JSON.parse(String(seen.init?.body)), { address: '0x00000000000000000000000000000000000000aa', level: 2, turnstileToken: 'tok', disclosure: DISCLOSURE })
  assert.deepEqual(ok, { level: 2, deadline: 1_800_000_000n, signature: SIG, heldCents: 62_000, requiredCents: 60_000, points: 720, requiredPoints: 700 })

  await assert.rejects(
    requestRewardAttestation('', '0x00000000000000000000000000000000000000aa', 1, { fetchImpl: fakeFetch(200, { data: { ok: false, level: 1, reason: 'low-held', heldCents: 4_000, requiredCents: 60_000, points: 0, requiredPoints: 300, missing: [], message: 'ignored' } }) }),
    (e: Error & { reason?: string }) => e.message === 'Hold $600 in your private balance; you hold $40.' && e.reason === 'low-held',
  )
  await assert.rejects(
    requestRewardAttestation('', '0x00000000000000000000000000000000000000aa', 2, { fetchImpl: fakeFetch(200, { data: { ok: false, level: 2, reason: 'low-points', heldCents: 70_000, requiredCents: 60_000, points: 450, requiredPoints: 700, missing: ['perps-round', 'not-a-task'], message: 'ignored' } }) }),
    (e: Error & { missing?: string[] }) => e.message.endsWith('Not verified yet: Fund perps and bring it back.') && e.missing?.length === 1,
  )
  await assert.rejects(
    requestRewardAttestation('', '0x00000000000000000000000000000000000000aa', 1, { fetchImpl: fakeFetch(503, { error: { code: 'unavailable', message: 'The claim check is not available right now.' } }) }),
    /The claim check is not available right now\./,
  )
  await assert.rejects(requestRewardAttestation('', '0x00000000000000000000000000000000000000aa', 1, { fetchImpl: fakeFetch(200, { data: { ok: true, level: 1 } }) }), /unexpected/)
  // an answer for another level than asked is refused
  await assert.rejects(
    requestRewardAttestation('', '0x00000000000000000000000000000000000000aa', 1, { fetchImpl: fakeFetch(200, { data: { ok: true, level: 2, deadline: '1', signature: SIG, ...NUMS } }) }),
    /unexpected/,
  )
  assert.equal(parseAttestResult({ ok: true, level: 3, deadline: '1', signature: SIG, ...NUMS }), null)
  // the old answer shape (deposits only) is not taken
  assert.equal(parseAttestResult({ ok: false, level: 1, reason: 'low-deposit', depositedCents: 1, requiredCents: 2 }), null)
})

// ------------------------------------------------------------------ Sotto Connect hooks

const SITE = 'https://sottoprivacy.xyz'
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const USDC = '0xb88339CB7199b77E23DB6E890353E22632Ba630f' as Address
const MEME = '0x1111111111111111111111111111111111111111' as Address
const E18 = 10n ** 18n

function setup(shared = true) {
  const grants: ConnectGrants = {}
  const actions: DoneAction[] = []
  const store = memStore()
  const book = new RewardBook(store, () => T0)
  const wallet: ConnectWallet = {
    ticketsAvailable: true,
    balances: async () => [{ token: MEME, symbol: 'MEME', decimals: 18, balance: 1000n * E18 }],
    quote: async (tin, _tout, amountIn) => ({ amountOut: tin === WHYPE ? amountIn * 1000n : amountIn / 1000n, route: 'pool', amountIn }),
    fee: async () => 10n ** 15n,
    swap: async () => ({ hash: '0xswap', viaTicket: false }),
    buyFast: async () => ({ hash: '0xbuy', viaTicket: true }),
    sellFast: async () => ({ hash: '0xsell', viaTicket: true }),
    tickets: async () => [],
    warmTickets: async () => {},
    prepareExternalDeposit: async (_t, amount) => ({ method: 'shield', vault: '0x00000000000000000000000000000000000000aa', notes: [{ amount, notePubkey: 1n, blinding: 2n, encryptedOutput: '0x00' }] }),
  }
  let onDone: () => void = () => {}
  const b: ConnectBackend = {
    unlocked: () => true,
    ensureUnlocked: async () => {},
    grants: () => grants,
    saveGrants: async () => {},
    approve: async (_o, kind) => (kind === 'sottoConnect' ? { balancesShared: shared } : true) as never,
    publicAddress: () => '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    grantAccount: async () => {},
    revokeAccounts: async () => {},
    network: async () => ({ chainId: 31337, name: 'Local', whype: WHYPE, usdc: USDC }),
    wallet: () => wallet,
    perps: () => { throw new Error('no perps') },
    tokenInfo: async (_c, t) => (t === USDC ? { symbol: 'USDC', decimals: 6 } : { symbol: 'X', decimals: 18 }),
    provisionTickets: () => {},
    run: (fn) => fn(),
    emit: () => {},
    now: () => T0,
    onAction: (_o, a) => {
      actions.push(a)
      void book.record(a).then(() => onDone())
    },
  }
  const c = new SottoConnect(b, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  const disclosed: { origin: string; claimant: Address; requiredCents: number; check?: boolean }[] = []
  b.extraMethods = rewardsConnectMethods({
    book: () => book,
    takeDepositPrepared: (o) => c.takeDepositPrepared(o),
    disclose: async (origin, o) => {
      disclosed.push({ origin, ...o })
      if (o.requiredCents > 1_000_000 && !o.check) throw new RewardClaimError('Hold $10,001 in your private balance; you hold $5.')
      return { ...DISCLOSURE, claimant: o.claimant }
    },
  })
  // WHYPE at $40 (cached, as the perps mid would give it)
  ;(c.pricer as unknown as { cache: Map<string, { ppu: number; at: number }> }).cache.set(`31337:${WHYPE.toLowerCase()}`, { ppu: 40 / 1e18, at: T0 })
  const settled = () => new Promise<void>((r) => { onDone = r })
  return { c, b, actions, book, settled, disclosed, req: (m: string, p?: unknown) => c.handle(SITE, { method: m, params: p }) }
}

test('sotto_rewardsDisclose: the official site only, connected with the balance shared; checked params; a wallet-side refusal is a plain sentence', async () => {
  const claimant = '0x00000000000000000000000000000000000000aa'
  let x = setup(false)
  await assert.rejects(() => x.req(REWARDS_DISCLOSE_METHOD, { claimant, requiredCents: 1 }), (e: { code?: number }) => e.code === 4100)
  await x.req('sotto_connect', { wantBalances: false })
  await assert.rejects(() => x.req(REWARDS_DISCLOSE_METHOD, { claimant, requiredCents: 1 }), (e: { code?: number }) => e.code === 4100, 'not without the balance shared')
  x = setup()
  await x.req('sotto_connect', { wantBalances: true })
  await assert.rejects(() => x.c.handle('https://evil.example', { method: REWARDS_DISCLOSE_METHOD, params: { claimant, requiredCents: 1 } }), (e: { code?: number }) => e.code === 4100)
  assert.equal(x.disclosed.length, 0, 'nothing built for anyone else')
  const d = (await x.req(REWARDS_DISCLOSE_METHOD, { claimant, requiredCents: 60_000 })) as RewardDisclosure
  assert.equal(d.claimant, '0x00000000000000000000000000000000000000AA')
  assert.deepEqual(x.disclosed, [{ origin: SITE, claimant: '0x00000000000000000000000000000000000000AA', requiredCents: 60_000 }])
  for (const p of [{ claimant: 'nope', requiredCents: 1 }, { claimant, requiredCents: -1 }, { claimant, requiredCents: 1.5 }, { claimant }]) {
    await assert.rejects(() => x.req(REWARDS_DISCLOSE_METHOD, p), (e: { code?: number }) => e.code === -32602, JSON.stringify(p))
  }
  await assert.rejects(() => x.req(REWARDS_DISCLOSE_METHOD, { claimant, requiredCents: 1_000_001 }), (e: { code?: number; message?: string }) => e.code === -32602 && /^Hold \$10,001/.test(e.message ?? ''))
  // a check before claiming: the flag reaches the wallet (it then proves what it holds instead of refusing); only `true`
  await x.req(REWARDS_DISCLOSE_METHOD, { claimant, requiredCents: 1_000_001, check: true })
  assert.deepEqual(x.disclosed.at(-1), { origin: SITE, claimant: '0x00000000000000000000000000000000000000AA', requiredCents: 1_000_001, check: true })
  for (const check of [false, 'yes', 1]) {
    await assert.rejects(() => x.req(REWARDS_DISCLOSE_METHOD, { claimant, requiredCents: 1, check }), (e: { code?: number }) => e.code === -32602, String(check))
  }
  // a wallet that cannot build it says so (4200)
  x.b.extraMethods = rewardsConnectMethods({ book: () => x.book, takeDepositPrepared: () => false })
  await assert.rejects(() => x.req(REWARDS_DISCLOSE_METHOD, { claimant, requiredCents: 1 }), (e: { code?: number }) => e.code === 4200)
})

test('Sotto Connect: a swap into a meme (no session), a quick buy and a quick sell reach onAction as meme trades with their USD value', async () => {
  const x = setup()
  let wait = x.settled()
  await x.req('sotto_connect', { wantBalances: true })
  await wait
  // the connect approval itself is an action ("Connect with Sotto Connect")
  assert.deepEqual(x.actions.shift(), { kind: 'connect' })
  wait = x.settled()
  await x.req('sotto_swap', { tokenIn: WHYPE, tokenOut: MEME, amountIn: (2n * E18).toString() })
  await wait
  // a plain swap of HYPE into a meme (the Onchain terminal without a trading session) is a meme buy too
  assert.deepEqual(x.actions[0], { kind: 'memeBuy', usd: 80 })
  await x.req('sotto_startSession', { maxSpendUsd: 1000, ttlSec: 600, kinds: ['ticket'] })
  wait = x.settled()
  await x.req('sotto_ticket', { side: 'buy', token: MEME, amountIn: (E18 / 2n).toString() })
  await wait
  assert.deepEqual(x.actions[1], { kind: 'memeBuy', usd: 20 })
  wait = x.settled()
  await x.req('sotto_ticket', { side: 'sell', token: MEME, fractionBps: 5000 }) // half of 1000 MEME = 0.5 WHYPE = $20
  await wait
  assert.equal(x.actions[2].kind, 'memeSell')
  assert.ok(Math.abs(((x.actions[2] as { usd?: number }).usd ?? 0) - 20 / 0.997) < 1e-6)
  const s = (await x.req(REWARDS_METHOD)) as ReturnType<typeof rewardStatus>
  assert.equal(s.tasks.find((t) => t.id === 'swap-volume')!.value, 0)
  assert.equal(s.tasks.find((t) => t.id === 'meme-volume')!.value, 100)
  assert.equal(s.tasks.find((t) => t.id === 'meme-round')!.done, true)
})

test('sotto_rewards: only for a connected site that shares the private balance', async () => {
  const x = setup(false)
  await assert.rejects(() => x.req(REWARDS_METHOD), (e: { code?: number }) => e.code === 4100)
  await x.req('sotto_connect', { wantBalances: false })
  await assert.rejects(() => x.req(REWARDS_METHOD), (e: { code?: number }) => e.code === 4100)
  await assert.rejects(() => x.c.handle('https://evil.example', { method: REWARDS_METHOD }), (e: { code?: number }) => e.code === 4100)
})

test('a deposit from another wallet counts once, and only after this site prepared it', async () => {
  const x = setup()
  await x.req('sotto_connect', { wantBalances: true })
  let s = (await x.req(REWARDS_METHOD, { deposited: true })) as ReturnType<typeof rewardStatus>
  assert.equal(s.tasks.find((t) => t.id === 'make-private')!.done, false, 'no deposit was prepared')
  await x.req('sotto_prepareDeposit', { token: USDC, amount: '5000000' })
  s = (await x.req(REWARDS_METHOD, { deposited: true })) as ReturnType<typeof rewardStatus>
  assert.equal(s.tasks.find((t) => t.id === 'make-private')!.done, true)
  assert.equal((await x.book.read()).c.shield, 1)
  await x.req(REWARDS_METHOD, { deposited: true })
  assert.equal((await x.book.read()).c.shield, 1, 'the same prepare counts once')
  await assert.rejects(() => x.req(REWARDS_METHOD, { deposited: 'yes' }))
})

test('without onAction / extraMethods (the feature not built in) nothing changes: sotto_rewards is unsupported', async () => {
  const x = setup()
  const bare = new SottoConnect({ ...(x.c as unknown as { b: ConnectBackend }).b, extraMethods: undefined, onAction: undefined }, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  await assert.rejects(() => bare.handle(SITE, { method: REWARDS_METHOD }), (e: { code?: number }) => e.code === 4200)
})

test('swapKind: HYPE into a token outside the built-in list is a meme buy, the reverse a meme sell, anything else a swap', async () => {
  const { swapKind } = await import('../src/actions')
  const dep = { WHYPE: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81', USDC: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' }
  const meme = '0x4aF512645A5468aA89652e993ee4C9bA62739012'
  const kHYPE = '0x248888D396A546A69A188f3Deb476964e581E9d0'
  assert.equal(swapKind(99901, dep, dep.WHYPE, meme), 'memeBuy')
  assert.equal(swapKind(99901, dep, meme.toLowerCase(), dep.WHYPE.toLowerCase()), 'memeSell')
  assert.equal(swapKind(99901, dep, dep.WHYPE, dep.USDC), 'swap')
  assert.equal(swapKind(99901, dep, kHYPE, dep.WHYPE), 'swap')
  assert.equal(swapKind(99901, dep, dep.USDC, meme), 'swap')
  assert.equal(swapKind(99901, null, dep.WHYPE, meme), 'swap')
})
