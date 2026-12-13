/**
 * The rewards claim's disclosure (src/rewardsProof.ts): a REAL holding proof made with the vault circuit, bound to the
 * claimant, that verifies with the public inputs in the vault contract's order; the notes' openings reproduce the
 * proof's nullifiers (and nothing else does); the JSON round trip and the strict parser; which notes and transactions
 * the wallet picks. The site's checks against the chain: apps/web/test/rewards/proof.test.ts.
 *
 *   cd packages/wallet-core && node --import tsx --test test/rewardsProof.test.ts
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import type { Address, Hex } from 'viem'
import {
  SottoKeys, Note, assetOf, buildVaultTransaction, buildVaultTree, getHonkProver, releaseHonkProvers, vaultArtifactFiles, ZERO_VALUE,
} from '@sotto/client'

import {
  DisclosureError, MAX_DEPOSIT_ACTIONS, MAX_DISCLOSED_ACTIONS, MAX_HELD_PROOFS, actionCandidates, buildRewardDisclosure, centsOf, disclosureBytes, hashExtData, hex32,
  noteCommitment, noteNullifier, parseDisclosure, pickActions, pickHeld, pricedTokens, vaultDisclosureSource,
  type ActionHistoryEntry, type DisclosureRecord, type DisclosureSource, type RewardDisclosure,
} from '../src/rewardsProof'
import { RewardClaimError } from '../src/rewards'

const artifacts = vaultArtifactFiles(resolve(import.meta.dirname, '../../circuits/artifacts/noir'))
after(() => releaseHonkProvers())

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice-rewards'))
const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as Address
const WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81' as Address
const MEME = '0xE0C15c16540E7a2E5f32E1deEdec5277A1448dD4' as Address
const VAULT = '0x1529da6884eF79aA8C585D91170c289931371aFc' as Address
const CLAIMANT = '0x1111111111111111111111111111111111111111' as Address
const ZERO = '0x0000000000000000000000000000000000000000'
const usdc = (d: number) => BigInt(Math.round(d * 1e6))

/** alice's notes in one tree: $450 + $200 USDC (keys 1, 2), 1 WHYPE, a meme */
const a = new Note({ amount: usdc(450), owner: alice, keyIndex: 1, asset: assetOf(USDC), index: 0 })
const b = new Note({ amount: usdc(200), owner: alice, keyIndex: 2, asset: assetOf(USDC), index: 1 })
const h = new Note({ amount: 10n ** 18n, owner: alice, keyIndex: 3, asset: assetOf(WHYPE), index: 2 })
const m = new Note({ amount: 10n ** 24n, owner: alice, keyIndex: 4, asset: assetOf(MEME), index: 3 })
const leaves = [a.commitment, b.commitment, h.commitment, m.commitment, ZERO_VALUE]

const rec = (note: Note, o: Partial<DisclosureRecord> = {}): DisclosureRecord => ({ note, createdTx: null, createdBlock: null, spent: false, spentTx: null, spentBlock: null, ...o })
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex

/** the wallet side, as VaultWalletAdapter.core gives it (noteHistory, proveHolding) with the real prover */
function source(records: DisclosureRecord[], proved: Address[] = []): DisclosureSource {
  return vaultDisclosureSource(
    {
      noteHistory: async () => records,
      proveHolding: async (notes, bind) => {
        proved.push(bind)
        const list = notes as Note[]
        const total = list.reduce((s, n) => s + n.amount, 0n)
        const asset = list[0].asset!
        const token = `0x${asset.toString(16).padStart(40, '0')}` as Address
        const t = await buildVaultTransaction({
          tree: buildVaultTree(leaves), token, inputs: list, outputs: [new Note({ owner: alice, amount: total, asset })],
          recipient: bind, owner: alice, artifacts, priority: 'click',
        })
        return { args: t.args, extData: t.extData }
      },
    },
    { chainId: 99901, private: { deployment: { vault: VAULT, USDC, WHYPE } } },
    async (token, amount) => (token.toLowerCase() === WHYPE.toLowerCase() ? (Number(amount) / 1e18) * 40 : undefined),
  )
}

