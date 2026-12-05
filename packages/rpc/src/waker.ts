/**
 * Wake-ups for block-following loops (indexer, guardian): a WebSocket subscription when RPC_WS_URL is set, polling
 * otherwise or while the socket is down.
 *
 * The subscription is ONLY a trigger. Every loop still reads its data with eth_getLogs from its own persisted cursor
 * (last processed block) up to the head, so nothing pushed over the socket is trusted, a dropped socket loses
 * nothing (the next sync resumes from the cursor), and reorg handling is whatever the loop already does.
 *
 *  mode 'logs'   eth_subscribe("logs", { address, topics }): a message only when one of OUR contracts emits an
 *                event. Billed per byte, so idle costs ~nothing; while connected the loop still polls every
 *                `connectedPollMs` (cursor / freshness heartbeat, catches anything a subscription missed).
 *  mode 'heads'  eth_subscribe("newHeads"): a message every block (~10/s on Elysium, ~0.5-1 KB each at 0.04 CU/byte
 *                on Alchemy: more expensive than polling once a second). Wake-ups are throttled to `minIntervalMs`.
 *
 * Reconnect: exponential backoff from 1 s to 60 s with jitter, resubscribe, and an immediate wake (catch-up from the
 * cursor). While disconnected the loop polls every `pollMs`, exactly as without a socket. A keepalive eth_chainId
 * (0 CU on Alchemy) every `pingMs` detects half-open sockets (no answer within `pingTimeoutMs` -> reconnect).
 */
import { redactText, redactUrl, registerSecretsFromUrl } from './redact'

export interface WakeEvent {
  reason: 'poll' | 'ws' | 'start'
  /** the block the pushed message was about (log or head), if any */
  block?: bigint
}

export interface WebSocketLike {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((ev: any) => void) | null
  onmessage: ((ev: { data: any }) => void) | null
  onclose: ((ev: any) => void) | null
  onerror: ((ev: any) => void) | null
}
export type WebSocketFactory = (url: string) => WebSocketLike

export interface LogsFilter {
  address: string[]
  topics?: (string | string[] | null)[]
}

export interface WakerOptions {
  wsUrl?: string
  mode: 'logs' | 'heads' | 'off'
  /** required for mode 'logs' */
  filter?: LogsFilter
  /** poll interval without a working socket */
  pollMs: number
  /** poll interval while the socket is subscribed (mode logs: heartbeat; mode heads: safety net) */
  connectedPollMs?: number
  /** at most one wake per this many ms from socket messages (default 0 for logs, pollMs for heads) */
  minIntervalMs?: number
  pingMs?: number
  pingTimeoutMs?: number
  backoffMinMs?: number
  backoffMaxMs?: number
  /** mode heads: no head for this long while subscribed -> reconnect */
  headSilenceMs?: number
  log?: (line: string) => void
  name?: string
  WebSocket?: WebSocketFactory
  now?: () => number
  random?: () => number
}

export interface WakerStats {
  mode: string
  ws: 'off' | 'connecting' | 'subscribed' | 'down'
  url?: string
  connects: number
  reconnects: number
  messages: number
  /** bytes received on the socket (Alchemy bills subscriptions at 0.04 CU per byte) */
  bytes: number
  wakes: { poll: number; ws: number; start: number }
  lastHead?: string
}

const OPEN = 1

export class BlockWaker {
  private ws?: WebSocketLike
  private state: WakerStats['ws'] = 'off'
  private pending?: WakeEvent
  private waiter?: (e: WakeEvent) => void
  private pollTimer?: ReturnType<typeof setTimeout>
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private pingTimer?: ReturnType<typeof setInterval>
  private pingDeadline = 0
  private lastPing = 0
  private lastWsWake = 0
  private lastMessage = 0
  private attempt = 0
  private stopped = false
  private subId?: string
  private reqId = 1
  private subReq = 0
  private s: WakerStats
  lastHead?: bigint

  constructor(private o: WakerOptions) {
    registerSecretsFromUrl(o.wsUrl)
    this.s = {
      mode: o.wsUrl && o.mode !== 'off' ? o.mode : 'poll', ws: 'off', url: o.wsUrl ? redactUrl(o.wsUrl) : undefined,
      connects: 0, reconnects: 0, messages: 0, bytes: 0, wakes: { poll: 0, ws: 0, start: 0 },
    }
  }

