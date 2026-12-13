/**
 * REWARDS — the task engine shared by the site wallet and the extension.
 *
 * Tasks give POINTS. The progress bar fills with points; three stations sit at point thresholds (levels 0, 1, 2).
 * Reaching a station unlocks a claim there: the `SottoRewards` contract pays that station's HYPE to the user's public
 * address. Since `SottoRewardsV3` EACH station can be claimed once per address, at its full amount, in any order (a
 * station already claimed in the earlier V1 / V2 pool stays claimed). Claiming never resets or stops the points: they
 * keep counting on the device, per wallet / account, and do not depend on which pool contract is live. Points are local
 * only: not a token, never sent anywhere. Everything to tune lives in REWARDS_CONFIG.
 *
 * One-off tasks give their points when done; volume tasks give points as USD volume accrues (capped). Finished wallet
 * actions (`DoneAction`, actions.ts) move counters kept ON THIS DEVICE.
 *
 * Privacy of the record on the device:
 *  - the record is stored where the wallet already encrypts (the site wallet: its viewing-key store; the extension:
 *    the keyring's encrypted state), per wallet / account;
 *  - it keeps counts and USD sums (cents) only — never an address, a hash, a token amount, a note or a time per action
 *    (only when tracking started and when each task first completed);
 *  - nothing about it is sent anywhere while the user uses the wallet.
 *
 * The bar on the device is the product's guide, not a proof: the site never takes its points. CLAIMING is where privacy
 * toward Sotto ends (owner decision 2026-12-10, after farmers claimed with points that existed only in their browser
 * and one deposit cycled through many addresses): the contract (`SottoRewardsV3`, like V2) pays only with the site's
 * attestation (POST /api/rewards/attest), and the site signs (claimant, level, deadline) only when the wallet's
 * disclosure (rewardsProof.ts) shows
 *  1. that it HOLDS the station's USD threshold in its private balance now (proofs over unspent notes), and
 *  2. the station's points, recomputed by the site from the wallet's private transactions it verifies on chain. Tasks
 *     with no on-chain trace (`verifiable: false`) give no points at all.
 * The disclosure shows Sotto which private funds and actions are the wallet's and links them to the claiming address;
 * both claim UIs say so before the user claims (DISCLOSURE_WARNING). The private key never leaves the wallet.
 */
import { encodeFunctionData, getAddress, isAddress, parseAbi, type Address, type Hex } from 'viem'

import type { DoneAction } from './actions'
import { ERR, rpcError } from './errors'
import type { RewardDisclosure } from './rewardsProof'

export const REWARD_LEVELS = 3
export type RewardLevel = 0 | 1 | 2

/** what a task measures (counts of actions, or USD volume) */
export type RewardMetric =
  | 'shield'
  | 'send'
  | 'swap'
  | 'withdrawFresh'
  | 'memeRound'
  | 'orderPlaced'
  | 'orderFilled'
  | 'hyperEvm'
  | 'connect'
  | 'extension'
  | 'perpsRound'
  | 'swapUsd'
  | 'memeUsd'
  | 'withdrawUsd'

export interface RewardTask {
  id: string
  /** short title ("Private swaps: $200") */
  title: string
  /** one line: how to do it */
  how: string
  /** points when done; a `usd` task gives them in proportion to its volume (target = full points) */
  points: number
  metric: RewardMetric
  /** a count, or USD for a `usd` task */
  target: number
  unit: 'count' | 'usd'
  /** where to do it: a site path (null: not on the site), an extension tab */
  site: string | null
  extension: 'home' | 'swap' | 'orders' | 'perps' | 'settings'
  /**
   * the site can check it on chain from the wallet's disclosure (rewardsProof.ts). A task without an on-chain trace
   * (an order placed, a connection, which app made an action) cannot be checked: it gives 0 points.
   */
  verifiable: boolean
}

/**
 * THE CONFIG: station thresholds (points) and the tasks. Every point comes from a task the site verifies on chain at
 * claim time. Station 1 takes a minute or two (make private + one private send = 100); station 2 a few minutes (a swap
 * and a fresh withdrawal on top, ~$50 of volume); station 3 ~10+ minutes and ~$200 of volume (e.g. every one-off task
 * but the HyperEVM send, plus ~$200 of swaps / meme trades / withdrawals: the volumes cost only fees, a private swap is
 * 0.3 %, a withdrawal 0.3 %). Task ids are stable (stored progress refers to them); titles, points and targets may be
 * tuned. The tasks that cannot be verified stay listed for their ids, at 0 points (the UIs do not show them).
 */
