/**
 * WebSocket passthrough for PUBLIC market streams (l2Book, trades, bbo, candle, allMids, activeAssetCtx), multiplexed:
 * every distinct subscription is opened once upstream, however many wallets watch it, and fanned out to them.
 *
 * Why multiplexed and public-only: Hyperliquid limits each IP to 10 WebSocket connections, 1000 subscriptions and
 * 10 unique users across user-specific subscriptions (docs: rate limits). One proxy IP serving many wallets cannot
 * pass user streams through, so user data (positions, orders, fills) is polled over POST /info instead.
 *
 * Client protocol = Hyperliquid's: {"method":"subscribe"|"unsubscribe","subscription":{...}}, {"method":"ping"}.
 * Answers: upstream messages verbatim, {"channel":"subscriptionResponse",...}, {"channel":"pong"},
 * {"channel":"error","data":"..."}. A new subscriber gets the last message of the stream at once.
 *
 * PRIVACY: nothing is logged; subscriptions are market data only (no addresses pass through this path).
 */
import { WebSocket, type RawData } from 'ws'

export interface WsMuxConfig {
  /** wss://api.hyperliquid.xyz/ws */
  upstreamUrl: string
  maxSubsPerClient?: number
  /** distinct upstream subscriptions (Hyperliquid allows 1000 per IP) */
  maxUpstreamSubs?: number
  /** client messages per minute */
  maxClientMsgsPerMinute?: number
  /** ms between upstream pings (Hyperliquid drops idle connections after 60 s) */
  pingMs?: number
  reconnectMs?: number
}

