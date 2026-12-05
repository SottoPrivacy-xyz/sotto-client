import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BlockWaker, follow, type WebSocketLike, type WakeEvent } from '../src'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** in-memory WebSocket: the test plays the server */
class FakeWs implements WebSocketLike {
  static all: FakeWs[] = []
  readyState = 0
  sent: any[] = []
  onopen: ((ev: any) => void) | null = null
  onmessage: ((ev: { data: any }) => void) | null = null
  onclose: ((ev: any) => void) | null = null
  onerror: ((ev: any) => void) | null = null
  constructor(public url: string, public autoAck = true) {
    FakeWs.all.push(this)
    setTimeout(() => this.open(), 1)
  }
  open() {
    this.readyState = 1
    this.onopen?.({})
  }
  send(d: string) {
    const m = JSON.parse(d)
    this.sent.push(m)
    if (this.autoAck && m.method === 'eth_subscribe') setTimeout(() => this.push({ jsonrpc: '2.0', id: m.id, result: `0xsub${FakeWs.all.length}` }), 1)
  }
  push(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) })
  }
  event(result: unknown) {
    const sub = [...this.sent].reverse().find((m) => m.method === 'eth_subscribe') && `0xsub${FakeWs.all.indexOf(this) + 1}`
    this.push({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: sub, result } })
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    setTimeout(() => this.onclose?.({}), 1)
  }
  /** the server drops the connection */
  drop() {
    this.close()
  }
}
const factory = () => { FakeWs.all = []; return (url: string) => new FakeWs(url) }

async function until(f: () => boolean, ms = 2000) {
  const t = Date.now()
  while (!f()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting')
    await sleep(2)
  }
}

test('logs mode: subscribes with the filter, wakes on a pushed log (with its block), polls slowly while connected', async () => {
  const w = new BlockWaker({ wsUrl: 'wss://x/v2/k', mode: 'logs', filter: { address: ['0xaa'] }, pollMs: 40, connectedPollMs: 5000, WebSocket: factory(), log: () => {} }).start()
  assert.equal((await w.next()).reason, 'start')
  await until(() => w.subscribed)
  assert.deepEqual(FakeWs.all[0].sent[0].params, ['logs', { address: ['0xaa'] }])
  assert.equal((await w.next()).reason, 'ws') // catch-up wake on subscribe
  const p = w.next()
  FakeWs.all[0].event({ address: '0xaa', blockNumber: '0x64', logIndex: '0x0' })
  const e = await p
  assert.equal(e.reason, 'ws')
  assert.equal(e.block, 100n)
  // a message that arrives while the loop is busy is not lost: the next call returns at once
  FakeWs.all[0].event({ address: '0xaa', blockNumber: '0x65' })
  const t = Date.now()
  assert.equal((await w.next()).block, 101n)
  assert.ok(Date.now() - t < 30)
  // connected: no 40 ms poll (heartbeat is 5 s)
  const r = await Promise.race([w.next(), sleep(150).then(() => 'none')])
  assert.equal(r, 'none')
  w.stop()
})

test('reconnect: the socket drops -> polling at pollMs, backoff reconnect, resubscribe, catch-up wake', async () => {
  const lines: string[] = []
  const w = new BlockWaker({ wsUrl: 'wss://x/v2/k', mode: 'logs', filter: { address: ['0xaa'] }, pollMs: 30, connectedPollMs: 10_000, backoffMinMs: 80, backoffMaxMs: 200, random: () => 1, WebSocket: factory(), log: (l) => lines.push(l) }).start()
  await w.next()
  await until(() => w.subscribed)
  await w.next() // subscribe catch-up
  FakeWs.all[0].drop()
  await until(() => !w.subscribed)
  // while down: polls every 30 ms
  const polls: WakeEvent[] = []
  for (let i = 0; i < 2; i++) polls.push(await w.next())
  assert.deepEqual(polls.map((p) => p.reason), ['poll', 'poll'])
  await until(() => FakeWs.all.length === 2 && w.subscribed)
  // a wake right after the resubscription so the loop resumes from its cursor
  let e: WakeEvent
  do e = await w.next()
  while (e.reason === 'poll')
  assert.equal(e.reason, 'ws')
  assert.equal(w.stats().connects, 2)
  assert.ok(lines.some((l) => l.includes('resubscribed')))
  w.stop()
})