export const REWARDS_CONFIG: { readonly stations: readonly [number, number, number]; readonly tasks: readonly RewardTask[] } = {
  stations: [100, 300, 700],
  tasks: [
    { id: 'make-private', title: 'Make funds private', how: 'Deposit into your private balance, from this wallet or from MetaMask / Rabby.', points: 50, metric: 'shield', target: 1, unit: 'count', site: '/app/account', extension: 'home', verifiable: true },
    { id: 'private-send', title: 'Send privately', how: 'Send any amount to a sotto1… address (your own works).', points: 50, metric: 'send', target: 1, unit: 'count', site: '/app/account', extension: 'home', verifiable: true },
    { id: 'private-swap', title: 'Swap privately', how: 'Swap any token from your private balance.', points: 100, metric: 'swap', target: 1, unit: 'count', site: '/app/swap', extension: 'swap', verifiable: true },
    { id: 'withdraw-fresh', title: 'Withdraw to a fresh address', how: 'Withdraw to a new address that has never sent a transaction (not the one you claim to).', points: 100, metric: 'withdrawFresh', target: 1, unit: 'count', site: '/app/account', extension: 'home', verifiable: true },
    { id: 'meme-round', title: 'Buy and sell a meme', how: 'Quick-buy a meme, then quick-sell it.', points: 100, metric: 'memeRound', target: 1, unit: 'count', site: '/app/memes', extension: 'swap', verifiable: true },
    { id: 'order-placed', title: 'Place an order', how: 'A limit, TP / SL, DCA or TWAP order that runs on this device.', points: 0, metric: 'orderPlaced', target: 1, unit: 'count', site: '/app/orders', extension: 'orders', verifiable: false },
    { id: 'order-filled', title: 'An order fills', how: 'Keep the wallet unlocked until one of your orders runs.', points: 0, metric: 'orderFilled', target: 1, unit: 'count', site: '/app/orders', extension: 'orders', verifiable: false },
    { id: 'perps-round', title: 'Fund perps and bring it back', how: 'Fund perps privately, trade, then return the USDC to your private balance.', points: 125, metric: 'perpsRound', target: 1, unit: 'count', site: '/app/perps', extension: 'perps', verifiable: true },
    { id: 'hyperevm-send', title: 'Send to HyperEVM', how: 'Send USDC privately to an address on HyperEVM (in the extension).', points: 100, metric: 'hyperEvm', target: 1, unit: 'count', site: null, extension: 'home', verifiable: true },
    { id: 'sotto-connect', title: 'Connect with Sotto Connect', how: 'Connect the Sotto extension to the Sotto site.', points: 0, metric: 'connect', target: 1, unit: 'count', site: null, extension: 'settings', verifiable: false },
    { id: 'use-extension', title: 'Use the extension', how: 'Make any private action with the Sotto extension.', points: 0, metric: 'extension', target: 1, unit: 'count', site: null, extension: 'home', verifiable: false },
    { id: 'swap-volume', title: 'Private swaps: $200', how: '1 point per $1 of USDC, HYPE, BTC or ETH value swapped from your private balance.', points: 200, metric: 'swapUsd', target: 200, unit: 'usd', site: '/app/swap', extension: 'swap', verifiable: true },
    { id: 'meme-volume', title: 'Meme trades: $100', how: '1 point per $1 of meme buys and sells (their HYPE side).', points: 100, metric: 'memeUsd', target: 100, unit: 'usd', site: '/app/memes', extension: 'swap', verifiable: true },
    { id: 'withdraw-volume', title: 'Withdrawals: $100', how: '1 point per $1 of USDC, HYPE, BTC or ETH withdrawn to fresh addresses.', points: 100, metric: 'withdrawUsd', target: 100, unit: 'usd', site: '/app/account', extension: 'home', verifiable: true },
  ],
}

export const REWARD_TASKS = REWARDS_CONFIG.tasks
/** the tasks that give points (the ones the UIs list) */
export const COUNTED_TASKS = REWARD_TASKS.filter((t) => t.verifiable && t.points > 0)

// ------------------------------------------------------------------ the stored record

/** counters kept per wallet / account (counts and USD sums; nothing else) */
export interface RewardCounters {
  shield: number
  send: number
  sendUsd: number
  swap: number
  swapUsd: number
  memeBuy: number
  memeSell: number
  memeUsd: number
  withdrawFresh: number
  withdrawUsd: number
  orderPlaced: number
  orderFilled: number
  perpsFund: number
  perpsOpen: number
  perpsClose: number
  hyperEvm: number
  connect: number
  /** actions made with the extension (its book counts every action it records here too) */
  extension: number
}

export interface RewardProgress {
  v: 1
  /** when tracking started on this device (ms); only actions after it count */
  since: number
  c: RewardCounters
  /** task id -> when it first completed (ms): a done task stays done even if a later version raises its target */
  done: Record<string, number>
}

const ZERO: RewardCounters = {
  shield: 0, send: 0, sendUsd: 0, swap: 0, swapUsd: 0, memeBuy: 0, memeSell: 0, memeUsd: 0, withdrawFresh: 0, withdrawUsd: 0,
  orderPlaced: 0, orderFilled: 0, perpsFund: 0, perpsOpen: 0, perpsClose: 0, hyperEvm: 0, connect: 0, extension: 0,
}

export const emptyProgress = (now: number): RewardProgress => ({ v: 1, since: now, c: { ...ZERO }, done: {} })

/** a stored record, checked field by field (a damaged or foreign value starts over rather than throwing) */
export function parseProgress(raw: unknown, now: number): RewardProgress {
  let x: unknown = raw
  if (typeof raw === 'string') {
    try {
      x = JSON.parse(raw)
    } catch {
      return emptyProgress(now)
    }
  }
  if (!x || typeof x !== 'object' || (x as { v?: unknown }).v !== 1) return emptyProgress(now)
  const o = x as { since?: unknown; c?: unknown; done?: unknown }
  const c = { ...ZERO }
  const src = o.c && typeof o.c === 'object' ? (o.c as Record<string, unknown>) : {}
  for (const k of Object.keys(ZERO) as (keyof RewardCounters)[]) {
    const v = Number(src[k])
    if (Number.isFinite(v) && v > 0) c[k] = v
  }
  const done: Record<string, number> = {}
  if (o.done && typeof o.done === 'object') {
    for (const [k, v] of Object.entries(o.done as Record<string, unknown>)) {
      if (REWARD_TASKS.some((t) => t.id === k) && Number.isFinite(Number(v))) done[k] = Number(v)
    }
  }
  const since = Number(o.since)
  return { v: 1, since: Number.isFinite(since) && since > 0 ? since : now, c, done }
}

/** cents, so the record never carries more precision than the UI shows */
const cents = (usd: number | undefined) => (usd !== undefined && Number.isFinite(usd) && usd > 0 ? Math.round(usd * 100) / 100 : 0)

/**
 * One finished action applied to the counters (pure; returns a new record). `o.extension`: the action was made with
 * the extension (its book sets it), which counts toward "Use the extension".
 */
