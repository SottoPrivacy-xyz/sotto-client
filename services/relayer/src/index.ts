/**
 * Sotto relayer. Submits users' JoinSplit proofs from its own address and pays gas, so the user's wallet never
 * appears on-chain. It cannot steal or redirect funds: recipient, fee and adapter instructions are bound into the
 * proof through extDataHash. Its fee is paid by the pool from the shielded inputs.
 *
 * GET  /v1/info                         relayer address, chain, supported pools
 * GET  /v1/quote?pool=0x..&kind=transfer|withdraw|swap|swap_new_pool
 * POST /v1/transact  { pool, proof, extData }   -> { hash }   (?stream=1: see STREAMED SUBMIT)
 * GET  /v1/status/:hash[?wait=ms]      receipt; `wait` long-polls up to 30 s (own rate-limit bucket, one shared block
 *                                       watcher for every open long poll; anything but 0x + 64 hex is refused)
 *
 * Multi-asset vault (one pool for every token):
 * GET  /v1/vault/fees                                         fee table (WHYPE, USDC x every kind), the same for all
 * GET  /v1/vault/quote?token=0x..&kind=transfer|withdraw|swap   fee in `token` units (only needed when the fee is paid
 *                                                               in a token that the transaction reveals anyway)
 * POST /v1/vault/transact  { proof, extData }                  -> { hash }   (?stream=1: see STREAMED SUBMIT)
 * GET  /v1/metrics                                             aggregate latency (no per-request data), paused kinds,
 *    gas (the relayer's own HYPE / WHYPE balances and last top-up, see GAS TOP-UP):
 *    kinds.<kind> = { n, receivedToSentMs, sentToIncludedMs, receivedToIncludedMs, checkMs, simMs, sendMs, includeMs,
 *    totalMs } each { p50, p95 } over the last 500 requests of that kind (check = received -> local checks + claim +
 *    fee check, sim = -> simulated, send = -> sent, include = sent -> included, total = received -> included)
 * POST /v1/vault/ticket  { proof, extData, order, signature }  -> { hash }   pre-proved trade ticket:
 *    checks the order signature against the ticket's one-time order key, then TicketSwapAdapter.execute. The fee
 *    table has a `ticket` kind (buy tickets pay it in WHYPE from the ticket note, sell tickets from a gas note).
 * GAS DROP: a withdrawal to a fresh one-time address may ask for `gasDrop: true` (kind `withdraw_gas`). Its fee
 *    also covers a small native HYPE transfer that the relayer sends to the recipient right after the withdrawal is
 *    included, so the user never funds the fresh address from a wallet of their own (which would link the two).
 *    Every drop is the same bucketed amount (GAS_DROP_UNITS x gas price, rounded up the fee ladder).
 * The fee may be paid in the main token (`fee`) and/or from a gas note (`gasFee` in `gasToken`, usually WHYPE);
 * the relayer accepts any mix whose HYPE value covers the gas. A part in a token it cannot price counts as 0.
 * STREAMED SUBMIT: the three POST routes with `?stream=1` answer a failure BEFORE the send exactly as without it (same
 *    status, same JSON error). Once sent: HTTP 200 `application/x-ndjson`, each line flushed at once:
 *      {"event":"sent","hash":"0x..","gasDrop"?:"..","timings":{"checkMs","simMs","sendMs"}}
 *      {"event":"included","status":"success"|"reverted","blockNumber":"..","logs":[{address,topics,data,logIndex}],
 *       "timings":{"includeMs","totalMs"}}   or after 30 s without inclusion {"event":"pending"} (then /v1/status)
 *    then the response ends. No second request is needed for the receipt.
 *
 * SPEED (src/sender.ts): sends are ONE eth_sendRawTransaction each: in-memory nonce (loaded once from 'pending',
 * resynced on a nonce error), cached fee (maxFeePerGas = 2 x eth_gasPrice, priority fee 0), local signature. Gas
 * price and balance are refreshed in the background (RELAY_FEE_REFRESH_MS while relaying, RELAY_IDLE_REFRESH_MS
 * otherwise), never awaited on the click path. Simulations run concurrently; only nonce + sign + send are serialized.
 * The relayer's own transactions are polled with eth_getTransactionReceipt every 25 ms for 3 s, then backing off.
 * This process must be the only sender with RELAYER_PRIVATE_KEY.
 *
 * GAS SAFETY (src/relayer.ts): every relayed tx is simulated with exactly the gas limit it is sent with (gas table of
 * @sotto/client x SIM_GAS_MARGIN), the fee must cover the gas the simulation used, and a relayed tx that still reverts
 * gets its notes refused with an escalating ban (1st revert RELAY_BAN_FIRST_SEC, 2nd within RELAY_BAN_STRIKE_WINDOW_SEC
 * RELAY_BAN_SECOND_SEC, then until seen spent, at most RELAY_BAN_MAX_TTL_SEC; salted hashes persisted in
 * RELAY_STATE_DIR; HTTP 409 NOTES_COOLDOWN with retryAfter). Ticket orders and router deadlines in swap calldata
 * need RELAY_MIN_DEADLINE_SEC of headroom, tickets RELAY_MIN_TICKET_EXPIRY_SEC; order calldata is capped at 16 KB.
 * GAS TOP-UP: fees arrive in WHYPE, gas is paid in native HYPE. When the native balance is below RELAYER_MIN_GAS_HYPE the
 * relayer calls WHYPE.withdraw from its own account (simulated first, fixed gas limit, the same sender + `serial` queue,
 * normal lane) to bring it up to RELAYER_TARGET_GAS_HYPE, never leaving less than RELAYER_WHYPE_RESERVE WHYPE (partial
 * top-ups ok, < 0.01 skipped), at most once per RELAYER_TOPUP_INTERVAL_SEC. Checked on the background loop and after
 * each send, never on a request's path. Logs `gas top-up: unwrapped X WHYPE -> HYPE (balance A -> B HYPE, tx ..)`;
 * `ALERT relayer: gas low ...` when even all WHYPE above the reserve cannot reach the minimum. /v1/metrics `gas` =
 * { hype, whype, lastTopUp: { at, amount, hash, status } | null, low }; /health and /v1/info `gasLow`
 * (a monitor can alert when it stays true for two checks).
 * CIRCUIT BREAKER: after RELAY_MAX_REVERTS_PER_HOUR on-chain reverts of one kind (ticket / vault / v1) within an hour,
 * that kind is paused (HTTP 503) until the window clears; logged as ALERT, shown as `paused` in /health and /v1/info.
 * Review 3 (M-7): a revert whose notes are spent by ANOTHER transaction (a front-run of the same calldata, a race) is
 * not counted at all; the breaker needs reverts from RELAY_BREAKER_MIN_CLIENTS (3) distinct clients and at least
 * RELAY_BREAKER_REVERT_RATIO (0.1) of the kind's relayed transactions in the hour; a client with
 * RELAY_MAX_REVERTS_PER_CLIENT_HOUR (3) reverts in an hour is refused (429 CLIENT_REVERTS) for the rest of it.
 * SENDS (M-6): a send that timed out or failed over is never re-signed; the original hash is looked up and watched.
 * /v1/metrics shows a kind's percentiles only from RELAY_METRICS_MIN_N (50) samples on (I-11).
 *
 * PRIVACY RULES
 *  - Fees are quoted in fixed buckets (FEE_LADDER): everybody pays the same fee for the same kind of transaction
 *    while the gas price stays in a bucket, so the fee amount on chain does not single out a wallet.
 *  - Encrypted outputs must all have the one standard length (ENC_OUTPUT_BYTES, 1224), so ciphertext size tells nothing
 *    (ENC_OUTPUT_BYTES_LEGACY, default off: also 159-byte outputs of pre-PQ clients, one length per transaction).
 *  - Nothing about a submitter is logged or stored: no IPs, no bodies, no hashes per client. The rate limiter keeps
 *    salted hashes of the client address in memory only, with a salt that rotates every hour; the same goes for the
 *    temporary refusal list of reverted request hashes. The one thing on disk (RELAY_STATE_DIR/relayer-state.json) is
 *    the refusal list of notes whose relayed tx reverted: salted hashes of their nullifiers + expiry, and revert
 *    timestamps per kind for the circuit breaker; never logged, nothing about who sent them.
 *  - Private swaps go to the front of the submission queue (they must be fast); there is no server-side delay:
 *    a privacy delay for withdrawals is scheduled by the wallet itself (client-side queue), never here.
 *
 * RPC (@sotto/rpc): RELAYER_RPC_URL or RPC_URL (primary), RPC_FALLBACK_URLS (default
 *      the public Kinetiq RPC), RPC_TIMEOUT_MS, RPC_COOLDOWN_MS. Reads fail over on 429 / 5xx / timeouts and come back
 *      to the primary; sends always go to the primary first and re-send the SAME signed bytes to a fallback only when
 *      the primary is unreachable (no double send, nonce unchanged). No RPC URL is ever logged or returned.
 * ENV: RPC_URL, DEPLOYMENT, PORT, RELAYER_PRIVATE_KEY, FEE_MARGIN_BPS (3000), SIM_GAS_MARGIN (1.5),
 *      RATE_LIMIT_PER_MIN (120), TRUST_PROXY (off; 1/true = rate-limit on the last x-forwarded-for hop, only behind
 *      our own reverse proxy), RELAY_BAN_TTL_SEC (3600), GAS_DROP_UNITS (3900000 = @sotto/client GAS_DROP_UNITS: one later deposit from the fresh address), ENC_OUTPUT_BYTES (1224), ENC_OUTPUT_BYTES_LEGACY (0 = off; 159 = also accept pre-PQ clients' notes),
 *      MONTRA_API, HYPERLIQUID_API, RELAY_STATE_DIR (unset = memory only),
 *      RELAY_BAN_FIRST_SEC (900), RELAY_BAN_SECOND_SEC (86400), RELAY_BAN_STRIKE_WINDOW_SEC (604800),
 *      RELAY_BAN_MAX_TTL_SEC (2592000 = 30 d), RELAY_MAX_REVERTS_PER_HOUR (5, 0 = off), RELAY_MIN_DEADLINE_SEC (30),
 *      RELAY_MIN_TICKET_EXPIRY_SEC (60), STATUS_RATE_LIMIT_PER_MIN (120), MONTRA_PRICE_HAIRCUT_BPS (2000),
 *      PRICE_TIMEOUT_MS (5000), RELAY_FEE_REFRESH_MS (1000), RELAY_IDLE_REFRESH_MS (3000),
 *      RELAYER_MIN_GAS_HYPE (0.3, 0 = no top-up), RELAYER_TARGET_GAS_HYPE (0.8), RELAYER_WHYPE_RESERVE (0.05),
 *      RELAYER_TOPUP_INTERVAL_SEC (600)
 */
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPublicClient, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { installConsoleRedaction, rpcSettings, failoverFromSettings, rpcHealth, startStatsLog, statsEveryS } from '@sotto/rpc'
import { createRelayer, relayerConfig, rpcRetry } from './relayer'