  private now() {
    return (this.o.now ?? Date.now)()
  }
  private log(line: string) {
    ;(this.o.log ?? ((l: string) => console.error(l)))(redactText(`[${this.o.name ?? 'ws'}] ${line}`))
  }
  get useWs() {
    return !!this.o.wsUrl && this.o.mode !== 'off'
  }
  get subscribed() {
    return this.state === 'subscribed'
  }
  stats(): WakerStats {
    return { ...this.s, ws: this.state, wakes: { ...this.s.wakes }, lastHead: this.lastHead?.toString() }
  }

  start() {
    if (this.useWs) this.connect()
    this.wake({ reason: 'start' })
    return this
  }

  stop() {
    this.stopped = true
    clearTimeout(this.pollTimer)
    clearTimeout(this.reconnectTimer)
    clearInterval(this.pingTimer)
    try {
      this.ws?.close()
    } catch {}
    this.ws = undefined
  }

  /** the next wake-up: at once if one came in since the last call, else a socket message or the poll timer */
  next(): Promise<WakeEvent> {
    if (this.pending) {
      const p = this.pending
      this.pending = undefined
      return Promise.resolve(p)
    }
    return new Promise((resolve) => {
      this.waiter = resolve
      this.armPoll()
    })
  }

  /** replace the logs filter (e.g. a new pool was registered): resubscribes on the open socket */
  setFilter(f: LogsFilter) {
    const same = JSON.stringify(f) === JSON.stringify(this.o.filter)
    this.o.filter = f
    if (!same && this.ws && this.ws.readyState === OPEN && this.o.mode === 'logs') {
      if (this.subId) this.send('eth_unsubscribe', [this.subId])
      this.subId = undefined
      this.subscribe()
    }
  }

  private armPoll() {
    clearTimeout(this.pollTimer)
    const ms = this.subscribed ? (this.o.connectedPollMs ?? this.o.pollMs) : this.o.pollMs
    this.pollTimer = setTimeout(() => this.wake({ reason: 'poll' }), ms)
    ;(this.pollTimer as any).unref?.()
  }

  private wake(e: WakeEvent) {
    this.s.wakes[e.reason]++
    if (this.waiter) {
      const w = this.waiter
      this.waiter = undefined
      clearTimeout(this.pollTimer)
      w(e)
    } else if (!this.pending || (e.block !== undefined && (this.pending.block === undefined || e.block > this.pending.block))) {
      this.pending = e
    }
  }

  private send(method: string, params: unknown[]) {
    const id = this.reqId++
    try {
      this.ws?.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    } catch {}
    return id
  }

  private subscribe() {
    if (this.o.mode === 'heads') this.subReq = this.send('eth_subscribe', ['newHeads'])
    else this.subReq = this.send('eth_subscribe', ['logs', this.o.filter ?? { address: [] }])
  }

