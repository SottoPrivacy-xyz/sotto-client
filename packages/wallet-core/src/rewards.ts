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
 * Privacy (the reason for this design):
 *  - nothing about tasks, points or progress is ever sent to a server: no request is made here at all;
 *  - the record is stored where the wallet already encrypts (the site wallet: its viewing-key store; the extension:
 *    the keyring's encrypted state), per wallet / account;
 *  - it keeps counts and USD sums (cents) only — never an address, a hash, a token amount, a note or a time per action
 *    (only when tracking started and when each task first completed);
 *  - the only on-chain trace is the claim transaction itself, from the public address the user chooses.
 *
 * The contract does not check tasks (nothing outside the device can see them): the bar is the product's guide, not a
 * proof. What the contract (`SottoRewardsV3`, like V2) does check is an attestation: the site's route POST /api/rewards/attest
 * signs (claimant, level, deadline) only when the claiming address ITSELF deposited at least the station's USD
 * threshold into the Sotto vault (public `Shielded` events). Asking for it sends the site the claiming address and the
 * level, nothing else (no points, no tasks).
 */
import { encodeFunctionData, parseAbi, type Hex } from 'viem'

import type { DoneAction } from './actions'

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
}

/**
 * THE CONFIG: station thresholds (points) and the tasks. Station 1 takes a minute or two (make private + one private
 * send); station 3 ~10+ minutes of real use and ~$200 of volume (the volumes cost only fees: a private swap is 0.3 %, a
 * withdrawal 0.3 %). Task ids are stable (stored progress refers to them); titles, points and targets may be tuned.
 */
export const REWARDS_CONFIG: { readonly stations: readonly [number, number, number]; readonly tasks: readonly RewardTask[] } = {
  stations: [100, 300, 700],
  tasks: [
    { id: 'make-private', title: 'Make funds private', how: 'Deposit into your private balance, from this wallet or from MetaMask / Rabby.', points: 50, metric: 'shield', target: 1, unit: 'count', site: '/app/account', extension: 'home' },
    { id: 'private-send', title: 'Send privately', how: 'Send any amount to a sotto1… address (your own works).', points: 50, metric: 'send', target: 1, unit: 'count', site: '/app/account', extension: 'home' },
    { id: 'private-swap', title: 'Swap privately', how: 'Swap any token from your private balance.', points: 50, metric: 'swap', target: 1, unit: 'count', site: '/app/swap', extension: 'swap' },
    { id: 'withdraw-fresh', title: 'Withdraw to a fresh address', how: 'Withdraw to an address outside your Sotto wallet (not one of its accounts).', points: 75, metric: 'withdrawFresh', target: 1, unit: 'count', site: '/app/account', extension: 'home' },
    { id: 'meme-round', title: 'Buy and sell a meme', how: 'Quick-buy a meme, then quick-sell it.', points: 75, metric: 'memeRound', target: 1, unit: 'count', site: '/app/memes', extension: 'swap' },
    { id: 'order-placed', title: 'Place an order', how: 'A limit, TP / SL, DCA or TWAP order that runs on this device.', points: 50, metric: 'orderPlaced', target: 1, unit: 'count', site: '/app/orders', extension: 'orders' },
    { id: 'order-filled', title: 'An order fills', how: 'Keep the wallet unlocked until one of your orders runs.', points: 75, metric: 'orderFilled', target: 1, unit: 'count', site: '/app/orders', extension: 'orders' },
    { id: 'perps-round', title: 'Open and close a perps trade', how: 'Fund perps privately, open a long or short, close it.', points: 100, metric: 'perpsRound', target: 1, unit: 'count', site: '/app/perps', extension: 'perps' },
    { id: 'hyperevm-send', title: 'Send to HyperEVM', how: 'Send USDC privately to an address on HyperEVM (in the extension).', points: 75, metric: 'hyperEvm', target: 1, unit: 'count', site: null, extension: 'home' },
    { id: 'sotto-connect', title: 'Connect with Sotto Connect', how: 'Connect the Sotto extension to the Sotto site.', points: 50, metric: 'connect', target: 1, unit: 'count', site: null, extension: 'settings' },
    { id: 'use-extension', title: 'Use the extension', how: 'Make any private action with the Sotto extension.', points: 50, metric: 'extension', target: 1, unit: 'count', site: null, extension: 'home' },
    { id: 'swap-volume', title: 'Private swaps: $200', how: '1 point per $1 swapped from your private balance.', points: 200, metric: 'swapUsd', target: 200, unit: 'usd', site: '/app/swap', extension: 'swap' },
    { id: 'meme-volume', title: 'Meme trades: $100', how: '1 point per $1 of meme buys and sells on Onchain.', points: 100, metric: 'memeUsd', target: 100, unit: 'usd', site: '/app/memes', extension: 'swap' },
    { id: 'withdraw-volume', title: 'Withdrawals: $100', how: '1 point per $1 of HYPE or USDC withdrawn to an address outside your Sotto wallet.', points: 100, metric: 'withdrawUsd', target: 100, unit: 'usd', site: '/app/account', extension: 'home' },
  ],
}

export const REWARD_TASKS = REWARDS_CONFIG.tasks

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

/** why the route did not sign */
export type AttestRefusal = 'low-deposit' | 'claimed' | 'paused' | 'level-disabled' | 'contract' | 'closed'

