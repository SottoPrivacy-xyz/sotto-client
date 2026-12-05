/**
 * Wallet-side privacy policy: standard amounts, random delays and structured privacy warnings.
 *
 * MAX PRIVACY (on by default) applies to money that LEAVES or ENTERS the vault in public: deposits, withdrawals and
 * alias fundings. Those amounts are public on chain, so the wallet
 *   - uses standard denominations (USDC 10 / 50 / 100 / 500 / 1,000 / 5,000 ...): a larger amount is split into
 *     several standard parts and the remainder that cannot be standardized is shown to the user;
 *   - sends withdrawals / fundings (and the later parts of a split deposit) after a random delay inside a window the
 *     user picks (default 1-24 h), never right after the matching deposit. The queue lives on the device only
 *     (see scheduler.ts), never on a server.
 * In-vault swaps (vault -> adapter -> vault) are NEVER delayed or split: their output goes straight back into the
 * vault, so they stay private without it, and trades must be fast.
 *
 * Trade-off: more parts = more transactions = more relayer fees (each withdrawal part pays one relayer fee and the
 * 0.3% protocol fee is proportional, so only the relayer fee multiplies). The plan reports the extra fees.
 */
import { getAddress, type Address } from 'viem'
import { PRODUCT_NAME } from './domains'

export interface DelayWindow {
  /** earliest delay after the request (ms) */
  minMs: number
  /** latest delay after the request (ms) */
  maxMs: number
}

export interface PrivacyConfig {
  /** standard amounts + random delays for public deposits / withdrawals / fundings (default true) */
  maxPrivacy: boolean
  /** token address (any case) -> allowed amounts in raw units. Tokens without an entry are sent as they are. */
  denominations: Record<string, bigint[]>
  /** random delay window for withdrawals / fundings and later deposit parts */
  delay: DelayWindow
  /** a withdrawal is never scheduled earlier than this after the user's last deposit of the same token (ms) */
  minAfterDeposit: number
  /** warn when the vault has fewer public deposits of a token than this */
  minAnonymitySet: number
  /** warn when a withdrawal is within this window of the user's own deposit of the same token (ms) */
  timingWindowMs: number
  /** at most this many standard parts per request (the rest is reported as remainder) */
  maxParts: number
  /**
   * Round public exits (default true; privacy audit #3): the amount of a withdrawal or of a private swap's input is
   * public to the last unit, so an exact amount (a whole swap output, a "rest of balance") links trades by subset sum.
   * With this on, such an amount is rounded DOWN to 3 significant digits, with a random pick among a few nearby round
   * values (`roundExitAmount`); the leftover stays private. Amounts that are already round are kept as they are.
   */
  roundPublicExits: boolean
}

const HOUR = 3600_000
const u = (x: number, d: number) => BigInt(Math.round(x * 10 ** Math.min(d, 6))) * 10n ** BigInt(Math.max(0, d - 6))

/**
 * Proposed standard amounts (change them in the config). USDC mirrors cash notes; WHYPE uses the same 1-5 pattern at
 * about the same dollar sizes at a HYPE price in the tens of dollars. Keep the sets small: the fewer distinct amounts,
 * the larger the crowd each one hides in.
 */
export function defaultDenominations(tokens: { WHYPE?: string; USDC?: string }): Record<string, bigint[]> {
  const out: Record<string, bigint[]> = {}
  if (tokens.USDC) out[tokens.USDC.toLowerCase()] = [10, 50, 100, 500, 1_000, 5_000].map((x) => u(x, 6))
  if (tokens.WHYPE) out[tokens.WHYPE.toLowerCase()] = [0.5, 1, 5, 10, 50, 100].map((x) => u(x, 18))
  return out
}

export function defaultPrivacyConfig(tokens: { WHYPE?: string; USDC?: string } = {}): PrivacyConfig {
  return {
    maxPrivacy: true,
    denominations: defaultDenominations(tokens),
    delay: { minMs: 1 * HOUR, maxMs: 24 * HOUR },
    minAfterDeposit: 1 * HOUR,
    minAnonymitySet: 20,
    timingWindowMs: 24 * HOUR,
    maxParts: 20,
    roundPublicExits: true,
  }
}

// ------------------------------------------------------------------ rounding of public exits (privacy audit #3)

/** uniform [0, 1) from the CSPRNG */
const cryptoUnit = () => {
  const r = new Uint32Array(1)
  globalThis.crypto.getRandomValues(r)
  return r[0] / 2 ** 32
}