export function applyAction(p: RewardProgress, a: DoneAction, now: number, o: { extension?: boolean } = {}): RewardProgress {
  const c = { ...p.c }
  const usd = 'usd' in a ? cents(a.usd) : 0
  switch (a.kind) {
    case 'shield': c.shield++; break
    case 'send': c.send++; c.sendUsd += usd; break
    case 'swap': c.swap++; c.swapUsd += usd; break
    case 'memeBuy': c.memeBuy++; c.memeUsd += usd; break
    case 'memeSell': c.memeSell++; c.memeUsd += usd; break
    case 'withdraw':
      // only a withdrawal to a fresh address counts: back to your own address links the two in public
      if (a.fresh) { c.withdrawFresh++; c.withdrawUsd += usd }
      break
    case 'orderPlaced': c.orderPlaced++; break
    case 'orderFilled': c.orderFilled++; break
    case 'perpsFund': c.perpsFund++; break
    case 'perpsOpen': c.perpsOpen++; break
    case 'perpsClose': c.perpsClose++; break
    case 'hyperEvm': c.hyperEvm++; break
    case 'connect': c.connect++; break
  }
  if (o.extension && a.kind !== 'connect') c.extension++
  for (const k of Object.keys(c) as (keyof RewardCounters)[]) c[k] = Math.round(c[k] * 100) / 100
  const next: RewardProgress = { ...p, c, done: { ...p.done } }
  for (const t of REWARD_TASKS) if (next.done[t.id] === undefined && metricValue(next.c, t.metric) >= t.target) next.done[t.id] = now
  return next
}

/** the value a task measures, from the counters */
export function metricValue(c: RewardCounters, m: RewardMetric): number {
  switch (m) {
    case 'memeRound': return Math.min(c.memeBuy, c.memeSell)
    case 'perpsRound': return Math.min(c.perpsOpen, c.perpsClose)
    default: return c[m]
  }
}

// ------------------------------------------------------------------ the view (what the UI and sotto_rewards show)

export interface RewardTaskState {
  id: string
  /** current value (count or USD), capped at the target */
  value: number
  target: number
  unit: 'count' | 'usd'
  /** points earned so far / the task's full points */
  points: number
  maxPoints: number
  done: boolean
}

export interface RewardStatus {
  v: 2
  /** when tracking started on this device */
  since: number
  /** points earned (sum over tasks) */
  points: number
  /** every task's full points */
  maxPoints: number
  tasks: RewardTaskState[]
  /** per station: its point threshold and whether the points reach it */
  stations: { level: RewardLevel; threshold: number; reached: boolean }[]
  /** the highest reached station, -1 = none yet */
  reached: -1 | RewardLevel
}

/** points of one task: full when done; a USD task in proportion to its volume (whole points) */
const taskPoints = (t: RewardTask, value: number, done: boolean) =>
  done ? t.points : t.unit === 'usd' ? Math.floor((t.points * Math.min(value, t.target)) / t.target) : 0

export function rewardStatus(p: RewardProgress): RewardStatus {
  const tasks: RewardTaskState[] = REWARD_TASKS.map((t) => {
    const done = p.done[t.id] !== undefined
    const v = metricValue(p.c, t.metric)
    return { id: t.id, value: done ? t.target : Math.min(v, t.target), target: t.target, unit: t.unit, points: taskPoints(t, v, done), maxPoints: t.points, done }
  })
  const points = tasks.reduce((n, t) => n + t.points, 0)
  const stations = REWARDS_CONFIG.stations.map((threshold, i) => ({ level: i as RewardLevel, threshold, reached: points >= threshold }))
  const reached = ([2, 1, 0] as RewardLevel[]).find((l) => stations[l].reached) ?? -1
  return { v: 2, since: p.since, points, maxPoints: tasks.reduce((n, t) => n + t.maxPoints, 0), tasks, stations, reached }
}

/** progress 0..1 along the bar: points over the last station's threshold */
export function barProgress(s: RewardStatus): number {
  const top = s.stations[s.stations.length - 1]?.threshold ?? 1
  return Math.min(1, Math.max(0, s.points / top))
}

/** a status from the wire (sotto_rewards), checked; null when it is not one */
export function parseRewardStatus(x: unknown): RewardStatus | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Partial<RewardStatus>
  if (o.v !== 2 || !Array.isArray(o.tasks) || !Array.isArray(o.stations) || !Number.isFinite(o.points)) return null
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const tasks = o.tasks
    .filter((t): t is RewardTaskState => !!t && typeof t.id === 'string' && typeof t.done === 'boolean')
    .map((t) => ({ id: t.id, value: num(t.value), target: num(t.target), unit: t.unit === 'usd' ? ('usd' as const) : ('count' as const), points: num(t.points), maxPoints: num(t.maxPoints), done: t.done }))
  const stations = o.stations
    .filter((s) => !!s && [0, 1, 2].includes(Number(s.level)))
    .map((s) => ({ level: Number(s.level) as RewardLevel, threshold: num(s.threshold), reached: s.reached === true }))
  if (stations.length !== REWARD_LEVELS) return null
  const reached = [-1, 0, 1, 2].includes(Number(o.reached)) ? (Number(o.reached) as RewardStatus['reached']) : -1
  return { v: 2, since: num(o.since), points: num(o.points), maxPoints: num(o.maxPoints), tasks, stations, reached }
}

// ------------------------------------------------------------------ persistence

/** one encrypted text value (the site wallet's viewing-key store, the extension's encrypted keyring state) */
export interface RewardTextStore {
  get(): Promise<string | null>
  set(value: string): Promise<void>
}

/**
 * The record of one wallet / account over its encrypted store. Writes are serialized (two actions finishing at once
 * both count). `record` never throws: a failed write loses one count, never an action.
 */
export class RewardBook {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly store: RewardTextStore,
    private readonly now: () => number = Date.now,
    /** the extension's book: every action also counts toward "Use the extension" */
    private readonly o: { extension?: boolean } = {},
  ) {}

  async read(): Promise<RewardProgress> {
    const raw = await this.store.get()
    if (raw === null) {
      // the first read starts tracking (only actions from now on count)
      const fresh = emptyProgress(this.now())
      await this.store.set(JSON.stringify(fresh))
      return fresh
    }
    return parseProgress(raw, this.now())
  }

  async status(): Promise<RewardStatus> {
    await this.chain.catch(() => {})
    return rewardStatus(await this.read())
  }

  record(a: DoneAction): Promise<RewardProgress | null> {
    const run = this.chain.then(async () => {
      const next = applyAction(await this.read(), a, this.now(), this.o)
      await this.store.set(JSON.stringify(next))
      return next
    })
    this.chain = run.catch(() => {})
    return run.catch(() => null)
  }
}

