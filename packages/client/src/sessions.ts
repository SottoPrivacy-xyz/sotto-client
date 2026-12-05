/**
 * "Fast" mode: pre-funded one-time session addresses for launch-block sniping.
 *
 * The wallet keeps 2-3 session addresses funded FROM THE VAULT hours in advance, at random times, in standard
 * amounts (withdrawn as native HYPE through SessionFundingAdapter, so the address can pay gas immediately).
 * Trading from a session is a normal signed transaction: no proof, ~0.2-0.3 s to inclusion. One session = one
 * token. When the session ends everything goes back INTO THE VAULT (proofless shield), never to the user's public
 * wallet, and the address is never used again.
 *
 * Privacy is weaker than the vault (a session is one public address with a visible history).
 * Everything here is pure: derivation, scheduling, warnings and sweep planning. The wallet
 * executes the resulting steps with viem using the derived private key.
 */
import { encodeAbiParameters, getAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { keccak_256 } from '@noble/hashes/sha3'
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils'
import type { SottoKeys } from './keys'
import { bigIntToBytes, bytesToBigInt } from './utils'
import { deriveSecp256k1Key, encryptStore, decryptStore } from './tickets'
import { DOMAINS } from './domains'

const E18 = 10n ** 18n

export const SESSION_DEFAULTS = {
  /** funded-or-planned sessions the wallet keeps */
  poolSize: 3,
  /** standard funding amounts, native HYPE wei: 1, 2, 5 */
  amounts: [E18, 2n * E18, 5n * E18] as readonly bigint[],
  /** funding happens at a random time in [now + min, now + max] */
  fundDelayMinSec: 3600,
  fundDelayMaxSec: 12 * 3600,
  /** two fundings are at least this far apart (no burst of withdrawals from one user) */
  minSpacingSec: 45 * 60,
  /** a session is not used before it is this old (funding time and trade time must not line up) */
  minAgeSec: 2 * 3600,
  /** no funding within this distance of the user's own public vault deposits / withdrawals */
  quietWindowSec: 2 * 3600,
  /** warnings */
  longSessionSec: 15 * 60,
  veryLongSessionSec: 60 * 60,
  manyTrades: 6,
  /** a funded session that was never used is swept back after this time (and a new one is planned) */
  maxIdleSec: 7 * 24 * 3600,
} as const

export type SessionConfig = { -readonly [K in keyof typeof SESSION_DEFAULTS]: (typeof SESSION_DEFAULTS)[K] }
const cfgOf = (c?: Partial<SessionConfig>): SessionConfig => ({ ...SESSION_DEFAULTS, ...c }) as SessionConfig

export type SessionStatus = 'planned' | 'funding' | 'ready' | 'active' | 'sweeping' | 'closed'

export interface SessionRecord {
  index: number
  address: Address
  status: SessionStatus
  amount: bigint
  fundAt: number // planned funding time, unix seconds
  fundedAt?: number
  token?: Address // the ONLY token this session may trade
  firstTradeAt?: number
  lastTradeAt?: number
  trades: number
  closedAt?: number
}

/** uniform [0, 1) */
export type Rng = () => number
export const cryptoRng: Rng = () => Number(bytesToBigInt(randomBytes(6))) / 2 ** 48

// ---------------------------------------------------------------- keys

/** Session `index`: an EVM account derived from the Sotto spending key (NOT from the public EVM key) */
export function deriveSessionAccount(keys: SottoKeys, index: number) {
  const privateKey = deriveSecp256k1Key(keys, DOMAINS.sessionKey, index)
  return { index, privateKey, address: privateKeyToAccount(privateKey).address }
}

/** One-time note key index + blinding for the k-th sweep-back shield of session `index` (re-findable after restore) */
export function sweepNoteSecrets(keys: SottoKeys, index: number, k: number) {
  const h = keccak_256(concatBytes(
    utf8ToBytes(DOMAINS.sessionSweep), bigIntToBytes(keys.spendingKey, 32), bigIntToBytes(BigInt(index), 4), bigIntToBytes(BigInt(k), 4),
  ))
  const keyIndex = Number(bytesToBigInt(h.slice(0, 4)) % 0xfffffff0n)
  return { keyIndex, blinding: bytesToBigInt(keccak_256(h).slice(0, 31)), notePubkey: keys.pubkeyFor(keyIndex) }
}

/** Indexes are never reused: a new session always gets a new address */
export const nextSessionIndex = (sessions: SessionRecord[]) => sessions.reduce((m, s) => Math.max(m, s.index + 1), 0)

/**
 * First session index at or after `from` whose address is not in `usedAddresses` (lower-case). The local store only
 * knows this device's sessions: a second install of the same seed (or a lost store) restarts at 0 and would fund the
 * SAME public session address again (privacy audit #1). Pass the `to` of every SessionFunded event of the
 * SessionFundingAdapter (one getLogs on the adapter with no topic filter: the query names no address). Indexes stay
 * sequential, so `recoveryIndexes` (gap scan) still finds every session after a restore.
 */
export function nextUnusedSessionIndex(keys: SottoKeys, from: number, usedAddresses?: ReadonlySet<string>): number {
  let i = from
  if (!usedAddresses?.size) return i
  for (let guard = 0; guard < 10_000 && usedAddresses.has(deriveSessionAccount(keys, i).address.toLowerCase()); guard++) i++
  return i
}

/** Indexes to check for leftover funds after a restore from the seed (gap limit as in BIP44) */
export function recoveryIndexes(highestKnown: number, gap = 20): number[] {
  return Array.from({ length: highestKnown + 1 + gap }, (_, i) => i)
}

// ---------------------------------------------------------------- funding schedule

const isPending = (s: SessionRecord) => s.status === 'planned' || s.status === 'funding' || s.status === 'ready'

/** Move t out of every quiet window around the user's own public vault activity (forward, then re-check) */
function avoid(t: number, busy: number[], quiet: number): number {
  for (let guard = 0; guard < 100; guard++) {
    const hit = busy.find((b) => Math.abs(t - b) < quiet)
    if (hit === undefined) return t
    t = hit + quiet
  }
  return t
}

/**
 * Plan new sessions to keep `poolSize` sessions planned/funding/ready. Each gets a standard amount (random among
 * the ones the free balance allows) and a random funding time, spaced from other fundings and away from the user's
 * public vault activity (`busyTimesSec`: their own deposits/withdrawals).
 */
export function planSessionFunding(o: {
  keys: SottoKeys
  sessions: SessionRecord[]
  nowSec: number
  freeBalance: bigint
  busyTimesSec?: number[]
  rng?: Rng
  config?: Partial<SessionConfig>
  /** session addresses already funded on chain (SessionFunded `to`, lower-case): never planned again */
  usedAddresses?: ReadonlySet<string>
}): SessionRecord[] {
  const c = cfgOf(o.config)
  const rng = o.rng ?? cryptoRng
  const busy = o.busyTimesSec ?? []
  const out: SessionRecord[] = []
  let index = nextUnusedSessionIndex(o.keys, nextSessionIndex(o.sessions), o.usedAddresses)
  let balance = o.freeBalance
  const times = o.sessions.filter((s) => s.status === 'planned' || s.status === 'funding').map((s) => s.fundAt)
  const need = c.poolSize - o.sessions.filter(isPending).length
  for (let i = 0; i < need; i++) {
    const affordable = c.amounts.filter((a) => a <= balance)
    if (!affordable.length) break
    const amount = affordable[Math.floor(rng() * affordable.length)]
    let t = o.nowSec + c.fundDelayMinSec + Math.floor(rng() * (c.fundDelayMaxSec - c.fundDelayMinSec))
    for (let guard = 0; guard < 50; guard++) {
      t = avoid(t, busy, c.quietWindowSec)
      const clash = times.find((x) => Math.abs(x - t) < c.minSpacingSec)
      if (clash === undefined) break
      t = clash + c.minSpacingSec
    }
    const acc = deriveSessionAccount(o.keys, index)
    out.push({ index, address: acc.address, status: 'planned', amount, fundAt: t, trades: 0 })
    times.push(t)
    balance -= amount
    index = nextUnusedSessionIndex(o.keys, index + 1, o.usedAddresses)
  }
  return out
}

/** Planned sessions whose funding time has come */
export const dueFundings = (sessions: SessionRecord[], nowSec: number) =>
  sessions.filter((s) => s.status === 'planned' && s.fundAt <= nowSec).sort((a, b) => a.fundAt - b.fundAt)

/** adapterData of a vault withdrawal through SessionFundingAdapter: native HYPE to the session address */
export const sessionFundingAdapterData = (to: Address): Hex => encodeAbiParameters([{ type: 'address' }], [getAddress(to)])

/** Withdrawal parameters for a session funding (the wallet spends `amount` WHYPE with recipient = adapter) */
export const sessionFundingWithdraw = (s: SessionRecord, adapter: Address) => ({
  recipient: getAddress(adapter), amount: s.amount, adapterData: sessionFundingAdapterData(s.address),
})

// ---------------------------------------------------------------- use

/**
 * Session for a snipe of at least `minAmount`: a ready session older than minAgeSec. Smallest sufficient amount
 * first (keeps big sessions for big trades), then the oldest.
 */
export function pickSession(sessions: SessionRecord[], nowSec: number, minAmount = 0n, config?: Partial<SessionConfig>): SessionRecord | null {
  const c = cfgOf(config)
  const ok = sessions.filter((s) => s.status === 'ready' && s.fundedAt !== undefined && nowSec - s.fundedAt >= c.minAgeSec && s.amount >= minAmount)
  ok.sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : a.fundedAt! - b.fundedAt!))
  return ok[0] ?? null
}