  private connect() {
    if (this.stopped || !this.o.wsUrl) return
    this.state = 'connecting'
    let ws: WebSocketLike
    try {
      const make = this.o.WebSocket ?? ((url: string) => new (globalThis as any).WebSocket(url) as WebSocketLike)
      ws = make(this.o.wsUrl)
    } catch (e) {
      this.log(`cannot open ${this.s.url}: ${(e as Error).message}`)
      return this.scheduleReconnect()
    }
    this.ws = ws
    ws.onopen = () => {
      if (this.ws !== ws) return
      this.s.connects++
      this.subscribe()
    }
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '')
      this.s.messages++
      this.s.bytes += Buffer.byteLength(raw)
      this.lastMessage = this.now()
      let m: any
      try {
        m = JSON.parse(raw)
      } catch {
        return
      }
      if (m.id !== undefined && m.id === this.subReq) {
        if (m.error || typeof m.result !== 'string') {
          this.log(`subscribe (${this.o.mode}) refused: ${String(m.error?.message ?? 'no id').slice(0, 120)}; polling, retrying later`)
          try { ws.close() } catch {}
          return
        }
        this.subId = m.result
        const wasDown = this.s.connects > 1
        this.state = 'subscribed'
        this.attempt = 0
        this.log(`${wasDown ? 'resubscribed' : 'subscribed'} (${this.o.mode}) on ${this.s.url}`)
        this.startPing()
        this.armPollIfWaiting()
        // catch up from the cursor whatever happened while the socket was down
        this.wake({ reason: 'ws' })
        return
      }
      if (m.id !== undefined) {
        this.pingDeadline = 0 // any answer (keepalive) proves the socket is alive
        return
      }
      if (m.method === 'eth_subscription' && m.params?.subscription === this.subId) {
        const r = m.params.result ?? {}
        const n = r.number ?? r.blockNumber
        let block: bigint | undefined
        try { block = n ? BigInt(n) : undefined } catch {}
        if (this.o.mode === 'heads' && block !== undefined) this.lastHead = block
        const min = this.o.minIntervalMs ?? (this.o.mode === 'heads' ? this.o.pollMs : 0)
        const t = this.now()
        if (t - this.lastWsWake >= min || !!r.removed) {
          this.lastWsWake = t
          this.wake({ reason: 'ws', block })
        } else if (block !== undefined && this.pending && (this.pending.block ?? -1n) < block) {
          this.pending.block = block
        }
      }
    }
    ws.onerror = () => {} // details may carry the URL: onclose handles the reconnect
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = undefined
      this.subId = undefined
      clearInterval(this.pingTimer)
      if (this.stopped) return
      const was = this.state
      this.state = 'down'
      if (was === 'subscribed') this.log('socket closed: polling until it is back')
      this.armPollIfWaiting()
      this.scheduleReconnect()
    }
  }

  private armPollIfWaiting() {
    if (this.waiter) this.armPoll()
  }

  private startPing() {
    clearInterval(this.pingTimer)
    this.lastPing = this.now()
    this.pingDeadline = 0
    const every = this.o.pingMs ?? 60_000
    const timeout = this.o.pingTimeoutMs ?? 15_000
    this.pingTimer = setInterval(() => {
      const t = this.now()
      const silent = this.o.mode === 'heads' && t - this.lastMessage > (this.o.headSilenceMs ?? 30_000)
      if ((this.pingDeadline && t > this.pingDeadline) || silent) {
        this.log(silent ? 'no new head for a while: reconnecting' : 'keepalive unanswered: reconnecting')
        this.pingDeadline = 0
        try { this.ws?.close() } catch {}
        const ws = this.ws
        // some implementations never fire onclose on a dead socket: force the reconnect path
        if (ws) ws.onclose?.({})
        return
      }
      if (!this.pingDeadline && t - this.lastPing >= every) {
        this.lastPing = t
        this.pingDeadline = t + timeout
        this.send('eth_chainId', [])
      }
    }, Math.max(50, Math.min(every, timeout) / 2))
    ;(this.pingTimer as any).unref?.()
  }

  private scheduleReconnect() {
    if (this.stopped) return
    clearTimeout(this.reconnectTimer)
    const min = this.o.backoffMinMs ?? 1_000
    const max = this.o.backoffMaxMs ?? 60_000
    const base = Math.min(max, min * 2 ** this.attempt)
    const delay = Math.round(base / 2 + (this.o.random ?? Math.random)() * base / 2)
    this.attempt++
    this.s.reconnects++
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
    ;(this.reconnectTimer as any).unref?.()
  }
}

export interface FollowOptions {
  waker: BlockWaker
  /** one sync pass from the loop's own cursor to the head; returns the last block it has processed */
  step: (wake: WakeEvent) => Promise<bigint | undefined | void>
  onError?: (e: unknown) => void
  /** a pushed block the HTTP endpoint does not serve yet (another backend node) is retried this often ... */
  catchUpRetryMs?: number
  /** ... at most this many times (then the next poll picks it up) */
  catchUpTries?: number
  /** stop when this returns true (tests) */
  until?: () => boolean
}

/**
 * The block-following loop of the indexer and the guardian: wait for a wake-up, run one cursor-based sync pass,
 * repeat. If a socket message named a block the pass did not reach (the HTTP endpoint lags the WebSocket by a
 * moment), the pass is repeated shortly. Errors never stop the loop: the next pass resumes from the cursor.
 */
export async function follow(o: FollowOptions): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  for (;;) {
    if (o.until?.()) return
    const wake = await o.waker.next()
    for (let tries = 0; ; tries++) {
      let synced: bigint | undefined | void
      try {
        synced = await o.step(wake)
      } catch (e) {
        o.onError?.(e)
        break
      }
      if (wake.block === undefined || synced === undefined || synced >= wake.block || tries >= (o.catchUpTries ?? 20)) break
      await sleep(o.catchUpRetryMs ?? 250)
    }
  }
}
