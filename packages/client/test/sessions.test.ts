import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeAbiParameters, getAddress } from 'viem'
import {
  SottoKeys, accountsFromMnemonic, deriveSessionAccount, sweepNoteSecrets, nextSessionIndex, recoveryIndexes,
  planSessionFunding, dueFundings, sessionFundingAdapterData, sessionFundingWithdraw, pickSession, recordTrade,
  sessionWarnings, planSweep, sweepDone, encryptSessionStore, decryptSessionStore, SESSION_DEFAULTS, type SessionRecord, type Rng,
} from '../src'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice'))
const bob = new SottoKeys(seed('bob'))
const E18 = 10n ** 18n
const WHYPE = getAddress('0x000000000000000000000000000000000000e3e3')
const MEME = getAddress('0x000000000000000000000000000000000000b0b0')
const OTHER = getAddress('0x000000000000000000000000000000000000c0c0')
const VAULT = getAddress('0x0000000000000000000000000000000000000a17')
const ADAPTER = getAddress('0x000000000000000000000000000000000000f0f0')
const H = 3600

/** deterministic rng for tests */
function lcg(s = 42): Rng {
  let x = s
  return () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
}
const ses = (p: Partial<SessionRecord> & { index: number }): SessionRecord => ({
  address: deriveSessionAccount(alice, p.index).address, status: 'ready', amount: E18, fundAt: 0, trades: 0, ...p,
})

test('session keys: deterministic, per index, not the public EVM key', () => {
  const words = 'test test test test test test test test test test test junk'
  const { evm, keys } = accountsFromMnemonic(words)
  const s0 = deriveSessionAccount(keys, 0)
  assert.equal(s0.address, deriveSessionAccount(keys, 0).address)
  assert.notEqual(s0.address, deriveSessionAccount(keys, 1).address)
  assert.notEqual(s0.address, evm.address)
  assert.notEqual(s0.address, deriveSessionAccount(bob, 0).address)
  const sw = sweepNoteSecrets(alice, 3, 0)
  assert.deepEqual(sw, sweepNoteSecrets(alice, 3, 0))
  assert.notEqual(sw.blinding, sweepNoteSecrets(alice, 3, 1).blinding)
  assert.ok(sw.blinding < 2n ** 248n && sw.keyIndex < 0xfffffff0)
  assert.equal(sw.notePubkey, alice.pubkeyFor(sw.keyIndex))
})

test('indexes are never reused; recovery scans a gap', () => {
  assert.equal(nextSessionIndex([]), 0)
  assert.equal(nextSessionIndex([ses({ index: 4, status: 'closed' }), ses({ index: 1 })]), 5)
  assert.equal(recoveryIndexes(4, 3).length, 8)
})

test('funding plan: pool size, standard amounts, random spaced times, away from own activity', () => {
  const now = 1_000_000
  const busy = [now + 2 * H, now + 6 * H]
  const plan = planSessionFunding({ keys: alice, sessions: [], nowSec: now, freeBalance: 100n * E18, busyTimesSec: busy, rng: lcg() })
  assert.equal(plan.length, SESSION_DEFAULTS.poolSize)
  const times = plan.map((s) => s.fundAt).sort((a, b) => a - b)
  for (const s of plan) {
    assert.ok(SESSION_DEFAULTS.amounts.includes(s.amount))
    assert.ok(s.fundAt >= now + SESSION_DEFAULTS.fundDelayMinSec)
    for (const b of busy) assert.ok(Math.abs(s.fundAt - b) >= SESSION_DEFAULTS.quietWindowSec, 'inside a quiet window')
    assert.equal(s.address, deriveSessionAccount(alice, s.index).address)
    assert.equal(s.status, 'planned')
  }
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= SESSION_DEFAULTS.minSpacingSec)
  assert.deepEqual(plan.map((s) => s.index), [0, 1, 2])
  // pool already full -> nothing; balance too small -> nothing
  assert.equal(planSessionFunding({ keys: alice, sessions: plan, nowSec: now, freeBalance: 100n * E18, rng: lcg() }).length, 0)
  assert.equal(planSessionFunding({ keys: alice, sessions: [], nowSec: now, freeBalance: E18 / 2n, rng: lcg() }).length, 0)
  // balance for one 1-HYPE session only
  const one = planSessionFunding({ keys: alice, sessions: [], nowSec: now, freeBalance: E18 + 1n, rng: lcg() })
  assert.deepEqual(one.map((s) => s.amount), [E18])
  // due
  assert.equal(dueFundings(plan, now).length, 0)
  assert.equal(dueFundings(plan, now + 30 * H).length, 3)
})

test('funding goes through SessionFundingAdapter as native HYPE to the session address', () => {
  const s = ses({ index: 2, status: 'planned', amount: 2n * E18 })
  const w = sessionFundingWithdraw(s, ADAPTER)
  assert.equal(w.recipient, ADAPTER)
  assert.equal(w.amount, 2n * E18)
  assert.equal(decodeAbiParameters([{ type: 'address' }], sessionFundingAdapterData(s.address))[0], s.address)
})

