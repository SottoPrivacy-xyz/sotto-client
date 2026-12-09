/**
 * Option F (prepared quick buy / sell), the refusal handling of prepared swaps (retryReason, refused route skipped,
 * fresh fee table, refused notes avoided), split-off ticket notes held for their tickets, the note order that avoids
 * ticket-sized notes, and the priority prover (a click never waits behind queued background proofs).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem'
import {
  QuickTrades, priorityProver, ticketSizedNote, Note, assetOf, TicketDesk, MemoryStore, SottoKeys, OpTimeline, retryReasonOf,
  type Route, type TicketDeskHost, type VaultProgress, type QuickPrepared,
} from '../src'
import { mockVault, relayerFee, WHYPE, MEME, LAUNCHPAD, TICKET_ADAPTER, TX_HASH, E18, GWEI } from './mockVault'

const E17 = E18 / 10n
const lpAbi = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
const fees = () => ({ swap: { [WHYPE]: relayerFee('swap', GWEI) }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) } })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const marks = (t: { mark: string }[]) => t.map((e) => e.mark)

function route(o: { tokenIn: Address; tokenOut: Address; amountIn: bigint; amountOut?: bigint; description?: string }): Route {
  const buy = o.tokenIn === WHYPE
  return {
    venue: 'montra', description: o.description ?? 'test launchpad', tokenIn: o.tokenIn, tokenOut: o.tokenOut, amountIn: o.amountIn, amountOut: o.amountOut ?? 10n * E18,
    build: (minOut, recipient, deadline) => ({
      target: LAUNCHPAD,
      callData: encodeFunctionData({ abi: lpAbi, functionName: 'swapExactIn', args: [MEME, buy, o.amountIn, minOut, recipient, deadline] }),
      nativeIn: buy, nativeOut: !buy, usePermit2: false,
    }),
  }
}

/** a wallet with a launchpad route for every pair, quick trades on a manual clock (tick() by hand) */
function wallet(notes: { amount: bigint; token: Address }[], o: { routes?: (tokenIn: Address, tokenOut: Address, amountIn: bigint) => Route[]; quick?: object; env?: object; tickets?: boolean } = {}) {
  const m = mockVault({
    notes,
    deployment: { launchpad: LAUNCHPAD, ...(o.tickets ? { ticketSwapAdapter: TICKET_ADAPTER } : {}) },
    env: { fees: fees(), stream: 'included', ...(o.env ?? {}) },
    options: { quick: { tickMs: 0, ...(o.quick ?? {}) } },
  })
  const calls = { quote: 0 }
  ;(m.w as any).quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => {
    calls.quote++
    return o.routes ? o.routes(tokenIn, tokenOut, amountIn) : [route({ tokenIn, tokenOut, amountIn })]
  }
  return { ...m, calls }
}

/** run the manager until `side` of `token` is ready (or fail) */
async function readyQuick(w: any, token: Address, side: 'buy' | 'sell', rounds = 50) {
  for (let i = 0; i < rounds; i++) {
    await w.quick.tick()
    if (w.quick.status(token)[side]?.state === 'ready') return w.quick.status(token)[side]
    await sleep(5)
  }
  throw new Error(`quick ${side} not ready: ${JSON.stringify(w.quick.status(token), (_, x) => (typeof x === 'bigint' ? x.toString() : x))}`)
}

// ------------------------------------------------------------------ click order: ticket -> prepared -> fallback