const roundDown = (x: bigint, digits: number) => {
  const len = x.toString().length
  if (len <= digits) return x
  const p = 10n ** BigInt(len - digits)
  return (x / p) * p
}

/** true when `x` (raw units) has at most `digits` significant digits */
export const isRoundAmount = (x: bigint, digits = 3) => x <= 0n || roundDown(x, digits) === x

/**
 * The amount a public exit (withdrawal, swap input) actually uses. Already round (<= 3 significant digits): as is,
 * so the function is idempotent and a previewed amount is never rounded twice. Otherwise one of
 *   floor3(x), floor3(x) - 1 step, floor3(x) - 2 steps   (step = one unit of the 3rd significant digit)
 * and floor2(x) when it is within 3 % of x, picked at random (CSPRNG). Never more than x; what is not used stays as
 * a private note. Example: 1.041564 USDC -> 1.04, 1.03 or 1.02.
 */
export function roundExitAmount(x: bigint, rng: () => number = cryptoUnit): bigint {
  if (x <= 0n || isRoundAmount(x, 3)) return x
  const r3 = roundDown(x, 3)
  const step = 10n ** BigInt(x.toString().length - 3)
  const cands = [r3, r3 - step, r3 - 2n * step].filter((c) => c > 0n)
  const r2 = roundDown(x, 2)
  if (r2 > 0n && (x - r2) * 100n <= x * 3n && !cands.includes(r2)) cands.push(r2)
  return cands[Math.min(cands.length - 1, Math.floor(rng() * cands.length))]
}

/**
 * Warning when `amount` equals, to the last unit, an amount this wallet already made public (a note it received from
 * a deposit / swap / perps return, or an amount in its local history): anyone can pair the two.
 */
export function exactAmountWarning(token: Address, amount: bigint, known: Iterable<bigint>, suggestion?: bigint): PrivacyWarning | null {
  if (amount <= 0n) return null
  for (const k of known) {
    if (k === amount) {
      return {
        code: 'EXACT_PUBLIC_AMOUNT', level: 'warn', token: getAddress(token),
        message: 'This equals an amount of yours that is already public (an earlier buy, deposit or return): anyone can match the two.' +
          (suggestion !== undefined && suggestion !== amount ? ' A rounded amount is used instead.' : ''),
        data: { amount: amount.toString(), ...(suggestion !== undefined ? { suggestion: suggestion.toString() } : {}) },
      }
    }
  }
  return null
}

export interface StandardSplit {
  /** standard amounts, largest first (empty when the token has no denominations) */
  parts: bigint[]
  /** what cannot be expressed in standard amounts (shown to the user; sent as-is only if they agree) */
  remainder: bigint
  /** true when the token has a denomination set */
  standardized: boolean
}

/** greedy split of `amount` into the token's standard amounts */
export function splitStandard(cfg: PrivacyConfig, token: string, amount: bigint): StandardSplit {
  const set = [...(cfg.denominations[token.toLowerCase()] ?? [])].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
  if (!set.length) return { parts: [], remainder: amount, standardized: false }
  const parts: bigint[] = []
  let left = amount
  for (const d of set) {
    while (left >= d && parts.length < cfg.maxParts) {
      parts.push(d)
      left -= d
    }
  }
  return { parts, remainder: left, standardized: true }
}

export const isStandardAmount = (cfg: PrivacyConfig, token: string, amount: bigint) =>
  (cfg.denominations[token.toLowerCase()] ?? []).some((d) => d === amount)

/** uniform random delay inside the window, never before `notBefore` (crypto randomness, not Math.random) */
export function randomDelayMs(w: DelayWindow, now = Date.now(), notBefore = 0): number {
  const span = Math.max(0, w.maxMs - w.minMs)
  const r = new Uint32Array(2)
  globalThis.crypto.getRandomValues(r)
  const x = (r[0] * 2 ** 32 + r[1]) / 2 ** 64
  const d = w.minMs + Math.floor(x * span)
  return Math.max(d, notBefore - now)
}

// ------------------------------------------------------------------ warnings