test('pickSession: old enough, smallest sufficient amount', () => {
  const now = 100 * H
  const ss = [
    ses({ index: 0, amount: 5n * E18, fundedAt: now - 10 * H }),
    ses({ index: 1, amount: E18, fundedAt: now - 10 * H }),
    ses({ index: 2, amount: 2n * E18, fundedAt: now - 1 * H }), // too young
    ses({ index: 3, amount: 2n * E18, fundedAt: now - 3 * H }),
  ]
  assert.equal(pickSession(ss, now)?.index, 1)
  assert.equal(pickSession(ss, now, 2n * E18)?.index, 3)
  assert.equal(pickSession(ss, now, 6n * E18), null)
})

test('one session trades one token', () => {
  let s = ses({ index: 0, fundedAt: 0 })
  s = recordTrade(s, MEME, 10)
  assert.equal(s.status, 'active')
  assert.equal(s.token, MEME)
  s = recordTrade(s, MEME, 20)
  assert.equal(s.trades, 2)
  assert.throws(() => recordTrade(s, OTHER, 30), /one token/)
  assert.throws(() => recordTrade({ ...s, status: 'closed' }, MEME, 30))
})

test('warnings: young, long, many trades, idle', () => {
  assert.deepEqual(sessionWarnings(ses({ index: 0, fundedAt: 0 }), 600).map((w) => w.code), ['too-young'])
  const active = ses({ index: 0, status: 'active', fundedAt: 0, firstTradeAt: 0, trades: 7 })
  const w = sessionWarnings(active, 20 * 60)
  assert.deepEqual(w.map((x) => x.code), ['long-session', 'many-trades'])
  assert.equal((w[0] as any).severe, false)
  assert.equal((sessionWarnings(active, 2 * H)[0] as any).severe, true)
  assert.deepEqual(sessionWarnings(ses({ index: 0, fundedAt: 0 }), 8 * 24 * H).map((x) => x.code), ['idle-funded'])
})

test('sweep: everything back into the vault, never a transfer', () => {
  const gasPrice = 10n ** 9n
  const base = { whype: WHYPE, vault: VAULT, gasPrice }
  // 1. only native left: wrap all but the gas of the steps, approve + shield WHYPE
  let p = planSweep({ ...base, native: 3n * E18, balances: [] })
  assert.deepEqual(p.steps.map((s) => s.type), ['wrap', 'approve', 'shield'])
  const wrap = p.steps[0] as any
  assert.equal(wrap.amount + p.gasReserve, 3n * E18)
  assert.ok(p.gasReserve > 0n && p.gasReserve < E18 / 100n)
  assert.ok(!p.again)
  // 2. a token the vault does not accept: sell first, then plan again
  p = planSweep({ ...base, native: E18, balances: [{ token: MEME, amount: 500n, shieldable: false, sellable: true }] })
  assert.deepEqual(p.steps.map((s) => s.type), ['sell'])
  assert.ok(p.again)
  // 3. a token the vault accepts: shield it as is, then the HYPE
  p = planSweep({ ...base, native: E18, balances: [{ token: MEME, amount: 500n, shieldable: true, sellable: true }], nextNoteK: 4 })
  assert.deepEqual(p.steps.map((s) => s.type), ['approve', 'shield', 'wrap', 'approve', 'shield'])
  assert.deepEqual(p.steps.filter((s) => s.type === 'shield').map((s) => (s as any).noteK), [4, 5])
  // 4. WHYPE held as ERC-20 is shielded together with the wrapped HYPE
  p = planSweep({ ...base, native: E18, balances: [{ token: WHYPE, amount: 7n, shieldable: true, sellable: false }] })
  const sh = p.steps.find((s) => s.type === 'shield') as any
  assert.equal(sh.amount, 7n + (p.steps[0] as any).amount)
  // 5. dust: not even the gas of a wrap + shield
  p = planSweep({ ...base, native: 1000n, balances: [] })
  assert.equal(p.steps.length, 0)
  assert.equal(p.stranded[0].token, 'native')
  assert.ok(sweepDone(p))
  // 6. unsellable, unshieldable token is reported, never sent anywhere
  p = planSweep({ ...base, native: E18, balances: [{ token: OTHER, amount: 9n, shieldable: false, sellable: false }] })
  assert.equal(p.stranded[0].token, OTHER)
  // invariant: no step pays anyone but the vault
  for (const n of [0n, E18, 50n * E18]) {
    const q = planSweep({ ...base, native: n, balances: [{ token: MEME, amount: 5n, shieldable: true, sellable: true }] })
    for (const s of q.steps) {
      assert.ok(['sell', 'approve', 'shield', 'wrap'].includes(s.type))
      if (s.type === 'approve') assert.equal(s.spender, VAULT)
    }
  }
})

test('encrypted session store round trip', () => {
  const ss = [ses({ index: 0, amount: 5n * E18, fundedAt: 9 }), ses({ index: 1, status: 'closed' })]
  const blob = encryptSessionStore(alice, ss)
  assert.deepEqual(decryptSessionStore(alice, blob), ss)
  assert.throws(() => decryptSessionStore(bob, blob))
})