// ------------------------------------------------------------------ the contract (user side)

/**
 * the user-facing part of `SottoRewardsV3` (the full ABI lives with the site's config). `claims(user)` is V3 only (the
 * per-station view); every other entry is also on V2 / V1 with the same signature.
 */
export const REWARDS_USER_ABI = parseAbi([
  'function LEVELS() view returns (uint8)',
  'function levelAmount(uint8 level) view returns (uint256)',
  'function paused() view returns (bool)',
  'function available() view returns (uint256)',
  'function owed() view returns (uint256)',
  'function owedTo(address user) view returns (uint256)',
  'function claimState(address user, uint8 level) view returns (uint8)',
  'function claimedLevel(address user) view returns (bool claimed, uint8 level)',
  'function claims(address user) view returns (uint8[3])',
  'function queuePosition(address user, uint8 level) view returns (uint256)',
  'function queueLength() view returns (uint256)',
  'function signer() view returns (address)',
  'function minDepositsCents() view returns (uint256[3])',
  'function claim(uint8 level, uint256 deadline, bytes signature)',
  'function withdrawOwed()',
])

/** claimState values; `claimedEarlier` (4) only in `claims(user)`: the station was claimed in an earlier pool (V1 / V2) */
export const CLAIM_STATE = { none: 0, queued: 1, paid: 2, owed: 3, claimedEarlier: 4 } as const

/**
 * One station's claim state for the UIs: none (claimable once reached), queued / paid / owed (claimed in the live
 * pool), earlier (claimed in an earlier pool: V3 counts it as claimed), closed (the live pool is still V2, one claim per
 * address, and the address claimed another station).
 */
export type StationClaimPhase = 'none' | 'queued' | 'paid' | 'owed' | 'earlier' | 'closed'

/** a `claims(user)` / claimState entry as a phase; anything unknown reads as 'none' */
export function stationClaimPhase(state: number): StationClaimPhase {
  switch (state) {
    case CLAIM_STATE.queued: return 'queued'
    case CLAIM_STATE.paid: return 'paid'
    case CLAIM_STATE.owed: return 'owed'
    case CLAIM_STATE.claimedEarlier: return 'earlier'
    default: return 'none'
  }
}

/**
 * The three stations' phases from a pool's reads. `claims` = V3's `claims(user)` (null on a V2 pool: there the one
 * claim per address, from `claimedLevel`, closes the other stations).
 */
export function stationClaimPhases(o: { claims: readonly number[] | null; claimedLevel: readonly [boolean, number]; claimState: readonly number[] }): StationClaimPhase[] {
  return [0, 1, 2].map((level) => {
    if (o.claims) return stationClaimPhase(Number(o.claims[level]))
    if (!o.claimedLevel[0]) return 'none'
    return Number(o.claimedLevel[1]) === level ? stationClaimPhase(Number(o.claimState[level])) : 'closed'
  })
}

/** the signer's attestation for one claim (from POST /api/rewards/attest) */
export interface RewardAttestation {
  level: RewardLevel
  /** unix seconds; the contract refuses the claim after it */
  deadline: bigint
  signature: Hex
}

export const claimCalldata = (a: RewardAttestation): Hex =>
  encodeFunctionData({ abi: REWARDS_USER_ABI, functionName: 'claim', args: [a.level, a.deadline, a.signature] })
export const withdrawOwedCalldata = (): Hex => encodeFunctionData({ abi: REWARDS_USER_ABI, functionName: 'withdrawOwed' })

/** a level from untrusted input (0, 1 or 2) */
export function parseRewardLevel(v: unknown): RewardLevel {
  if (v === 0 || v === 1 || v === 2) return v
  throw Object.assign(new Error('level must be 0, 1 or 2'), { code: -32602 })
}

/** an attestation from untrusted input (an account call's params): level, deadline (decimal string or number), 65-byte signature */
export function parseRewardAttestation(p: Record<string, unknown>): RewardAttestation {
  const level = parseRewardLevel(p.level)
  const d = p.deadline
  const deadline = typeof d === 'string' && /^\d{1,20}$/.test(d) ? BigInt(d) : typeof d === 'number' && Number.isSafeInteger(d) && d > 0 ? BigInt(d) : null
  if (deadline === null) throw Object.assign(new Error('deadline must be unix seconds'), { code: -32602 })
  const signature = typeof p.signature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(p.signature) ? (p.signature as Hex) : null
  if (!signature) throw Object.assign(new Error('signature must be 65 bytes of hex'), { code: -32602 })
  return { level, deadline, signature }
}

// ------------------------------------------------------------------ the attestation (site route)

/** the site's route that signs claims (same origin for the site; the extension calls the official site) */
export const REWARDS_ATTEST_PATH = '/api/rewards/attest'

/**
 * why the route did not sign: `low-held` too little held in the private balance, `low-points` too few points from the
 * actions the site verified, `bound` funds or actions that already backed a claim to another address, `bad-disclosure`
 * the wallet's disclosure did not check out; the rest are the pool's own rules
 */
export type AttestRefusal = 'low-held' | 'low-points' | 'bound' | 'bad-disclosure' | 'claimed' | 'paused' | 'level-disabled' | 'contract' | 'closed'

/** what the site found (cents held, verified points) and what the station needs */
export interface AttestNumbers {
  heldCents: number
  requiredCents: number
  points: number
  requiredPoints: number
}

