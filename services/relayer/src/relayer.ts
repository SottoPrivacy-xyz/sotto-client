/**
 * Sotto relayer logic (everything except env, boot and listen; see index.ts for the endpoints and privacy rules).
 * `createRelayer({ pub, account, config })` returns the HTTP handler plus the individual operations, so the
 * whole thing runs against a mocked RPC in tests.
 *
 * GAS SAFETY (security review HIGH-1: a token that misbehaves when gasleft() is low must not make the relayer pay for
 * reverting transactions):
 *  - the gas limit L of a relayed transaction is fixed up front from the shared gas table (VAULT_GAS / LEGACY_POOL_GAS
 *    in @sotto/client) x SIM_GAS_MARGIN; the simulation runs with exactly `gas: L` (eth_call, from the relayer, no access
 *    list) and the transaction is sent with that same L and no access list. A call failing at L is never sent.
 *  - gasUsed is measured at the same bound (eth_createAccessList / eth_estimateGas with `gas: L`); more than L is
 *    refused, and the fee must cover gasUsed x gas price x (1 + FEE_MARGIN), not only the quote of the kind.
 *  - fees in tokens the relayer cannot price count as 0: the priced part (e.g. a WHYPE gas note) must cover the gas.
 *  - a request whose transaction reverts anyway gets its input nullifiers refused with an ESCALATING ban (salted
 *    hashes persisted in RELAY_STATE_DIR, so a restart does not lift them; src/state.ts): 1st revert of those notes
 *    RELAY_BAN_FIRST_SEC (15 min), 2nd within RELAY_BAN_STRIKE_WINDOW_SEC (7 days) RELAY_BAN_SECOND_SEC (24 h), 3rd+
 *    until the note is seen spent, at most RELAY_BAN_MAX_TTL_SEC (30 days); its exact request hash is refused as long
 *    (in memory, at most RELAY_BAN_TTL_SEC). A refused request gets HTTP 409, code NOTES_COOLDOWN and `retryAfter`
 *    (unix s), so a wallet can wait and re-quote instead of looping. The same nullifiers / request cannot be relayed
 *    twice at the same time.
 *
 * TIME-DEPENDENT REVERTS (security review M-4): a ticket order must have RELAY_MIN_DEADLINE_SEC of headroom and the
 * ticket RELAY_MIN_TICKET_EXPIRY_SEC; router deadlines inside swap calldata (Universal Router, Ramses, Montra,
 * launchpad) need RELAY_MIN_DEADLINE_SEC too; order calldata is capped at MAX_CALLDATA_BYTES. Circuit breaker: once
 * RELAY_MAX_REVERTS_PER_HOUR relayed txs of one kind (ticket / vault / v1) reverted on-chain within an hour, that kind
 * is paused (HTTP 503) until the window clears; it is logged as ALERT and shown in /health, /v1/info and /v1/metrics.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  concat, decodeAbiParameters, decodeErrorResult, encodeFunctionData, formatUnits, getAddress, isAddressEqual, keccak256, numberToHex, parseEther,
  type Abi, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport,
} from 'viem'
import {
  poolAbi, hubAbi, erc20Abi, vaultAbi, ORDER_ABI, VAULT_ORDER_ABI, ticketAdapterAbi, decodeTicketData, recoverTicketOrderSigner,
  ticketDomain, VAULT_GAS, LEGACY_POOL_GAS, GAS_DROP_TRANSFER_GAS, GAS_DROP_UNITS, FEE_LADDER, bucketUp,
  type TicketOrder,
} from '@sotto/client'
import { redactText } from '@sotto/rpc'
import { SaltedExpiringSet, SaltedRateLimiter, SaltedWindowCounter } from './salted'
import { RelayerState, type BanPolicy } from './state'
import { MAX_CALLDATA_BYTES, calldataBytes, swapDeadlineOf } from './calldata'
import { createSender, isNonceRefusal, logSafeErrorText, rpcMethodOf, tagRpcMethod, unknownSendHash } from './sender'

const ZERO = '0x0000000000000000000000000000000000000000' as const

/**
 * Gas limit of a gas drop (a plain HYPE transfer). On Nitro a transaction's gas also pays its L1 data ("poster") cost:
 * a transfer needs 21000 + poster gas (~166 on Elysium in Dec 2026), and a limit of exactly 21000 is refused with
 * "intrinsic gas too low" (-32000, viem: "Missing or invalid parameters"). eth_estimateGas counts the poster gas when a
 * fee is given; the limit is that estimate + 25% + 1000 (the poster gas follows the L1 price), within
 * [GAS_DROP_TRANSFER_GAS, GAS_DROP_MAX_GAS]. Unused gas is not charged (Nitro charges gas used x base fee).
 */
export const GAS_DROP_MAX_GAS = 100_000n
/** the limit when eth_estimateGas fails (the send itself then says what is wrong) */
export const GAS_DROP_FALLBACK_GAS = 50_000n
/** a gas drop refused cleanly is sent at most this many times */
export const GAS_DROP_TRIES = 2
const E4 = 10_000n

export interface RelayerConfig {
  chainId: number
  hub: Address
  whype: Address
  usdc?: Address
  vault?: Address
  ticketAdapter?: Address
  /** fee margin over the gas cost, basis points (FEE_MARGIN_BPS, default 3000 = +30%) */
  feeMarginBps: bigint
  /** gas limit of a relayed tx = gas table x this, basis points (SIM_GAS_MARGIN, default 1.5 = 15000) */
  simGasMarginBps: bigint
  montraApi: string
  hyperliquidApi: string
  /** every encrypted note output has this many bytes (1224: the uniform hybrid-shaped vault note) */
  encOutputBytes: number
  /** also accepted, as the one length of a whole transaction: the pre-PQ 159-byte notes of old clients; 0 = refuse */
  encOutputBytesLegacy: number
  /** requests per minute per client (0 = off) */
  rateLimitPerMin: number
  /** gas units the fresh address can spend from a gas drop */
  gasDropUnits: bigint
  /** rate-limit on the LAST x-forwarded-for hop (our own reverse proxy) instead of the socket address */
  trustProxy: boolean
  /** how long the request hash of a reverted relayed tx is refused, in memory (0 = never) */
  banTtlMs: number
  /** 3rd+ revert of the same notes: refused until seen spent, at most this long (persisted) */
  banMaxTtlMs: number
  /** escalating note bans: 1st revert, 2nd revert within `banStrikeWindowMs` (persisted) */
  banFirstMs: number
  banSecondMs: number
  banStrikeWindowMs: number
  /** directory of the persistent state (bans, revert counters); undefined = memory only */
  stateDir?: string
  /** circuit breaker: on-chain reverts of one kind per hour that pause that kind (0 = off) */
  maxRevertsPerHour: number
  /**
   * review 3 M-7: the breaker also needs reverts from at least this many distinct clients within the hour (one client,
   * e.g. one front-running its own requests, can never pause relaying for everyone). RELAY_BREAKER_MIN_CLIENTS (3)
   */
  breakerMinClients: number
  /** ... and at least this share of the kind's relayed transactions in the hour (volume scaling). RELAY_BREAKER_REVERT_RATIO (0.1) */
  breakerRevertRatio: number
  /** a client whose relayed transactions reverted this often within an hour is refused for the rest of it (429). 0 = off. RELAY_MAX_REVERTS_PER_CLIENT_HOUR (3) */
  maxRevertsPerClient: number
  /** /v1/metrics shows a kind's percentiles only from this many samples on (review 3 I-11). RELAY_METRICS_MIN_N (50) */
  metricsMinSamples: number
  /** a ticket order deadline and every router deadline in swap calldata need this much headroom (s) */
  minDeadlineSec: number
  /** a ticket's proof-bound expiry needs this much headroom (s) */
  minTicketExpirySec: number
  /** requests per minute per client on /v1/status (its own bucket; long polls) */
  statusRateLimitPerMin: number
  /** Montra-derived token prices are cut by this much before they value a fee (basis points) */
  montraHaircutBps: number
  /** timeout of every price fetch (ms) */
  priceTimeoutMs: number
  /** background refresh of the cached gas price (and the RPC connection) while relaying (ms, RELAY_FEE_REFRESH_MS) */
  feeRefreshMs: number
  /** the same when no relay request came for 2 min (ms, RELAY_IDLE_REFRESH_MS) */
  idleRefreshMs: number
  /** a streamed submit (?stream=1) answers `pending` when the tx is not included within this long (ms) */
  streamWaitMs: number
  /** a refused gas drop is tried once more after this long (ms, GAS_DROP_RETRY_MS, default 3000) */
  gasDropRetryMs: number
  /** GAS TOP-UP: native HYPE below this (wei) unwraps earned WHYPE fees (RELAYER_MIN_GAS_HYPE, 0.3; 0 = off) */
  gasMinWei: bigint
  /** ... up to this native balance (wei, RELAYER_TARGET_GAS_HYPE, 0.8) */
  gasTargetWei: bigint
  /** ... never leaving less than this much WHYPE (wei, RELAYER_WHYPE_RESERVE, 0.05) */
  whypeReserveWei: bigint
  /** at most one top-up evaluation below the minimum per this long (ms, RELAYER_TOPUP_INTERVAL_SEC, 600) */
  topUpIntervalMs: number
  /** smaller unwraps are skipped (wei, 0.01) */
  topUpMinWei: bigint
}

type Env = Record<string, string | undefined>
/** SIM_GAS_MARGIN as a decimal multiplier ("1.5") -> basis points */
export function parseMargin(v: string | undefined, dflt = 1.5): bigint {
  const x = v === undefined || v === '' ? dflt : Number(v)
  if (!Number.isFinite(x) || x < 1 || x > 10) throw new Error(`SIM_GAS_MARGIN must be a number in [1, 10] (got ${v})`)
  return BigInt(Math.round(x * 10_000))
}
const truthy = (v: string | undefined) => v === '1' || v?.toLowerCase() === 'true'
/** a HYPE / WHYPE amount in whole units ("0.3") -> wei */
export function parseHype(v: string | undefined, dflt: string, name: string): bigint {
  const x = v === undefined || v.trim() === '' ? dflt : v.trim()
  if (!/^\d+(\.\d{1,18})?$/.test(x)) throw new Error(`${name} must be an amount of HYPE like 0.3 (got ${v})`)
  return parseEther(x)
}
/** the gas top-up settings (RELAYER_MIN_GAS_HYPE, RELAYER_TARGET_GAS_HYPE, RELAYER_WHYPE_RESERVE, RELAYER_TOPUP_INTERVAL_SEC) */
export function topUpConfig(env: Env) {
  const gasMinWei = parseHype(env.RELAYER_MIN_GAS_HYPE, '0.3', 'RELAYER_MIN_GAS_HYPE')
  const gasTargetWei = parseHype(env.RELAYER_TARGET_GAS_HYPE, '0.8', 'RELAYER_TARGET_GAS_HYPE')
  if (gasMinWei > 0n && gasTargetWei < gasMinWei) throw new Error('RELAYER_TARGET_GAS_HYPE must not be below RELAYER_MIN_GAS_HYPE')
  const sec = env.RELAYER_TOPUP_INTERVAL_SEC === undefined || env.RELAYER_TOPUP_INTERVAL_SEC === '' ? 600 : Number(env.RELAYER_TOPUP_INTERVAL_SEC)
  if (!Number.isFinite(sec) || sec < 0) throw new Error(`RELAYER_TOPUP_INTERVAL_SEC must be a number of seconds (got ${env.RELAYER_TOPUP_INTERVAL_SEC})`)
  return {
    gasMinWei,
    gasTargetWei,
    whypeReserveWei: parseHype(env.RELAYER_WHYPE_RESERVE, '0.05', 'RELAYER_WHYPE_RESERVE'),
    topUpIntervalMs: sec * 1000,
    topUpMinWei: parseEther('0.01'),
  }
}
/**
 * How much WHYPE to unwrap: native HYPE below `min` is brought up to `target`, never leaving less than `reserve` WHYPE
 * (a partial top-up is fine); amounts below `minUnwrap` are not worth a transaction (0n). `short`: even everything above
 * the reserve does not reach `min` (the owner must send HYPE).
 */
