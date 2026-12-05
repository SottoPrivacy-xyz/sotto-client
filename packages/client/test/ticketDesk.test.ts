/**
 * Relayer refusals after a failed attempt (review-2 follow-up: escalating relayer bans, code NOTES_COOLDOWN):
 * the client turns the 409 into RelayerCooldownError, the ticket desk rests the ticket until `retryAfter` (no
 * click-retry loop) and re-quotes on the next attempt, and the privacy queue reschedules after the named time.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address, type Hex } from 'viem'
import {
  SottoKeys, MemoryStore, RelayerClient, RelayerCooldownError, isRelayerCooldown, TicketDesk, TICKET_DEFAULTS,
  PrivacyQueue, type TicketDeskHost, type TicketRecord,
} from '../src'

const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const keys = new SottoKeys(seed('desk'))
const WHYPE = getAddress('0x000000000000000000000000000000000000e3e3')
const MEME = getAddress('0x000000000000000000000000000000000000b0b0')
const ADAPTER = getAddress('0x0000000000000000000000000000000000007ac0')
const VAULT = getAddress('0x000000000000000000000000000000000000fa17')
const E17 = 10n ** 17n
const hex = (n: number) => ('0x' + n.toString(16).padStart(64, '0')) as Hex

function ticket(index: number): TicketRecord {
  return {
    id: hex(1000 + index), index: -1, nonce: hex(7000 + index), kind: 'buy', tokenIn: WHYPE, amount: E17, inputCommitments: [hex(index)], inputNullifiers: [hex(500 + index)],
    rootNextIndex: 100, rootSeq: 50, expiry: BigInt(Math.floor(Date.now() / 1000) + 86_400), status: 'ready',
    args: { proof: '0x', root: hex(1), inputNullifiers: [hex(500 + index)], outputCommitments: [], publicAmount: 0n, extDataHash: hex(2) } as any,
    extData: { extAmount: 0n, fee: 0n, gasFee: 0n } as any,
  }
}

async function desk(submit: (n: number) => Promise<Hex>) {
  const store = new MemoryStore()
  await store.set('tickets/v1', JSON.stringify({ v: 1, next: 1, tickets: [ticket(0)] }, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))
  const quotes: number[] = []
  let submits = 0
  const host = {
    keys, chainId: 31337, vault: VAULT, whype: WHYPE, adapter: ADAPTER, store,
    client: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'rootHistorySize' ? 4096 : functionName === 'rootCount' ? 52 : 104) },
    indexer: { spentLocal: (_: Address, n: Hex[]) => n.map(() => false) },
    relayer: { submitTicket: async () => ({ hash: hex(9) }) },
    routes: async () => {
      quotes.push(Date.now())
      return [{ venue: 'montra', amountOut: 1000n + BigInt(quotes.length), description: 'test' }]
    },
    execution: async () => ({ target: MEME, callData: '0x1234', nativeIn: false, nativeOut: false, usePermit2: false }),
    relaySubmit: async () => submit(++submits),
    progress: () => {},
  } as unknown as TicketDeskHost
  return { d: new TicketDesk(host), quotes, submits: () => submits }
}

test('RelayerClient: a 409 NOTES_COOLDOWN becomes RelayerCooldownError with retryAfter; other errors stay plain', async () => {
  const retryAfter = Math.floor(Date.now() / 1000) + 900
  const c = new RelayerClient('http://relayer', {
    fetch: (async () => new Response(JSON.stringify({ error: 'temporarily refused after a failed attempt', code: 'NOTES_COOLDOWN', retryAfter }), { status: 409 })) as any,
  })
  const e = await c.submitVault({} as any, {} as any).then(() => null, (x) => x)
  assert.ok(e instanceof RelayerCooldownError && isRelayerCooldown(e))
  assert.equal(e.retryAfter, retryAfter)
  assert.match(e.message, /temporarily refused after a failed attempt; retry after/)
  const plain = new RelayerClient('http://relayer', { fetch: (async () => new Response('{"error":"fee too low"}', { status: 400 })) as any })
  const p = await plain.submitVault({} as any, {} as any).then(() => null, (x) => x)
  assert.ok(!isRelayerCooldown(p))
  assert.match(p.message, /relayer 400: .*fee too low/)
})

test('ticket desk: a NOTES_COOLDOWN refusal rests the ticket until retryAfter (no retry loop), then it re-quotes', async () => {
  const retryAfter = Math.floor(Date.now() / 1000) + 900
  const { d, quotes, submits } = await desk(async (n) => {
    if (n === 1) throw new RelayerCooldownError(retryAfter)
    return hex(0xabc)
  })
  await assert.rejects(d.buy(MEME, E17), (e) => isRelayerCooldown(e))
  const [t] = await d.list()
  assert.equal(t.status, 'ready', 'the ticket is still valid on-chain')
  assert.equal(t.coolingUntil, retryAfter * 1000)
  assert.ok(t.holdUntil! >= retryAfter * 1000)
  const stock = await d.stock()
  assert.equal(stock[0].coolingUntil, retryAfter * 1000, 'the UI sees it as cooling down')
  // clicks during the cool-down do not use it (null = the wallet falls back to a proof at click with other notes)
  assert.equal(await d.buy(MEME, E17), null)
  assert.equal(submits(), 1, 'no second submission against the refusal')

  // after the cool-down: offered again, with a FRESH quote even when the caller hands in its old routes
  const realNow = Date.now
  Date.now = () => retryAfter * 1000 + 1_000
  try {
    const stale = [{ venue: 'stale', amountOut: 5n, description: 'old' }] as any
    const r = await d.buy(MEME, E17, { routes: stale })
    assert.ok(r)
    assert.equal(r!.hash, hex(0xabc))
    assert.notEqual((r!.route as any).venue, 'stale', 're-quoted, not the failed route')
    assert.equal(quotes.length, 2)
    const [u] = await d.list()
    assert.equal(u.status, 'used')
    assert.equal(u.coolingUntil, undefined)
  } finally {
    Date.now = realNow
  }
})

test('ticket desk: an order that reverted on-chain rests the ticket for the relayer\'s first cool-down (15 min)', async () => {
  const { d } = await desk(async () => {
    throw new Error(`transaction ${hex(7)} reverted`)
  })
  const t0 = Date.now()
  await assert.rejects(d.buy(MEME, E17), /reverted/)
  const [t] = await d.list()
  assert.ok(t.coolingUntil! >= t0 + TICKET_DEFAULTS.revertCooldownSec * 1000)
  assert.equal(await d.buy(MEME, E17), null)
})

test('ticket desk: any other failure (e.g. relayer down) does not cool the ticket down', async () => {
  const { d } = await desk(async () => {
    throw new Error('relayer 503: paused')
  })
  await assert.rejects(d.buy(MEME, E17), /503/)
  const [t] = await d.list()
  assert.equal(t.coolingUntil, undefined)
})

test('privacy queue: a NOTES_COOLDOWN refusal reschedules the item after retryAfter, not in 5-30 min', async () => {
  const q = new PrivacyQueue(new MemoryStore())
  const now = Date.now()
  const [item] = await q.add([{ kind: 'withdraw', notBefore: now - 1, payload: {} } as any])
  const retryAfter = Math.floor(now / 1000) + 24 * 3600
  await q.runDue({ withdraw: async () => { throw new RelayerCooldownError(retryAfter) } }, now)
  const [i] = (await q.list()).filter((x) => x.id === item.id)
  assert.equal(i.status, 'scheduled')
  assert.ok(i.notBefore >= retryAfter * 1000 + 60_000, 'not before the relayer takes the notes again')
  assert.match(i.error!, /retry after/)
})

test('final mainnet run: a sell ticket is not used when the position has notes it does not spend (a buy landed since)', async () => {
  const store = new MemoryStore()
  const sell = { ...ticket(1), kind: 'sell' as const, tokenIn: MEME, sellFractionBps: 10_000, inputCommitments: [hex(11)] }
  await store.set('tickets/v1', JSON.stringify({ v: 1, next: 2, tickets: [sell] }, (_, x) => (typeof x === 'bigint' ? x.toString() : x)))
  const { d: base } = await desk(async () => hex(0xabc))
  const d = new TicketDesk({ ...(base as any).h, store })
  // the position is exactly the ticket's note: used
  // a buy added another note of the token: the ticket would sell only the old part -> not used (the wallet proves at the click)
  assert.equal(await d.sell(MEME, 10_000, { position: [hex(11), hex(12)] }), null)
  const r = await d.sell(MEME, 10_000, { position: [hex(11)] })
  assert.ok(r, 'used when it covers the whole position')
})
