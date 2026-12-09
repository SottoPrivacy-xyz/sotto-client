/**
 * Sends that are put on record before they are relayed (SendOptions.beforeRelay), what became of them (spendOutcome), and
 * the view-only reading of received notes (incoming.ts). Mocked relayer, indexer and RPC; nothing is sent.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'
import { IndexerClient, SottoKeys, MAIN_KEY_INDEX, Note, assetOf, incomingNoteKeys, openIncomingNote, pqKeySeedOf, vaultAbi, encodePaymentLink, type RelayedSpend, type Route, type SpendFingerprints } from '../src'
import { mockVault, seed, E18, GWEI, LAUNCHPAD, MEME, RELAYER, TICKET_ADAPTER, TX_HASH, USDC, VAULT, WHYPE, relayerFee } from './mockVault'

const bob = new SottoKeys(seed('bob'))
const BOB = encodePaymentLink(bob.address, { withKey: true })
const H = (x: string) => `0x${x.repeat(32)}` as Hex
const fees = () => ({ transfer: { [WHYPE]: relayerFee('transfer', GWEI) } })
const wallet = (o: Parameters<typeof mockVault>[0] = {}) => mockVault({ notes: [{ amount: 100_000_000n, token: USDC }, { amount: E18, token: WHYPE }], env: { fees: fees() }, ...o })

const log = (eventName: 'NewNullifier' | 'NewCommitment', v: Hex, address: string = VAULT) => ({
  address, topics: encodeEventTopics({ abi: vaultAbi, eventName } as any) as string[],
  data: eventName === 'NewNullifier' ? encodeAbiParameters([{ type: 'bytes32' }], [v]) : encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes' }], [v, 0n, '0x']),
})

test('beforeRelay: awaited with the real fingerprints after the proof and before anything reaches the relayer', async () => {
  const { w, env } = wallet()
  const seen: SpendFingerprints[] = []
  const r = await w.sendTimed(USDC, BOB, 5_000_000n, {
    beforeRelay: async (a) => {
      await new Promise((x) => setTimeout(x, 10))
      assert.equal(env.submitted.length, 0)
      seen.push(a)
    },
  })
  assert.equal(r.hash, TX_HASH)
  assert.equal(seen.length, 1)
  const p = env.submitted[0].body.proof
  assert.deepEqual([seen[0].nullifiers, seen[0].commitments], [p.inputNullifiers, p.outputCommitments])
})

test('beforeRelay that throws calls the send off: nothing submitted, the notes are free, the next send works', async () => {
  const { w, env } = wallet()
  // not even a message that reads like a refusal starts another try
  for (const why of ['called off', 'called off: Invalid merkle root']) await assert.rejects(w.sendTimed(USDC, BOB, 5_000_000n, { beforeRelay: async () => { throw new Error(why) } }), /called off/)
  assert.equal(env.proofs, 2)
  assert.equal(env.submitted.length, 0)
  await w.send(USDC, BOB, 5_000_000n)
  assert.equal(env.submitted.length, 1)
})

test('a stale proof is made again: every submitted proof was announced', async () => {
  const { w, env } = wallet()
  env.submitErrorOnce = { status: 400, body: { error: 'Invalid merkle root' } }
  const seen: SpendFingerprints[] = []
  await w.sendTimed(USDC, BOB, 5_000_000n, { beforeRelay: async (a) => void seen.push(a) })
  assert.deepEqual(seen.map((a) => a.commitments), env.submitted.map((x) => x.body.proof.outputCommitments))
  assert.equal(seen.length, 2)
  assert.equal(seen[0].nullifiers.some((n) => seen[1].nullifiers.includes(n)), true, 'the same note: at most one can land')
})

test('noVisibleFee: without a private HYPE note the send is refused instead of naming the token', async () => {
  const { w, env } = mockVault({ notes: [{ amount: 100_000_000n, token: USDC }], env: { fees: { transfer: { [WHYPE]: 1n, [USDC]: 1_000n } } } })
  await assert.rejects(w.sendTimed(USDC, BOB, 5_000_000n, { noVisibleFee: true, background: true }), (e: any) => e.code === 'FEE_TOKEN_VISIBLE')
  assert.equal(env.submitted.length, 0)
})

const nullifiersOf = (x: { body: any }) => x.body.proof.inputNullifiers as Hex[]
const many = [{ amount: 100_000_000n, token: USDC }, { amount: 90_000_000n, token: USDC }, { amount: 80_000_000n, token: USDC }, { amount: E18, token: WHYPE }, { amount: 2n * E18, token: WHYPE }]

test('conflictWith: a retry spends a note of every earlier transaction, also one the relayer just refused', async () => {
  const { w, env } = wallet({ notes: many })
  env.submitError = { status: 400, body: { error: 'refused: these notes are already being relayed' } }
  const beforeRelay = async () => {}
  await assert.rejects(w.sendTimed(USDC, BOB, 5_000_000n, { beforeRelay }))
  const first = env.submitted.map(nullifiersOf)
  env.submitError = undefined
  // the plain wallet goes on with other notes (that is right for a send nobody counts)
  await w.sendTimed(USDC, BOB, 5_000_000n)
  const plain = nullifiersOf(env.submitted.at(-1)!)
  assert.equal(first[0].some((n) => plain.includes(n)), false)
  await w.sendTimed(USDC, BOB, 5_000_000n, { beforeRelay, conflictWith: first })
  const retry = nullifiersOf(env.submitted.at(-1)!)
  for (const f of first) assert.ok(f.some((n) => retry.includes(n)))
})

test('conflictWith: the shared note may be the gas note; two notes are used when the amount needs them', async () => {
  const { w, env } = wallet({ notes: many })
  await w.sendTimed(USDC, BOB, 185_000_000n)
  env.submitted.length = 0
  const m = wallet({ notes: many })
  m.env.submitError = { status: 400, body: { error: 'simulation failed' } }
  await assert.rejects(m.w.sendTimed(USDC, BOB, 5_000_000n, { beforeRelay: async () => {} }))
  const all = nullifiersOf(m.env.submitted[0])
  const { notes } = await (m.w as any).allNotes({ cached: true })
  const hyp = notes.filter((n: Note) => n.asset === assetOf(WHYPE)).map((n: Note) => `0x${n.nullifier.toString(16).padStart(64, '0')}`)
  const gas = all.filter((n) => hyp.includes(n))
  assert.equal(gas.length, 1)
  m.env.submitError = undefined
  // only the gas note is common to the earlier ones; the amount needs two notes
  await m.w.sendTimed(USDC, BOB, 185_000_000n, { conflictWith: [gas] })
  assert.ok(nullifiersOf(m.env.submitted.at(-1)!).includes(gas[0]))
})

test('conflictWith: when no note can be shared nothing is sent', async () => {
  const { w, env } = wallet({ notes: many })
  await assert.rejects(w.sendTimed(USDC, BOB, 5_000_000n, { conflictWith: [[H('11'), H('12')]] }), (e: any) => e.code === 'EARLIER_NOTES_BUSY')
  assert.equal(env.submitted.length, 0)
})

const lpAbi = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
const route = (tokenIn: Address, tokenOut: Address, amountIn: bigint): Route => ({
  venue: 'montra', description: 'test launchpad', tokenIn, tokenOut, amountIn, amountOut: 10n * E18,
  build: (minOut, recipient, deadline) => ({ target: LAUNCHPAD, callData: encodeFunctionData({ abi: lpAbi, functionName: 'swapExactIn', args: [MEME, tokenIn === WHYPE, amountIn, minOut, recipient, deadline] }), nativeIn: tokenIn === WHYPE, nativeOut: tokenIn !== WHYPE, usePermit2: false }),
})

test('onRelay: what every trade spends and was quoted, right before it is submitted: direct, prepared and ticket; throwing calls it off', async () => {
  const { w, env } = mockVault({
    notes: [...[1n, 2n, 3n].map((x) => ({ amount: x * 2n * 10n ** 16n, token: WHYPE })), ...[1n, 2n, 3n, 4n].map(() => ({ amount: E18 / 10n + relayerFee('ticket', GWEI), token: WHYPE })), ...[1n, 2n, 3n].map((x) => ({ amount: x * 100n * E18, token: MEME }))],
    deployment: { launchpad: LAUNCHPAD, ticketSwapAdapter: TICKET_ADAPTER }, env: { fees: { swap: { [WHYPE]: relayerFee('swap', GWEI) }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) }, ticket: { [WHYPE]: relayerFee('ticket', GWEI) } } }, options: { quick: { tickMs: 0 } },
  })
  ;(w as any).quoteRoutes = async (i: Address, o: Address, x: bigint) => [route(i, o, x)]
  const seen: (RelayedSpend & { at: number })[] = []
  w.onRelay = (e) => void seen.push({ ...e, at: env.submitted.length })
  const check = (what: string) => {
    const s = seen.at(-1)!
    const sent = env.submitted.at(-1)!
    assert.equal(s.at, env.submitted.length - 1, `${what}: before the submission`)
    assert.ok(s.op, what)
    assert.equal(s.quotedOut, 10n * E18, what)
    assert.ok(s.nullifiers.length > 0 && s.nullifiers.every((n) => nullifiersOf(sent).includes(n)), what)
  }
  await w.swap(MEME, WHYPE, E18)
  check('direct')
  const p = w.prepareSwap(MEME, WHYPE, E18)
  await p.ready
  await p.submit()
  check('prepared')
  ;(w.tickets as any).oldEnough = () => true
  for (let i = 0; i < 4 && !(await w.tickets.list()).some((t: any) => t.kind === 'buy' && t.status === 'ready'); i++) await w.tickets.provision()
  const t = (await w.tickets.list()).find((x: any) => x.kind === 'buy' && x.status === 'ready')
  assert.ok(t, 'a ticket is ready')
  const r = await w.buyFast(MEME, t!.amount)
  assert.equal(r.path, 'ticket')
  assert.equal(env.submitted.at(-1)!.path, '/v1/vault/ticket')
  check('ticket')
  const n = env.submitted.length
  w.onRelay = () => {
    throw new Error('closed')
  }
  await assert.rejects(w.swap(MEME, WHYPE, 2n * E18), /closed/)
  assert.equal(env.submitted.length, n)
  assert.ok(!(await (w as any).openActions.list()).some((x: any) => x.amounts.includes(String(2n * E18))), 'what was called off is not on record')
})

test('IndexerClient timeoutMs: an indexer that never answers (or stops in the body) is an error; without it nothing changes', async () => {
  const never = (async () => new Promise(() => {})) as unknown as typeof fetch
  const half = (async () => ({ ok: true, json: () => new Promise(() => {}) })) as unknown as typeof fetch
  for (const fetch of [never, half]) await assert.rejects(new IndexerClient('http://idx', { fetch, timeoutMs: 20 }).commitmentsPage(VAULT, 0), /timeout/)
  let init: any
  const ok = (async (_u: string, i: any) => ((init = i), new Response('{"tokens":[]}'))) as unknown as typeof fetch
  await new IndexerClient('http://idx', { fetch: ok }).tokens()
  assert.deepEqual(init, { headers: {} })
  assert.deepEqual(await new IndexerClient('http://idx', { fetch: ok, timeoutMs: 1_000 }).tokens(), [])
})

const a = { nullifiers: [H('a1'), H('a2'), H('a3')], commitments: [H('c1'), H('c2'), H('c3')] }

test('spendOutcome: landed and dead only from a receipt of the own RPC; nothing spent = open', async () => {
  const { w, env } = wallet()
  env.receipt = null
  assert.deepEqual(await w.spendOutcome(a), { status: 'open' })
  // spent: the transaction is named by the indexer and read from the own RPC
  const spend = (tx: string | undefined) => ((w as any).indexer as IndexerClient).markSpentLocally(VAULT, [a.nullifiers[1]], 7, tx)
  spend(TX_HASH)
  await assert.rejects(w.spendOutcome(a), 'no receipt: not decided')
  env.receipt = { status: 'success', blockNumber: 7n, logs: [log('NewNullifier', a.nullifiers[1]), log('NewCommitment', a.commitments[0])] }
  assert.deepEqual(await w.spendOutcome(a), { status: 'landed', hash: TX_HASH, blockNumber: 7 })
  env.receipt.logs = [log('NewNullifier', a.nullifiers[1]), log('NewCommitment', H('99'))]
  assert.deepEqual(await w.spendOutcome(a), { status: 'dead' })
  // events of another contract prove nothing
  env.receipt.logs = [log('NewNullifier', a.nullifiers[1], RELAYER), log('NewCommitment', a.commitments[0], RELAYER)]
  await assert.rejects(w.spendOutcome(a), /did not spend this note/)
  env.receipt.logs = [log('NewNullifier', H('77'))]
  await assert.rejects(w.spendOutcome(a), /did not spend this note/)
  env.receipt = { status: 'reverted', blockNumber: 7n, logs: [] }
  await assert.rejects(w.spendOutcome(a), /did not spend this note/)
})

test('spendOutcome with a hash: found before the indexer knows it; a reverted one is open (anyone may submit it again)', async () => {
  const { w, env } = wallet()
  env.receipt = { status: 'success', blockNumber: 9n, logs: [log('NewNullifier', a.nullifiers[0]), log('NewCommitment', a.commitments[2])] }
  assert.deepEqual(await w.spendOutcome({ ...a, hash: TX_HASH }), { status: 'landed', hash: TX_HASH, blockNumber: 9 })
  env.receipt = { status: 'reverted', blockNumber: 9n, logs: [] }
  assert.deepEqual(await w.spendOutcome({ ...a, hash: TX_HASH }), { status: 'open' })
})

test('spentBy: rows restored from a device cache have no transaction: their page is read again', async () => {
  const rows = [{ seq: 0, nullifier: H('01'), block: 1, tx: H('e1') }, { seq: 1, nullifier: H('02'), block: 2, tx: H('e2') }]
  const asked: string[] = []
  const ix = new IndexerClient('http://idx', {
    fetch: (async (u: string) => {
      asked.push(String(u))
      const from = Number(new URL(String(u)).searchParams.get('from'))
      return new Response(JSON.stringify({ nullifiers: rows.filter((r) => r.seq >= from), complete: false }))
    }) as unknown as typeof fetch,
  })
  ix.restoreNullifiers(VAULT, [H('01'), H('02')])
  assert.equal(await ix.spentBy(VAULT, [H('03')]), null)
  assert.deepEqual(await ix.spentBy(VAULT, [H('03'), H('02')]), { nullifier: H('02'), tx: H('e2') })
  assert.ok(asked.every((u) => u.endsWith('from=0')), 'whole pages only: no nullifier is ever named')
})

test('commitmentsPage: the rest of the aligned page', async () => {
  const asked: string[] = []
  const ix = new IndexerClient('http://idx', {
    fetch: (async (u: string) => (asked.push(String(u)), new Response(JSON.stringify({ commitments: [1000, 1001, 1002].map((index) => ({ index, commitment: '0x1', encryptedOutput: '0x' })), complete: false })))) as unknown as typeof fetch,
  })
  const p = await ix.commitmentsPage(VAULT, 1001)
  assert.deepEqual([p.rows.map((r) => r.index), p.complete], [[1001, 1002], false])
  assert.ok(asked[0].endsWith('from=1000'))
})

test('incoming notes: opened with view-only keys when owner, amount, token and commitment agree; own notes are not', () => {
  const k = incomingNoteKeys(bob.address, bob.viewingKey, pqKeySeedOf(bob))!
  const alice = new SottoKeys(seed('alice'))
  assert.equal(incomingNoteKeys(alice.address, bob.viewingKey, pqKeySeedOf(bob)), null)
  assert.equal(incomingNoteKeys(bob.address, alice.viewingKey, pqKeySeedOf(bob)), null)
  assert.equal(incomingNoteKeys(bob.address, bob.viewingKey, pqKeySeedOf(alice)), null)
  const note = new Note({ recipient: bob.address, amount: 5n, asset: assetOf(USDC) })
  assert.deepEqual(openIncomingNote(k, note.encrypt(), note.commitment), { token: USDC, amount: 5n })
  assert.equal(openIncomingNote(k, note.encrypt(), note.commitment + 1n), null)
  assert.equal(openIncomingNote(k, '0x1234', note.commitment), null)
  assert.equal(openIncomingNote(k, 'nonsense', note.commitment), null)
  for (const n of [
    new Note({ owner: bob, amount: 5n, asset: assetOf(USDC) }), new Note({ owner: bob, amount: 5n, asset: assetOf(USDC), keyIndex: 3 }), new Note({ recipient: alice.address, amount: 5n, asset: assetOf(USDC) }),
    new Note({ recipient: bob.address, amount: 0n, asset: assetOf(USDC) }), new Note({ recipient: bob.address, amount: 5n, asset: 0n }), new Note({ recipient: bob.address, amount: 5n, asset: assetOf(USDC), keyIndex: MAIN_KEY_INDEX - 1 }),
    new Note({ recipient: { ...bob.address, notePubkey: alice.notePubkey }, amount: 5n, asset: assetOf(USDC) }), new Note({ recipient: bob.address, amount: 5n }),
  ]) assert.equal(openIncomingNote(k, n.encrypt(), n.commitment), null)
})