test('a real holding proof: bound to the claimant, moves nothing, verifies in the contract order; openings give its nullifiers', { timeout: 600_000 }, async () => {
  const proved: Address[] = []
  const d = await buildRewardDisclosure(source([rec(a), rec(b), rec(h), rec(m)], proved), { claimant: CLAIMANT, requiredCents: 60_000 })
  assert.equal(d.held.length, 1, 'the $450 + $200 pair covers $600 (+5 %)')
  assert.deepEqual(proved, [CLAIMANT])
  const p = d.held[0]
  assert.equal(p.extData.recipient, CLAIMANT)
  for (const k of ['extAmount', 'fee', 'gasFee'] as const) assert.equal(p.extData[k], '0', k)
  for (const k of ['token', 'gasToken', 'relayer'] as const) assert.equal(p.extData[k], ZERO, k)
  assert.equal(p.extData.adapterData, '0x')
  assert.equal(p.args.publicAmount, '0')
  assert.equal(hex32(hashExtData(p.extData)), p.args.extDataHash.toLowerCase())
  assert.equal(BigInt(p.args.root), BigInt(buildVaultTree(leaves).root))
  // every shown note: its commitment, and its nullifier from the opening is the proof's (the key never leaves)
  assert.deepEqual(p.notes.map((n) => n.index), [0, 1])
  for (const [i, n] of p.notes.entries()) {
    assert.equal(noteCommitment(n), [a, b][i].commitment)
    // (the builder may order the inputs its own way: the site looks for each nullifier among the proof's)
    assert.ok(p.args.inputNullifiers.map((x) => x.toLowerCase()).includes(hex32(noteNullifier(n)!)), `note ${i}`)
    assert.equal(noteNullifier(n), [a, b][i].nullifier)
  }
  assert.ok(!JSON.stringify(d).includes(alice.privkeyFor(1).toString(16)), 'no private key in the disclosure')
  // a forged opening (another secret term, another blinding) gives another nullifier: it cannot claim the proof
  assert.notEqual(noteNullifier({ ...p.notes[0], nullifierOpening: hex32(12345n) }), a.nullifier)
  assert.notEqual(noteNullifier({ ...p.notes[0], blinding: hex32(1n) }), a.nullifier)

  // the proof verifies with the public inputs as SottoVault.verifyProof builds them
  const prover = await getHonkProver(artifacts)
  const pub = [
    p.args.root, hex32(BigInt(p.args.publicAmount)), hex32(BigInt(p.extData.token)), hex32(BigInt(p.extData.gasFee)), hex32(BigInt(p.extData.gasToken)),
    p.args.extDataHash, ...p.args.inputNullifiers, ...p.args.outputCommitments,
  ]
  const proof = Uint8Array.from(Buffer.from(p.args.proof.slice(2), 'hex'))
  assert.equal(await prover.verify({ proof, publicInputs: pub }), true)
  // bound: the same proof for another recipient (another extData hash) does not verify
  const other = hashExtData({ ...p.extData, recipient: '0x2222222222222222222222222222222222222222' })
  assert.equal(await prover.verify({ proof, publicInputs: pub.map((x, i) => (i === 5 ? hex32(other) : x)) }).catch(() => false), false)

  // JSON round trip through the strict parser
  const back = parseDisclosure(JSON.parse(JSON.stringify(d)))
  assert.deepEqual(back, JSON.parse(JSON.stringify(d)))
  assert.ok(disclosureBytes(d) < 64 * 1024, `${disclosureBytes(d)} bytes`)
})

test('the wallet refuses at once when it holds too little (no proof made), and skips spent and $0 notes', async () => {
  const proved: Address[] = []
  await assert.rejects(
    buildRewardDisclosure(source([rec(a), rec(b, { spent: true }), rec(m)], proved), { claimant: CLAIMANT, requiredCents: 60_000 }),
    (e: unknown) => e instanceof RewardClaimError && e.message === 'Hold $600 in your private balance; you hold $450.',
  )
  assert.equal(proved.length, 0)
  // WHYPE priced at the wallet's own HYPE price ($40) to rank it; the meme never
  const groups = await pickHeld(source([]), [rec(a), rec(h), rec(m)], 42_000) // $450 covers $420 + 5 %
  assert.deepEqual(groups.map((g) => g.map((n) => n.index)), [[0]])
  const more = await pickHeld(source([]), [rec(a), rec(h), rec(m)], 48_000)
  assert.deepEqual(more.map((g) => g.map((n) => n.index)), [[0], [2]])
  assert.deepEqual(await pickHeld(source([]), [rec(a)], 0), [], 'nothing to prove for a station without a threshold')
})