/** the route's answer (`{ data }` of POST /api/rewards/attest) */
export type AttestResult =
  | ({ ok: true; level: RewardLevel; deadline: string; signature: Hex } & AttestNumbers)
  | ({
      ok: false
      level: RewardLevel
      reason: AttestRefusal
      message: string
      /** low-points: the counted tasks the site did not verify as done (task ids) */
      missing: string[]
      /** bad-disclosure: what did not check out (a short plain sentence) */
      detail?: string
    } & AttestNumbers)

/** whole dollars, rounded down ("$40", "$1,000") */
export const usdWhole = (cents: number) => `$${Math.floor(Math.max(0, cents) / 100).toLocaleString('en-US')}`

/** the sentence for too little held (the wallet refuses with it before proving; the site sends the same one) */
export const heldMessage = (requiredCents: number, heldCents: number) =>
  `Hold ${usdWhole(requiredCents)} in your private balance; you hold ${usdWhole(heldCents)}.`

/** a claim the wallet refuses before proving anything (the message is the sentence to show) */
export class RewardClaimError extends Error {}

/** the Sotto Connect method that returns the claim's disclosure (official site only; connected with the balance shared) */
export const REWARDS_DISCLOSE_METHOD = 'sotto_rewardsDisclose'

/** what the user reads before claiming (both claim UIs) */
export const DISCLOSURE_WARNING =
  'Claiming shows Sotto which private actions and funds are yours, and links them to the address you claim to. Your private key never leaves the wallet.'

const TASK_TITLE = new Map(REWARD_TASKS.map((t) => [t.id, t.title]))
const listTasks = (ids: readonly string[]) => {
  const titles = ids.map((id) => TASK_TITLE.get(id) ?? id)
  return titles.length > 4 ? `${titles.slice(0, 4).join(', ')} and ${titles.length - 4} more` : titles.join(', ')
}

/** the plain sentence for a refusal (the route sends the same one; both wallets show this) */
export function attestRefusalMessage(r: { level: RewardLevel; reason: AttestRefusal; missing?: readonly string[]; detail?: string } & AttestNumbers): string {
  const station = `Station ${r.level + 1}`
  switch (r.reason) {
    case 'low-held':
      return heldMessage(r.requiredCents, r.heldCents)
    case 'low-points':
      return `${station} needs ${r.requiredPoints} points from private actions Sotto can check; yours count ${r.points}.${r.missing?.length ? ` Not verified yet: ${listTasks(r.missing)}.` : ''}`
    case 'bound':
      return 'Some of these private funds or actions already backed a claim to another address. Each can back one address only.'
    case 'bad-disclosure':
      return `Your wallet's proof did not check out${r.detail ? `: ${r.detail}` : '.'}`
    case 'claimed':
      return `This address has already claimed ${station.toLowerCase()}.`
    case 'paused':
      return 'Claims are paused.'
    case 'level-disabled':
      return `${station} is not paying at the moment.`
    case 'contract':
      return 'Claims are paid to a wallet address, not to a contract.'
    case 'closed':
      return 'Claiming is closed while the rewards pool is being upgraded.'
  }
}

const isLevel = (v: unknown): v is RewardLevel => v === 0 || v === 1 || v === 2
const REFUSALS: readonly AttestRefusal[] = ['low-held', 'low-points', 'bound', 'bad-disclosure', 'claimed', 'paused', 'level-disabled', 'contract', 'closed']

/** the route's `data`, checked; null when it is not one (the message is rebuilt here, never taken as sent) */
export function parseAttestResult(x: unknown): AttestResult | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  if (!isLevel(o.level)) return null
  const n = { heldCents: Number(o.heldCents), requiredCents: Number(o.requiredCents), points: Number(o.points), requiredPoints: Number(o.requiredPoints) }
  if (!Object.values(n).every((v) => Number.isFinite(v))) return null
  if (o.ok === true) {
    if (typeof o.deadline !== 'string' || !/^\d{1,20}$/.test(o.deadline)) return null
    if (typeof o.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(o.signature)) return null
    return { ok: true, level: o.level, deadline: o.deadline, signature: o.signature as Hex, ...n }
  }
  if (o.ok === false && REFUSALS.includes(o.reason as AttestRefusal)) {
    const missing = Array.isArray(o.missing) ? o.missing.filter((id): id is string => typeof id === 'string' && TASK_TITLE.has(id)) : []
    const detail = typeof o.detail === 'string' && o.detail.length <= 200 ? o.detail.replace(/[^\x20-\x7e…]/g, '') : undefined
    const r = { level: o.level, reason: o.reason as AttestRefusal, missing, ...(detail ? { detail } : {}), ...n }
    return { ok: false, ...r, message: attestRefusalMessage(r) }
  }
  return null
}

/**
 * Ask the site to sign a claim for `address` at `level`, with the claim button's Turnstile token (the route refuses
 * without a fresh one) and the wallet's disclosure (rewardsProof.ts: held funds and private actions, shown to the site
 * for this claim). `base` = the site's origin ('' on the site itself). Resolves with the signed attestation, or rejects
 * with an Error whose message is the plain sentence to show (a refusal: too little held, a task not verified, this
 * station already claimed, …; or the route being unreachable).
 */