/** the route's answer (`{ data }` of POST /api/rewards/attest) */
export type AttestResult =
  | { ok: true; level: RewardLevel; deadline: string; signature: Hex; depositedCents: number; requiredCents: number }
  | { ok: false; level: RewardLevel; reason: AttestRefusal; depositedCents: number; requiredCents: number; message: string }

/** whole dollars, rounded down ("$40", "$1,000") */
export const usdWhole = (cents: number) => `$${Math.floor(Math.max(0, cents) / 100).toLocaleString('en-US')}`

/** the plain sentence for a refusal (the route sends the same one; both wallets show this) */
export function attestRefusalMessage(r: { level: RewardLevel; reason: AttestRefusal; depositedCents: number; requiredCents: number }): string {
  const station = `Station ${r.level + 1}`
  switch (r.reason) {
    case 'low-deposit':
      return `${station} needs ${usdWhole(r.requiredCents)} deposited from this address; you have ${usdWhole(r.depositedCents)}.`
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
const REFUSALS: readonly AttestRefusal[] = ['low-deposit', 'claimed', 'paused', 'level-disabled', 'contract', 'closed']

/** the route's `data`, checked; null when it is not one */
export function parseAttestResult(x: unknown): AttestResult | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  if (!isLevel(o.level)) return null
  const dep = Number(o.depositedCents)
  const req = Number(o.requiredCents)
  if (!Number.isFinite(dep) || !Number.isFinite(req)) return null
  if (o.ok === true) {
    if (typeof o.deadline !== 'string' || !/^\d{1,20}$/.test(o.deadline)) return null
    if (typeof o.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(o.signature)) return null
    return { ok: true, level: o.level, deadline: o.deadline, signature: o.signature as Hex, depositedCents: dep, requiredCents: req }
  }
  if (o.ok === false && REFUSALS.includes(o.reason as AttestRefusal)) {
    const r = { level: o.level, reason: o.reason as AttestRefusal, depositedCents: dep, requiredCents: req }
    return { ok: false, ...r, message: attestRefusalMessage(r) }
  }
  return null
}

/**
 * Ask the site to sign a claim for `address` at `level`, with the claim button's Turnstile token (the route refuses
 * without a fresh one). `base` = the site's origin ('' on the site itself). Resolves
 * with the signed attestation, or rejects with an Error whose message is the plain sentence to show (a refusal: too
 * little deposited, this station already claimed, …; or the route being unreachable).
 */
export async function requestRewardAttestation(
  base: string,
  address: string,
  level: RewardLevel,
  o: { turnstileToken?: string; fetchImpl?: typeof fetch } = {},
): Promise<RewardAttestation & { depositedCents: number; requiredCents: number }> {
  const fetchImpl = o.fetchImpl ?? fetch
  let res: Response
  try {
    res = await fetchImpl(`${base}${REWARDS_ATTEST_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address, level, turnstileToken: o.turnstileToken ?? '' }),
      credentials: 'omit',
    })
  } catch {
    throw new Error('Could not reach the Sotto site to check your deposits. Try again in a moment.')
  }
  const body = (await res.json().catch(() => null)) as { data?: unknown; error?: { message?: unknown } } | null
  if (!res.ok) {
    const m = body?.error && typeof body.error.message === 'string' ? body.error.message : `The deposit check failed (HTTP ${res.status}).`
    throw new Error(m)
  }
  const r = parseAttestResult(body?.data)
  if (!r || r.level !== level) throw new Error('The deposit check answered something unexpected.')
  if (!r.ok) throw Object.assign(new Error(r.message), { reason: r.reason, depositedCents: r.depositedCents, requiredCents: r.requiredCents })
  return { level: r.level, deadline: BigInt(r.deadline), signature: r.signature, depositedCents: r.depositedCents, requiredCents: r.requiredCents }
}

// ------------------------------------------------------------------ Sotto Connect (sotto_rewards)

export const REWARDS_METHOD = 'sotto_rewards'

/**
 * The add-on method for `ConnectBackend.extraMethods` (both wallets build it the same way):
 *
 *   sotto_rewards { deposited?: true } -> RewardStatus
 *
 * The official site reads the wallet's own progress (points, counts and USD sums; no history). SottoConnect lets it
 * through only for a connected site with the private balance shared (the same grant as sotto_getBalances: progress says
 * what kind of actions the wallet made). `deposited: true` is how the site reports a deposit paid by another wallet
 * (MetaMask / Rabby) that this wallet prepared with sotto_prepareDeposit: it counts as "Make funds private" only if this
 * origin prepared one in the last 30 min (once per prepare). A read: never extends the auto-lock.
 */
export function rewardsConnectMethods(o: {
  book: () => RewardBook | null
  takeDepositPrepared: (origin: string) => boolean
}): Record<string, (origin: string, p: Record<string, unknown>) => Promise<unknown>> {
  return {
    [REWARDS_METHOD]: async (origin, p) => {
      const book = o.book()
      if (!book) throw Object.assign(new Error('The Sotto wallet is locked'), { code: 4900 })
      if (p.deposited !== undefined && p.deposited !== true) throw Object.assign(new Error('deposited must be true'), { code: -32602 })
      if (p.deposited === true && o.takeDepositPrepared(origin)) await book.record({ kind: 'shield' })
      return book.status()
    },
  }
}