/** Bind a ready session to its one token (first trade) or record another trade of that same token */
export function recordTrade(s: SessionRecord, token: Address, nowSec: number): SessionRecord {
  const t = getAddress(token)
  if (s.status === 'ready') return { ...s, status: 'active', token: t, firstTradeAt: nowSec, lastTradeAt: nowSec, trades: 1 }
  if (s.status !== 'active') throw new Error(`session ${s.index} is ${s.status}`)
  if (s.token !== t) throw new Error('one session trades one token: use a new session for another token')
  return { ...s, lastTradeAt: nowSec, trades: s.trades + 1 }
}

export type SessionWarning =
  | { code: 'too-young'; ageSec: number }
  | { code: 'long-session'; durationSec: number; severe: boolean }
  | { code: 'many-trades'; trades: number }
  | { code: 'idle-funded'; idleSec: number }

/** Warnings to show while a session is used (the UI shows them; long sessions build a linkable public history) */
export function sessionWarnings(s: SessionRecord, nowSec: number, config?: Partial<SessionConfig>): SessionWarning[] {
  const c = cfgOf(config)
  const w: SessionWarning[] = []
  if (s.fundedAt !== undefined && s.status === 'ready' && nowSec - s.fundedAt < c.minAgeSec) w.push({ code: 'too-young', ageSec: nowSec - s.fundedAt })
  if (s.status === 'active' && s.firstTradeAt !== undefined) {
    const d = nowSec - s.firstTradeAt
    if (d >= c.longSessionSec) w.push({ code: 'long-session', durationSec: d, severe: d >= c.veryLongSessionSec })
  }
  if (s.trades >= c.manyTrades) w.push({ code: 'many-trades', trades: s.trades })
  if (s.status === 'ready' && s.fundedAt !== undefined && nowSec - s.fundedAt >= c.maxIdleSec) w.push({ code: 'idle-funded', idleSec: nowSec - s.fundedAt })
  return w
}

