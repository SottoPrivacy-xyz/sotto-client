/**
 * @sotto/rpc: RPC plumbing shared by the backend services (relayer, indexer, guardian, bridge keeper).
 *   config.ts     RPC_URL / RPC_WS_URL / RPC_FALLBACK_URLS (+ per-service overrides) -> settings
 *   transport.ts  viem transport with failover (primary first, cooldown, recovery), safe sends, eth_getLogs splitting
 *   waker.ts      WebSocket subscription (logs / newHeads) as a wake-up trigger with reconnect + polling fallback
 *   redact.ts     no RPC key in logs, errors or status endpoints
 */
export * from './config'
export * from './redact'
export * from './transport'
export * from './waker'