export function planTopUp(o: { hype: bigint; whype: bigint; min: bigint; target: bigint; reserve: bigint; minUnwrap: bigint }) {
  if (o.min <= 0n || o.hype >= o.min) return { amount: 0n, available: 0n, short: false }
  const available = o.whype > o.reserve ? o.whype - o.reserve : 0n
  const want = (o.target > o.min ? o.target : o.min) - o.hype
  let amount = want < available ? want : available
  if (amount < o.minUnwrap || amount <= 0n) amount = 0n
  return { amount, available, short: o.hype + available < o.min }
}

/** relayer config from the environment and a deployment json */
/**
 * Retry rounds of the relayer's RPC requests when EVERY endpoint (primary + fallbacks, @sotto/rpc failover transport)
 * failed with a 429 / 5xx / timeout; exponential from `retryDelay`. The public Elysium RPC rate-limits by IP and the
 * server's services share one IP: with viem's default (3 x from 150 ms, < 1 s in total) a 429 burst reached users as
 * "relayer 400: RPC Request failed" (live 2026-12-01). A private primary (Alchemy, RPC_URL) is the real fix; these
 * rounds only ride out an outage of all endpoints at once.
 */
export function rpcRetry(env: Env) {
  const n = (v: string | undefined, d: number, max: number) => {
    const x = Number(v)
    return v !== undefined && v !== '' && Number.isInteger(x) && x >= 0 && x <= max ? x : d
  }
  return { retryCount: n(env.RPC_RETRY_COUNT, 6, 10), retryDelay: n(env.RPC_RETRY_DELAY_MS, 400, 5_000) }
}

export function relayerConfig(env: Env, dep: any, chainId: number): RelayerConfig {
  return {
    chainId,
    hub: getAddress(dep.hub),
    whype: getAddress(dep.WHYPE),
    usdc: dep.USDC ? getAddress(dep.USDC) : undefined,
    vault: dep.vault ? getAddress(dep.vault) : undefined,
    ticketAdapter: dep.ticketSwapAdapter ? getAddress(dep.ticketSwapAdapter) : undefined,
    feeMarginBps: BigInt(env.FEE_MARGIN_BPS ?? 3000),
    simGasMarginBps: parseMargin(env.SIM_GAS_MARGIN),
    montraApi: env.MONTRA_API ?? 'https://api.montramarkets.xyz',
    hyperliquidApi: env.HYPERLIQUID_API ?? 'https://api.hyperliquid.xyz',
    encOutputBytes: Number(env.ENC_OUTPUT_BYTES ?? 1224),
    encOutputBytesLegacy: Number(env.ENC_OUTPUT_BYTES_LEGACY ?? 0),
    rateLimitPerMin: Number(env.RATE_LIMIT_PER_MIN ?? 120),
    gasDropUnits: BigInt(env.GAS_DROP_UNITS ?? GAS_DROP_UNITS),
    trustProxy: truthy(env.TRUST_PROXY),
    banTtlMs: Number(env.RELAY_BAN_TTL_SEC ?? 3600) * 1000,
    banMaxTtlMs: Number(env.RELAY_BAN_MAX_TTL_SEC ?? 30 * 86_400) * 1000,
    banFirstMs: Number(env.RELAY_BAN_FIRST_SEC ?? 900) * 1000,
    banSecondMs: Number(env.RELAY_BAN_SECOND_SEC ?? 86_400) * 1000,
    banStrikeWindowMs: Number(env.RELAY_BAN_STRIKE_WINDOW_SEC ?? 7 * 86_400) * 1000,
    stateDir: env.RELAY_STATE_DIR || undefined,
    maxRevertsPerHour: Number(env.RELAY_MAX_REVERTS_PER_HOUR ?? 5),
    breakerMinClients: Math.max(1, Number(env.RELAY_BREAKER_MIN_CLIENTS ?? 3) || 3),
    breakerRevertRatio: Math.max(0, Number(env.RELAY_BREAKER_REVERT_RATIO ?? 0.1) || 0),
    maxRevertsPerClient: Math.max(0, Number(env.RELAY_MAX_REVERTS_PER_CLIENT_HOUR ?? 3) || 0),
    metricsMinSamples: Math.max(0, Number(env.RELAY_METRICS_MIN_N ?? 50) || 0),
    minDeadlineSec: Number(env.RELAY_MIN_DEADLINE_SEC ?? 30),
    minTicketExpirySec: Number(env.RELAY_MIN_TICKET_EXPIRY_SEC ?? 60),
    statusRateLimitPerMin: Number(env.STATUS_RATE_LIMIT_PER_MIN ?? 120),
    montraHaircutBps: Number(env.MONTRA_PRICE_HAIRCUT_BPS ?? 2000),
    priceTimeoutMs: Number(env.PRICE_TIMEOUT_MS ?? 5000),
    feeRefreshMs: Math.max(100, Number(env.RELAY_FEE_REFRESH_MS ?? 1000) || 1000),
    idleRefreshMs: Math.max(100, Number(env.RELAY_IDLE_REFRESH_MS ?? 25_000) || 25_000), // < GAS_PRICE_MAX_STALE_MS (30 s): the first relay after idle never waits for eth_gasPrice
    streamWaitMs: 30_000,
    gasDropRetryMs: Math.max(0, Number(env.GAS_DROP_RETRY_MS ?? 3000) || 0),
    ...topUpConfig(env),
  }
}

export type RelayerPublicClient = Pick<
  PublicClient<Transport, Chain | undefined>,
  | 'call' | 'createAccessList' | 'estimateGas' | 'getGasPrice' | 'getBalance' | 'getCode' | 'readContract'
  | 'getTransactionReceipt' | 'getBlockNumber' | 'request'
>
/**
 * headroom of the simulation's gas price over the (cached) eth_gasPrice, see simulate(); the sent transaction's
 * maxFeePerGas is the same (src/sender.ts), maxPriorityFeePerGas 0
 */
export const SIM_GAS_PRICE_FACTOR = 2n

export interface RelayerDeps {
  /** reads, and the relayer's own sends: eth_getTransactionCount / eth_sendRawTransaction / eth_getTransactionReceipt
   *  through `pub.request` (same failover transport) */
  pub: RelayerPublicClient
  /** a LOCAL account (signTransaction): transactions are signed in-process, see src/sender.ts */
  account: Account
  config: RelayerConfig
  fetch?: typeof fetch
  /** which RPC endpoint serves (labels only: @sotto/rpc rpcHealth), shown in /health and /v1/info */
  rpcHealth?: () => unknown
}

const big = (x: unknown) => BigInt(x as string)
const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const