// ---------------------------------------------------------------- sweep back into the vault

export interface SweepBalance {
  token: Address
  amount: bigint
  /** vault.isTokenAllowed(token): can be shielded as is */
  shieldable: boolean
  /** a route to native HYPE exists (Montra / DEX) */
  sellable: boolean
}

export interface GasTable {
  sell: bigint
  wrap: bigint
  approve: bigint
  shield: bigint
}

/** Conservative gas units (shield = Poseidon tree insert on-chain, the dominant cost) */
export const DEFAULT_SWEEP_GAS: GasTable = { sell: 400_000n, wrap: 50_000n, approve: 60_000n, shield: 1_400_000n }

export type SweepStep =
  | { type: 'sell'; token: Address; amount: bigint } // token -> native HYPE, recipient = the session itself
  | { type: 'approve'; token: Address; spender: Address; amount: bigint } // exact amount, spender = vault
  | { type: 'shield'; token: Address; amount: bigint; noteK: number } // vault.shield, note from sweepNoteSecrets(k)
  | { type: 'wrap'; amount: bigint } // native HYPE -> WHYPE

export interface SweepPlan {
  steps: SweepStep[]
  /** native HYPE kept for the gas of the steps (what is left after them is dust that stays on the address) */
  gasReserve: bigint
  /** balances that cannot go back (neither shieldable nor sellable, or not enough gas) */
  stranded: { token: Address | 'native'; amount: bigint; reason: string }[]
  /** true when more steps follow after these ran (sell proceeds are only known afterwards): plan again */
  again: boolean
}