test('quick buy: no ticket, a prepared quick buy is ready -> the click only relays (path prepared, no proof, no quote)', async () => {
  const { w, env, calls } = wallet([{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }, { amount: 3n * 10n ** 16n, token: WHYPE }])
  w.quick.set(MEME, { buy: E17 })
  const st = await readyQuick(w, MEME, 'buy')
  assert.equal(st.amountIn, E17)
  assert.equal(st.amountOut, 10n * E18)
  assert.equal(st.minOut, (10n * E18 * 9_700n) / 10_000n, 'the minimum the proof enforces (3 % slippage)')
  const proofs = env.proofs
  const quotes = calls.quote
  const r = await w.buyFast(MEME, E17)
  assert.equal(r.path, 'prepared')
  assert.equal(r.viaTicket, false)
  assert.equal(r.hash, TX_HASH)
  assert.equal(env.proofs, proofs, 'no proof at the click')
  assert.equal(calls.quote, quotes, 'no quote at the click')
  assert.deepEqual(marks(r.timeline), ['click', 'proof-ready', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  assert.equal(r.retryReason, undefined)
  assert.equal(w.quick.status(MEME).buy?.state, 'waiting', 'taken: the next one comes after the trade landed')
  // a click of another size does not take it: proof at the click
  w.quick.set(MEME, { buy: E17 })
  const other = await w.buyFast(MEME, 2n * E17)
  assert.equal(other.path, 'fallback')
  w.quick.stop()
})

test('quick buy: without a prepared swap the click proves (path fallback); a ticket still comes first (path ticket)', async () => {
  const { w } = wallet([{ amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  const r = await w.buyFast(MEME, E17)
  assert.equal(r.path, 'fallback')
  assert.equal(r.viaTicket, false)
  const t = wallet([{ amount: E18, token: WHYPE }], { tickets: true })
  ;(t.w.tickets as any).buy = async () => ({ hash: TX_HASH, ticket: '0x01', route: route({ tokenIn: WHYPE, tokenOut: MEME, amountIn: E17 }), amountIn: E17 })
  t.w.quick.set(MEME, { buy: E17 })
  const v = await t.w.buyFast(MEME, E17)
  assert.equal(v.path, 'ticket')
  assert.equal(v.viaTicket, true)
  t.w.quick.stop()
})

test('quick sell: the share is rounded exactly like the normal sell; a changed position is not sold through the old proof', async () => {
  const { w, env } = wallet([{ amount: 123_456_789_000_000_000n, token: MEME }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  await w.allNotes()
  w.quick.set(MEME, { sellBps: 10_000 })
  const st = await readyQuick(w, MEME, 'sell')
  // the normal sell's amount: the whole balance through exitAmount (the remembered random rounding pick)
  assert.equal(st.amountIn, w.exitAmount(MEME, 123_456_789_000_000_000n))
  assert.ok(st.amountIn! < 123_456_789_000_000_000n, 'rounded (privacy audit #3)')
  // a 50 % click does not take the 100 % proof
  assert.equal((w.quick as any).take(MEME, 'sell', { fractionBps: 5_000 }), undefined)
  const proofs = env.proofs
  const r = await w.sellFast(MEME, 10_000)
  assert.equal(r.path, 'prepared')
  assert.equal(env.proofs, proofs, 'no proof at the click')
  assert.equal(BigInt(env.submitted.at(-1)!.body.extData.extAmount), -st.amountIn!)
  // position changed after preparing (another note of the token arrived): never sold through the old proof
  const b = wallet([{ amount: 5n * E18, token: MEME }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  await b.w.allNotes()
  b.w.quick.set(MEME, { sellBps: 10_000 })
  await readyQuick(b.w, MEME, 'sell')
  const arrived = new Note({ owner: b.keys, amount: E18, asset: assetOf(MEME) })
  arrived.index = 99
  ;(b.w as any).owned.set(99, arrived)
  assert.equal(b.w.quick.status(MEME).sell?.state, 'waiting')
  assert.equal((b.w.quick as any).take(MEME, 'sell', { fractionBps: 10_000 }), undefined)
  w.quick.stop()
  b.w.quick.stop()
})

test('quick buy + sell of one token share the WHYPE gas note; other prepared swaps never share notes', async () => {
  // one gas note only: without the group the second preparation would have no fee note (a meme fee cannot be priced)
  const { w } = wallet([{ amount: 5n * E18, token: MEME }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  await w.allNotes()
  w.quick.set(MEME, { buy: E17, sellBps: 5_000 })
  await readyQuick(w, MEME, 'buy')
  await readyQuick(w, MEME, 'sell')
  const owners = (w as any).prepOwners as Map<string, Set<string>>
  const shared = [...owners.values()].filter((o) => o.size === 2)
  assert.equal(shared.length, 1, 'exactly the gas note is held by both')
  assert.ok([...shared[0]].every((o) => o.startsWith(`quick:${MEME}#`)))
  // a prepared swap outside the group does not use the quick swaps' notes
  const p = w.prepareSwap(WHYPE, MEME, E17)
  await assert.rejects(p.ready, /insufficient|no free|cannot price|balance/i)
  w.quick.stop()
  assert.equal((w as any).prepReserved.size, 0, 'stop frees every note')
})

test('quick trades: selection change re-proves at once; staleness waits for the 20 s rate limit; TTL stops and frees', async () => {
  let t = 1_000_000
  const { w } = wallet([{ amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  const q = new QuickTrades({
    whype: WHYPE,
    prepareSwap: (a, b, x, o) => w.prepareSwap(a, b, x, o) as unknown as QuickPrepared,
    position: () => ({ balance: 0n, key: '' }),
  }, { tickMs: 0, minIntervalMs: 20_000, ttlMs: 15_000 }, () => t)
  q.set(MEME, { buy: E17 })
  for (let i = 0; i < 40 && q.status(MEME).buy?.state !== 'ready'; i++) await sleep(5)
  const first = (q as any).m.get(MEME).buy.p as QuickPrepared
  assert.equal(q.status(MEME).buy?.state, 'ready')
  // stale (e.g. the quote moved): not again before 20 s
  ;(first as any).stale = () => 'the quote moved down beyond half the slippage'
  t += 5_000
  q.renew(MEME) // still visible
  await q.tick()
  assert.equal((q as any).m.get(MEME).buy.p, first, 'rate limited')
  t += 16_000
  q.renew(MEME)
  await q.tick()
  assert.notEqual((q as any).m.get(MEME).buy.p, first, 'proved again after the interval')
  assert.equal(first.state, 'cancelled', 'the old one freed its notes')
  // a new size: at once, whatever the interval
  q.set(MEME, { buy: 2n * E17 })
  for (let i = 0; i < 40 && q.status(MEME).buy?.state !== 'ready'; i++) await sleep(5)
  assert.equal(q.status(MEME).buy?.amountIn, 2n * E17)
  // not renewed within the TTL (tab hidden / closed): stopped, notes free
  t += 16_000
  await q.tick()
  assert.equal(q.tokens().length, 0)
  assert.equal((w as any).prepReserved.size, 0)
})

// ------------------------------------------------------------------ refusals of prepared swaps (fix 2b)

test('prepared swap refused by the relayer simulation: retryReason recorded, fee table re-read, that route skipped on the retry', async () => {
  const good = (a: Address, b: Address, x: bigint) => route({ tokenIn: a, tokenOut: b, amountIn: x, amountOut: 10n * E18, description: 'route B' })
  const bad = (a: Address, b: Address, x: bigint) => route({ tokenIn: a, tokenOut: b, amountIn: x, amountOut: 12n * E18, description: 'route A' })
  // spent notes do not come back as change here (the mock receipt has no logs): enough notes for two trades
  const { w, env } = wallet([{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }, { amount: 3n * 10n ** 16n, token: WHYPE }], { routes: (a, b, x) => [bad(a, b, x), good(a, b, x)] })
  // the relayer refuses every transaction through route A (its minimum is 12e18 x 0.97)
  const aMin = ((12n * E18 * 9_700n) / 10_000n).toString(16).padStart(64, '0')
  const orig = w.relayer.submitVaultStream.bind(w.relayer)
  const seen: string[] = []
  ;(w.relayer as any).submitVaultStream = async (args: any, ext: any, o: any) => {
    const viaA = String(ext.adapterData).toLowerCase().includes(aMin)
    seen.push(viaA ? 'A' : 'B')
    if (viaA) throw new Error('relayer 400: {"error":"simulation reverted: execution reverted: slippage"}')
    return orig(args, ext, o)
  }
  let feeDrops = 0
  const drop = w.relayer.dropFeeCache.bind(w.relayer)
  w.relayer.dropFeeCache = () => (feeDrops++, drop())
  const p = w.prepareSwap(WHYPE, MEME, E17)
  await p.ready
  assert.equal(p.route, 'route A')
  const r = await p.submit()
  assert.equal(r.reproved, true)
  assert.deepEqual(seen, ['A', 'B'], 'the retry did not try the refused route again')
  assert.match(r.retryReason ?? '', /^prepared swap: the relayer refused it: relayer 400: .*slippage/)
  assert.ok(marks(r.timeline).includes('retry'))
  assert.ok(feeDrops >= 1, 'the fee table is fetched again before the re-proof')
  // the next preparation of this pair avoids route A for a while
  const q = w.prepareSwap(WHYPE, MEME, E17)
  await q.ready
  assert.equal(q.route, 'route B')
  q.cancel()
  void env
})

test('prepared swap refused as "already being relayed": other notes once the other transaction landed, else the same ones; a note in flight here is caught before sending', async () => {
  const { w, env } = wallet([{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }, { amount: 3n * 10n ** 16n, token: WHYPE }],
    { env: { submitErrorOnce: { status: 400, body: { error: 'refused: these notes are already being relayed' } } } })
  const p = w.prepareSwap(WHYPE, MEME, E17)
  await p.ready
  // another device of this wallet spends them: its transaction lands a moment later
  setTimeout(() => (env.spentNullifiers = [...env.submitted[0].body.proof.inputNullifiers]), 100)
  const r = await p.submit()
  assert.equal(r.reproved, true)
  assert.match(r.retryReason ?? '', /already being relayed/)
  const [a, b] = env.submitted.map((s) => s.body.proof.inputNullifiers as string[])
  assert.ok(!a.some((n) => n !== '0x' + '0'.repeat(64) && b.includes(n)), 'the retry spends none of the refused notes')
  // nothing landed: the relayer still has the first proof, so the second one has to exclude it
  const d = wallet([{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }, { amount: 3n * 10n ** 16n, token: WHYPE }],
    { env: { submitErrorOnce: { status: 400, body: { error: 'refused: these notes are already being relayed' } } } })
  ;(d.w as any).earlierWaitMs = 100
  const q = d.w.prepareSwap(WHYPE, MEME, E17)
  await q.ready
  await q.submit()
  const [x, y] = d.env.submitted.map((s) => s.body.proof.inputNullifiers as string[])
  assert.ok(x.some((n) => y.includes(n)))
  // in-flight notes of this wallet: the prepared proof is not sent (it would be refused), it is proved again
  const c = wallet([{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }, { amount: 3n * 10n ** 16n, token: WHYPE }])
  const s = c.w.prepareSwap(WHYPE, MEME, E17)
  await s.ready
  const spent = [...(c.w as any).prepReserved] as string[]
  ;(c.w as any).pending.add(spent[0])
  assert.equal(s.check(), 'an input note is in another transaction')
  ;(c.w as any).pending.delete(spent[0])
  assert.equal(s.check(), undefined)
  s.cancel()
})

test('retry reasons: one line, long hex shortened, bounded', () => {
  const r = retryReasonOf(new Error(`relayer 400: {"error":"x","revertData":"0x${'ab'.repeat(200)}"}\nstack`))
  assert.ok(r.length <= 240)
  assert.ok(!r.includes('\n'))
  assert.match(r, /0xabab.*…/)
  const op = new OpTimeline('buy')
  op.retry('first')
  op.retry('second')
  assert.equal(op.result().retryReason, 'first')
})

// ------------------------------------------------------------------ ticket notes held (fix 2a)

test('ticket-sized notes: recognised by size; ordinary spends prefer other notes when one fits', async () => {
  assert.ok(ticketSizedNote(E17))
  assert.ok(ticketSizedNote(E17 + 7n * 10n ** 14n), 'size + ticket fee')
  assert.ok(!ticketSizedNote(2n * 10n ** 16n), 'a gas note')
  assert.ok(!ticketSizedNote(3n * E18))
  const bob = mockVault({ owner: 'bob' }).keys
  // notes: a ticket-sized 0.1007 WHYPE note and a 0.3 WHYPE note; sending 0.05 would normally take the smaller one
  const { w, env } = wallet([{ amount: E17 + 7n * 10n ** 14n, token: WHYPE }, { amount: 3n * E17, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  const { notes } = await w.allNotes()
  const ticketNote = notes.find((n) => n.amount === E17 + 7n * 10n ** 14n)!
  await w.send(WHYPE, bob.address, 5n * 10n ** 16n)
  const used = env.submitted[0].body.proof.inputNullifiers as string[]
  assert.ok(!used.includes('0x' + ticketNote.nullifier.toString(16).padStart(64, '0')), 'the ticket-sized note is left alone')
})

test('split-off ticket notes: the desk records the split output, keeps it reserved across reloads, and drops it once a ticket holds it', async () => {
  const keys = new SottoKeys(new TextEncoder().encode('split'.padEnd(32, '_')))
  const store = new MemoryStore()
  const big = { commitment: 77n, nullifier: 78n, amount: 3n * E18, token: WHYPE, index: 1, asset: BigInt(WHYPE) }
  const gas = { commitment: 79n, nullifier: 80n, amount: 2n * 10n ** 16n, token: WHYPE, index: 2, asset: BigInt(WHYPE) }
  let notes: any[] = [big, gas]
  let next = 555n
  const host = {
    keys, chainId: 31337, vault: getAddress('0x000000000000000000000000000000000000fa17'), whype: WHYPE, adapter: TICKET_ADAPTER, store,
    client: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'rootHistorySize' ? 4096 : functionName === 'rootCount' ? 2 : 3), getBlockNumber: async () => 1n, getLogs: async () => [] },
    indexer: { spentLocal: (_: Address, n: Hex[]) => n.map(() => false) },
    relayer: {},
    allNotes: async () => ({ notes, leaves: [] }),
    fee: async () => 7n * 10n ** 14n,
    splitNote: async (n: any, first: bigint) => {
      const c = next
      next += 10n
      const out = { commitment: c, nullifier: c + 1n, amount: first, token: WHYPE, index: Number(c), asset: BigInt(WHYPE) }
      const rest = { commitment: c + 2n, nullifier: c + 3n, amount: n.amount - first - 7n * 10n ** 14n, token: WHYPE, index: Number(c) + 1, asset: BigInt(WHYPE) }
      notes = [...notes.filter((x) => x !== n), out, rest]
      return { hash: TX_HASH, first: c }
    },
    routes: async () => [], execution: async () => ({}), relaySubmit: async () => TX_HASH, progress: () => {},
  } as unknown as TicketDeskHost
  const d = new TicketDesk(host, { minInsertsBeforeProve: 1_000 })
  const done = await d.provision()
  assert.deepEqual(done, ['split'])
  const key = '0x' + 555n.toString(16).padStart(64, '0')
  assert.ok(d.reserved().has(key), 'the split output is held for its ticket')
  // a reload (new desk on the same encrypted store) still holds it
  const again = new TicketDesk(host, { minInsertsBeforeProve: 1_000 })
  await again.load()
  assert.ok(again.reserved().has(key))
  assert.equal(again.splitReservations()[0].amount, (E17 + 7n * 10n ** 14n).toString())
  // the insert rule still makes it wait (no ticket proved on it yet), the hold stays
  const r2 = await again.provision()
  assert.ok(r2.includes('wait: buy ticket note too recent'), r2.join())
  assert.ok(again.reserved().has(key))
  // the note was spent (e.g. by another device of the same seed, after the unseen grace): the hold ends
  notes = notes.filter((x) => x.commitment !== 555n)
  ;(again as any).splits[0].at = Date.now() - 11 * 60_000
  await again.provision()
  assert.ok(!again.reserved().has(key))
  assert.ok(!again.splitReservations().some((x) => x.commitment === key))
})

// ------------------------------------------------------------------ click proofs first (quick win 3b)

test('priority prover: a click proof runs before queued background proofs; a prepared submit never waits for a background proof', async () => {
  const order: string[] = []
  const gates: (() => void)[] = []
  const slow = {
    prove: async (_i: unknown, _l: unknown, o?: { priority?: string }) => {
      order.push(`start:${o?.priority ?? 'click'}`)
      await new Promise<void>((r) => gates.push(r))
      order.push(`end:${o?.priority ?? 'click'}`)
      return { proof: new Uint8Array(32), publicInputs: [], timings: { witness: 0, prove: 0 } }
    },
  }
  const pp = priorityProver(slow as any)
  const b1 = pp.prove({} as any, 'fast', { priority: 'background' })
  const b2 = pp.prove({} as any, 'fast', { priority: 'background' })
  const c1 = pp.prove({} as any, 'fast', { priority: 'click' })
  await sleep(5)
  assert.deepEqual(pp.queued(), { click: 1, background: 1 })
  gates.shift()!() // b1 (already running) ends
  await sleep(5)
  gates.shift()!() // then the click proof, before b2
  await sleep(5)
  gates.shift()!()
  await Promise.all([b1, b2, c1])
  assert.deepEqual(order, ['start:background', 'end:background', 'start:click', 'end:click', 'start:background', 'end:background'])

  // a wallet whose prover is busy with a background proof: a READY prepared swap still goes out at once
  let release!: () => void
  let block = false
  const fake = {
    prove: async () => {
      if (block) await new Promise<void>((r) => (release = r))
      return { proof: new Uint8Array(32), publicInputs: [], timings: { witness: 0, prove: 0 } }
    },
  }
  const m = mockVault({
    notes: [{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }, { amount: 3n * 10n ** 16n, token: WHYPE }],
    deployment: { launchpad: LAUNCHPAD }, env: { fees: fees(), stream: 'included' }, options: { artifacts: { prover: priorityProver(fake as any) }, quick: { tickMs: 0 } },
  })
  ;(m.w as any).quoteRoutes = async (a: Address, b: Address, x: bigint) => [route({ tokenIn: a, tokenOut: b, amountIn: x })]
  const p = m.w.prepareSwap(WHYPE, MEME, E17)
  await p.ready
  block = true
  const background = m.w.prepareSwap(WHYPE, MEME, 2n * E17) // its proof hangs in the prover
  await sleep(20)
  assert.equal(background.state, 'preparing')
  const t0 = Date.now()
  const r = await p.submit()
  assert.equal(r.reproved, false)
  assert.equal(r.hash, TX_HASH)
  assert.ok(Date.now() - t0 < 1_000, 'resolved while the background proof is still running')
  assert.equal(background.state, 'preparing', 'the background proof is still in flight')
  release()
  await background.ready
  background.cancel()
})

test('progress: a refused ticket at the click leaves a retry mark with its reason and the fallback runs', async () => {
  const { w } = wallet([{ amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }], { tickets: true })
  ;(w.tickets as any).buy = async () => { throw new Error('relayer 400: {"error":"order deadline expired or too close"}') }
  const events: VaultProgress[] = []
  w.onProgress = (e) => events.push(e)
  const r = await w.buyFast(MEME, E17)
  assert.equal(r.path, 'fallback')
  assert.match(r.retryReason ?? '', /^ticket: relayer 400: .*deadline/)
  assert.ok(events.some((e) => e.stage === 'mark' && e.mark === 'retry' && /deadline/.test((e as any).reason)))
})

test('final mainnet run: while the moved position is re-proved, the old prepared sell is not taken at the click', async () => {
  // reproduced live: two buys, then "sell all" sold only the first buy's note. The re-preparation for the new position
  // set the slot's position key at its start, so the OLD proof (old position) matched the new key until replaced.
  const b = wallet([{ amount: 5n * E18, token: MEME }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  await b.w.allNotes()
  b.w.quick.set(MEME, { sellBps: 10_000 })
  const st = await readyQuick(b.w, MEME, 'sell')
  const arrived = new Note({ owner: b.keys, amount: E18, asset: assetOf(MEME) })
  arrived.index = 99
  ;(b.w as any).owned.set(99, arrived)
  // the manager starts re-proving the new position; its proof is still running at the click
  const prover = (b.w as any).artifacts.prover
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const realProve = prover.prove.bind(prover)
  prover.prove = async (...a: any[]) => { await gate; return realProve(...a) }
  void b.w.quick.tick()
  await sleep(20)
  const taken = (b.w.quick as any).take(MEME, 'sell', { fractionBps: 10_000 })
  assert.equal(taken, undefined, `the old proof (amount ${st.amountIn}) is not sold while the new position is proved`)
  release()
  b.w.quick.stop()
})