export function createRelayer(deps: RelayerDeps) {
  const { pub, account, config: cfg } = deps
  const doFetch = deps.fetch ?? globalThis.fetch
  const { hub: HUB, whype: WHYPE, usdc: USDC, vault: VAULT, ticketAdapter: TICKET_ADAPTER, chainId } = cfg
  const withMargin = (wei: bigint) => (wei * (E4 + cfg.feeMarginBps)) / E4

  // ------------------------------------------------------------- gas limits (always from the shared table)
  /** the gas limit a relayed tx of `kind` is simulated AND sent with */
  function gasLimit(table: Record<string, bigint>, kind: string): bigint {
    const g = table[kind]
    if (g === undefined) throw new Error(`unknown transaction kind ${kind}`)
    return (g * cfg.simGasMarginBps) / E4
  }

  // ------------------------------------------------------------- pricing (HYPE per 1 whole token, 18-dec fixed point)
  const priceCache = new Map<string, { v: bigint | null; t: number }>()
  /** every price fetch is bounded in time: a slow price source must not hold a request (or the queue) */
  const priceFetch = (url: string, init: RequestInit = {}) => doFetch(url, { ...init, signal: AbortSignal.timeout(cfg.priceTimeoutMs) })
  /** a finite number in (min, max], else no price */
  function sane(x: unknown, min: number, max: number, what: string): number {
    const v = Number(x)
    if (!Number.isFinite(v) || !(v > min) || v > max) throw new Error(`no ${what} price`)
    return v
  }
  /** HYPE in USD from Hyperliquid mids, bounded to a plausible range */
  async function hypeUsd(): Promise<number> {
    const r = await priceFetch(`${cfg.hyperliquidApi}/info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
    })
    if (!r.ok) throw new Error('no HYPE price')
    return sane(((await r.json()) as Record<string, string>)?.['HYPE'], 0.01, 100_000, 'HYPE')
  }
  /** 18-dec fixed point, at least 1 wei (a price that rounds to 0 would divide by zero in the quote) */
  function fixed18(x: number): bigint {
    const v = BigInt(Math.floor(x * 1e18))
    if (v < 1n) throw new Error('no price for token')
    return v
  }
  /** Montra prices value fees only after a haircut (a stale or pushed card price must not under-charge) */
  const haircut = (x: number) => x * (1 - Math.min(Math.max(cfg.montraHaircutBps, 0), 9_000) / 10_000)
  async function fetchPrice(token: Address): Promise<bigint> {
    if (USDC && isAddressEqual(token, USDC)) {
      // 1 USDC = 1 / (HYPE price in USD) HYPE; HYPE mid from Hyperliquid
      return fixed18(1 / (await hypeUsd()))
    }
    // meme tokens: Montra card price is quote per whole token
    const r = await priceFetch(`${cfg.montraApi}/api/tokens/${token.toLowerCase()}`)
    if (!r.ok) throw new Error('no price for token')
    const t = (await r.json()) as any
    const quoteAddr = String(t?.quote?.address ?? t?.quote ?? '').toLowerCase()
    if (quoteAddr !== ZERO) {
      // launches quoted in KNTQ / MONTRA (two-hop routes): USD card price / HYPE mid from Hyperliquid
      const pUsd = sane(t?.priceUsd, 0, 1e8, 'token')
      const per = pUsd / (await hypeUsd())
      if (per > 1e6) throw new Error('no token price')
      return fixed18(haircut(per))
    }
    return fixed18(haircut(sane(t?.price, 0, 1e6, 'token')))
  }
  /** HYPE wei per 1 whole token; throws for a token this relayer cannot price */
  async function hypePerToken(token: Address): Promise<bigint> {
    if (isAddressEqual(token, WHYPE)) return 10n ** 18n
    const k = token.toLowerCase()
    const c = priceCache.get(k)
    if (c && Date.now() - c.t < 30_000) {
      if (c.v === null) throw new Error('no price for token')
      return c.v
    }
    // bounded (review 3 I-12): random token addresses must not grow the cache without limit
    if (priceCache.size >= 2_000) {
      const now = Date.now()
      for (const [key, e] of priceCache) if (now - e.t >= 30_000) priceCache.delete(key)
      if (priceCache.size >= 2_000) priceCache.clear()
    }
    try {
      const v = await fetchPrice(token)
      priceCache.set(k, { v, t: Date.now() })
      return v
    } catch (e) {
      priceCache.set(k, { v: null, t: Date.now() }) // short negative cache: do not hammer the price source
      throw e
    }
  }

  const metaCache = new Map<string, number>()
  async function decimalsOf(token: Address) {
    const k = token.toLowerCase()
    if (metaCache.has(k)) return metaCache.get(k)!
    const d = Number(await pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }))
    if (!Number.isInteger(d) || d < 0 || d > 36) throw new Error('bad decimals')
    metaCache.set(k, d)
    return d
  }
  // ------------------------------------------------------------- cached gas price (never awaited on the click path)
  /**
   * eth_gasPrice (= the base fee on Nitro), refreshed in the background: by the loop of start() every RELAY_FEE_REFRESH_MS
   * while relaying (which also keeps the RPC connection warm), and lazily here. A request only awaits it when there is
   * no value yet or the value is older than GAS_PRICE_MAX_STALE_MS (the loop is not running, e.g. in tests).
   */
  const GAS_PRICE_MAX_STALE_MS = 30_000
  let gasPriceCache: { v: bigint; t: number } | null = null
  let gasPriceLoad: Promise<bigint> | null = null
  function refreshGasPrice(): Promise<bigint> {
    gasPriceLoad ??= pub.getGasPrice()
      .then((v) => {
        gasPriceCache = { v, t: Date.now() }
        return v
      })
      .finally(() => {
        gasPriceLoad = null
      })
    return gasPriceLoad
  }
  async function gasPrice(): Promise<bigint> {
    const c = gasPriceCache
    if (c && Date.now() - c.t < GAS_PRICE_MAX_STALE_MS) {
      if (Date.now() - c.t >= cfg.feeRefreshMs) refreshGasPrice().catch(() => {})
      return c.v
    }
    return refreshGasPrice()
  }

  /**
   * HYPE wei value of `amount` of `token`, or null when this relayer cannot price the token (unknown token, price
   * source down, a token whose decimals() misbehaves): such a fee counts as 0, never as an error that hides the rest.
   */
  async function hypeValue(token: Address, amount: bigint): Promise<bigint | null> {
    if (amount === 0n) return 0n
    try {
      const per = await hypePerToken(token)
      return (amount * per) / 10n ** BigInt(await decimalsOf(token))
    } catch {
      return null
    }
  }
  /** what a vault request pays, in HYPE: priced parts only (an unpriceable part counts as 0) */
  async function vaultPaid(ext: { token: Address; fee: bigint; gasToken: Address; gasFee: bigint }) {
    const a = await hypeValue(ext.token, ext.fee)
    const b = await hypeValue(ext.gasToken, ext.gasFee)
    const unpriced = [...(a === null ? [ext.token] : []), ...(b === null ? [ext.gasToken] : [])]
    return { paid: (a ?? 0n) + (b ?? 0n), unpriced }
  }
  function feeTooLow(need: bigint, paid: bigint, unpriced: Address[], what = '') {
    const why = unpriced.length
      ? ` (this relayer cannot price ${unpriced.join(', ')}, that part counts as 0: pay the fee from a WHYPE gas note)`
      : ''
    return new Error(`fee too low${what}: need ${need} wei of HYPE value, got ${paid}${why}`)
  }

  // ------------------------------------------------------------- legacy per-token pools
  const poolCache = new Map<string, { token: Address; decimals: number; symbol: string }>()
  /** addresses that are not pools (review 3 I-12: /v1/quote?pool=<random> cost a paid read each); bounded, 10 min */
  const notPool = new Map<string, number>()
  async function poolInfo(pool: Address) {
    const c = poolCache.get(pool)
    if (c) return c
    const np = notPool.get(pool)
    if (np && Date.now() - np < 600_000) throw new Error('not a Sotto pool')
    const ok = await pub.readContract({ address: HUB, abi: hubAbi, functionName: 'isPool', args: [pool] })
    if (!ok) {
      if (notPool.size >= 5_000) notPool.clear()
      notPool.set(pool, Date.now())
      throw new Error('not a Sotto pool')
    }
    const token = await pub.readContract({ address: pool, abi: poolAbi, functionName: 'token' })
    const [decimals, symbol] = await Promise.all([
      pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
      pub.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
    ])
    const info = { token, decimals: Number(decimals), symbol }
    poolCache.set(pool, info)
    return info
  }

  async function quote(pool: Address, kind: string, impliedPerToken?: bigint) {
    const gas = LEGACY_POOL_GAS[kind] ?? LEGACY_POOL_GAS.withdraw
    const { token, decimals, symbol } = await poolInfo(pool)
    const costHype = bucketUp(withMargin(gas * (await gasPrice()))) // wei of HYPE, bucketed
    // any token: a swap into WHYPE carries its own price (minOut / amount withdrawn), no oracle needed
    const perToken = impliedPerToken ?? (await hypePerToken(token)) // HYPE wei per 1 whole token
    const fee = bucketUp((costHype * 10n ** BigInt(decimals) + perToken - 1n) / perToken) // round up into a bucket
    return { relayer: account.address, pool, token, symbol, kind, fee: fee.toString(), feeFormatted: formatUnits(fee, decimals), validForSeconds: 60 }
  }

  // ------------------------------------------------------------- vault fees
  /** fee kinds of the vault: the gas kinds + `withdraw_gas` (withdrawal + a gas drop to the recipient) */
  const VAULT_KINDS = [...Object.keys(VAULT_GAS), 'withdraw_gas']
  /** native HYPE sent to a fresh withdrawal address: the same bucketed amount for everybody */
  async function gasDropWei() {
    return bucketUp(cfg.gasDropUnits * (await gasPrice()))
  }
  /** what a gas drop costs on top of the withdrawal: the plain transfer carrying it, and the drop itself */
  async function gasDropCost() {
    return withMargin(GAS_DROP_TRANSFER_GAS * (await gasPrice())) + (await gasDropWei())
  }
  async function vaultCostHype(kind: string): Promise<bigint> {
    if (kind === 'withdraw_gas') return (await vaultCostHype('withdraw')) + (await gasDropCost())
    const gas = VAULT_GAS[kind] ?? VAULT_GAS.withdraw
    return withMargin(gas * (await gasPrice()))
  }
  async function vaultQuote(token: Address, kind: string) {
    if (!VAULT) throw new Error('this relayer has no vault')
    if (!VAULT_KINDS.includes(kind)) throw new Error(`kind = ${VAULT_KINDS.join(' | ')}`)
    const costHype = bucketUp(await vaultCostHype(kind))
    const per = await hypePerToken(token)
    const decimals = await decimalsOf(token)
    const fee = isAddressEqual(token, WHYPE) ? costHype : bucketUp((costHype * 10n ** BigInt(decimals) + per - 1n) / per)
    return { relayer: account.address, vault: VAULT, token, kind, fee: fee.toString(), feeFormatted: formatUnits(fee, decimals), validForSeconds: 60 }
  }

  /** the whole fee table at once (the same response for every client: asking for it reveals nothing) */
  let feeTable: { at: number; value: Promise<unknown> } | null = null
  function vaultFees() {
    if (feeTable && Date.now() - feeTable.at < 15_000) return feeTable.value
    const value = (async () => {
      const tokens = [WHYPE, ...(USDC ? [USDC] : [])]
      const fees: Record<string, Record<string, string>> = {}
      for (const kind of VAULT_KINDS) {
        fees[kind] = {}
        for (const t of tokens) {
          try { fees[kind][t] = (await vaultQuote(t, kind)).fee } catch {}
        }
      }
      return { relayer: account.address, vault: VAULT, chainId, fees, gasDrop: (await gasDropWei()).toString(), validForSeconds: 60, ladder: FEE_LADDER.map(String) }
    })()
    feeTable = { at: Date.now(), value }
    value.catch(() => { feeTable = null })
    return value
  }

  // ------------------------------------------------------------- request parsing
  /**
   * Every encrypted output has the one standard length ENC_OUTPUT_BYTES (1224: payments, change, dummies and deposits
   * all look alike), so its size tells nothing. ENC_OUTPUT_BYTES_LEGACY (e.g. 159, default off) lets clients from
   * before the post-quantum notes transact during a rollout: then all outputs of the transaction have that length.
   */
  function checkOutputs(...outs: Hex[]) {
    const sizes = [cfg.encOutputBytes, cfg.encOutputBytesLegacy].filter((n) => n > 0)
    let len: number | undefined
    for (const o of outs) {
      if (typeof o !== 'string' || !/^0x[0-9a-fA-F]*$/.test(o)) throw new Error('bad encrypted output')
      const n = (o.length - 2) / 2
      if (!sizes.includes(n)) throw new Error(`encrypted outputs must be exactly ${sizes.join(' or ')} bytes (got ${n}): pad them`)
      if (len !== undefined && n !== len) throw new Error('encrypted outputs of one transaction must all have the same length')
      len = n
    }
  }
  function parseVaultProof(p: any) {
    if (typeof p?.proof !== 'string' || !/^0x[0-9a-fA-F]*$/.test(p.proof) || p.proof.length > 2 + 2 * 16_384) throw new Error('bad proof')
    if (!Array.isArray(p.inputNullifiers) || !Array.isArray(p.outputCommitments)) throw new Error('bad proof')
    return {
      proof: p.proof as Hex, // UltraHonk proof bytes
      root: p.root as Hex,
      inputNullifiers: [p.inputNullifiers[0], p.inputNullifiers[1], p.inputNullifiers[2]] as const,
      outputCommitments: [p.outputCommitments[0], p.outputCommitments[1], p.outputCommitments[2]] as const,
      publicAmount: big(p.publicAmount),
      extDataHash: p.extDataHash as Hex,
    }
  }
  function parseVaultExt(e: any) {
    return {
      recipient: getAddress(e.recipient),
      extAmount: big(e.extAmount),
      token: getAddress(e.token),
      relayer: getAddress(e.relayer),
      fee: big(e.fee),
      gasToken: getAddress(e.gasToken),
      gasFee: big(e.gasFee),
      encryptedOutput1: e.encryptedOutput1 as Hex,
      encryptedOutput2: e.encryptedOutput2 as Hex,
      encryptedGasOutput: e.encryptedGasOutput as Hex,
      adapterData: e.adapterData as Hex,
    }
  }
  function parseTicketOrder(o: any): TicketOrder {
    const hex = (x: unknown, what: string) => {
      if (typeof x !== 'string' || !/^0x[0-9a-fA-F]*$/.test(x)) throw new Error(`bad order.${what}`)
      return x as Hex
    }
    return {
      ticket: hex(o.ticket, 'ticket'),
      executor: getAddress(o.executor),
      target: getAddress(o.target),
      callData: hex(o.callData, 'callData'),
      nativeIn: o.nativeIn === true,
      nativeOut: o.nativeOut === true,
      usePermit2: o.usePermit2 === true,
      tokenOut: getAddress(o.tokenOut),
      minOut: big(o.minOut),
      deadline: big(o.deadline),
      encryptedOutput: hex(o.encryptedOutput, 'encryptedOutput'),
      // leg 2 of a two-leg order (launches quoted in KNTQ / MONTRA / VOLTA); absent = single leg
      mid: o.mid === undefined ? ZERO_ADDR : getAddress(o.mid),
      target2: o.target2 === undefined ? ZERO_ADDR : getAddress(o.target2),
      callData2: o.callData2 === undefined ? '0x' : hex(o.callData2, 'callData2'),
      amountOffset2: o.amountOffset2 === undefined ? 0n : big(o.amountOffset2),
      usePermit2Leg2: o.usePermit2Leg2 === true,
    }
  }
  function parseProof(p: any) {
    if (!Array.isArray(p?.inputNullifiers)) throw new Error('bad proof')
    return {
      a: [big(p.a[0]), big(p.a[1])] as const,
      b: [[big(p.b[0][0]), big(p.b[0][1])], [big(p.b[1][0]), big(p.b[1][1])]] as const,
      c: [big(p.c[0]), big(p.c[1])] as const,
      root: p.root as Hex,
      inputNullifiers: p.inputNullifiers as Hex[],
      outputCommitments: [p.outputCommitments[0], p.outputCommitments[1]] as const,
      publicAmount: big(p.publicAmount),
      extDataHash: p.extDataHash as Hex,
    }
  }
  function parseExt(e: any) {
    return {
      recipient: getAddress(e.recipient),
      extAmount: big(e.extAmount),
      relayer: getAddress(e.relayer),
      fee: big(e.fee),
      encryptedOutput1: e.encryptedOutput1 as Hex,
      encryptedOutput2: e.encryptedOutput2 as Hex,
      adapterData: e.adapterData as Hex,
    }
  }

  // ------------------------------------------------------------- bans and in-flight requests (salted hashes only)
  /** request hashes of relayed txs that reverted on-chain: refused before any simulation until the TTL (memory) */
  const banned = new SaltedExpiringSet(Math.max(cfg.banTtlMs, 60_000))
  /** nullifiers of relayed txs that reverted on-chain (persisted) + the circuit breaker's revert counters */
  const state = new RelayerState(cfg.stateDir)
  /** nullifiers / request hashes of requests being simulated or sent and not yet included: never relayed twice */
  const INFLIGHT_MS = 15 * 60_000
  const inflight = new SaltedExpiringSet(INFLIGHT_MS)
  let reverted = 0
  const banPolicy: BanPolicy = { stepsMs: [cfg.banFirstMs, cfg.banSecondMs], finalMs: cfg.banMaxTtlMs, windowMs: cfg.banStrikeWindowMs }
  /** the wallet-facing refusal of notes in a cool-down (HTTP 409, code NOTES_COOLDOWN, retryAfter in unix seconds) */
  function cooldown(untilMs: number): Error {
    const retryAfter = Math.ceil(untilMs / 1000)
    const e = new Error(
      `temporarily refused after a failed attempt (a transaction spending these notes reverted on-chain), retry after ${new Date(retryAfter * 1000).toISOString()}`,
    ) as Error & { httpStatus: number; refusal: { code: string; retryAfter: number } }
    e.httpStatus = 409
    e.refusal = { code: 'NOTES_COOLDOWN', retryAfter }
    return e
  }

  type Claim = { ids: string[]; nullifierIds: string[]; sent: boolean; release(): void; nullifiers: Hex[]; spentAt: Address }
  /**
   * Refuses banned / in-flight nullifiers and requests, then marks them in flight. A nullifier in the persistent ban
   * list stays refused until `spentAt` (the vault / pool) reports it spent: then the ban is moot (any transaction
   * spending it fails the simulation anyway) and is dropped.
   */
  async function claim(to: Address, data: Hex, nullifiers: readonly unknown[], spentAt: Address): Promise<Claim> {
    const ids = [`r:${keccak256(concat([to, data]))}`]
    const raw = new Map<string, bigint>()
    for (const n of nullifiers) {
      const v = big(n)
      if (v !== 0n) raw.set(`n:${v.toString(16)}`, v)
    }
    const nullifierIds = [...raw.keys()]
    ids.push(...nullifierIds)
    const memUntil = Math.max(0, ...ids.map((id) => banned.until(id)))
    if (memUntil > 0) throw cooldown(memUntil)
    if (ids.some((id) => inflight.has(id))) throw new Error('refused: these notes are already being relayed')
    for (const id of ids) inflight.add(id, INFLIGHT_MS)
    const c: Claim = {
      ids,
      nullifierIds,
      nullifiers: [...raw.values()].map((v) => ('0x' + v.toString(16).padStart(64, '0')) as Hex),
      spentAt,
      sent: false,
      release() {
        if (c.sent) return
        for (const id of ids) inflight.delete(id)
      },
    }
    let until = 0
    for (const id of nullifierIds.filter((x) => state.banned(x))) {
      let spent = false
      try {
        const n = ('0x' + raw.get(id)!.toString(16).padStart(64, '0')) as Hex
        spent = (await pub.readContract({ address: spentAt, abi: vaultAbi, functionName: 'isSpent', args: [n] })) === true
      } catch {
        spent = false // cannot tell: keep refusing
      }
      if (!spent) until = Math.max(until, state.bannedUntil(id))
      else state.unban(id)
    }
    if (until > 0) {
      c.release()
      throw cooldown(until)
    }
    return c
  }

  // ------------------------------------------------------------- circuit breaker (per kind, persisted counters)
  type Family = 'ticket' | 'vault' | 'v1'
  const FAMILIES: Family[] = ['ticket', 'vault', 'v1']
  const HOUR = 3_600_000
  const familyOf = (metric: string): Family => (metric === 'ticket' ? 'ticket' : metric.startsWith('v1-') ? 'v1' : 'vault')
  /**
   * Review 3 M-7: who caused the reverts of the last hour, per kind, as salted client keys (memory only, the salt
   * rotates; never a client address). Reverts persisted before a restart have no key: each counts as its own client.
   */
  const revertClients = new SaltedWindowCounter(HOUR)
  const revertBy = new Map<Family, { t: number; c: string }[]>()
  /** relayed transactions per kind in the last hour (the breaker's volume scaling) */
  const sentAt = new Map<Family, number[]>()
  const inHour = (ts: number[], now: number) => ts.filter((t) => now - t < HOUR)
  /** unix ms until which `f` is paused, or null */
  function pausedUntil(f: Family, now = Date.now()): number | null {
    const n = cfg.maxRevertsPerHour
    if (!(n > 0)) return null
    const ts = state.revertTimes(f, HOUR, now)
    const mem = (revertBy.get(f) ?? []).filter((x) => now - x.t < HOUR)
    // distinct clients: the keyed ones of this process + one per revert persisted before it (unknown client)
    const distinct = new Set(mem.map((x) => x.c)).size + Math.max(0, ts.length - mem.length)
    if (distinct < cfg.breakerMinClients) return null
    // volume scaling: busy hours need more reverts (a fixed small number is cheap to reach)
    const need = Math.max(n, Math.ceil(cfg.breakerRevertRatio * inHour(sentAt.get(f) ?? [], now).length))
    // paused while `need` or more reverts are within the last hour: until the oldest of the last `need` leaves the window
    return ts.length >= need ? ts[ts.length - need] + HOUR : null
  }
  function checkBreaker(f: Family) {
    if (pausedUntil(f) === null) return
    const e = new Error(`relaying of ${f} transactions is paused after repeated on-chain reverts; try again later`) as Error & { httpStatus?: number }
    e.httpStatus = 503
    throw e
  }
  function breakerStatus(now = Date.now()) {
    const out: Record<string, string | null> = {}
    for (const f of FAMILIES) {
      const u = pausedUntil(f, now)
      out[f] = u === null ? null : new Date(u).toISOString()
    }
    return out
  }

  // ------------------------------------------------------------- time-dependent reverts (M-4)
  const nowSec = () => BigInt(Math.floor(Date.now() / 1000))
  /** size cap + router deadline headroom of one swap call (`strict`: a known router call that does not decode is refused) */
  function checkSwapCall(what: string, data: Hex, strict = true) {
    if (calldataBytes(data) > MAX_CALLDATA_BYTES) throw new Error(`${what} is too large (max ${MAX_CALLDATA_BYTES} bytes)`)
    let d: bigint | null
    try {
      d = swapDeadlineOf(data)
    } catch (e) {
      if (strict) throw new Error(`${what}: ${(e as Error).message}`)
      return
    }
    if (d !== null && d < nowSec() + BigInt(cfg.minDeadlineSec)) {
      throw new Error(`${what}: swap deadline expired or too close (needs ${cfg.minDeadlineSec} s of headroom)`)
    }
  }
  /** a vault / legacy swap: the order in adapterData, when it decodes as one (other adapters are not checked) */
  function checkAdapterSwap(adapterData: Hex, abi: typeof VAULT_ORDER_ABI | typeof ORDER_ABI) {
    let o: any
    try { [o] = decodeAbiParameters(abi, adapterData) as any } catch { return }
    if (!o || typeof o.callData !== 'string') return
    checkSwapCall('order.callData', o.callData, false)
    if (typeof o.callData2 === 'string' && o.callData2 !== '0x') checkSwapCall('order.callData2', o.callData2, false)
  }

  // ------------------------------------------------------------- simulation (bounded by the limit that is sent)
  /**
   * Runs the transaction with exactly `gas: limit` (the limit it will be sent with): an eth_call from the relayer,
   * without an access list, is the pass/fail check; gasUsed comes from eth_createAccessList at the same bound (one
   * execution), or eth_estimateGas capped at the bound when that is unavailable. Never sends anything.
   * @returns gas used
   */
  async function simulate(to: Address, data: Hex, limit: bigint, abi?: Abi): Promise<bigint> {
    // the simulation's gas price must stay above the base fee of the block it runs in: the cached eth_gasPrice (up to
    // 3 s old) is the base fee itself on Elysium (Nitro), so any rise in between made eth_call fail with "max fee per
    // gas less than block base fee" and refused a valid request (seen live on mainnet 2026-12-01). An eth_call costs
    // nothing; the headroom only needs the relayer's balance to cover limit x price (checked by ensureGas at x3).
    const gp = (await gasPrice()) * SIM_GAS_PRICE_FACTOR
    const from = account.address
    const [called, listed] = await Promise.allSettled([
      pub.call({ account: from, to, data, gas: limit, gasPrice: gp }),
      pub.createAccessList({ account: from, to, data, gas: limit, gasPrice: gp }),
    ])
    // fails at the limit the transaction would carry: never send (an invalid proof, a spent note, a gas trap...)
    if (called.status === 'rejected') throw withErrorName(called.reason, abi)
    let used = listed.status === 'fulfilled' ? listed.value.gasUsed : 0n
    if (!(used > 0n)) used = await pub.estimateGas({ account: from, to, data, gas: limit, gasPrice: gp })
    if (!(used > 0n)) throw new Error('simulation: could not measure the gas of this transaction')
    if (used > limit) throw new Error(`simulation: the transaction needs ${used} gas, more than the ${limit} allowed for its kind`)
    return used
  }

  /** a custom error of the target contract, decoded by name (the raw revert data stays in the cause chain) */
  function withErrorName(e: unknown, abi?: Abi): unknown {
    if (!abi) return e
    let raw: unknown
    for (let c: any = e; c && raw === undefined; c = c.cause) raw = typeof c.data === 'string' ? c.data : c.data?.data ?? c.raw
    if (typeof raw !== 'string' || raw.length < 10 || raw.startsWith('0x08c379a0') || raw.startsWith('0x4e487b71')) return e
    try {
      const d = decodeErrorResult({ abi, data: raw as Hex })
      const err = new Error(`simulation reverted: ${d.errorName}`, { cause: e }) as Error & { reason?: string }
      err.reason = d.errorName
      return err
    } catch {
      return e
    }
  }

  // ------------------------------------------------------------- gas balance (cached, refreshed in the background)
  const BAL_REFRESH_MS = 10_000
  /** a cached balance older than this is awaited (the background loop of start() is not running) */
  const BAL_MAX_STALE_MS = 60_000
  let balCache: { v: bigint; t: number } | null = null
  let balLoad: Promise<bigint> | null = null
  function refreshBalance(): Promise<bigint> {
    balLoad ??= pub.getBalance({ address: account.address })
      .then((v) => {
        balCache = { v, t: Date.now() }
        return v
      })
      .finally(() => {
        balLoad = null
      })
    return balLoad
  }
  async function ensureGas(units: bigint) {
    // an underfunded relayer makes eth_call fail with an empty revert on Elysium: say it clearly instead
    const need = units * (await gasPrice()) * 3n
    const c = balCache
    let v: bigint
    if (c && Date.now() - c.t < BAL_MAX_STALE_MS) {
      v = c.v
      if (Date.now() - c.t >= BAL_REFRESH_MS) refreshBalance().catch(() => {})
    } else {
      v = await refreshBalance()
    }
    // only a balance that looks too low is re-read before refusing (the cache is debited locally after each send)
    if (v < need) v = await refreshBalance()
    if (v < need) {
      console.error(`LOW GAS: relayer ${account.address} has ${formatUnits(v, 18)} HYPE, top it up`)
      throw new Error(`relayer is out of gas (${formatUnits(v, 18)} HYPE), try again later`)
    }
  }

  // ------------------------------------------------------------- the relayer's own sends (src/sender.ts)
  const sender = createSender({
    request: (a) => pub.request(a as any),
    account,
    chainId,
    // the same headroom as the simulation (SIM_GAS_PRICE_FACTOR x the cached eth_gasPrice); priority fee 0
    maxFeePerGas: async () => (await gasPrice()) * SIM_GAS_PRICE_FACTOR,
  })
  /** one signed transaction, one eth_sendRawTransaction; callers hold the `serial` queue */
  async function sendTx(tx: { to: Address; data?: Hex; value?: bigint; gas: bigint }): Promise<Hex> {
    let hash: Hex
    try {
      hash = await sender.send(tx)
    } catch (e) {
      // timeout / failover: the original may be in a pool. It is never re-signed (M-6): watch the original instead
      const h = unknownSendHash(e)
      if (!h) throw e
      console.error('a send timed out or failed over and could not be confirmed yet: watching the original transaction (never re-signed)')
      hash = h
    }
    // sent: from here on nothing is awaited and nothing may throw, or the caller would answer "refused" and release the
    // notes of a transaction that lands
    // debit the cached balance by the worst case at once; the background refresh corrects it
    if (balCache) balCache = { v: balCache.v - tx.gas * (gasPriceCache?.v ?? 0n) * SIM_GAS_PRICE_FACTOR - (tx.value ?? 0n), t: balCache.t }
    // a send may have taken the balance below RELAYER_MIN_GAS_HYPE: top up in the background (never awaited here)
    refreshBalance().then(checkGas, () => {})
    return hash
  }

  // ------------------------------------------------------------- inclusion of our own transactions (one poll loop)
  type Receipt = {
    status: 'success' | 'reverted'
    blockNumber: bigint
    logs: { address: Address; topics: readonly Hex[]; data: Hex; logIndex: number | null }[]
  }
  /** a raw eth_getTransactionReceipt result -> what the relayer uses */
  function toReceipt(r: any): Receipt {
    const status = r.status === '0x1' || r.status === 1 || r.status === 'success' ? 'success' : 'reverted'
    const logs = Array.isArray(r.logs) ? r.logs : []
    return {
      status,
      blockNumber: BigInt(r.blockNumber),
      logs: logs.map((l: any) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex == null ? null : Number(l.logIndex) })),
    }
  }
  /**
   * Direct eth_getTransactionReceipt polling of the relayer's own transactions: every OWN_FAST_MS for the first
   * OWN_FAST_FOR_MS after the send (inclusion on Elysium takes ~0.1-0.3 s), then backing off from OWN_SLOW_MIN_MS to
   * OWN_SLOW_MAX_MS, given up after OWN_TIMEOUT_MS. All pending transactions share one timer; at most one request per
   * hash is in flight. This wait also answers /v1/status long polls and streamed submits of these hashes (ownReceipt).
   */
  const OWN_FAST_MS = 25
  const OWN_FAST_FOR_MS = 3_000
  const OWN_SLOW_MIN_MS = 250
  const OWN_SLOW_MAX_MS = 2_000
  const OWN_TIMEOUT_MS = 10 * 60_000
  type Poll = { hash: Hex; start: number; due: number; busy: boolean; slow: number; p: Promise<Receipt>; ok: (r: Receipt) => void; fail: (e: unknown) => void }
  const polls = new Map<string, Poll>()
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimerAt = 0
  let ownLookups = 0
  function pollReceipt(hash: Hex): Promise<Receipt> {
    const k = hash.toLowerCase()
    const have = polls.get(k)
    if (have) return have.p
    let ok!: (r: Receipt) => void
    let fail!: (e: unknown) => void
    const p = new Promise<Receipt>((a, b) => { ok = a; fail = b })
    const now = Date.now()
    polls.set(k, { hash, start: now, due: now + OWN_FAST_MS, busy: false, slow: 0, p, ok, fail })
    schedulePolls()
    return p
  }
  function schedulePolls() {
    let next = Infinity
    let anyFast = false
    for (const e of polls.values()) {
      if (e.busy) continue
      if (e.due < next) next = e.due
      if (e.due - e.start < OWN_FAST_FOR_MS) anyFast = true
    }
    if (next === Infinity) return
    if (!pollTimer || pollTimerAt > next) {
      if (pollTimer) clearTimeout(pollTimer)
      pollTimerAt = next
      pollTimer = setTimeout(runPolls, Math.max(0, next - Date.now()))
    }
    // a long wait for a slow receipt alone does not hold the process open (the HTTP server does in production)
    if (anyFast) pollTimer.ref?.()
    else pollTimer.unref?.()
  }
  function runPolls() {
    pollTimer = null
    const now = Date.now()
    for (const e of polls.values()) if (!e.busy && e.due <= now) void pollOnce(e)
    schedulePolls()
  }
  async function pollOnce(e: Poll) {
    e.busy = true
    ownLookups++
    let r: Receipt | null = null
    try {
      const raw = await pub.request({ method: 'eth_getTransactionReceipt', params: [e.hash] } as any)
      r = raw ? toReceipt(raw) : null
    } catch {
      r = null // RPC trouble: try again on the schedule
    }
    e.busy = false
    const k = e.hash.toLowerCase()
    if (r) {
      polls.delete(k)
      e.ok(r)
      return
    }
    const now = Date.now()
    const age = now - e.start
    if (age >= OWN_TIMEOUT_MS) {
      polls.delete(k)
      e.fail(new Error('no receipt'))
      return
    }
    e.due = now + (age < OWN_FAST_FOR_MS ? OWN_FAST_MS : Math.min(OWN_SLOW_MAX_MS, OWN_SLOW_MIN_MS * 2 ** e.slow++))
    schedulePolls()
  }

  // ------------------------------------------------------------- gas top-up (earned WHYPE fees -> native HYPE)
  /**
   * The relayer earns its fees in WHYPE but pays gas in native HYPE. When the native balance is below
   * RELAYER_MIN_GAS_HYPE, WHYPE.withdraw(amount) brings it up to RELAYER_TARGET_GAS_HYPE, never leaving less than
   * RELAYER_WHYPE_RESERVE of WHYPE (partial top-ups are fine, amounts below topUpMinWei are skipped). Checked on the
   * background loop of start() and right after every send, never awaited by a request; one evaluation below the
   * minimum per RELAYER_TOPUP_INTERVAL_SEC (a failed unwrap is retried only after it). The unwrap goes through the same
   * sender and the `serial` queue (normal lane: it never collides with or overtakes a priority user send), is
   * simulated first (eth_call at TOPUP_GAS) and waited for with the own-receipt poll. Logs only the relayer's own
   * amounts, balances and its own transaction hash.
   */
  const TOPUP_GAS = 100_000n
  const WHYPE_REFRESH_MS = 60_000
  const whypeAbi = [
    { type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] },
    { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] },
  ] as const
  type TopUp = { at: number; amount: bigint; hash: Hex | null; status: 'pending' | 'success' | 'reverted' | 'failed' }
  let lastTopUp: TopUp | null = null
  /** the last evaluation below the minimum (rate limit), 0 = never */
  let topUpAt = 0
  let topUpRunning = false
  let whypeCache: { v: bigint; t: number } | null = null
  let whypeReadAt = 0
  const topUpCounters = { attempts: 0, ok: 0, failed: 0, alerts: 0 }
  const hype = (wei: bigint) => formatUnits(wei, 18)
  async function refreshWhype(): Promise<bigint> {
    whypeReadAt = Date.now()
    const v = BigInt((await pub.readContract({ address: WHYPE, abi: whypeAbi, functionName: 'balanceOf', args: [account.address] })) as bigint)
    whypeCache = { v, t: Date.now() }
    return v
  }
  /** starts a top-up in the background when the cached balance is below the minimum (cheap: no RPC otherwise) */
  function checkGas(): void {
    if (cfg.gasMinWei <= 0n || topUpRunning) return
    if (balCache && balCache.v >= cfg.gasMinWei) return
    if (topUpAt && Date.now() - topUpAt < cfg.topUpIntervalMs) return
    topUpRunning = true
    void topUp()
      .catch((e) => {
        // RPC trouble reading the balances: the next try after the interval as well (no log line every tick)
        topUpAt = Date.now()
        console.error(`gas top-up: check failed: ${shortError(e)}`)
      })
      .finally(() => { topUpRunning = false })
  }
  /** an error message without long hex (calldata, keys) and without any RPC URL */
  function shortError(e: unknown): string {
    const why = String((e as any)?.shortMessage ?? (e as Error)?.message ?? e).replace(/0x[0-9a-fA-F]{6,}/g, '0x…')
    return redactText(why.replace(/\s+/g, ' ').trim()).slice(0, 200)
  }
  async function topUp() {
    // a fresh balance: the cache is debited by the worst case after each send
    const before = await refreshBalance()
    if (before >= cfg.gasMinWei) return
    topUpAt = Date.now()
    const whype = await refreshWhype()
    const plan = planTopUp({
      hype: before, whype, min: cfg.gasMinWei, target: cfg.gasTargetWei, reserve: cfg.whypeReserveWei, minUnwrap: cfg.topUpMinWei,
    })
    const next = `next check in ${cfg.topUpIntervalMs / 1000} s`
    if (plan.short) {
      topUpCounters.alerts++
      console.error(`ALERT relayer: gas low: ${hype(before)} HYPE < ${hype(cfg.gasMinWei)} minimum and only ${hype(plan.available)} WHYPE above the ${hype(cfg.whypeReserveWei)} reserve to unwrap: send HYPE to the relayer ${account.address}`)
    }
    if (plan.amount === 0n) return
    const amount = plan.amount
    const data = encodeFunctionData({ abi: whypeAbi, functionName: 'withdraw', args: [amount] })
    const t: TopUp = { at: Date.now(), amount, hash: null, status: 'pending' }
    lastTopUp = t
    topUpCounters.attempts++
    try {
      // the same pass/fail check as a relayed tx: eth_call at exactly the gas limit and fee it is sent with
      await pub.call({ account: account.address, to: WHYPE, data, gas: TOPUP_GAS, gasPrice: (await gasPrice()) * SIM_GAS_PRICE_FACTOR })
      const hash = await serial(false, () => sendTx({ to: WHYPE, data, gas: TOPUP_GAS }))
      t.hash = hash
      const r = await pollReceipt(hash)
      t.status = r.status
      const after = await refreshBalance().catch(() => before)
      refreshWhype().catch(() => {})
      if (r.status === 'success') {
        topUpCounters.ok++
        console.log(`gas top-up: unwrapped ${hype(amount)} WHYPE -> HYPE (balance ${hype(before)} -> ${hype(after)} HYPE, tx ${hash})`)
      } else {
        topUpCounters.failed++
        console.error(`gas top-up: the unwrap of ${hype(amount)} WHYPE reverted on-chain (tx ${hash}); ${next}`)
      }
    } catch (e) {
      if (t.status === 'pending') t.status = 'failed'
      topUpCounters.failed++
      console.error(`gas top-up: unwrapping ${hype(amount)} WHYPE failed: ${shortError(e)}; ${next}`)
    }
  }
  /** the `gas` object of /v1/metrics (the relayer's own balances and its last top-up, nothing about users) */
  function gasStatus() {
    const t = lastTopUp
    return {
      hype: balCache ? hype(balCache.v) : null,
      whype: whypeCache ? hype(whypeCache.v) : null,
      lastTopUp: t ? { at: new Date(t.at).toISOString(), amount: hype(t.amount), hash: t.hash, status: t.status } : null,
      low: cfg.gasMinWei > 0n && !!balCache && balCache.v < cfg.gasMinWei,
    }
  }

  // ------------------------------------------------------------- stage timings (aggregate only)
  /** stage times of one relay request (unix ms); only the durations below are kept, as anonymous samples */
  type Trace = { received: number; checked?: number; simulated?: number; sent?: number; included?: number; client?: string }
  let lastActive = 0
  function trace(received = Date.now()): Trace {
    lastActive = Date.now()
    return { received }
  }
  /**
   * last 500 samples per kind (ms): check = received -> local checks, claim and fee check done; sim = -> simulated;
   * send = -> sent (queue + sign + eth_sendRawTransaction); include = sent -> included. Numbers only.
   */
  type Sample = { check: number; sim: number; send: number; include?: number }
  const samples = new Map<string, Sample[]>()
  const watching = new Set<Promise<unknown>>()
  /** metrics + after inclusion: release the claim; a revert bans its nullifiers and request hash */
  let raced = 0
  /** after our transaction reverted: are any of its nullifiers spent now (by another transaction)? read errors = no */
  async function spentElsewhere(c: Claim): Promise<boolean> {
    if (!c.nullifiers.length) return false
    try {
      const r = await Promise.all(c.nullifiers.map((n) => pub.readContract({ address: c.spentAt, abi: vaultAbi, functionName: 'isSpent', args: [n] })))
      return r.some((x) => x === true)
    } catch {
      return false
    }
  }
  /** a client whose relayed transactions reverted too often this hour (review 3 M-7): refused for the rest of it */
  function clientThrottled(client: string | undefined): boolean {
    return cfg.maxRevertsPerClient > 0 && client !== undefined && revertClients.count(`c:${client}`) >= cfg.maxRevertsPerClient
  }
  function watch(metric: string, tr: Trace, hash: Hex, c: Claim) {
    const checked = tr.checked ?? tr.received
    const simulated = tr.simulated ?? checked
    const s: Sample = { check: checked - tr.received, sim: simulated - checked, send: (tr.sent ?? simulated) - simulated }
    const list = samples.get(metric) ?? []
    list.push(s)
    if (list.length > 500) list.shift()
    samples.set(metric, list)
    const fam = familyOf(metric)
    const sends = inHour(sentAt.get(fam) ?? [], Date.now())
    sends.push(Date.now())
    sentAt.set(fam, sends)
    const receipt = pollReceipt(hash)
    // registered before trackOwn: the inclusion time is set before any waiter of ownReceipt() sees the receipt
    const p = receipt
      .then(async (r) => {
        tr.included = Date.now()
        s.include = tr.included - (tr.sent ?? tr.included)
        if (r.status !== 'success') {
          reverted++
          // review 3 M-7: notes that are spent now were spent by ANOTHER transaction (ours reverted): a front-run of
          // the same calldata, or a race with another submit of them. Not a revert the relayer could have predicted:
          // no breaker count and no ban (spent notes can never be relayed again anyway); the client is still counted.
          if (await spentElsewhere(c)) {
            raced++
            if (tr.client !== undefined) revertClients.add(`c:${tr.client}`)
            console.error(`a relayed ${metric} transaction reverted on-chain because its notes were already spent by another transaction (front-run or race): not counted by the breaker`)
            return
          }
          const now = Date.now()
          const { level, until } = state.strike(c.nullifierIds, banPolicy, now)
          // the exact request: as long as its notes (memory, at most RELAY_BAN_TTL_SEC)
          for (const id of c.ids) banned.add(id, Math.min(cfg.banTtlMs, until - now), now)
          const f = fam
          const n = state.recordRevert(f, HOUR)
          // per client (salted, memory only): one client's reverts throttle that client, not everyone
          // (a direct call without a client, e.g. tests / tools, counts as one client)
          const key = tr.client !== undefined ? `c:${tr.client}` : 'internal'
          if (tr.client !== undefined) revertClients.add(key, now)
          const by = (revertBy.get(f) ?? []).filter((x) => now - x.t < HOUR)
          by.push({ t: now, c: revertClients.key(key, now) })
          revertBy.set(f, by)
          // nothing about the request is logged (no hash, no nullifier)
          console.error(`a relayed ${metric} transaction reverted on-chain: its notes are refused for ${Math.round((until - now) / 60_000)} min (revert #${level} of these notes; ${n} ${f} revert(s) in the last hour)`)
          const pu = pausedUntil(f, now)
          if (pu !== null) {
            console.error(`ALERT relayer: ${n} relayed ${f} transactions reverted on-chain within an hour from several clients: relaying of ${f} is PAUSED until ${new Date(pu).toISOString()}`)
          } else if (cfg.maxRevertsPerHour > 0 && n >= cfg.maxRevertsPerHour) {
            console.error(`ALERT relayer: ${n} relayed ${f} transactions reverted on-chain within an hour (not paused: too few distinct clients or a small share of the volume; the clients are throttled)`)
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        for (const id of c.ids) inflight.delete(id)
        watching.delete(p)
      })
    watching.add(p)
    trackOwn(hash, receipt)
  }
  function metrics() {
    const q = (xs: number[], p: number) => (xs.length ? xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null)
    const pq = (xs: number[]) => ({ p50: q(xs, 0.5), p95: q(xs, 0.95) })
    const out: Record<string, unknown> = {}
    for (const [k, list] of samples) {
      // review 3 I-11: with a handful of samples a percentile is close to one request's timing: counts only
      if (list.length < cfg.metricsMinSamples) {
        out[k] = { n: list.length }
        continue
      }
      const done = list.filter((x) => x.include !== undefined)
      const toSent = (x: Sample) => x.check + x.sim + x.send
      out[k] = {
        n: list.length,
        receivedToSentMs: pq(list.map(toSent)),
        sentToIncludedMs: pq(done.map((x) => x.include!)),
        receivedToIncludedMs: pq(done.map((x) => toSent(x) + x.include!)),
        // stages: received -> checked -> simulated -> sent -> included
        checkMs: pq(list.map((x) => x.check)),
        simMs: pq(list.map((x) => x.sim)),
        sendMs: pq(list.map((x) => x.send)),
        includeMs: pq(done.map((x) => x.include!)),
        totalMs: pq(done.map((x) => toSent(x) + x.include!)),
      }
    }
    return out
  }

  // ------------------------------------------------------------- submission (send queue serialized, swaps first)
  type Job = { fn: () => Promise<unknown>; ok: (v: any) => void; fail: (e: unknown) => void }
  const fast: Job[] = []
  const normal: Job[] = []
  let busy = false
  function serial<T>(priority: boolean, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((ok, fail) => {
      ;(priority ? fast : normal).push({ fn, ok, fail })
      void pump()
    })
  }
  async function pump() {
    if (busy) return
    busy = true
    try {
      for (let j = fast.shift() ?? normal.shift(); j; j = fast.shift() ?? normal.shift()) {
        try { j.ok(await j.fn()) } catch (e) { j.fail(e) }
      }
    } finally {
      busy = false
    }
  }

  /**
   * The one way a proof goes on-chain: bounded simulation at `limit`, fee floor from the gas it used, then the same
   * `limit` on the sent transaction. `claim` is released unless the transaction was sent.
   * The simulation runs concurrently with other requests (the claims already keep two requests from spending the same
   * notes); only nonce + signature + eth_sendRawTransaction hold the `serial` queue, where tickets / swaps go first.
   */
  async function submit(o: {
    metric: string
    priority: boolean
    to: Address
    data: Hex
    abi: Abi
    limit: bigint
    claim: Claim
    trace: Trace
    /** HYPE wei the relayer must be paid for this gas use (with margin and any extras) */
    floor: (gasUsed: bigint) => Promise<bigint>
    paid: bigint
    unpriced?: Address[]
  }): Promise<Hex> {
    o.trace.checked = Date.now()
    await ensureGas(o.limit)
    const used = await simulate(o.to, o.data, o.limit, o.abi)
    o.trace.simulated = Date.now()
    const need = await o.floor(used)
    if (o.paid < need) throw feeTooLow(need, o.paid, o.unpriced ?? [], ' for the gas this transaction uses')
    // the same gas limit as the simulation and no access list: the transaction runs exactly as simulated
    const hash = await serial(o.priority, () => sendTx({ to: o.to, data: o.data, gas: o.limit }))
    o.claim.sent = true
    o.trace.sent = Date.now()
    try {
      watch(o.metric, o.trace, hash, o.claim)
    } catch (e) {
      console.error(`watching a sent transaction failed: ${logSafeErrorText(e)}`)
    }
    return hash
  }
  async function withClaim<T>(c: Claim, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      c.release()
      throw e
    }
  }

  // ------------------------------------------------------------- POST /v1/vault/transact
  async function vaultTransact(body: any, tr: Trace = trace()) {
    if (!VAULT) throw new Error('this relayer has no vault')
    const proof = parseVaultProof(body.proof)
    const ext = parseVaultExt(body.extData)
    if (!isAddressEqual(ext.relayer, account.address)) throw new Error(`extData.relayer must be ${account.address}`)
    if (ext.extAmount > 0n) throw new Error('deposits are sent by the depositor, not the relayer')
    checkOutputs(ext.encryptedOutput1, ext.encryptedOutput2, ext.encryptedGasOutput)
    const kind = ext.extAmount < 0n ? (ext.adapterData !== '0x' ? 'swap' : 'withdraw') : 'transfer'
    const drop = body.gasDrop === true
    if (drop && kind !== 'withdraw') throw new Error('gasDrop is only for withdrawals')
    checkBreaker('vault')
    if (kind === 'swap') checkAdapterSwap(ext.adapterData, VAULT_ORDER_ABI)
    const data = encodeFunctionData({ abi: vaultAbi, functionName: 'transact', args: [proof, ext] })
    const limit = gasLimit(VAULT_GAS, kind)
    const c = await claim(VAULT, data, proof.inputNullifiers, VAULT)
    return withClaim(c, async () => {
      // a drop goes to a fresh externally owned address (a contract recipient would not need, or might reject, it)
      if (drop && (await pub.getCode({ address: ext.recipient }))) throw new Error('gasDrop recipient must be a plain address')
      // what the relayer is paid, in HYPE: main-token fee + gas-note fee (a part it cannot price counts as 0)
      const { paid, unpriced } = await vaultPaid(ext)
      const cost = await vaultCostHype(drop ? 'withdraw_gas' : kind)
      if (paid * 10n < cost * 9n) throw feeTooLow(cost, paid, unpriced)
      // read before the send: an error after it would answer "refused" for a withdrawal that lands
      const amount = drop ? await gasDropWei() : 0n
      // swaps first: a private trade must not wait behind transfers / withdrawals / background consolidations
      const hash = await submit({
        metric: kind, priority: kind === 'swap', to: VAULT, data, abi: vaultAbi, limit, claim: c, trace: tr, paid, unpriced,
        floor: async (used) => withMargin(used * (await gasPrice())) + (drop ? await gasDropCost() : 0n),
      })
      if (!drop) return { hash }
      const p = sendGasDrop(ext.recipient, hash, amount).finally(() => drops.delete(p))
      drops.add(p)
      return { hash, gasDrop: amount.toString() }
    })
  }

  // ------------------------------------------------------------- POST /v1/vault/ticket
  /**
   * Pre-proved ticket + click-time order. Checks are local (signature, deadline, fee) before the one simulation; the
   * ticket is "open" (extData.relayer = the adapter, which forwards the fee to whoever executes) or names us.
   */
  async function vaultTicket(body: any, tr: Trace = trace()) {
    if (!VAULT || !TICKET_ADAPTER) throw new Error('this relayer has no ticket adapter')
    const proof = parseVaultProof(body.proof)
    const ext = parseVaultExt(body.extData)
    const order = parseTicketOrder(body.order ?? {})
    const signature = body.signature as Hex
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error('bad signature')
    if (!isAddressEqual(ext.recipient, TICKET_ADAPTER)) throw new Error('not a ticket (recipient must be the ticket adapter)')
    if (ext.extAmount >= 0n) throw new Error('not a ticket (no unshield)')
    if (!isAddressEqual(ext.relayer, TICKET_ADAPTER) && !isAddressEqual(ext.relayer, account.address)) {
      throw new Error(`extData.relayer must be the ticket adapter or ${account.address}`)
    }
    if (!isAddressEqual(order.executor, ZERO) && !isAddressEqual(order.executor, account.address)) {
      throw new Error('order is for another relayer')
    }
    checkOutputs(ext.encryptedOutput1, ext.encryptedOutput2, ext.encryptedGasOutput, order.encryptedOutput)
    checkBreaker('ticket')
    const t = decodeTicketData(ext.adapterData)
    // headroom for inclusion: an order / ticket / router deadline that passes between the simulation (at `latest`)
    // and inclusion reverts at the relayer's cost
    const now = nowSec()
    if (order.deadline < now + BigInt(cfg.minDeadlineSec)) {
      throw new Error(`order deadline expired or too close (needs ${cfg.minDeadlineSec} s of headroom)`)
    }
    if (t.expiry < now + BigInt(cfg.minTicketExpirySec)) {
      throw new Error(`ticket expired or about to expire (needs ${cfg.minTicketExpirySec} s of headroom): prove a new one`)
    }
    checkSwapCall('order.callData', order.callData)
    if (order.callData2 !== '0x') checkSwapCall('order.callData2', order.callData2)
    const signer = await recoverTicketOrderSigner(ticketDomain(chainId, TICKET_ADAPTER), order, signature)
    if (!isAddressEqual(signer, t.orderSigner)) throw new Error('bad order signature')
    const data = encodeFunctionData({ abi: ticketAdapterAbi, functionName: 'execute', args: [proof, ext, order, signature] })
    const limit = gasLimit(VAULT_GAS, 'ticket')
    const c = await claim(TICKET_ADAPTER, data, proof.inputNullifiers, VAULT)
    return withClaim(c, async () => {
      const { paid, unpriced } = await vaultPaid(ext)
      const cost = await vaultCostHype('ticket')
      if (paid * 10n < cost * 9n) throw feeTooLow(cost, paid, unpriced)
      const hash = await submit({
        metric: 'ticket', priority: true, to: TICKET_ADAPTER, data, abi: ticketAdapterAbi, limit, claim: c, trace: tr, paid, unpriced,
        floor: async (used) => withMargin(used * (await gasPrice())),
      })
      return { hash }
    })
  }

  const dropCounters = { sent: 0, failed: 0, retried: 0, estimateFailed: 0 }
  /** gas limit of a gas drop of `amount` to `to` (see GAS_DROP_MAX_GAS): estimated with the fee the drop is sent with */
  async function gasDropLimit(to: Address, amount: bigint): Promise<bigint> {
    const fee = (await gasPrice()) * SIM_GAS_PRICE_FACTOR
    let est: bigint
    try {
      est = BigInt((await pub.request({
        method: 'eth_estimateGas',
        params: [{ from: account.address, to, value: numberToHex(amount), maxFeePerGas: numberToHex(fee), maxPriorityFeePerGas: '0x0' }],
      } as any)) as string)
    } catch (e) {
      dropCounters.estimateFailed++
      console.error(`gas drop: eth_estimateGas failed, sending with ${GAS_DROP_FALLBACK_GAS} gas: ${logSafeErrorText(tagRpcMethod(e, 'eth_estimateGas'))}`)
      return GAS_DROP_FALLBACK_GAS
    }
    const limit = est + est / 4n + 1000n
    return limit < GAS_DROP_TRANSFER_GAS ? GAS_DROP_TRANSFER_GAS : limit > GAS_DROP_MAX_GAS ? GAS_DROP_MAX_GAS : limit
  }

  /**
   * after the withdrawal is included: native HYPE to its recipient (only if the withdrawal succeeded). A clean refusal
   * is tried once more after cfg.gasDropRetryMs (a fresh estimate, the nonce reloaded); a nonce-type refusal is not
   * (those exact bytes may be known: a second, re-signed drop could pay twice).
   */
  async function sendGasDrop(to: Address, after: Hex, amount: bigint) {
    try {
      // the withdrawal's own receipt poll (watch) answers this: no second poll of the same hash
      const r = await ownReceipt(after, 120_000)
      if (!r || r.status !== 'success') return
    } catch (e) {
      console.error(`gas drop failed: waiting for the withdrawal: ${logSafeErrorText(e)}`)
      return
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const gas = await gasDropLimit(to, amount)
        await serial(false, () => sendTx({ to, value: amount, gas }))
        dropCounters.sent++
        return
      } catch (e) {
        const again = attempt < GAS_DROP_TRIES && !isNonceRefusal(e)
        // the full error chain and the RPC method; nothing about the user (no address, no hash: hex is cut to 0x…)
        console.error(
          `gas drop failed (attempt ${attempt}/${GAS_DROP_TRIES}${again ? `, retrying in ${cfg.gasDropRetryMs} ms` : ''}) ` +
          `at ${rpcMethodOf(e) ?? 'no RPC method'}: ${logSafeErrorText(e)}`,
        )
        if (!again) {
          dropCounters.failed++
          return
        }
        dropCounters.retried++
        await new Promise((ok) => setTimeout(ok, cfg.gasDropRetryMs))
      }
    }
  }
  /** gas drops still running (for idle()) */
  const drops = new Set<Promise<void>>()

  // ------------------------------------------------------------- POST /v1/transact (legacy per-token pools)
  async function transact(body: any, tr: Trace = trace()) {
    const pool = getAddress(body.pool)
    const proof = parseProof(body.proof)
    const ext = parseExt(body.extData)
    if (!isAddressEqual(ext.relayer, account.address)) throw new Error(`extData.relayer must be ${account.address}`)
    if (ext.extAmount > 0n) throw new Error('deposits are sent by the depositor, not the relayer')
    checkBreaker('v1')
    if (ext.extAmount < 0n && ext.adapterData !== '0x') checkAdapterSwap(ext.adapterData, ORDER_ABI)
    const data = encodeFunctionData({ abi: poolAbi, functionName: 'transact', args: [proof, ext] })
    const c = await claim(pool, data, proof.inputNullifiers, pool)
    return withClaim(c, async () => {
      const { decimals } = await poolInfo(pool) // also: `pool` is a Sotto pool
      let kind = ext.extAmount < 0n ? (ext.adapterData !== '0x' ? 'swap' : 'withdraw') : 'transfer'
      let implied: bigint | undefined
      if (kind === 'swap') {
        let o: any
        try { [o] = decodeAbiParameters(ORDER_ABI, ext.adapterData) as any } catch {}
        if (o) {
          // a swap into a token without a pool creates that pool (much more gas): its own kind, like the wallet quotes it
          if (!isAddressEqual(o.tokenOut, ZERO)) {
            const p = await pub.readContract({ address: HUB, abi: hubAbi, functionName: 'poolOf', args: [o.tokenOut] })
            if (isAddressEqual(p, ZERO)) kind = 'swap_new_pool'
          }
          const withdrawn = -ext.extAmount
          if (isAddressEqual(o.tokenOut, WHYPE) && withdrawn > 0n && o.minOut > 0n) {
            implied = (o.minOut * 10n ** BigInt(decimals)) / withdrawn
          }
        }
      }
      const q = await quote(pool, kind, implied)
      if (ext.fee * 10n < BigInt(q.fee) * 9n) throw new Error(`fee too low: need ${q.fee}`)
      const per = implied ?? (await hypePerToken(q.token))
      const paid = (ext.fee * per) / 10n ** BigInt(decimals)
      const hash = await submit({
        metric: `v1-${kind}`, priority: kind.startsWith('swap'), to: pool, data, abi: poolAbi, limit: gasLimit(LEGACY_POOL_GAS, kind), claim: c, trace: tr, paid,
        floor: async (used) => withMargin(used * (await gasPrice())),
      })
      return { hash }
    })
  }

  // ------------------------------------------------------------- background refresh (gas price, balance, warm RPC)
  let loop: ReturnType<typeof setInterval> | null = null
  /**
   * Warms every cache the click path reads (gas price, balance, nonce, WHYPE / USDC decimals), then keeps gas price and
   * balance fresh: gas price every RELAY_FEE_REFRESH_MS while relaying (a relay request within 2 min), every
   * RELAY_IDLE_REFRESH_MS otherwise; this also keeps the RPC connection warm. Resolves once warmed (failures are
   * retried lazily on first use).
   */
  async function start() {
    if (!loop) {
      loop = setInterval(() => {
        const now = Date.now()
        const active = now - lastActive < 120_000
        const age = gasPriceCache ? now - gasPriceCache.t : Infinity
        if (age >= (active ? cfg.feeRefreshMs : cfg.idleRefreshMs) - 50) refreshGasPrice().catch(() => {})
        const balAge = balCache ? now - balCache.t : Infinity
        if (balAge >= (active ? BAL_REFRESH_MS : 6 * BAL_REFRESH_MS)) refreshBalance().catch(() => {})
        // WHYPE balance for /v1/metrics; the top-up itself always reads both balances fresh
        if (cfg.gasMinWei > 0n && now - whypeReadAt >= WHYPE_REFRESH_MS) refreshWhype().catch(() => {})
        checkGas()
      }, cfg.feeRefreshMs)
      loop.unref?.()
    }
    await Promise.allSettled([
      refreshGasPrice(), refreshBalance(), sender.warm(), decimalsOf(WHYPE), ...(USDC ? [decimalsOf(USDC)] : []),
      ...(cfg.gasMinWei > 0n ? [refreshWhype()] : []),
    ])
    // a relayer that starts below the minimum tops up at once (in the background)
    checkGas()
  }
  function stop() {
    if (loop) clearInterval(loop)
    loop = null
  }

  // ------------------------------------------------------------- http
  function send(res: ServerResponse, code: number, body: unknown, cache = 'no-store') {
    res.writeHead(code, {
      'content-type': 'application/json',
      'cache-control': cache,
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      // browsers cache the CORS preflight (Chrome caps it at 2 h): no extra round trip before a trade
      'access-control-max-age': '7200',
    })
    res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  }
  async function readBody(req: IncomingMessage) {
    let s = ''
    for await (const c of req) {
      s += c
      if (s.length > 200_000) throw new Error('body too large')
    }
    return JSON.parse(s || '{}')
  }

  /**
   * The address the rate limiter counts (hashed with a rotating salt, never stored or logged in the clear): the
   * socket peer, or with TRUST_PROXY the LAST x-forwarded-for hop, the one our own reverse proxy appended. Earlier
   * hops are whatever the client sent and are never used.
   */
  function clientOf(req: IncomingMessage): string {
    if (cfg.trustProxy) {
      const h = req.headers['x-forwarded-for']
      const hops = (Array.isArray(h) ? h.join(',') : h ?? '').split(',').map((x) => x.trim()).filter(Boolean)
      if (hops.length) return hops[hops.length - 1]
    }
    return req.socket.remoteAddress ?? '?'
  }
  const limiter = new SaltedRateLimiter(cfg.rateLimitPerMin)
  /** /v1/status has its own bucket: a wallet long-polling its receipts must not eat the budget of its next trade */
  const statusLimiter = new SaltedRateLimiter(cfg.statusRateLimitPerMin)

  // ------------------------------------------------------------- receipts for /v1/status (ONE shared block watcher)
  /** tick of the shared watcher (one Elysium block); what it looks up is bounded below */
  const STATUS_POLL_MS = 100
  /** distinct hashes long-polled at once; beyond this a long poll answers at once (pending) */
  const MAX_WAITING = 1_000
  /**
   * Paid RPC (Alchemy bills every call): the watcher only serves hashes this relayer did not send (rare: e.g. after a
   * restart). Each such hash is looked up at most every FOREIGN_LOOKUP_MS, and all of them together at most
   * FOREIGN_LOOKUPS_PER_S times a second, so long polls on random hashes cannot turn into an unbounded RPC bill.
   * The relayer's own transactions never reach the watcher: the receipt wait of watch() answers them (ownReceipt).
   */
  const FOREIGN_LOOKUP_MS = 1_000
  const FOREIGN_LOOKUPS_PER_S = 20
  const lastLookup = new Map<string, number>()
  let lookupBudget = { t: 0, n: 0 }
  /** transactions this relayer sent: receipt (or the pending wait for it), kept 30 min, at most OWN_MAX */
  const OWN_MAX = 5_000
  const own = new Map<string, { p: Promise<Receipt | null>; r?: Receipt | null; at: number }>()
  function trackOwn(hash: Hex, receipt: Promise<unknown>) {
    const k = hash.toLowerCase()
    const e: { p: Promise<Receipt | null>; r?: Receipt | null; at: number } = { p: receipt.then((r) => r as Receipt, () => null), at: Date.now() }
    e.p.then((r) => {
      e.r = r
      // long polls of this hash that already joined the shared watcher get it at once
      const set = r ? waiters.get(k) : undefined
      if (set && r) {
        waiters.delete(k)
        for (const done of set) done(r)
      }
    })
    own.set(k, e)
    // oldest first (insertion order): drop what is older than 30 min, and the oldest beyond OWN_MAX
    for (const [h, x] of own) {
      if (own.size <= OWN_MAX && Date.now() - x.at < 30 * 60_000) break
      own.delete(h)
    }
  }
  /** the receipt of one of our own transactions (pending: null after ms), or undefined for any other hash */
  async function ownReceipt(hash: Hex, ms: number): Promise<Receipt | null | undefined> {
    const e = own.get(hash.toLowerCase())
    if (!e || Date.now() - e.at > 30 * 60_000) return undefined
    if (e.r !== undefined) return e.r
    if (ms <= 0) return null
    let timer: ReturnType<typeof setTimeout> | undefined
    const r = await Promise.race([e.p, new Promise<null>((ok) => { timer = setTimeout(() => ok(null), ms) })])
    clearTimeout(timer)
    return r
  }
  function takeLookup(k: string, now: number): boolean {
    if (now - (lastLookup.get(k) ?? 0) < FOREIGN_LOOKUP_MS) return false
    if (now - lookupBudget.t >= 1000) lookupBudget = { t: now, n: 0 }
    if (lookupBudget.n >= FOREIGN_LOOKUPS_PER_S) return false
    lookupBudget.n++
    lastLookup.set(k, now)
    return true
  }
  const waiters = new Map<string, Set<(r: Receipt | null) => void>>()
  const lookups = new Map<string, Promise<Receipt | null>>()
  let blockWatcher: Promise<void> | null = null
  /** the receipt or null (pending / unknown); concurrent lookups of one hash share one RPC call */
  function lookup(hash: Hex): Promise<Receipt | null> {
    const k = hash.toLowerCase()
    let p = lookups.get(k)
    if (!p) {
      p = pub.getTransactionReceipt({ hash }).then((r) => r as Receipt, () => null).finally(() => lookups.delete(k))
      lookups.set(k, p)
    }
    return p
  }
  async function watchBlocks() {
    while (waiters.size) {
      await new Promise((ok) => setTimeout(ok, STATUS_POLL_MS))
      // every waited-for hash is looked up at most every FOREIGN_LOOKUP_MS, all together within the budget (no
      // eth_blockNumber poll: a lookup per hash and second is what bounds the cost, not the block rate)
      const now = Date.now()
      await Promise.all([...waiters.keys()].filter((k) => takeLookup(k, now)).map(async (k) => {
        const r = await lookup(k as Hex)
        const set = waiters.get(k)
        if (!r || !set) return
        waiters.delete(k)
        lastLookup.delete(k)
        for (const done of set) done(r)
      }))
    }
    blockWatcher = null
  }
  /** the receipt as soon as it exists, or null after `ms` */
  async function waitReceipt(hash: Hex, ms: number): Promise<Receipt | null> {
    // our own transaction: answered by the receipt wait the relayer runs anyway (no extra RPC request)
    const mine = await ownReceipt(hash, ms)
    if (mine !== undefined) return mine
    const first = await lookup(hash)
    lastLookup.set(hash.toLowerCase(), Date.now())
    if (first || ms <= 0) return first
    const k = hash.toLowerCase()
    if (!waiters.has(k) && waiters.size >= MAX_WAITING) return null
    return new Promise((ok) => {
      const set = waiters.get(k) ?? new Set()
      waiters.set(k, set)
      const timer = setTimeout(() => {
        set.delete(done)
        if (set.size === 0 && waiters.get(k) === set) {
          waiters.delete(k)
          lastLookup.delete(k)
        }
        ok(null)
      }, ms)
      const done = (r: Receipt | null) => { clearTimeout(timer); ok(r) }
      set.add(done)
      blockWatcher ??= watchBlocks()
    })
  }
  const HASH_RE = /^0x[0-9a-fA-F]{64}$/
  /** the wallet-facing receipt (also /v1/status): logs let the wallet insert its new leaves at once; public anyway */
  const receiptBody = (r: Receipt) => ({
    status: r.status === 'success' ? 'success' : 'reverted',
    blockNumber: r.blockNumber,
    logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex })),
  })
  const toJson = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v))

  /**
   * POST ...?stream=1: everything that fails BEFORE the transaction is sent answers exactly as without the stream
   * (status + JSON error). Once sent: HTTP 200 application/x-ndjson, one line per event, each flushed at once:
   *   {"event":"sent","hash","gasDrop"?,"timings":{"checkMs","simMs","sendMs"}}
   *   {"event":"included","status","blockNumber","logs","timings":{"includeMs","totalMs"}}  or, after 30 s, {"event":"pending"}
   * A client that goes away changes nothing (the relayer's own receipt tracking goes on).
   */
  async function stream(res: ServerResponse, tr: Trace, run: (tr: Trace) => Promise<{ hash: Hex; gasDrop?: string }>) {
    const out = await run(tr) // throws before the send: the caller answers with the usual error
    res.on('error', () => {})
    let closed = false
    const gone = new Promise<undefined>((ok) => res.once('close', () => { closed = true; ok(undefined) }))
    const line = (x: unknown) => {
      if (!closed && !res.destroyed && !res.writableEnded) res.write(toJson(x) + '\n')
    }
    res.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      // browsers cache the CORS preflight (Chrome caps it at 2 h): no extra round trip before a trade
      'access-control-max-age': '7200',
    })
    const sent = tr.sent ?? Date.now()
    const checked = tr.checked ?? tr.received
    const simulated = tr.simulated ?? checked
    line({
      event: 'sent', hash: out.hash, ...(out.gasDrop !== undefined ? { gasDrop: out.gasDrop } : {}),
      timings: { checkMs: checked - tr.received, simMs: simulated - checked, sendMs: sent - simulated },
    })
    const r = await Promise.race([ownReceipt(out.hash, Math.max(0, cfg.streamWaitMs - (Date.now() - sent))), gone])
    if (closed) return
    if (r) {
      const at = tr.included ?? Date.now()
      line({ event: 'included', ...receiptBody(r), timings: { includeMs: at - sent, totalMs: at - tr.received } })
    } else {
      line({ event: 'pending' })
    }
    res.end()
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const received = Date.now()
    try {
      if (req.method === 'OPTIONS') return send(res, 204, {})
      const url = new URL(req.url ?? '/', 'http://x')
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts[0] === 'v1' && parts[1] === 'status') {
        if (statusLimiter.limited(clientOf(req))) return send(res, 429, { error: 'slow down' })
        // nothing is looked up for something that is not a transaction hash
        if (parts.length !== 3 || !HASH_RE.test(parts[2])) return send(res, 400, { error: 'bad transaction hash' })
        // ?wait=ms: long poll, answers the moment the receipt exists (saves the client's polling interval)
        const waitMs = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 0) || 0, 0), 30_000)
        const r = await waitReceipt(parts[2] as Hex, waitMs)
        if (!r) return send(res, 200, { status: 'pending' })
        // the logs let the wallet insert its new leaves at once (no wait for the indexer); they are public anyway
        return send(res, 200, receiptBody(r))
      }
      if (limiter.limited(clientOf(req))) return send(res, 429, { error: 'slow down' })
      if (url.pathname === '/health' || url.pathname === '/v1/info') {
        // cached (review 3 I-12: /health and /v1/info cost a paid getBalance per request); at most BAL_REFRESH_MS old
        const bal = balCache && Date.now() - balCache.t < BAL_REFRESH_MS ? balCache.v : await refreshBalance()
        return send(res, 200, {
          relayer: account.address, chainId, hub: HUB, vault: VAULT ?? null, ticketAdapter: TICKET_ADAPTER ?? null, gasBalance: formatUnits(bal, 18),
          // native HYPE below RELAYER_MIN_GAS_HYPE (the WHYPE top-up did not, or could not, refill it yet): /health reports gasLow
          gasLow: cfg.gasMinWei > 0n && bal < cfg.gasMinWei,
          // circuit breaker: kind -> paused until (ISO time) or null
          paused: breakerStatus(),
          // encrypted output lengths it accepts (one per transaction): the uniform note, and old clients' if allowed
          encOutputBytes: [cfg.encOutputBytes, cfg.encOutputBytesLegacy].filter((n) => n > 0),
          ...(deps.rpcHealth ? { rpc: deps.rpcHealth() } : {}),
        })
      }
      if (url.pathname === '/v1/quote') {
        return send(res, 200, await quote(getAddress(url.searchParams.get('pool') ?? ''), url.searchParams.get('kind') ?? 'withdraw'))
      }
      if (url.pathname === '/v1/vault/fees') {
        return send(res, 200, await vaultFees(), 'public, max-age=10')
      }
      if (url.pathname === '/v1/metrics') {
        return send(res, 200, { queue: { fast: fast.length, normal: normal.length }, kinds: metrics(), reverted, paused: breakerStatus(), gas: gasStatus() })
      }
      if (url.pathname === '/v1/vault/quote') {
        return send(res, 200, await vaultQuote(getAddress(url.searchParams.get('token') ?? ''), url.searchParams.get('kind') ?? 'withdraw'))
      }
      const op = req.method !== 'POST' ? undefined
        : url.pathname === '/v1/vault/ticket' ? vaultTicket
        : url.pathname === '/v1/vault/transact' ? vaultTransact
        : url.pathname === '/v1/transact' ? transact
        : undefined
      if (op) {
        const tr = trace(received)
        // memory only, for this request: its reverts are counted per (salted) client (review 3 M-7)
        tr.client = clientOf(req)
        if (clientThrottled(tr.client)) {
          return send(res, 429, { error: 'too many of your relayed transactions reverted on-chain in the last hour; try again later', code: 'CLIENT_REVERTS' })
        }
        const body = await readBody(req)
        if (url.searchParams.get('stream') === '1') return await stream(res, tr, (t) => op(body, t))
        return send(res, 200, await op(body, tr))
      }
      send(res, 404, { error: 'not found' })
    } catch (e) {
      // a streamed answer that already started (nothing in it can fail after the `sent` line, but never write twice)
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      const msg = (e as any)?.shortMessage ?? (e as Error).message
      // surface the raw revert data so clients can decode it (custom errors, nested router reverts)
      let data: unknown
      let reason: string | undefined
      for (let c: any = e; c; c = c.cause) {
        data ??= c.raw ?? c.data?.data ?? (typeof c.data === 'string' ? c.data : undefined)
        reason ??= c.reason ?? c.data?.errorName ?? undefined
      }
      send(res, (e as any)?.httpStatus ?? 400, {
        // redactText: an RPC URL (with its key) must never reach a client, whatever error carried it
        error: redactText(String(msg).replace(/\s+/g, ' ').trim()),
        // a refusal the wallet should act on (NOTES_COOLDOWN: wait until retryAfter, then re-quote)
        ...((e as any)?.refusal ?? {}),
        reason,
        details: typeof (e as any)?.details === 'string' ? redactText((e as any).details) : undefined,
        revertData: typeof data === 'string' ? data : data ? JSON.stringify(data) : undefined,
      })
    }
  }

  return {
    handle,
    vaultTransact,
    vaultTicket,
    transact,
    quote,
    vaultQuote,
    vaultFees,
    gasLimit,
    simulate,
    start,
    stop,
    /** for tests: resolves once every receipt being watched has been handled */
    idle: async () => { while (watching.size || drops.size) await Promise.allSettled([...watching, ...drops]) },
    /** aggregate counters only */
    stats: () => ({
      reverted, raced, banned: banned.size(), bannedNotes: state.size(), inflight: inflight.size(), waiting: waiters.size, paused: breakerStatus(),
      ownPolling: polls.size, ownLookups, sender: sender.stats(), gasDrops: { ...dropCounters }, topUp: { ...topUpCounters, running: topUpRunning },
    }),
    /** for tests / ops: run the gas top-up check now (background, rate-limited like the loop) */
    checkGas,
  }
}

export type Relayer = ReturnType<typeof createRelayer>