test('heads mode: wakes throttled to minIntervalMs, head tracked; silence forces a reconnect', async () => {
  const w = new BlockWaker({ wsUrl: 'wss://x/v2/k', mode: 'heads', pollMs: 10_000, minIntervalMs: 50, headSilenceMs: 60, pingMs: 10_000, pingTimeoutMs: 40, backoffMinMs: 10, random: () => 0, WebSocket: factory(), log: () => {} }).start()
  await w.next()
  await until(() => w.subscribed)
  assert.deepEqual(FakeWs.all[0].sent[0].params, ['newHeads'])
  await w.next()
  for (let n = 1; n <= 5; n++) FakeWs.all[0].event({ number: `0x${n.toString(16)}` })
  assert.equal(w.lastHead, 5n)
  // five heads within the throttle window: one wake, carrying the newest block
  const e = await w.next()
  assert.equal(e.reason, 'ws')
  assert.equal(w.stats().wakes.ws <= 3, true)
  // no heads for > headSilenceMs: reconnect
  await until(() => FakeWs.all.length >= 2, 1000)
  w.stop()
})

test('keepalive: an unanswered eth_chainId closes and reopens the socket', async () => {
  const make = (url: string) => {
    const ws = new FakeWs(url)
    const send = ws.send.bind(ws)
    ws.send = (d: string) => { if (JSON.parse(d).method !== 'eth_chainId') send(d) } // pings vanish (half-open)
    return ws
  }
  FakeWs.all = []
  const w = new BlockWaker({ wsUrl: 'wss://x/v2/k', mode: 'logs', filter: { address: [] }, pollMs: 10_000, pingMs: 20, pingTimeoutMs: 30, backoffMinMs: 5, random: () => 0, WebSocket: make, log: () => {} }).start()
  await until(() => FakeWs.all.length >= 2, 2000)
  w.stop()
})

test('setFilter resubscribes on the open socket (new pool)', async () => {
  const w = new BlockWaker({ wsUrl: 'wss://x/v2/k', mode: 'logs', filter: { address: ['0xaa'] }, pollMs: 10_000, WebSocket: factory(), log: () => {} }).start()
  await until(() => w.subscribed)
  w.setFilter({ address: ['0xaa', '0xbb'] })
  const s = FakeWs.all[0].sent
  assert.equal(s[1].method, 'eth_unsubscribe')
  assert.deepEqual(s[2].params, ['logs', { address: ['0xaa', '0xbb'] }])
  w.setFilter({ address: ['0xaa', '0xbb'] }) // same filter: nothing sent
  assert.equal(FakeWs.all[0].sent.length, 3)
  w.stop()
})

test('no WebSocket configured: plain polling', async () => {
  const w = new BlockWaker({ mode: 'logs', pollMs: 20 }).start()
  assert.equal((await w.next()).reason, 'start')
  assert.equal((await w.next()).reason, 'poll')
  assert.equal(w.stats().mode, 'poll')
  w.stop()
})

/**
 * End to end with a cursor-based follower: blocks keep coming, the socket drops in the middle and events happen
 * while it is down. Every block is processed exactly once and in order (resume from the cursor, no gap, no repeat).
 */
test('follow: no missed or repeated blocks across a socket drop; a pushed block the HTTP node lacks is retried', async () => {
  let chainHead = 10n
  let httpLag = 0n // the HTTP node is behind the socket by this many blocks
  let cursor = 9n
  const processed: bigint[] = []
  const w = new BlockWaker({ wsUrl: 'wss://x/v2/k', mode: 'logs', filter: { address: ['0xaa'] }, pollMs: 15, connectedPollMs: 400, backoffMinMs: 40, random: () => 0, WebSocket: factory(), log: () => {} }).start()
  let done = false
  const steps: WakeEvent[] = []
  const loop = follow({
    waker: w,
    until: () => done,
    catchUpRetryMs: 5,
    step: async (wake) => {
      steps.push(wake)
      const head = chainHead - httpLag
      for (let b = cursor + 1n; b <= head; b++) processed.push(b)
      if (head > cursor) cursor = head
      return cursor
    },
  })
  await until(() => w.subscribed)
  // an event in block 12 is pushed before the HTTP node has it
  chainHead = 12n
  httpLag = 2n
  FakeWs.all[0].event({ address: '0xaa', blockNumber: '0xc' })
  await sleep(20)
  httpLag = 0n
  await until(() => cursor === 12n)
  // the socket drops; blocks 13..20 happen meanwhile (polling keeps the follower going)
  FakeWs.all[0].drop()
  for (let b = 13n; b <= 20n; b++) { chainHead = b; await sleep(4) }
  await until(() => FakeWs.all.length === 2 && w.subscribed)
  chainHead = 25n
  FakeWs.all[1].event({ address: '0xaa', blockNumber: '0x19' })
  await until(() => cursor === 25n)
  done = true
  w.stop()
  assert.deepEqual(processed, Array.from({ length: 16 }, (_, i) => BigInt(10 + i)))
  assert.ok(steps.some((s) => s.block === 12n))
  void loop
})