/**
 * Next sweep steps of a session. Destination is ALWAYS the vault: the plan has no transfer step at all.
 *   1. tokens the vault does not accept are sold to native HYPE first (then plan again: proceeds unknown)
 *   2. vault-accepted tokens are approved (exact) and shielded as they are
 *   3. native HYPE minus the gas of the remaining steps is wrapped, approved and shielded as WHYPE
 * `nextNoteK`: first unused sweep note number of this session (sweepNoteSecrets).
 */
export function planSweep(o: {
  native: bigint
  balances: SweepBalance[]
  whype: Address
  vault: Address
  gasPrice: bigint
  gas?: GasTable
  marginBps?: number
  nextNoteK?: number
}): SweepPlan {
  const g = o.gas ?? DEFAULT_SWEEP_GAS
  const margin = BigInt(10_000 + (o.marginBps ?? 3_000))
  const cost = (units: bigint) => (units * o.gasPrice * margin) / 10_000n
  const vault = getAddress(o.vault)
  const whype = getAddress(o.whype)
  const steps: SweepStep[] = []
  const stranded: SweepPlan['stranded'] = []
  let k = o.nextNoteK ?? 0
  let units = 0n
  const held = o.balances.filter((b) => b.amount > 0n)

  const toSell = held.filter((b) => !b.shieldable && getAddress(b.token) !== whype)
  for (const b of toSell) {
    if (b.sellable) { steps.push({ type: 'sell', token: getAddress(b.token), amount: b.amount }); units += g.sell }
    else stranded.push({ token: getAddress(b.token), amount: b.amount, reason: 'not accepted by the vault and no route to HYPE' })
  }
  if (steps.length) {
    // sell first, re-plan with the proceeds; keep gas for the sells AND the final WHYPE shield
    const reserve = cost(units + g.wrap + g.approve + g.shield)
    if (o.native < cost(units)) return { steps: [], gasReserve: o.native, stranded: [...stranded, ...toSell.filter((b) => b.sellable).map((b) => ({ token: getAddress(b.token), amount: b.amount, reason: 'not enough HYPE for gas' }))], again: false }
    return { steps, gasReserve: reserve, stranded, again: true }
  }

  const shieldTokens = held.filter((b) => b.shieldable)
  let whypeAmount = 0n
  for (const b of shieldTokens) {
    if (getAddress(b.token) === whype) { whypeAmount += b.amount; continue }
    steps.push({ type: 'approve', token: getAddress(b.token), spender: vault, amount: b.amount })
    steps.push({ type: 'shield', token: getAddress(b.token), amount: b.amount, noteK: k++ })
    units += g.approve + g.shield
  }
  const finalUnits = g.wrap + g.approve + g.shield
  const reserve = cost(units + finalUnits)
  if (o.native < cost(units)) {
    return { steps: [], gasReserve: o.native, stranded: [...stranded, ...shieldTokens.map((b) => ({ token: getAddress(b.token), amount: b.amount, reason: 'not enough HYPE for gas' }))], again: false }
  }
  const wrap = o.native > reserve ? o.native - reserve : 0n
  if (wrap > 0n) { steps.push({ type: 'wrap', amount: wrap }); whypeAmount += wrap }
  if (whypeAmount > 0n) {
    steps.push({ type: 'approve', token: whype, spender: vault, amount: whypeAmount })
    steps.push({ type: 'shield', token: whype, amount: whypeAmount, noteK: k++ })
  } else if (o.native > 0n) {
    stranded.push({ token: 'native', amount: o.native, reason: 'less than the gas of a wrap + shield (dust)' })
  }
  return { steps, gasReserve: o.native - wrap, stranded, again: false }
}

/** A session is finished when nothing but gas dust is left */
export const sweepDone = (p: SweepPlan) => p.steps.length === 0 && !p.again

// ---------------------------------------------------------------- encrypted store

export const encryptSessionStore = (keys: SottoKeys, sessions: SessionRecord[]) => encryptStore(keys, DOMAINS.sessionStore, { v: 1, sessions })
export const decryptSessionStore = (keys: SottoKeys, blob: Hex): SessionRecord[] =>
  decryptStore<{ v: number; sessions: SessionRecord[] }>(keys, DOMAINS.sessionStore, blob).sessions