export type PrivacyWarningCode =
  /** the withdrawal goes to an address that deposited into the vault from this wallet */
  | 'WITHDRAW_TO_DEPOSITOR'
  /** the amount equals (within 1%) one of this wallet's own deposits of the same token */
  | 'AMOUNT_MATCHES_DEPOSIT'
  /** the withdrawal follows this wallet's own deposit of the same token too closely */
  | 'TIMING_NEAR_DEPOSIT'
  /** few public deposits of this token: its anonymity set is small */
  | 'LOW_ANONYMITY'
  /** the amount is not a standard denomination (max privacy) */
  | 'NON_STANDARD_AMOUNT'
  /** no free WHYPE gas note: this private transaction pays the relayer in its own token, which reveals the token */
  | 'FEE_VISIBLE'
  /** the wallet has no WHYPE gas note at all: deposit a little HYPE so transfers can hide their token */
  | 'NO_GAS_NOTE'
  /** notes had to be merged right before this spend (timing link): run maintenance in the background */
  | 'MERGE_AT_SPEND'
  /** max privacy is off: amounts and timing are sent as requested */
  | 'MAX_PRIVACY_OFF'
  /** the amount equals one this wallet already made public (privacy audit #3) */
  | 'EXACT_PUBLIC_AMOUNT'
  /** the public amount was rounded; the rest stays private (privacy audit #3) */
  | 'ROUNDED_EXIT'
  /** what is left is only the rounding leftover of an earlier sale: selling it alone links the two (privacy audit #3) */
  | 'LEFTOVER_ONLY'

export interface PrivacyWarning {
  code: PrivacyWarningCode
  level: 'info' | 'warn' | 'danger'
  token?: Address
  message: string
  /** extra numbers for the UI (e.g. { deposits: 3 }, { remainder: '5000000' }) */
  data?: Record<string, string | number | boolean>
}

/** what the wallet remembers about its own public deposits (kept on the device only) */
export interface DepositRecord {
  token: Address
  amount: string
  from: Address
  time: number
  hash?: string
}

export function checkWithdrawal(
  cfg: PrivacyConfig,
  x: { token: Address; amount: bigint; recipient?: Address; deposits: DepositRecord[]; publicDeposits?: number; when?: number },
): PrivacyWarning[] {
  const out: PrivacyWarning[] = []
  const t = getAddress(x.token)
  const mine = x.deposits.filter((d) => getAddress(d.token) === t)
  if (x.recipient && x.deposits.some((d) => getAddress(d.from) === getAddress(x.recipient!))) {
    out.push({ code: 'WITHDRAW_TO_DEPOSITOR', level: 'danger', token: t, message: `This address deposited into ${PRODUCT_NAME}: withdrawing to it links the deposit and the withdrawal. Use a fresh address (the default).` })
  }
  for (const d of mine) {
    const a = BigInt(d.amount)
    if (a > 0n && (x.amount * 100n >= a * 99n) && (x.amount * 100n <= a * 101n)) {
      out.push({ code: 'AMOUNT_MATCHES_DEPOSIT', level: 'warn', token: t, message: 'The amount is close to one of your deposits of this token: anyone can pair the two. Withdraw a different amount, or in waves.', data: { deposit: d.amount } })
      break
    }
  }
  const when = x.when ?? Date.now()
  const last = mine.reduce((m, d) => Math.max(m, d.time), 0)
  if (last && when - last < cfg.timingWindowMs) {
    out.push({ code: 'TIMING_NEAR_DEPOSIT', level: 'warn', token: t, message: `You deposited this token ${agoText(when - last)}: a withdrawal this soon is easy to pair with it by time. Wait longer (a day or more), or withdraw in waves over several hours.`, data: { sinceDepositMs: when - last } })
  }
  out.push(...anonymityWarnings(cfg, t, x.publicDeposits))
  if (cfg.maxPrivacy && cfg.denominations[t.toLowerCase()] && !isStandardAmount(cfg, t, x.amount)) {
    out.push({ code: 'NON_STANDARD_AMOUNT', level: 'info', token: t, message: 'Not a standard amount: split it into standard parts to blend in.' })
  }
  if (!cfg.maxPrivacy) out.push({ code: 'MAX_PRIVACY_OFF', level: 'info', message: 'Max privacy is off: the amount and the time are used exactly as requested.' })
  return out
}

/** a short "how long ago" for warnings: "a few minutes ago", "3 hours ago" */
function agoText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 5) return 'a few minutes ago'
  if (min < 60) return `${min} minutes ago`
  const h = Math.floor(min / 60)
  return h === 1 ? 'an hour ago' : `${h} hours ago`
}

export function anonymityWarnings(cfg: PrivacyConfig, token: Address, publicDeposits?: number): PrivacyWarning[] {
  if (publicDeposits === undefined || publicDeposits >= cfg.minAnonymitySet) return []
  return [{
    code: 'LOW_ANONYMITY', level: publicDeposits < 5 ? 'danger' : 'warn', token,
    message: `Only ${publicDeposits} public deposits of this token so far: a withdrawal of it is easy to trace back.`,
    data: { deposits: publicDeposits, recommended: cfg.minAnonymitySet },
  }]
}