installConsoleRedaction()

function loadEnv() {
  const p = resolve(process.cwd(), '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
}
loadEnv()
const DEPLOYMENT = resolve(process.env.DEPLOYMENT ?? '../../packages/client/deployments/99901.json')
const PORT = Number(process.env.PORT ?? 8082)
if (!process.env.RELAYER_PRIVATE_KEY) throw new Error('RELAYER_PRIVATE_KEY is not set (see .env.example)')

const dep = JSON.parse(readFileSync(DEPLOYMENT, 'utf8'))
// a local account: transactions are signed in-process with the relayer's own nonce count (src/sender.ts)
const account = privateKeyToAccount(process.env.RELAYER_PRIVATE_KEY as Hex)
const retry = rpcRetry(process.env)
const rpc = failoverFromSettings({ ...rpcSettings(process.env, { service: 'relayer' }), retryCount: retry.retryCount, retryDelayMs: retry.retryDelay }, (l) => console.error(l), 'relayer')
const transport = rpc.transport
const pub = createPublicClient({ transport })
const chainId = await pub.getChainId()
const config = relayerConfig(process.env, dep, chainId)
if (!config.stateDir) {
  console.error('WARNING: RELAY_STATE_DIR is not set: bans of notes whose relayed tx reverted live in memory only and a restart lifts them')
}

const relayer = createRelayer({ pub, account, config, rpcHealth: () => rpcHealth(rpc) })
// gas price, balance, nonce and decimals cached (and the RPC connection open) before the first request arrives
await relayer.start()
startStatsLog(rpc, 'relayer', statsEveryS(process.env))
createServer(relayer.handle).listen(PORT, () =>
  console.log(`sotto relayer ${account.address} on :${PORT}, chain ${chainId}, gas margin x${Number(config.simGasMarginBps) / 10_000}, rpc ${rpc.endpoints().map((e) => `${e.label} ${e.url}`).join(', ')}`),
)