test('a check (before claiming) does not refuse when too little is held: it proves what there is, and the actions all the same', async () => {
  const proved: Address[] = []
  const sent = rec(b, { spent: true, spentTx: tx(8), spentBlock: 8 })
  const d = await buildRewardDisclosure(source([rec(a), sent, rec(h), rec(m)], proved), { claimant: CLAIMANT, requiredCents: 60_000, check: true })
  assert.equal(proved.length, 2, 'every priced unspent note is proven (the USDC, the WHYPE), the meme never')
  assert.deepEqual(d.held.flatMap((p) => p.notes.map((n) => n.index)).sort(), [0, 2])
  assert.equal(d.actions.length, 1)
  // nothing held at all: no proof, still a disclosure of the actions
  const none = await buildRewardDisclosure(source([sent], []), { claimant: CLAIMANT, requiredCents: 60_000, check: true })
  assert.deepEqual(none.held, [])
  assert.equal(none.actions.length, 1)
  // the same wallet without `check` refuses as before
  await assert.rejects(buildRewardDisclosure(source([rec(a)], []), { claimant: CLAIMANT, requiredCents: 60_000 }), RewardClaimError)
})

test('actions: one note per transaction (a spent one with its opening, else a created one without), newest first, capped', async () => {
  const spentA = rec(a, { spent: true, spentTx: tx(10), spentBlock: 10, createdTx: tx(1), createdBlock: 1 })
  const spentB = rec(b, { spent: true, spentTx: tx(10), spentBlock: 10, createdTx: tx(2), createdBlock: 2 })
  const created = rec(h, { createdTx: tx(3), createdBlock: 3 })
  const acts = await pickActions([spentA, spentB, created])
  const by = new Map(acts.map((x) => [x.tx, x]))
  assert.equal(by.get(tx(10))!.spent.length, 1, 'the spend shows one of its notes')
  assert.ok(by.get(tx(10))!.spent[0].nullifierOpening)
  assert.equal(by.get(tx(3))!.created[0].nullifierOpening, undefined, 'a created note carries no nullifier opening')
  assert.equal(by.get(tx(1))!.created[0].index, 0, 'a deposit that made a note later spent is shown by that note')
  // the cap
  const many = Array.from({ length: 100 }, (_, i) => rec(new Note({ amount: 1n, owner: alice, keyIndex: 10 + i, asset: assetOf(USDC), index: 10 + i }), { spent: true, spentTx: tx(1000 + i), spentBlock: 1000 + i }))
  const capped = await pickActions(many)
  assert.equal(capped.length, MAX_DISCLOSED_ACTIONS)
  assert.equal(capped[0].tx, tx(1099), 'newest first')
})

const BRIDGE = '0x561D7c06069cc069cfd10D9C15D014CbCE0396A5' as Address
const FRESH = '0x3333333333333333333333333333333333333333' as Address
const hypeUsd = async (token: Address, amount: bigint) => (token.toLowerCase() === WHYPE.toLowerCase() ? (Number(amount) / 1e18) * 40 : undefined)

/**
 * A wallet that trades a lot: long ago a deposit, a send, a perps round, a HyperEVM send, a meme round and two
 * withdrawals (one fresh, one back to the claimant); then 200 swaps of $10; then 20 notes sent to it by others.
 * Transaction n is in block n (its hash is tx(n)), so "newest" = the larger hash.
 */