export async function requestRewardAttestation(
  base: string,
  address: string,
  level: RewardLevel,
  o: { turnstileToken?: string; /** the RewardDisclosure as the wallet returned it (the site checks it) */ disclosure?: unknown; fetchImpl?: typeof fetch } = {},
): Promise<RewardAttestation & AttestNumbers> {
  const fetchImpl = o.fetchImpl ?? fetch
  let res: Response
  try {
    res = await fetchImpl(`${base}${REWARDS_ATTEST_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address, level, turnstileToken: o.turnstileToken ?? '', disclosure: o.disclosure ?? null }),
      credentials: 'omit',
    })
  } catch {
    throw new Error('Could not reach the Sotto site to check your claim. Try again in a moment.')
  }
  const body = (await res.json().catch(() => null)) as { data?: unknown; error?: { message?: unknown } } | null
  if (!res.ok) {
    const m = body?.error && typeof body.error.message === 'string' ? body.error.message : `The claim check failed (HTTP ${res.status}).`
    throw new Error(m)
  }
  const r = parseAttestResult(body?.data)
  if (!r || r.level !== level) throw new Error('The claim check answered something unexpected.')
  if (!r.ok) throw Object.assign(new Error(r.message), { reason: r.reason, missing: r.missing, heldCents: r.heldCents, requiredCents: r.requiredCents, points: r.points, requiredPoints: r.requiredPoints })
  return { level: r.level, deadline: BigInt(r.deadline), signature: r.signature, heldCents: r.heldCents, requiredCents: r.requiredCents, points: r.points, requiredPoints: r.requiredPoints }
}

// ------------------------------------------------------------------ the check before claiming (site route)

/**
 * The site's read-only check (POST /api/rewards/check): the same disclosure and the same verification as a claim, but
 * the site never signs and never remembers the notes or transactions for an address. It answers what a claim would get
 * right now: which tasks it verified on chain, the verified points and the held USD against every station.
 */
export const REWARDS_CHECK_PATH = '/api/rewards/check'

/** what the user reads before the first check (both UIs) */
export const CHECK_WARNING =
  'Checking shows sottoprivacy.xyz which private funds and actions are yours, and links them to the address you check for, the same as a claim. Nothing is claimed or sent on chain, and your private key never leaves the wallet.'

/**
 * Why a task is or is not verified: `verified`; `partial` a volume task with some volume verified; `none-found` no
 * transaction of that kind among the ones the wallet showed; the rest name what is missing for a two-part task or a
 * withdrawal that does not count.
 */
export type TaskHint =
  | 'verified'
  | 'partial'
  | 'none-found'
  | 'withdraw-not-fresh'
  | 'withdraw-unchecked'
  | 'meme-buy-missing'
  | 'meme-sell-missing'
  | 'perps-return-missing'
const TASK_HINTS: readonly TaskHint[] = ['verified', 'partial', 'none-found', 'withdraw-not-fresh', 'withdraw-unchecked', 'meme-buy-missing', 'meme-sell-missing', 'perps-return-missing']

/** one counted task as the site verified it */
export interface CheckedTask {
  id: string
  verified: boolean
  /** the verified value (count or USD), capped at the target */
  value: number
  target: number
  unit: 'count' | 'usd'
  points: number
  maxPoints: number
  hint: TaskHint
}

/** what a claim at one station would get now: `ok` = the site would sign it */
export interface CheckedStation {
  level: RewardLevel
  ok: boolean
  reason: AttestRefusal | null
  /** the plain sentence (rebuilt from the fields, never taken as sent); '' when ok */
  message: string
  missing: string[]
  detail?: string
  requiredCents: number
  requiredPoints: number
}

/** why a transaction or held note the wallet showed was not counted */
export type NotCountedReason = 'no-tx' | 'reverted' | 'not-yours' | 'no-task' | 'spent' | 'unpriced'
const NOT_COUNTED: readonly NotCountedReason[] = ['no-tx', 'reverted', 'not-yours', 'no-task', 'spent', 'unpriced']

/** the route's answer (`{ data }` of POST /api/rewards/check) */
export interface RewardCheck {
  address: string
  /** USD cents of the unspent held notes the site verified */
  heldCents: number
  /** the points of the transactions the site verified */
  points: number
  tasks: CheckedTask[]
  stations: [CheckedStation, CheckedStation, CheckedStation]
  /** what the site verified: held notes and transactions */
  counted: { notes: number; txs: number }
  /** of those, how many already backed a claim to ANOTHER address (a claim would be refused: `bound`) */
  bound: { notes: number; txs: number }
  /** what was shown but not counted, by reason */
  notCounted: { reason: NotCountedReason; n: number }[]
  /** the disclosure did not check out (nothing above is verified then) */
  detail: string | null
}

/** the sentence for a task's state in a check */
export function taskHintMessage(t: Pick<CheckedTask, 'hint' | 'value' | 'target' | 'unit'>): string {
  const usd = (n: number) => `$${Math.floor(Math.max(0, n)).toLocaleString('en-US')}`
  switch (t.hint) {
    case 'verified':
      return 'Verified on chain.'
    case 'partial':
      return `${usd(t.value)} of ${usd(t.target)} verified on chain so far.`
    case 'none-found':
      return 'Not verified yet: none found among the private transactions your wallet showed.'
    case 'withdraw-not-fresh':
      return 'Not verified yet: your withdrawals went to addresses that had sent transactions before, or to the address you claim to.'
    case 'withdraw-unchecked':
      return 'Not verified yet: the site could not check whether the address was fresh right now. Check again later.'
    case 'meme-buy-missing':
      return 'Not verified yet: a meme sell was found, but no meme buy.'
    case 'meme-sell-missing':
      return 'Not verified yet: a meme buy was found. Sell it to finish.'
    case 'perps-return-missing':
      return 'Not verified yet: a perps funding was found, but no return to your private balance.'
  }
}

/** the sentence for what was not counted ("2 transactions: not shown to be this wallet's") */
export function notCountedMessage(x: { reason: NotCountedReason; n: number }): string {
  const tx = `${x.n} transaction${x.n === 1 ? '' : 's'}`
  const note = `${x.n} held note${x.n === 1 ? '' : 's'}`
  switch (x.reason) {
    case 'no-tx':
      return `${tx} not found on chain.`
    case 'reverted':
      return `${tx} failed on chain.`
    case 'not-yours':
      return `${tx} not shown to be this wallet's.`
    case 'no-task':
      return `${tx} that no task counts.`
    case 'spent':
      return `${note} already spent.`
    case 'unpriced':
      return `${note} in tokens that do not count toward the held amount (only USDC, USDT0, HYPE, kHYPE, BTC and ETH do).`
  }
}

/**
 * The next step after a check, in one sentence: the stations a claim would get now, else what the lowest open station
 * still needs (held USD and points together), else its refusal.
 */
export function checkNextStep(r: RewardCheck): string {
  const ready = r.stations.filter((s) => s.ok)
  if (ready.length) {
    const names = ready.map((s) => s.level + 1).join(' and ')
    return `Station ${names} ${ready.length > 1 ? 'are' : 'is'} ready: claim ${ready.length > 1 ? 'them' : 'it'} now, before your private balance changes.`
  }
  const open = r.stations.filter((s) => s.reason !== 'claimed')
  if (!open.length) return 'Every station is claimed for this address.'
  const s = open[0]
  if (s.reason === 'low-held' || s.reason === 'low-points') {
    const parts: string[] = []
    if (r.heldCents < s.requiredCents) parts.push(`hold ${usdWhole(s.requiredCents - r.heldCents + 99)} more in your private balance (USDC, HYPE, BTC or ETH)`)
    if (r.points < s.requiredPoints) {
      const todo = r.tasks.filter((t) => !t.verified).map((t) => t.id)
      parts.push(`earn ${s.requiredPoints - r.points} more verified points${todo.length ? ` (for example: ${listTasks(todo.slice(0, 2))})` : ''}`)
    }
    if (parts.length) return `To claim station ${s.level + 1}, ${parts.join(' and ')}.`
  }
  return s.message
}

/** a station's verdict as a short label and its tone (both check UIs); the full sentence is `message` / checkNextStep */
export function checkStationLabel(s: CheckedStation, r: Pick<RewardCheck, 'heldCents' | 'points'>): { text: string; tone: 'ok' | 'warn' | 'bad' | 'plain' } {
  if (s.ok) return { text: 'Ready to claim', tone: 'ok' }
  switch (s.reason) {
    case 'claimed':
      return { text: 'Claimed', tone: 'plain' }
    case 'low-held':
    case 'low-points': {
      const short: string[] = []
      if (r.heldCents < s.requiredCents) short.push(`${usdWhole(s.requiredCents - r.heldCents + 99)} more held`)
      if (r.points < s.requiredPoints) short.push(`${(s.requiredPoints - r.points).toLocaleString('en-US')} pts more`)
      return { text: short.length ? `Needs ${short.join(' and ')}` : 'Not yet', tone: 'warn' }
    }
    case 'bound':
      return { text: 'Used by another address', tone: 'bad' }
    case 'bad-disclosure':
      return { text: 'Proof did not check out', tone: 'bad' }
    case 'paused':
      return { text: 'Claims paused', tone: 'plain' }
    case 'level-disabled':
      return { text: 'Not paying now', tone: 'plain' }
    case 'contract':
      return { text: 'Not a wallet address', tone: 'bad' }
    case 'closed':
      return { text: 'Claiming closed', tone: 'plain' }
    default:
      return { text: 'Not yet', tone: 'warn' }
  }
}

/**
 * How much the wallet proves for a check: the highest held threshold (`minDepositsCents`) among the stations still open
 * for the address (`phases[level] === 'none'`; all when unknown or none open), so one check answers every open
 * station; 0 when the thresholds are unknown (an old pool).
 */
export function checkRequiredCents(minDepositsCents: readonly number[] | null | undefined, phases: readonly (StationClaimPhase | undefined)[] | null | undefined): number {
  if (!minDepositsCents || minDepositsCents.length < REWARD_LEVELS) return 0
  const levels = [0, 1, 2]
  const open = levels.filter((l) => !phases || phases[l] === undefined || phases[l] === 'none')
  const v = Math.max(0, ...(open.length ? open : levels).map((l) => Number(minDepositsCents[l]) || 0))
  return Math.min(Math.floor(v), 1e12)
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** the route's `data`, checked; null when it is not one (station sentences are rebuilt here) */
export function parseRewardCheck(x: unknown): RewardCheck | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  const heldCents = num(o.heldCents), points = num(o.points)
  if (typeof o.address !== 'string' || !isAddress(o.address, { strict: false }) || heldCents === null || points === null) return null
  if (!Array.isArray(o.stations) || o.stations.length !== REWARD_LEVELS || !Array.isArray(o.tasks)) return null
  const stations: CheckedStation[] = []
  for (const [i, raw] of o.stations.entries()) {
    if (!raw || typeof raw !== 'object') return null
    const st = raw as Record<string, unknown>
    const requiredCents = num(st.requiredCents), requiredPoints = num(st.requiredPoints)
    if (st.level !== i || requiredCents === null || requiredPoints === null) return null
    const level = i as RewardLevel
    if (st.ok === true) {
      stations.push({ level, ok: true, reason: null, message: '', missing: [], requiredCents, requiredPoints })
      continue
    }
    if (!REFUSALS.includes(st.reason as AttestRefusal)) return null
    const missing = Array.isArray(st.missing) ? st.missing.filter((id): id is string => typeof id === 'string' && TASK_TITLE.has(id)) : []
    const detail = typeof st.detail === 'string' && st.detail.length <= 200 ? st.detail.replace(/[^\x20-\x7e…]/g, '') : undefined
    const r = { level, reason: st.reason as AttestRefusal, missing, ...(detail ? { detail } : {}), heldCents, requiredCents, points, requiredPoints }
    stations.push({ level, ok: false, reason: r.reason, message: attestRefusalMessage(r), missing, ...(detail ? { detail } : {}), requiredCents, requiredPoints })
  }
  const tasks: CheckedTask[] = []
  for (const raw of o.tasks) {
    if (!raw || typeof raw !== 'object') continue
    const t = raw as Record<string, unknown>
    const value = num(t.value), target = num(t.target), p = num(t.points), maxPoints = num(t.maxPoints)
    if (typeof t.id !== 'string' || !TASK_TITLE.has(t.id) || value === null || target === null || p === null || maxPoints === null) continue
    if (!TASK_HINTS.includes(t.hint as TaskHint)) continue
    tasks.push({ id: t.id, verified: t.verified === true, value, target, unit: t.unit === 'usd' ? 'usd' : 'count', points: p, maxPoints, hint: t.hint as TaskHint })
  }
  const pair = (v: unknown) => {
    const q = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
    return { notes: num(q.notes) ?? 0, txs: num(q.txs) ?? 0 }
  }
  const notCounted = Array.isArray(o.notCounted)
    ? o.notCounted.flatMap((v) => {
        const q = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
        const n = num(q.n)
        return NOT_COUNTED.includes(q.reason as NotCountedReason) && n !== null && n > 0 ? [{ reason: q.reason as NotCountedReason, n }] : []
      })
    : []
  const detail = typeof o.detail === 'string' && o.detail.length <= 200 ? o.detail.replace(/[^\x20-\x7e…]/g, '') : null
  return {
    address: getAddress(o.address),
    heldCents,
    points,
    tasks,
    stations: stations as RewardCheck['stations'],
    counted: pair(o.counted),
    bound: pair(o.bound),
    notCounted,
    detail,
  }
}

/**
 * Ask the site what a claim by `address` would get now, with the wallet's disclosure built for a check
 * (`sotto_rewardsDisclose { check: true }`). `base` = the site's origin ('' on the site itself). Resolves with the
 * check, or rejects with an Error whose message is the plain sentence to show.
 */
export async function requestRewardCheck(base: string, address: string, disclosure: unknown, o: { fetchImpl?: typeof fetch } = {}): Promise<RewardCheck> {
  const fetchImpl = o.fetchImpl ?? fetch
  let res: Response
  try {
    res = await fetchImpl(`${base}${REWARDS_CHECK_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address, disclosure }),
      credentials: 'omit',
    })
  } catch {
    throw new Error('Could not reach the Sotto site to check. Try again in a moment.')
  }
  const body = (await res.json().catch(() => null)) as { data?: unknown; error?: { message?: unknown } } | null
  if (!res.ok) {
    const m = body?.error && typeof body.error.message === 'string' ? body.error.message.slice(0, 200) : `The check failed (HTTP ${res.status}).`
    throw new Error(m)
  }
  const r = parseRewardCheck(body?.data)
  if (!r || r.address.toLowerCase() !== address.toLowerCase()) throw new Error('The check answered something unexpected.')
  return r
}

// ------------------------------------------------------------------ Sotto Connect (sotto_rewards, sotto_rewardsDisclose)

export const REWARDS_METHOD = 'sotto_rewards'

/** the claim's disclosure for `claimant`, built by the wallet (rewardsProof.ts buildRewardDisclosure over vaultDisclosureSource) */
export type DiscloseFn = (origin: string, o: { claimant: Address; requiredCents: number; check?: boolean }) => Promise<RewardDisclosure>

const invalid = (m: string) => rpcError(ERR.invalidParams, m)

/**
 * The add-on methods for `ConnectBackend.extraMethods` (both wallets build them the same way):
 *
 *   sotto_rewards { deposited?: true } -> RewardStatus
 *   sotto_rewardsDisclose { claimant, requiredCents, check? } -> RewardDisclosure
 *
 * The official site reads the wallet's own progress (points, counts and USD sums; no history). SottoConnect lets both
 * through only for an official origin connected with the private balance shared (the same grant as sotto_getBalances).
 * `deposited: true` is how the site reports a deposit paid by another wallet (MetaMask / Rabby) that this wallet
 * prepared with sotto_prepareDeposit: it counts as "Make funds private" only if this origin prepared one in the last
 * 30 min (once per prepare). A read: never extends the auto-lock.
 *
 * `sotto_rewardsDisclose` is the claim (the site asks it only after the user confirmed a claim and saw
 * DISCLOSURE_WARNING): the wallet's held notes with unsent proofs and its private transactions (rewardsProof.ts),
 * for the site's attestation. `requiredCents` (the station's threshold, from the pool) only says how much to prove.
 * A wallet that already sees too little held refuses at once with the plain sentence (-32602, data.reason REWARDS_REFUSED),
 * except for a CHECK (`check: true`, the site's "Check" button before claiming, after CHECK_WARNING): then it proves
 * what it holds and the site says what is missing (POST /api/rewards/check: never signs, never binds).
 */
export function rewardsConnectMethods(o: {
  book: () => RewardBook | null
  takeDepositPrepared: (origin: string) => boolean
  /** absent: the wallet cannot disclose (4200) */
  disclose?: DiscloseFn
}): Record<string, (origin: string, p: Record<string, unknown>) => Promise<unknown>> {
  return {
    [REWARDS_METHOD]: async (origin, p) => {
      const book = o.book()
      if (!book) throw Object.assign(new Error('The Sotto wallet is locked'), { code: 4900 })
      if (p.deposited !== undefined && p.deposited !== true) throw Object.assign(new Error('deposited must be true'), { code: -32602 })
      if (p.deposited === true && o.takeDepositPrepared(origin)) await book.record({ kind: 'shield' })
      return book.status()
    },
    [REWARDS_DISCLOSE_METHOD]: async (origin, p) => {
      if (!o.disclose) throw rpcError(ERR.unsupportedMethod, 'This wallet cannot prove a rewards claim yet. Update it.')
      if (!o.book()) throw Object.assign(new Error('The Sotto wallet is locked'), { code: 4900 })
      if (typeof p.claimant !== 'string' || !isAddress(p.claimant, { strict: false })) throw invalid('claimant must be an address')
      const requiredCents = p.requiredCents
      if (typeof requiredCents !== 'number' || !Number.isSafeInteger(requiredCents) || requiredCents < 0 || requiredCents > 1e12) throw invalid('requiredCents must be whole cents')
      if (p.check !== undefined && p.check !== true) throw invalid('check must be true')
      try {
        return await o.disclose(origin, { claimant: getAddress(p.claimant), requiredCents, ...(p.check === true ? { check: true } : {}) })
      } catch (e) {
        if (e instanceof RewardClaimError) throw rpcError(ERR.invalidParams, e.message, { reason: 'REWARDS_REFUSED' })
        throw e
      }
    },
  }
}