export const PUBLIC_WS_TYPES = ['l2Book', 'trades', 'bbo', 'candle', 'allMids', 'activeAssetCtx'] as const
// '#<n>': a HIP-4 outcome side's book
const COIN = /^(?:[A-Za-z0-9:/@._-]{1,40}|#\d{1,12})$/
const INTERVAL = /^[0-9]{1,2}[mhdwM]$/
const DEX = /^[a-z0-9]{0,16}$/

/** canonical key of a public subscription, or an error message */
export function subscriptionKey(s: unknown): { key: string; sub: Record<string, string> } | { error: string } {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { error: 'bad subscription' }
  const o = s as Record<string, unknown>
  const type = o.type
  if (typeof type !== 'string' || !(PUBLIC_WS_TYPES as readonly string[]).includes(type)) {
    return { error: 'only public market streams are proxied (l2Book, trades, bbo, candle, allMids, activeAssetCtx); poll /info for account data' }
  }
  const allowed: Record<string, string[]> = { l2Book: ['coin'], trades: ['coin'], bbo: ['coin'], activeAssetCtx: ['coin'], candle: ['coin', 'interval'], allMids: ['dex'] }
  for (const k of Object.keys(o)) if (k !== 'type' && !allowed[type].includes(k)) return { error: `unexpected field ${k.slice(0, 32).replace(/[^A-Za-z0-9_]/g, '?')}` }
  const sub: Record<string, string> = { type }
  if (allowed[type].includes('coin')) {
    if (typeof o.coin !== 'string' || !COIN.test(o.coin)) return { error: 'bad coin' }
    sub.coin = o.coin
  }
  if (type === 'candle') {
    if (typeof o.interval !== 'string' || !INTERVAL.test(o.interval)) return { error: 'bad interval' }
    sub.interval = o.interval
  }
  if (type === 'allMids' && o.dex !== undefined && o.dex !== '') {
    if (typeof o.dex !== 'string' || !DEX.test(o.dex)) return { error: 'bad dex' }
    sub.dex = o.dex
  }
  return { key: [type, sub.coin ?? '', sub.interval ?? '', sub.dex ?? ''].join('|'), sub }
}

/** key of an upstream data message (matches subscriptionKey), or null */
export function messageKey(m: any): string | null {
  const d = m?.data
  switch (m?.channel) {
    case 'l2Book': case 'bbo': return typeof d?.coin === 'string' ? `${m.channel}|${d.coin}||` : null
    case 'activeAssetCtx': case 'activeSpotAssetCtx': return typeof d?.coin === 'string' ? `activeAssetCtx|${d.coin}||` : null
    case 'trades': return Array.isArray(d) && typeof d[0]?.coin === 'string' ? `trades|${d[0].coin}||` : null
    case 'candle': return typeof d?.s === 'string' && typeof d?.i === 'string' ? `candle|${d.s}|${d.i}|` : null
    case 'allMids': {
      // HIP-3 dex mids are keyed 'dex:COIN'; main-dex mids have no prefix
      const first = Object.keys(d?.mids ?? {}).find((k) => k.includes(':'))
      return `allMids|||${first ? first.slice(0, first.indexOf(':')) : ''}`
    }
  }
  return null
}

interface ClientState { subs: Set<string>; msgs: number[] }

export class WsMux {
  private upstream: WebSocket | null = null
  private upstreamOpen = false
  private subs = new Map<string, { sub: Record<string, string>; clients: Set<WebSocket> }>()
  private last = new Map<string, string>()
  private clients = new Map<WebSocket, ClientState>()
  private ping?: ReturnType<typeof setInterval>
  private reconnect?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(readonly cfg: WsMuxConfig) {}

  stats() {
    return { clients: this.clients.size, upstreamSubs: this.subs.size, upstreamOpen: this.upstreamOpen }
  }

  /** take over a client connection */
  attach(ws: WebSocket) {
    const st: ClientState = { subs: new Set(), msgs: [] }
    this.clients.set(ws, st)
    const send = (v: unknown) => ws.readyState === WebSocket.OPEN && ws.send(typeof v === 'string' ? v : JSON.stringify(v))
    ws.on('message', (raw: RawData) => {
      const now = Date.now()
      st.msgs = st.msgs.filter((t) => now - t < 60_000)
      st.msgs.push(now)
      if (st.msgs.length > (this.cfg.maxClientMsgsPerMinute ?? 120)) return send({ channel: 'error', data: 'slow down' })
      let m: any
      try {
        m = JSON.parse(String(raw))
      } catch {
        return send({ channel: 'error', data: 'not JSON' })
      }
      if (m?.method === 'ping') return send({ channel: 'pong' })
      if (m?.method !== 'subscribe' && m?.method !== 'unsubscribe') return send({ channel: 'error', data: 'only subscribe / unsubscribe / ping' })
      const k = subscriptionKey(m.subscription)
      if ('error' in k) return send({ channel: 'error', data: k.error })
      if (m.method === 'subscribe') {
        if (!st.subs.has(k.key)) {
          if (st.subs.size >= (this.cfg.maxSubsPerClient ?? 30)) return send({ channel: 'error', data: 'too many subscriptions' })
          if (!this.subs.has(k.key) && this.subs.size >= (this.cfg.maxUpstreamSubs ?? 900)) return send({ channel: 'error', data: 'proxy busy' })
          st.subs.add(k.key)
          this.addSub(k.key, k.sub, ws)
        }
        send({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription: k.sub } })
        const last = this.last.get(k.key)
        if (last) send(last)
      } else {
        if (st.subs.delete(k.key)) this.removeSub(k.key, ws)
        send({ channel: 'subscriptionResponse', data: { method: 'unsubscribe', subscription: k.sub } })
      }
    })
    const drop = () => {
      if (!this.clients.has(ws)) return
      for (const key of st.subs) this.removeSub(key, ws)
      this.clients.delete(ws)
    }
    ws.on('close', drop)
    ws.on('error', drop)
  }

  private addSub(key: string, sub: Record<string, string>, ws: WebSocket) {
    let e = this.subs.get(key)
    if (!e) {
      e = { sub, clients: new Set() }
      this.subs.set(key, e)
      this.sendUp({ method: 'subscribe', subscription: sub })
    }
    e.clients.add(ws)
  }

  private removeSub(key: string, ws: WebSocket) {
    const e = this.subs.get(key)
    if (!e) return
    e.clients.delete(ws)
    if (e.clients.size === 0) {
      this.subs.delete(key)
      this.last.delete(key)
      this.sendUp({ method: 'unsubscribe', subscription: e.sub })
    }
    if (this.subs.size === 0) this.closeUpstream()
  }

  private sendUp(m: unknown) {
    if (this.upstreamOpen) this.upstream!.send(JSON.stringify(m))
    else this.connect() // the open handler subscribes everything in `subs`
  }

  private connect() {
    if (this.upstream || this.closed) return
    // no headers from the client are passed on: Hyperliquid sees the proxy only
    const up = new WebSocket(this.cfg.upstreamUrl, { maxPayload: 16 * 1024 * 1024 })
    this.upstream = up
    up.on('open', () => {
      this.upstreamOpen = true
      for (const { sub } of this.subs.values()) up.send(JSON.stringify({ method: 'subscribe', subscription: sub }))
      this.ping = setInterval(() => this.upstreamOpen && up.send(JSON.stringify({ method: 'ping' })), this.cfg.pingMs ?? 50_000)
    })
    up.on('message', (raw: RawData) => {
      const text = String(raw)
      let m: any
      try {
        m = JSON.parse(text)
      } catch {
        return
      }
      const key = messageKey(m)
      if (!key) return
      const e = this.subs.get(key)
      if (!e) return
      this.last.set(key, text)
      for (const c of e.clients) if (c.readyState === WebSocket.OPEN) c.send(text)
    })
    const gone = () => {
      if (this.upstream !== up) return
      clearInterval(this.ping)
      this.upstream = null
      this.upstreamOpen = false
      if (!this.closed && this.subs.size) this.reconnect = setTimeout(() => this.connect(), this.cfg.reconnectMs ?? 2000)
    }
    up.on('close', gone)
    up.on('error', gone)
  }

  private closeUpstream() {
    clearInterval(this.ping)
    const up = this.upstream
    this.upstream = null
    this.upstreamOpen = false
    up?.close()
  }

  close() {
    this.closed = true
    clearTimeout(this.reconnect)
    this.closeUpstream()
    for (const c of this.clients.keys()) c.close()
  }
}