function busyWallet(o: { history?: boolean } = {}) {
  let key = 100
  let block = 1
  const records: DisclosureRecord[] = []
  const history: ActionHistoryEntry[] = []
  const mk = (token: Address, amount: bigint) => new Note({ amount, owner: alice, keyIndex: key, asset: assetOf(token), index: key++ })
  const step = (s: { spend?: Note; make?: Note[]; h?: Omit<ActionHistoryEntry, 'hash'> }) => {
    const b = block++
    const t = tx(b)
    if (s.spend) records.push(rec(s.spend, { spent: true, spentTx: t, spentBlock: b }))
    for (const n of s.make ?? []) records.push(rec(n, { createdTx: t, createdBlock: b }))
    if (s.h && o.history !== false) history.push({ ...s.h, hash: t })
    return t
  }
  const old = {
    deposit: step({ make: [mk(USDC, usdc(1000))], h: { type: 'deposit', token: USDC, amount: usdc(1000).toString() } }),
    send: step({ spend: mk(USDC, usdc(50)), make: [mk(USDC, usdc(40))], h: { type: 'send', token: USDC, amount: usdc(10).toString() } }),
    perpsFund: step({ spend: mk(USDC, usdc(20)), h: { type: 'withdraw', token: USDC, amount: usdc(20).toString(), counterparty: BRIDGE } }),
    perpsReturn: step({ make: [mk(USDC, usdc(19))] }),
    hyperEvm: step({ spend: mk(USDC, usdc(5)), h: { type: 'withdraw', token: USDC, amount: usdc(5).toString(), counterparty: BRIDGE } }),
    memeBuy: step({ spend: mk(WHYPE, 15n * 10n ** 17n), make: [mk(MEME, 5000n)], h: { type: 'swap', token: WHYPE, tokenOut: MEME, amount: (15n * 10n ** 17n).toString() } }),
    memeSell: step({ spend: mk(MEME, 5000n), make: [mk(WHYPE, 15n * 10n ** 17n)], h: { type: 'swap', token: MEME, tokenOut: WHYPE, amount: '5000' } }),
    fresh: step({ spend: mk(USDC, usdc(120)), h: { type: 'withdraw', token: USDC, amount: usdc(120).toString(), counterparty: FRESH } }),
  }
  const self = step({ spend: mk(USDC, usdc(30)), h: { type: 'withdraw', token: USDC, amount: usdc(30).toString(), counterparty: CLAIMANT } })
  const swaps = Array.from({ length: 200 }, () =>
    step({ spend: mk(USDC, usdc(10)), make: [mk(WHYPE, 25n * 10n ** 16n)], h: { type: 'swap', token: USDC, tokenOut: WHYPE, amount: usdc(10).toString() } }))
  const incoming = Array.from({ length: 20 }, () => step({ make: [mk(USDC, usdc(1))] }))
  return { records, history, old, self, swaps, incoming }
}
const pickOf = (w: ReturnType<typeof busyWallet>) =>
  pickActions(w.records, { chainId: 99901, usdc: USDC, whype: WHYPE, perpsBridge: BRIDGE, claimant: CLAIMANT, history: w.history, usd: hypeUsd })

test('actions by task coverage: 200 recent swaps do not push out an old deposit, send, perps round, HyperEVM send, meme round or fresh withdrawal', async () => {
  const w = busyWallet()
  const acts = await pickOf(w)
  const shown = new Set(acts.map((x) => x.tx))
  for (const [what, t] of Object.entries(w.old)) assert.ok(shown.has(t), `${what} is shown`)
  assert.ok(!shown.has(w.self), 'a withdrawal back to the claimant counts for nothing: never shown')
  // volume: $10 swaps until $250 ($200 target + the margin), the newest ones, and no more
  const swaps = acts.filter((x) => w.swaps.includes(x.tx)).map((x) => x.tx)
  assert.deepEqual(swaps, w.swaps.slice(-25).reverse())
  assert.ok(acts.length <= MAX_DISCLOSED_ACTIONS && acts.length < 64, `${acts.length} shown: less than the newest 64`)
  assert.equal(acts.filter((x) => !x.spent.length).length, MAX_DEPOSIT_ACTIONS, 'transactions that only created notes: capped')
  assert.deepEqual(acts.map((x) => x.tx), [...acts.map((x) => x.tx)].sort().reverse(), 'newest first')
  // the old newest-64 rule would have shown none of them
  const newest64 = [...w.incoming.slice(-MAX_DEPOSIT_ACTIONS), ...w.swaps.slice(-(MAX_DISCLOSED_ACTIONS - MAX_DEPOSIT_ACTIONS))]
  for (const t of Object.values(w.old)) assert.ok(!newest64.includes(t))
})

