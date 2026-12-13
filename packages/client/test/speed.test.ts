/**
 * Click -> inclusion speed work: timeline marks, streamed relayer submits, the background quote book (pre-built
 * router calldata), the ticket click path using it, the quote client, and prepared (proved-ahead) transactions.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem'
import {
  RelayerClient, RelayerCooldownError, isRelayerCooldown, QuoteBook, OpTimeline, TicketDesk, MemoryStore, SottoKeys, quoteRpcUrl,
  loadJson, type Route, type TicketDeskHost, type TicketRecord, type VaultProgress,
} from '../src'
import { mockVault, relayerFee, WHYPE, USDC, MEME, ADAPTER, TICKET_ADAPTER, LAUNCHPAD, TX_HASH, E18, GWEI } from './mockVault'

const HASH = ('0x' + 'cd'.repeat(32)) as Hex
const E17 = E18 / 10n
const hex = (n: number) => ('0x' + n.toString(16).padStart(64, '0')) as Hex
const marks = (t: { mark: string }[]) => t.map((e) => e.mark)
const nondecreasing = (t: { at: number }[]) => t.every((e, i) => i === 0 || e.at >= t[i - 1].at)

const jsonRes = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
const ndRes = (...lines: unknown[]) =>
  new Response(lines.map((l) => JSON.stringify(l) + '\n').join(''), { status: 200, headers: { 'content-type': 'application/x-ndjson' } })

function relayerWith(answer: (path: string) => Response | Promise<Response>) {
  const reqs: string[] = []
  const c = new RelayerClient('http://rel', {
    fetch: (async (url: string) => {
      const u = new URL(String(url))
      reqs.push(u.pathname + u.search)
      return answer(u.pathname + u.search)
    }) as unknown as typeof fetch,
  })
  return { c, reqs }
}

const SENT = { event: 'sent', hash: HASH, gasDrop: '123', timings: { checkMs: 4, simMs: 30, sendMs: 12 } }
const INCLUDED = { event: 'included', status: 'success', blockNumber: '9', logs: [{ address: '0x01', topics: [], data: '0x', logIndex: 0 }], timings: { includeMs: 80, totalMs: 126 } }

// ------------------------------------------------------------------ streamed relayer client

test('streamed submit: resolves at "sent" (hash, gasDrop, timings), inclusion comes from the same response', async () => {
  let release!: () => void
  const later = new Promise<void>((r) => (release = r))
  const enc = new TextEncoder()
  const { c, reqs } = relayerWith(() => {
    const body = new ReadableStream<Uint8Array>({
      async start(ctl) {
        // the first line split across two chunks, the second only after the test let it through
        const s = JSON.stringify(SENT) + '\n'
        ctl.enqueue(enc.encode(s.slice(0, 20)))
        ctl.enqueue(enc.encode(s.slice(20)))
        await later
        ctl.enqueue(enc.encode(JSON.stringify(INCLUDED) + '\n'))
        ctl.close()
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } })
  })
  const r = await c.submitVaultStream({} as any, {} as any, { gasDrop: true })
  assert.equal(r.hash, HASH)
  assert.equal(r.streamed, true)
  assert.equal(r.gasDrop, '123')
  assert.deepEqual(r.timings, SENT.timings)
  let done = false
  const inc = r.inclusion().then((x) => ((done = true), x))
  await new Promise((x) => setTimeout(x, 20))
  assert.equal(done, false, 'not included before the relayer says so')
  release()
  const s = await inc
  assert.equal(s.via, 'stream')
  assert.equal(s.status, 'success')
  assert.equal(s.blockNumber, '9')
  assert.equal(s.logs!.length, 1)
  assert.deepEqual(s.timings, INCLUDED.timings)
  assert.deepEqual(reqs, ['/v1/vault/transact?stream=1'], 'no status poll')
})

test('streamed submit: "pending" or a cut stream falls back to the status long poll; a plain JSON answer is an older relayer', async () => {
  const status = (p: string) => (p.startsWith('/v1/status/') ? jsonRes({ status: 'success', blockNumber: '11', logs: [] }) : null)
  for (const tail of [[{ event: 'pending' }], []]) {
    const { c, reqs } = relayerWith((p) => status(p) ?? ndRes(SENT, ...tail))
    const r = await c.submitTicketStream({} as any, {} as any, {}, '0x')
    assert.equal(r.streamed, true)
    const s = await r.inclusion(5_000)
    assert.equal(s.via, 'poll')
    assert.equal(s.blockNumber, '11')
    assert.equal(reqs[0], '/v1/vault/ticket?stream=1')
    assert.ok(reqs[1].startsWith(`/v1/status/${HASH}?wait=`))
  }
  const { c, reqs } = relayerWith((p) => status(p) ?? jsonRes({ hash: HASH, gasDrop: '5' }))
  const r = await c.submitVaultStream({} as any, {} as any)
  assert.equal(r.streamed, false)
  assert.equal(r.gasDrop, '5')
  assert.equal((await r.inclusion()).via, 'poll')
  assert.equal(reqs.length, 2)
})

test('streamed submit: errors before the send keep their status / body; a stream without "sent" is an error', async () => {
  const retryAfter = Math.floor(Date.now() / 1000) + 900
  const cool = relayerWith(() => jsonRes({ error: 'refused', code: 'NOTES_COOLDOWN', retryAfter }, 409))
  const e = await cool.c.submitVaultStream({} as any, {} as any).then(() => null, (x) => x)
  assert.ok(e instanceof RelayerCooldownError && isRelayerCooldown(e))
  assert.equal(e.retryAfter, retryAfter)
  const sim = relayerWith(() => jsonRes({ error: 'simulation failed: execution reverted' }, 400))
  await assert.rejects(sim.c.submitTicketStream({} as any, {} as any, {}, '0x'), /relayer 400: .*simulation failed/)
  const empty = relayerWith(() => ndRes())
  await assert.rejects(empty.c.submitVaultStream({} as any, {} as any), /ended before the transaction was sent/)
})

test('RelayerClient.warm: one GET of the shared fee table (fills the cache), never throws', async () => {
  const table = { relayer: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', vault: '0x01', chainId: 1, fees: { transfer: {} }, validForSeconds: 60 }
  const { c, reqs } = relayerWith(() => jsonRes(table))
  assert.equal(c.cachedFees(), undefined)
  await c.warm()
  assert.deepEqual(reqs, ['/v1/vault/fees'])
  assert.equal(c.cachedFees()?.chainId, 1)
  await c.fees()
  assert.equal(reqs.length, 1, 'served from the warmed cache')
  const down = new RelayerClient('http://rel', { fetch: (async () => { throw new Error('offline') }) as any })
  await down.warm()
  const bad = relayerWith(() => jsonRes({ error: 'x' }, 503))
  await bad.c.warm()
  assert.equal(bad.c.cachedFees(), undefined)
})

// ------------------------------------------------------------------ timeline of a wallet action

const transferFees = () => ({ transfer: { [WHYPE]: relayerFee('transfer', GWEI) } })

test('timeline: a send marks click .. confirmed in order, with relayer timings and block; "included" fires before "confirmed"', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 10n ** 16n, token: WHYPE }], env: { fees: transferFees(), stream: 'included' } })
  const events: VaultProgress[] = []
  w.onProgress = (p) => events.push(p)
  const bob = mockVault({ owner: 'bob' }).keys
  const r = await w.sendTimed(WHYPE, bob.address, E17)
  assert.equal(r.hash, TX_HASH)
  assert.deepEqual(marks(r.timeline), ['click', 'proof-ready', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  assert.ok(nondecreasing(r.timeline))
  assert.deepEqual(r.relayer, { checkMs: 1, simMs: 2, sendMs: 3, includeMs: 90, totalMs: 96 })
  assert.equal(r.blockNumber, 7n)
  assert.ok(!env.requests.some((q) => q.includes('/v1/status/')), 'inclusion came from the stream')
  const ms = events.filter((e): e is Extract<VaultProgress, { stage: 'mark' }> => e.stage === 'mark')
  assert.deepEqual(ms.map((e) => e.mark), marks(r.timeline))
  assert.equal(new Set(ms.map((e) => e.op)).size, 1)
  assert.match(ms[0].op, /^send-[0-9a-f]{8}$/)
  const inc = events.findIndex((e) => e.stage === 'included')
  assert.ok(inc >= 0 && inc < events.indexOf(ms.find((e) => e.mark === 'confirmed')!))
  assert.deepEqual(events[inc], { stage: 'included', hash: TX_HASH, blockNumber: 7n })
  // the plain method keeps its Hex result
  assert.equal(await w.send(WHYPE, bob.address, E17), TX_HASH)
})

test('timeline: an older relayer (plain JSON) still yields the full timeline via the long poll; a reverted stream throws', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees() } })
  const bob = mockVault({ owner: 'bob' }).keys
  const r = await w.sendTimed(WHYPE, bob.address, E17)
  assert.deepEqual(marks(r.timeline), ['click', 'proof-ready', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  assert.equal(r.relayer, undefined)
  assert.ok(env.requests.some((q) => q.includes('/v1/status/')))
  const rev = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees(), stream: 'reverted' } })
  await assert.rejects(rev.w.sendTimed(WHYPE, bob.address, E17), (e: any) => e.code === 'OUTCOME_UNKNOWN' && e.refused && /reverted/.test(e.cause.message))
})

// ------------------------------------------------------------------ quote book

const lpAbi = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
function launchRoute(o: { amountIn?: bigint; amountOut?: bigint; tokenIn?: Address; tokenOut?: Address } = {}): Route {
  const amountIn = o.amountIn ?? E18 / 2n
  const buy = (o.tokenIn ?? WHYPE) === WHYPE
  return {
    venue: 'montra', description: 'test launchpad', tokenIn: o.tokenIn ?? WHYPE, tokenOut: o.tokenOut ?? MEME, amountIn, amountOut: o.amountOut ?? 10n * E18,
    build: (minOut, recipient, deadline) => ({
      target: LAUNCHPAD,
      callData: encodeFunctionData({ abi: lpAbi, functionName: 'swapExactIn', args: [MEME, buy, amountIn, minOut, recipient, deadline] }),
      nativeIn: buy, nativeOut: !buy, usePermit2: false,
    }),
  }
}

function fakeBookHost(o: { out?: () => bigint; routesDelay?: () => Promise<void>; fail?: () => boolean } = {}) {
  const calls = { routes: 0, exec: 0, active: 0, maxActive: 0 }
  const host = {
    routes: async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => {
      calls.routes++
      calls.active++
      calls.maxActive = Math.max(calls.maxActive, calls.active)
      try {
        await o.routesDelay?.()
        if (o.fail?.()) throw new Error('quote failed')
        return [launchRoute({ tokenIn, tokenOut, amountIn, amountOut: o.out?.() ?? 1000n })]
      } finally {
        calls.active--
      }
    },
    execution: async (route: Route, minOut: bigint, adapter: Address, deadline: bigint) => {
      calls.exec++
      return route.build(minOut, adapter, deadline)
    },
    adapter: (k: 'swap' | 'ticket') => (k === 'ticket' ? TICKET_ADAPTER : ADAPTER),
  }
  return { host, calls }
}

async function withNow<T>(t: number, f: () => Promise<T> | T): Promise<T> {
  const real = Date.now
  Date.now = () => t
  try {
    return await f()
  } finally {
    Date.now = real
  }
}

test('quote book: quotes + pre-builds on watch, keeps the build while the quote is unchanged, rebuilds on a new quote or a near deadline', async () => {
  let out = 1000n
  const { host, calls } = fakeBookHost({ out: () => out })
  const book = new QuoteBook(host, { refreshMs: 0 })
  const key = { tokenIn: WHYPE, tokenOut: MEME, amountIn: E17, adapter: 'ticket' as const }
  const t0 = Date.now()
  await book.watch([key])
  const e = book.get(WHYPE, MEME, E17, 'ticket')!
  assert.ok(e)
  assert.equal(e.routes[0].amountOut, 1000n)
  assert.equal(e.exec!.minOut, 970n, 'default slippage 300 bps')
  assert.equal(e.exec!.slippageBps, 300)
  const left = Number(e.exec!.deadline) - Math.floor(t0 / 1000)
  assert.ok(left >= 119 && left <= 121, 'ticket executions: now + 120 s')
  assert.equal(book.get(WHYPE, MEME, E17, 'swap'), undefined, 'swap and ticket entries are separate')
  assert.deepEqual(calls, { routes: 1, exec: 1, active: 0, maxActive: 1 })
  // same quote again: no new build, and the entry's best route IS the pre-built one (click identity check)
  await book.refresh()
  const e2 = book.get(WHYPE, MEME, E17, 'ticket')!
  assert.equal(calls.exec, 1)
  assert.equal(e2.routes[0], e2.exec!.route)
  assert.ok(book.prebuilt(e2, e2.routes[0], 970n, 300))
  assert.equal(book.prebuilt(e2, e2.routes[0], 970n, 100), undefined, 'other slippage: build at click')
  assert.equal(book.prebuilt(e2, e2.routes[0], 1n, 300), undefined, 'other minOut: build at click')
  // a different quote: rebuilt
  out = 2000n
  await book.refresh()
  const e3 = book.get(WHYPE, MEME, E17, 'ticket')!
  assert.equal(calls.exec, 2)
  assert.equal(e3.exec!.minOut, 1940n)
  // deadline within 60 s: rebuilt (and prebuilt() refuses an execution with less than 30 s left)
  const near = (Number(e3.exec!.deadline) - 50) * 1000
  await withNow(near, async () => {
    assert.ok(book.prebuilt(e3, e3.routes[0], 1940n, 300), '50 s left is still usable')
    await book.refresh()
  })
  assert.equal(calls.exec, 3)
  await withNow((Number(e3.exec!.deadline) - 10) * 1000, () => assert.equal(book.prebuilt(e3, e3.routes[0], 1940n, 300), undefined))
  // swap entries: deadline now + 900 s
  await book.watch([{ tokenIn: WHYPE, tokenOut: MEME, amountIn: E17 }])
  const s = book.get(WHYPE, MEME, E17)!
  const sl = Number(s.exec!.deadline) - Math.floor(Date.now() / 1000)
  assert.ok(sl >= 899 && sl <= 901)
  book.stop()
})

test('quote book: stale entries are not served, failures keep the old entry, refreshes of one entry never overlap, concurrency is bounded', async () => {
  let fail = false
  let gate: Promise<void> = Promise.resolve()
  const { host, calls } = fakeBookHost({ fail: () => fail, routesDelay: () => gate })
  const book = new QuoteBook(host, { refreshMs: 0, maxAgeMs: 10_000, concurrency: 2 })
  await book.watch([{ tokenIn: WHYPE, tokenOut: MEME, amountIn: E17 }])
  const at = book.get(WHYPE, MEME, E17)!.at
  await withNow(at + 10_001, () => assert.equal(book.get(WHYPE, MEME, E17), undefined, 'older than maxAgeMs'))
  fail = true
  await book.refresh()
  assert.equal(book.get(WHYPE, MEME, E17)!.at, at, 'a failed refresh keeps the last quote (until it ages out)')
  // ... and rests the entry (no hammering of a refusing quote proxy): the next round does not ask again
  const rested = calls.routes
  await book.refresh()
  assert.equal(calls.routes, rested, 'a failed entry rests before it is quoted again')
  for (const sl of (book as any).slots.values()) sl.restUntil = 0 // the rest is over
  fail = false
  // overlapping refresh rounds share the in-flight request of the entry
  let open!: () => void
  gate = new Promise((r) => (open = r))
  const before = calls.routes
  const a = book.refresh()
  const b = book.refresh()
  open()
  await Promise.all([a, b])
  assert.equal(calls.routes, before + 1)
  // concurrency 2 over 5 entries
  gate = new Promise((r) => (open = r))
  calls.maxActive = 0
  const more = [1n, 2n, 3n, 4n].map((x) => ({ tokenIn: WHYPE, tokenOut: MEME, amountIn: x }))
  const w = book.watch(more)
  const r = book.refresh()
  await new Promise((x) => setTimeout(x, 10))
  open()
  await Promise.all([w, r])
  assert.equal(calls.maxActive, 2)
  book.stop()
})

test('quote book: watch / unwatch are reference counted; the timer starts and stops with the entries', async () => {
  const { host } = fakeBookHost()
  const book = new QuoteBook(host, { refreshMs: 60_000 })
  const k = { tokenIn: WHYPE, tokenOut: MEME, amountIn: E17 }
  await book.watch([k])
  await book.watch([k])
  assert.ok((book as any).timer, 'timer running')
  book.unwatch([k])
  assert.ok(book.get(WHYPE, MEME, E17))
  book.unwatch([k])
  assert.equal(book.get(WHYPE, MEME, E17), undefined)
  assert.deepEqual(book.watched(), [])
  assert.equal((book as any).timer, undefined, 'timer stopped')
  assert.equal(quoteRpcUrl('https://keeper.example/'), 'https://keeper.example/v1/swap/rpc')
})

// ------------------------------------------------------------------ ticket desk click path with the book

const keys = new SottoKeys(new TextEncoder().encode('desk'.padEnd(32, '_')))
function ticket(i: number, o: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: hex(1000 + i), index: -1, nonce: hex(7000 + i), kind: 'buy', tokenIn: WHYPE, amount: E17, inputCommitments: [hex(i)], inputNullifiers: [hex(500 + i)],
    rootNextIndex: 0, rootSeq: 1, expiry: BigInt(Math.floor(Date.now() / 1000) + 86_400), status: 'ready',
    args: { proof: '0x', root: hex(1), inputNullifiers: [hex(500 + i)], outputCommitments: [], publicAmount: 0n, extDataHash: hex(2) } as any,
    extData: { extAmount: 0n, fee: 0n, gasFee: 0n } as any,
    ...o,
  }
}

async function deskWithBook(tickets: TicketRecord[]) {
  const store = new MemoryStore()
  await store.set('tickets/v1', JSON.stringify({ v: 2, tickets }, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))
  const { host: bh, calls: book } = fakeBookHost()
  const quotes = new QuoteBook(bh, { refreshMs: 0 })
  const click = { routes: 0, exec: 0 }
  const orders: any[] = []
  const host = {
    keys, chainId: 31337, vault: getAddress('0x000000000000000000000000000000000000fa17'), whype: WHYPE, adapter: TICKET_ADAPTER, store,
    client: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'rootHistorySize' ? 4096 : functionName === 'rootCount' ? 2 : 104) },
    indexer: { spentLocal: (_: Address, n: Hex[]) => n.map(() => false) },
    relayer: { submitTicket: async (_a: unknown, _e: unknown, order: unknown) => (orders.push(order), { hash: HASH }) },
    routes: async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => (click.routes++, [launchRoute({ tokenIn, tokenOut, amountIn, amountOut: 1000n })]),
    execution: async (route: Route, minOut: bigint, adapter: Address, deadline: bigint) => (click.exec++, route.build(minOut, adapter, deadline)),
    relaySubmit: async (submit: () => Promise<{ hash: Hex }>) => (await submit()).hash,
    progress: () => {},
    quotes,
  } as unknown as TicketDeskHost
  return { d: new TicketDesk(host), quotes, click, book, orders }
}

test('ticket desk: watchToken registers the sizes of ready buy tickets and the sell tickets only (the selected size without a ticket is covered by the quick trade), and follows the stock', async () => {
  const sell = ticket(2, { kind: 'sell', tokenIn: MEME, amount: 12_300n, sellFractionBps: 10_000 })
  const { d, quotes } = await deskWithBook([ticket(0), sell])
  await d.watchToken(MEME)
  const w = quotes.watched().map((k) => `${k.tokenIn === WHYPE ? 'buy' : 'sell'} ${k.amountIn} ${k.adapter}`)
  assert.deepEqual(w.sort(), [`buy ${E17} ticket`, 'sell 12300 ticket'].sort())
  assert.ok(quotes.get(WHYPE, MEME, E17, 'ticket'))
  // the 0.1 ticket is used: its entry is dropped (no more ticket of that size)
  await d.buy(MEME, E17)
  assert.ok(!quotes.watched().some((k) => k.amountIn === E17))
  d.unwatchToken(MEME)
  assert.deepEqual(quotes.watched(), [])
})

test('ticket desk: a buy with a fresh book entry neither quotes nor builds calldata at the click', async () => {
  const { d, quotes, click, book, orders } = await deskWithBook([ticket(0)])
  await d.watchToken(MEME)
  const pre = quotes.get(WHYPE, MEME, E17, 'ticket')!.exec!
  const before = { ...book }
  let atSigned: typeof book | undefined
  const op = new OpTimeline('buy', (e) => {
    if (e.mark === 'signed') atSigned = { ...book }
  })
  const r = await d.buy(MEME, E17, { op })
  assert.equal(r!.hash, HASH)
  assert.deepEqual(click, { routes: 0, exec: 0 }, 'no quote, no build at the click')
  assert.deepEqual(atSigned, before, 'the book was not asked either (it re-quotes the changed stock only afterwards)')
  assert.equal(orders[0].callData, pre.exec.callData, 'the pre-built calldata was signed')
  assert.equal(orders[0].minOut, pre.minOut)
  assert.deepEqual(marks(op.timeline), ['ticket-selected', 'quote-ready', 'exec-ready', 'signed'])
})

test('ticket desk: the order takes over the minimum shown to the user, still without a build at the click; a fee above the shown one skips the ticket', async () => {
  const { d, click, orders } = await deskWithBook([ticket(0)])
  await d.watchToken(MEME)
  await assert.rejects(d.buy(MEME, E17, { minOut: 1001n }), (e: any) => e.code === 'BEYOND_LEVEL')
  assert.equal((await d.buy(MEME, E17, { minOut: 985n, maxFee: 0n }))!.hash, HASH)
  assert.equal(orders.length, 1)
  assert.equal(orders[0].minOut, 985n)
  assert.deepEqual(click, { routes: 0, exec: 0 })
  const dear = await deskWithBook([ticket(0, { extData: { extAmount: 0n, fee: 7n, gasFee: 0n } as any })])
  assert.equal(await dear.d.buy(MEME, E17, { maxFee: 6n }), null)
  assert.ok(await dear.d.buy(MEME, E17, { maxFee: 7n }))
})

test('ticket desk: a stale book entry or a ticket that failed before re-quotes at the click', async () => {
  const { d, click } = await deskWithBook([ticket(0)])
  await d.watchToken(MEME)
  await withNow(Date.now() + 10_500, () => d.buy(MEME, E17))
  assert.deepEqual(click, { routes: 1, exec: 1 }, 'older than maxAgeMs: quoted now')
  // a cooled-down ticket (its last order failed): never the book's quote, always a fresh one
  const cooled = ticket(1, { coolingUntil: Date.now() - 1_000, holdUntil: Date.now() - 1_000 })
  const c = await deskWithBook([cooled])
  await c.d.watchToken(MEME)
  assert.ok(c.quotes.get(WHYPE, MEME, E17, 'ticket'), 'the book has a fresh quote')
  await c.d.buy(MEME, E17)
  assert.deepEqual(c.click, { routes: 1, exec: 1 })
})

test('wallet: buyFast through a ticket with the book takes no quote / no build at the click; full timeline incl. streamed inclusion', async () => {
  const m = mockVault({ deployment: { launchpad: LAUNCHPAD, ticketSwapAdapter: TICKET_ADAPTER }, env: { stream: 'included' } })
  const w = m.w as any
  const calls = { quote: 0, exec: 0 }
  w.quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => (calls.quote++, [launchRoute({ tokenIn, tokenOut, amountIn })])
  const exec = w.routeExecution.bind(w)
  w.routeExecution = async (...a: unknown[]) => (calls.exec++, exec(...a))
  await m.w.tickets.load()
  ;(m.w.tickets as any).tickets = [ticket(0)]
  await m.w.tickets.watchToken(MEME)
  const atWatch = { ...calls }
  assert.equal(atWatch.quote, 1, 'the ready ticket size is quoted in the background (only it)')
  let atSigned: typeof calls | undefined
  m.w.onProgress = (p) => {
    if (p.stage === 'mark' && p.mark === 'signed') atSigned = { ...calls }
  }
  const r = await m.w.buyFast(MEME, E17)
  assert.equal(r.viaTicket, true)
  assert.equal(r.hash, TX_HASH)
  assert.deepEqual(atSigned, atWatch, 'nothing quoted or built between click and signature')
  assert.deepEqual(marks(r.timeline), ['click', 'ticket-selected', 'quote-ready', 'exec-ready', 'signed', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  assert.ok(nondecreasing(r.timeline))
  assert.equal(r.blockNumber, 7n)
  assert.equal(r.relayer?.includeMs, 90)
  assert.equal(m.env.submitted[0].path, '/v1/vault/ticket')
  assert.ok(m.env.requests.some((q) => q.endsWith('/v1/vault/ticket?stream=1')))
  m.w.tickets.unwatchToken(MEME)
  m.w.quotes.stop()
})

test('wallet: a swap with a fresh book entry uses its routes and pre-built calldata', async () => {
  const fees = { swap: { [WHYPE]: 10n ** 16n }, transfer: { [WHYPE]: 10n ** 16n } }
  const m = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { launchpad: LAUNCHPAD }, env: { fees, stream: 'included' } })
  const w = m.w as any
  const calls = { quote: 0, exec: 0 }
  w.quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => (calls.quote++, [launchRoute({ tokenIn, tokenOut, amountIn })])
  const exec = w.routeExecution.bind(w)
  w.routeExecution = async (...a: unknown[]) => (calls.exec++, exec(...a))
  await m.w.quotes.watch([{ tokenIn: WHYPE, tokenOut: MEME, amountIn: E18 / 2n }])
  assert.deepEqual(calls, { quote: 1, exec: 1 })
  const r = await m.w.swap(WHYPE, MEME, E18 / 2n)
  assert.deepEqual(calls, { quote: 1, exec: 1 }, 'routes and calldata from the book')
  assert.deepEqual(marks(r.timeline), ['click', 'quote-ready', 'exec-ready', 'proof-ready', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  m.w.quotes.unwatch()
})

test('quote client: every quote read of quoteRoutes goes through quoteClient; the public client sees only the price check ladder', async () => {
  const seen: string[] = []
  const quoteClient = {
    readContract: async ({ functionName }: { functionName: string }) => {
      seen.push(functionName)
      if (functionName === 'quoteExactIn') return 5n * E18
      throw new Error('no')
    },
    simulateContract: async ({ functionName }: { functionName: string }) => (seen.push(functionName), Promise.reject(new Error('no'))),
    getCode: async () => (seen.push('getCode'), '0x'),
    call: async () => (seen.push('call'), Promise.reject(new Error('no'))),
  }
  const m = mockVault({ deployment: { launchpad: LAUNCHPAD }, options: { quoteClient } })
  const main: { fn: string; args: unknown[] }[] = []
  const orig = m.client.readContract
  m.client.readContract = (async (a: { functionName: string; args?: unknown[] }) => (main.push({ fn: a.functionName, args: a.args ?? [] }), orig(a as any))) as any
  const routes = await m.w.quoteSwap(WHYPE, MEME, E18)
  assert.equal(routes[0].amountOut, 5n * E18)
  assert.ok(seen.includes('quoteExactIn'))
  assert.ok(seen.includes('getCode'), 'Montra launch recognition too')
  // a quote starts the independent price check's reading early (PriceGuard.prefetch, 2026-12-11): the user's own RPC
  // then reads the guard's fixed ladder, never the quoted amount
  await new Promise((r) => setTimeout(r, 20))
  for (const r of main) assert.ok(!r.args.some((x) => x === E18 || x === (E18 * 997n) / 1000n), `public read ${r.fn} without the user amount`)
})

// ------------------------------------------------------------------ prepared transactions

const nullifiersOf = (body: any) => body.proof.inputNullifiers as string[]

test('prepared send: proved ahead, the submit only relays (full timeline, reproved false); reserved notes stay out of other spends', async () => {
  const fee = relayerFee('transfer', GWEI)
  const { w, env } = mockVault({
    notes: [{ amount: 60_000_000n, token: USDC }, { amount: 50_000_000n, token: USDC }, { amount: 10n ** 16n, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }],
    env: { fees: { transfer: { [WHYPE]: fee } }, stream: 'included' },
  })
  const bob = mockVault({ owner: 'bob' }).keys
  const p = w.prepareSend(USDC, bob.address, 10_000_000n)
  assert.equal(p.state, 'preparing')
  await p.ready
  assert.equal(p.state, 'ready')
  assert.equal(env.proofs, 1)
  assert.equal(env.submitted.length, 0, 'nothing sent before the click')
  assert.equal(await w.balance(USDC), 110_000_000n, 'reserved notes still count in the balance')
  // another spend meanwhile uses other notes (main note and gas note). Not the same one: this RPC has no receipts, so the
  // prepared one would have to exclude it
  await w.send(USDC, bob.address, 11_000_000n)
  assert.equal(env.proofs, 2)
  const r = await p.submit()
  assert.equal(r.reproved, false)
  assert.equal(env.proofs, 2, 'no proof at the click')
  assert.equal(r.hash, TX_HASH)
  assert.deepEqual(marks(r.timeline), ['click', 'proof-ready', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  const [a, b] = env.submitted.map((s) => nullifiersOf(s.body))
  assert.ok(!a.some((n) => b.includes(n)), 'the two spends share no input')
  assert.equal(p.state, 'submitted')
  await assert.rejects(p.submit(), /already submitted/)
  assert.equal((w as any).prepReserved.size, 0)
})

test('prepared send: a changed relayer fee re-proves once on the normal path (reproved true)', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees() } })
  const bob = mockVault({ owner: 'bob' }).keys
  const p = w.prepareSend(WHYPE, bob.address, E17)
  await p.ready
  assert.equal(env.proofs, 1)
  env.fees.transfer[WHYPE] = relayerFee('transfer', GWEI / 2n)
  assert.notEqual(env.fees.transfer[WHYPE], relayerFee('transfer', GWEI))
  w.relayer.dropFeeCache()
  await w.relayer.warm()
  const events: VaultProgress[] = []
  w.onProgress = (e) => events.push(e)
  const r = await p.submit()
  assert.equal(r.reproved, true)
  assert.equal(env.proofs, 2)
  assert.equal(env.submitted.length, 1)
  assert.equal(BigInt(env.submitted[0].body.extData.fee), env.fees.transfer[WHYPE], 'the new fee')
  assert.ok(events.some((e) => e.stage === 'retrying' && /fee changed/.test(e.reason)))
  assert.deepEqual(marks(r.timeline), ['click', 'retry', 'proof-ready', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  assert.match(r.retryReason ?? '', /prepared send: the relayer fee changed/)
})

test('prepared send: a relayer rejection before the send re-proves; a failure after the send does not', async () => {
  const bob = mockVault({ owner: 'bob' }).keys
  const a = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees(), submitErrorOnce: { status: 400, body: { error: 'simulation failed: execution reverted' } } } })
  const p = a.w.prepareSend(WHYPE, bob.address, E17)
  await p.ready
  const r = await p.submit()
  assert.equal(r.reproved, true)
  assert.equal(a.env.proofs, 2)
  assert.equal(a.env.submitted.length, 2)
  const b = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees(), stream: 'reverted' } })
  const q = b.w.prepareSend(WHYPE, bob.address, E17)
  await q.ready
  await assert.rejects(q.submit(), (e: any) => e.code === 'OUTCOME_UNKNOWN' && /reverted/.test(e.cause.message))
  assert.equal(b.env.proofs, 1)
  assert.equal(b.env.submitted.length, 1)
  // NOTES_COOLDOWN is never retried either
  const c = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees(), submitErrorOnce: { status: 409, body: { error: 'x', code: 'NOTES_COOLDOWN', retryAfter: Math.floor(Date.now() / 1000) + 900 } } } })
  const s = c.w.prepareSend(WHYPE, bob.address, E17)
  await assert.rejects(s.submit(), (e: any) => e.code === 'OUTCOME_UNKNOWN' && isRelayerCooldown(e.cause))
  assert.equal(c.env.proofs, 1)
})

test('prepared send: an input spent meanwhile, expiry or cancel', async () => {
  const bob = mockVault({ owner: 'bob' }).keys
  // spent meanwhile (e.g. by another device): re-proved with other notes
  const a = mockVault({ notes: [{ amount: E18, token: WHYPE }, { amount: E18, token: WHYPE }, { amount: 10n ** 16n, token: WHYPE }], env: { fees: transferFees() } })
  const p = a.w.prepareSend(WHYPE, bob.address, E17)
  await p.ready
  const reserved = [...(a.w as any).prepReserved] as string[]
  const { notes } = await a.w.allNotes()
  const main = notes.filter((n) => reserved.includes(n.commitment.toString()) && n.amount === E18)
  assert.equal(main.length, 1, 'one main note (+ the gas note) reserved')
  a.w.indexer.markSpentLocally((a.w as any).vault, main.map((n) => '0x' + n.nullifier.toString(16).padStart(64, '0')))
  const r = await p.submit()
  assert.equal(r.reproved, true)
  assert.equal(a.env.proofs, 2)
  assert.ok(!a.env.submitted[0].body.proof.inputNullifiers.includes('0x' + main[0].nullifier.toString(16).padStart(64, '0')))
  // expiry: the reservation ends by itself, a later submit re-proves
  const b = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees() } })
  const q = b.w.prepareSend(WHYPE, bob.address, E17, { ttlMs: 30 })
  await q.ready
  assert.ok((b.w as any).prepReserved.size > 0)
  await new Promise((x) => setTimeout(x, 60))
  assert.equal(q.state, 'expired')
  assert.equal((b.w as any).prepReserved.size, 0)
  assert.equal((await q.submit()).reproved, true)
  // cancel: released, submit refused
  const c = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: transferFees() } })
  const s = c.w.prepareSend(WHYPE, bob.address, E17)
  await s.ready
  s.cancel()
  assert.equal(s.state, 'cancelled')
  assert.equal((c.w as any).prepReserved.size, 0)
  await assert.rejects(s.submit(), /cancelled/)
  assert.equal(c.env.submitted.length, 0)
})

test('prepared withdraw: rounded amount and fresh address chosen at prepare; a re-prove keeps both', async () => {
  const fees = { withdraw_gas: { [WHYPE]: relayerFee('withdraw', GWEI) }, withdraw: { [WHYPE]: relayerFee('withdraw', GWEI) } }
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
  const p = w.prepareWithdraw(WHYPE, 123_456_789_012_345_678n)
  await p.ready
  assert.ok(p.amountIn < 123_456_789_012_345_678n && p.amountIn.toString().replace(/0+$/, '').length <= 3, 'rounded')
  assert.equal(env.proofs, 1)
  env.fees.withdraw_gas[WHYPE] = relayerFee('withdraw', GWEI / 2n)
  w.relayer.dropFeeCache()
  await w.relayer.warm()
  const r = await p.submit()
  assert.equal(r.reproved, true)
  const ext = env.submitted[0].body.extData
  assert.equal(BigInt(ext.extAmount), -p.amountIn, 'the prepared (rounded) amount')
  assert.equal(env.submitted[0].body.gasDrop, true)
  const idx = await loadJson<number[]>(w.store, 'withdrawIndexes', [])
  assert.equal(idx.length, 1, 'no second fresh address for the re-prove')
  assert.equal(getAddress(ext.recipient), w.withdrawAccount(idx[0]).address)
  // a prepared withdrawal that stays valid: no proof at the click
  const v = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
  const to = getAddress('0x' + 'b0b01'.padStart(40, '0'))
  const q = v.w.prepareWithdraw(WHYPE, E17, to, { gasDrop: false })
  await q.ready
  const s = await q.submit()
  assert.equal(s.reproved, false)
  assert.equal(v.env.proofs, 1)
  assert.equal(getAddress(v.env.submitted[0].body.extData.recipient), to)
})

test('prepared swap: route, calldata and proof ahead; the click quotes / builds / proves nothing; a rejected simulation re-runs the normal swap', async () => {
  const fees = { swap: { [WHYPE]: 10n ** 16n }, transfer: { [WHYPE]: 10n ** 16n } }
  const m = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { launchpad: LAUNCHPAD }, env: { fees, stream: 'included' } })
  const w = m.w as any
  const calls = { quote: 0, exec: 0 }
  w.quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => (calls.quote++, [launchRoute({ tokenIn, tokenOut, amountIn })])
  const exec = w.routeExecution.bind(w)
  w.routeExecution = async (...a: unknown[]) => (calls.exec++, exec(...a))
  const p = m.w.prepareSwap(WHYPE, MEME, E18 / 2n)
  await p.ready
  assert.equal(p.amountOut, 10n * E18)
  assert.deepEqual(calls, { quote: 1, exec: 1 })
  assert.equal(m.env.proofs, 1)
  assert.ok(p.expiresAt <= Date.now() + 2 * 60_000)
  const r = await p.submit()
  assert.equal(r.reproved, false)
  assert.deepEqual(calls, { quote: 1, exec: 1 }, 'nothing quoted or built at the click')
  assert.equal(m.env.proofs, 1, 'no proof at the click')
  assert.equal(r.amountIn, E18 / 2n)
  assert.deepEqual(marks(r.timeline), ['click', 'proof-ready', 'submitted', 'relayer-sent', 'included', 'confirmed'])
  // the relayer's simulation rejects the prepared one: the normal swap path runs once (new quote, new proof)
  const n = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { launchpad: LAUNCHPAD }, env: { fees, submitErrorOnce: { status: 400, body: { error: 'simulation failed' } } } })
  ;(n.w as any).quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => [launchRoute({ tokenIn, tokenOut, amountIn })]
  const q = n.w.prepareSwap(WHYPE, MEME, E18 / 2n)
  await q.ready
  const s = await q.submit()
  assert.equal(s.reproved, true)
  assert.equal(n.env.proofs, 2)
  assert.equal(n.env.submitted.length, 2)
})

test('relayer POSTs are CORS simple requests (text/plain JSON): no preflight round trip in browsers', async () => {
  const { RelayerClient, RELAYER_POST_TYPE } = await import('../src/clients')
  const seen: string[] = []
  const f = (async (_u: string, init: any) => {
    seen.push(String(init?.headers?.['content-type'] ?? ''))
    return new Response(JSON.stringify({ hash: '0x' + '1'.repeat(64) }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const r = new RelayerClient('http://rel', { fetch: f })
  await r.submitVault({} as any, {} as any)
  await r.submitVaultStream({} as any, {} as any).catch(() => {})
  assert.equal(RELAYER_POST_TYPE, 'text/plain;charset=UTF-8')
  assert.ok(seen.length >= 2 && seen.every((t) => t === RELAYER_POST_TYPE), seen.join())
})

test('quote book: a new quote is published only with its calldata; meanwhile clicks keep the previous complete entry', async () => {
  let out = 1000n
  const { host } = fakeBookHost({ out: () => out })
  let release!: () => void
  let hold = false
  const exec0 = host.execution
  host.execution = async (...a: Parameters<typeof exec0>) => {
    if (hold) await new Promise<void>((r) => { release = r })
    return exec0(...a)
  }
  const book = new QuoteBook(host, { refreshMs: 0 })
  const key = { tokenIn: WHYPE, tokenOut: MEME, amountIn: E17, adapter: 'ticket' as const }
  await book.watch([key])
  const before = book.get(WHYPE, MEME, E17, 'ticket')!
  assert.equal(before.routes[0].amountOut, 1000n)
  out = 1100n
  hold = true
  const r = book.refresh()
  await new Promise((ok) => setTimeout(ok, 10))
  // the new quote's build is in flight: the click still sees the old entry, with its calldata
  const during = book.get(WHYPE, MEME, E17, 'ticket')!
  assert.equal(during, before)
  assert.ok(book.prebuilt(during, during.routes[0], 970n, 300))
  release()
  await r
  const after = book.get(WHYPE, MEME, E17, 'ticket')!
  assert.equal(after.routes[0].amountOut, 1100n)
  assert.ok(after.exec && after.exec.route === after.routes[0])
})
