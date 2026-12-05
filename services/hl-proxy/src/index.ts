/**
 * Sotto Hyperliquid proxy: stateless, keyless, logs nothing about requests.
 * The wallet uses its URL as the Hyperliquid API base: new HyperliquidClient({ api: PROXY_URL, ws: PROXY_URL/ws }).
 *
 * Environment (all optional):
 *   PORT                  8085
 *   HOST                  0.0.0.0
 *   HL_UPSTREAM           https://api.hyperliquid.xyz      (https://api.hyperliquid-testnet.xyz for testnet)
 *   HL_UPSTREAM_WS        wss://api.hyperliquid.xyz/ws     ("off" disables /ws)
 *   REQUIRE_BUILDER       0x… our builder address: refuse orders without our builder code, approveBuilderFee for others
 *   BUILDER_MIN_FEE       25 (tenths of a bp) minimum f with REQUIRE_BUILDER
 *   INFO_RATE_LIMIT       240 info requests / minute / client
 *   EXCHANGE_RATE_LIMIT   60 actions / minute / client
 *   WS_PER_CLIENT         4 WebSocket connections / client
 *   WEIGHT_PER_MINUTE     1000 upstream weight / minute (Hyperliquid's per-IP limit is 1200)
 *   TRUST_PROXY           true behind a reverse proxy (client taken from x-forwarded-for, only for rate limits)
 *   USDC_ONLY             true: spotSend / sendAsset may move USDC only
 *
 * No .env file is read: configure through the environment of the process.
 */
import { createHlProxyServer } from './server'

const env = process.env
const builder = env.REQUIRE_BUILDER?.trim()
if (builder && !/^0x[0-9a-fA-F]{40}$/.test(builder)) throw new Error('REQUIRE_BUILDER must be an address')
const { server } = createHlProxyServer({
  upstream: env.HL_UPSTREAM ?? 'https://api.hyperliquid.xyz',
  upstreamWs: env.HL_UPSTREAM_WS === 'off' ? null : env.HL_UPSTREAM_WS ?? 'wss://api.hyperliquid.xyz/ws',
  requireBuilder: builder ? { address: builder, minFee: Number(env.BUILDER_MIN_FEE ?? 25) } : null,
  infoPerMinute: Number(env.INFO_RATE_LIMIT ?? 240),
  exchangePerMinute: Number(env.EXCHANGE_RATE_LIMIT ?? 60),
  wsPerClient: Number(env.WS_PER_CLIENT ?? 4),
  weightPerMinute: Number(env.WEIGHT_PER_MINUTE ?? 1000),
  trustProxy: env.TRUST_PROXY === 'true',
  usdcOnly: env.USDC_ONLY !== 'false',
})
const port = Number(env.PORT ?? 8085)
server.listen(port, env.HOST ?? '0.0.0.0', () => console.log(`[hl-proxy] listening on ${port}${builder ? ' (builder code required)' : ''}`))