test('actions without local history (another device): a spend of one token that made a note of another is a swap; the first incoming note stands for the deposit', async () => {
  const w = busyWallet({ history: false })
  const c = await actionCandidates(w.records, { chainId: 99901, usdc: USDC, whype: WHYPE, perpsBridge: BRIDGE, claimant: CLAIMANT, usd: hypeUsd })
  const guess = new Map(c.map((x) => [x.tx, x.guess]))
  assert.equal(guess.get(w.swaps[0]), 'swap')
  assert.equal(guess.get(w.old.memeBuy), 'memeBuy')
  assert.equal(guess.get(w.old.memeSell), 'memeSell')
  assert.equal(guess.get(w.old.deposit), 'in')
  assert.equal(guess.get(w.old.fresh), 'unknown')
  assert.equal(c.find((x) => x.tx === w.old.memeSell)!.cents, 6000, 'a meme sell is worth the WHYPE it brought (1.5 HYPE at $40)')
  const acts = await pickActions(w.records, { chainId: 99901, usdc: USDC, whype: WHYPE, claimant: CLAIMANT, usd: hypeUsd })
  const shown = new Set(acts.map((x) => x.tx))
  for (const t of [w.old.deposit, w.old.memeBuy, w.old.memeSell]) assert.ok(shown.has(t))
  // the spends it cannot tell (send, perps funding, HyperEVM send, both withdrawals) are all shown: the site tells
  for (const t of [w.old.send, w.old.perpsFund, w.old.hyperEvm, w.old.fresh, w.self]) assert.ok(shown.has(t))
  assert.equal(acts.filter((x) => w.swaps.includes(x.tx)).length, 25, 'swaps it can tell: to the volume target only')
})

test('the source passes the local history and the perps bridge: buildRewardDisclosure shows by coverage', async () => {
  const w = busyWallet()
  const src = vaultDisclosureSource(
    { noteHistory: async () => w.records, proveHolding: async () => assert.fail('nothing to prove'), localHistory: async () => w.history },
    { chainId: 99901, private: { deployment: { vault: VAULT, USDC, WHYPE, perpsBridge: BRIDGE } } },
    hypeUsd,
  )
  assert.equal(src.perpsBridge, BRIDGE)
  const d = await buildRewardDisclosure(src, { claimant: CLAIMANT, requiredCents: 0 })
  assert.deepEqual(d.actions, await pickOf(w))
})

test('parser: refuses anything a genuine wallet never sends', () => {
  const ok: RewardDisclosure = { v: 1, chainId: 99901, vault: VAULT, claimant: CLAIMANT, held: [], actions: [] }
  const n = { index: 1, amount: '5', pubkey: hex32(3n), blinding: hex32(4n), token: USDC }
  const bad: [unknown, RegExp][] = [
    [null, /not an object/],
    [{ ...ok, v: 2 }, /unknown version/],
    [{ ...ok, chainId: 0 }, /names no chain/],
    [{ ...ok, claimant: 'nope' }, /claimant/],
    [{ ...ok, held: Array(MAX_HELD_PROOFS + 1).fill({}) }, /more than/],
    [{ ...ok, actions: [{ tx: tx(1), spent: [], created: [] }] }, /shows no note/],
    [{ ...ok, actions: [{ tx: tx(1), spent: [n], created: [] }] }, /nullifier opening/],
    [{ ...ok, actions: [{ tx: tx(1), spent: [], created: [{ ...n, nullifierOpening: hex32(1n) }] }] }, /carries no nullifier opening/],
    [{ ...ok, actions: [{ tx: tx(1), spent: [], created: [{ ...n, amount: '0' }] }] }, /empty note/],
    [{ ...ok, actions: [{ tx: tx(1), spent: [], created: [{ ...n, pubkey: `0x${'ff'.repeat(32)}` }] }] }, /field element/],
    [{ ...ok, actions: [{ tx: tx(1), spent: [], created: [n] }, { tx: tx(1), spent: [], created: [n] }] }, /shown twice/],
  ]
  for (const [x, re] of bad) assert.throws(() => parseDisclosure(x), (e: unknown) => e instanceof DisclosureError && re.test((e as Error).message), String(re))
  assert.deepEqual(parseDisclosure(ok), ok)
})

test('prices: USDC $1, WHYPE at the HYPE mid, unknown tokens $0, a missing mid is unknown', () => {
  const t = pricedTokens({ usdc: USDC, whype: WHYPE })
  assert.equal(centsOf(USDC, usdc(12.5), t, null), 1250)
  assert.equal(centsOf(WHYPE, 10n ** 18n, t, { HYPE: 40 }), 4000)
  assert.equal(centsOf(WHYPE, 10n ** 18n, t, null), null)
  assert.equal(centsOf(MEME, 10n ** 30n, t, { HYPE: 40 }), 0)
})
