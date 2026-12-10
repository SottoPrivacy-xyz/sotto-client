/**
 * HTTP + WebSocket front of the Hyperliquid proxy (see proxy.ts and wsMux.ts).
 *
 *   POST /info       body = Hyperliquid info request   -> Hyperliquid's answer
 *   POST /exchange   body = signed Hyperliquid action  -> Hyperliquid's answer
 *   GET  /ws         WebSocket, public market streams only (multiplexed)
 *   GET  /health     { ok, ws: { clients, upstreamSubs } }
 *
 * Logs nothing about requests. Clients are rate-limited by salted hashes of their address (rotated hourly).
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { WebSocketServer } from 'ws'
import { createHlProxy, type HlProxyConfig, type ProxyReply } from './proxy'
import { SaltedRateLimiter, SaltedCounter, clientAddress } from './rateLimit'
import { WsMux } from './wsMux'

export interface HlProxyServerConfig extends HlProxyConfig {
  /** wss upstream; null disables /ws */
  upstreamWs?: string | null
  infoPerMinute?: number
  exchangePerMinute?: number
  wsPerClient?: number
  /** behind a reverse proxy: take the client from x-forwarded-for (used for the limiter only, never logged) */
  trustProxy?: boolean
  /** CORS origin, default '*' (the extension calls from its own origin) */
  corsOrigin?: string
}

export function createHlProxyServer(cfg: HlProxyServerConfig = {}): { server: Server; mux: WsMux | null } {
  const proxy = createHlProxy(cfg)
  const infoLimit = new SaltedRateLimiter(cfg.infoPerMinute ?? 240)
  const exchangeLimit = new SaltedRateLimiter(cfg.exchangePerMinute ?? 60)
  const wsCount = new SaltedCounter(cfg.wsPerClient ?? 4)
  const mux = cfg.upstreamWs === null ? null : new WsMux({ upstreamUrl: cfg.upstreamWs ?? 'wss://api.hyperliquid.xyz/ws' })
  const wss = mux ? new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false }) : null
  const maxBody = Math.max(cfg.maxInfoBytes ?? 4096, cfg.maxExchangeBytes ?? 32_768)

  const client = (req: IncomingMessage) => clientAddress(req, !!cfg.trustProxy)

  const reply = (res: ServerResponse, r: ProxyReply) => {
    res.writeHead(r.status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': cfg.corsOrigin ?? '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, GET, OPTIONS',
      // the browser may read Retry-After only when it is exposed (cross-origin)
      'access-control-expose-headers': 'retry-after',
      ...(r.retryAfter !== undefined ? { 'retry-after': String(r.retryAfter) } : {}),
    })
    res.end(r.body)
  }
  const err = (res: ServerResponse, status: number, error: string) => reply(res, { status, body: JSON.stringify({ error }) })

  async function readBody(req: IncomingMessage): Promise<string | null> {
    let size = 0
    const chunks: Buffer[] = []
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > maxBody) return null
      chunks.push(c as Buffer)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  const server = createHttpServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0]
      if (req.method === 'OPTIONS') return reply(res, { status: 204, body: '' })
      if (req.method === 'GET' && path === '/health') return reply(res, { status: 200, body: JSON.stringify({ ok: true, ws: mux?.stats() ?? null }) })
      if (req.method !== 'POST' || (path !== '/info' && path !== '/exchange')) return err(res, 404, 'not found')
      const limiter = path === '/info' ? infoLimit : exchangeLimit
      const who = client(req)
      if (limiter.limited(who)) {
        return reply(res, { status: 429, body: JSON.stringify({ error: 'slow down' }), retryAfter: Math.max(1, Math.ceil(limiter.retryAfterMs(who) / 1000)) })
      }
      const body = await readBody(req)
      if (body === null) return err(res, 413, 'body too large')
      return reply(res, path === '/info' ? await proxy.info(body) : await proxy.exchange(body))
    } catch {
      if (!res.headersSent) err(res, 500, 'internal error')
      else res.end()
    }
  })

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '/').split('?')[0]
    if (!mux || !wss || path !== '/ws') return socket.destroy()
    const release = wsCount.acquire(client(req))
    if (!release) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nconnection: close\r\n\r\n')
      return socket.destroy()
    }
    socket.once('close', release)
    wss.handleUpgrade(req, socket, head, (ws) => mux.attach(ws))
  })
  server.on('close', () => mux?.close())
  return { server, mux }
}
