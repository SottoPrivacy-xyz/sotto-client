/**
 * One-time Hyperliquid accounts for variant A: derivation, rotation, recovery from the seed, and
 * "close everything and hand back to the money path".
 *
 * Account #i is `perpsAccount(keys, i)` (perpsFunding.ts, PERPS_DOMAINS.account): a secp256k1 key derived from the
 * spending key, recoverable from the seed and never linked to the user's public wallet. It is the SAME derivation the
 * money path (vault -> HyperCore account -> vault) funds and returns from, so funding and trading always meet on the
 * same account (test: hlAccounts default derive === perpsAccount).
 *
 * Rotation: 'perSession' = one account for all trades until the session ends; 'perPosition' = a fresh account for each
 * new position (strongest unlinkability, one funding + one return per position). Indexes are handed out in order,
 * so a restored wallet finds every used account by scanning until `gapLimit` unused indexes in a row.
 */
import type { Address } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import type { SottoKeys } from './keys'
import { perpsAccount } from './perpsFunding'
import { HyperliquidClient } from './hyperliquid'
import { HlTrader, usdAmount, type HlAccountSummary, type PlacedOrder } from './hlTrading'
import { isOutcomeToken } from './hlOutcomeMeta'
import { sellOutcomeAtMarket } from './hlOutcomes'

export type RotationMode = 'perSession' | 'perPosition'
export type DeriveHlAccount = (keys: SottoKeys, index: number) => PrivateKeyAccount

export interface HlAccountRecord {
  index: number
  address: Address
  purpose: 'session' | 'position'
  /** e.g. the coin of a per-position account */
  label?: string
  /** HIP-3 dexes the account used (reads query only these + the main dex) */
  dexes: string[]
  openedAt: number
  /** open -> closing (closeAndReturn running) -> returned (money path took the funds back) */
  state: 'open' | 'closing' | 'returned'
  returnedAt?: number
}

export interface HlAccountBookState {
  version: 1
  mode: RotationMode
  nextIndex: number
  accounts: HlAccountRecord[]
}

/**
 * The wallet's list of one-time trading accounts. Plain JSON state (toJSON / constructor) for the wallet's encrypted
 * store; contains addresses and indexes only, never keys (keys are re-derived from the seed).
 */
export class HlAccountBook {
  private s: HlAccountBookState

  constructor(private readonly keys: SottoKeys, state: Partial<HlAccountBookState> = {}, private readonly derive: DeriveHlAccount = perpsAccount) {
    this.s = { version: 1, mode: state.mode ?? 'perSession', nextIndex: state.nextIndex ?? 0, accounts: (state.accounts ?? []).map((a) => ({ ...a, dexes: [...a.dexes] })) }
  }

  get mode(): RotationMode {
    return this.s.mode
  }
  set mode(m: RotationMode) {
    this.s.mode = m
  }

  account(index: number): PrivateKeyAccount {
    return this.derive(this.keys, index)
  }
  record(index: number): HlAccountRecord | undefined {
    return this.s.accounts.find((a) => a.index === index)
  }
  /** accounts not yet returned to the vault */
  open(): HlAccountRecord[] {
    return this.s.accounts.filter((a) => a.state !== 'returned')
  }
  all(): HlAccountRecord[] {
    return [...this.s.accounts]
  }

  /**
   * Never hand out an index below `index` again: the indexes before it are in use elsewhere (e.g. by another install
   * of the same seed, found on Hyperliquid before funding a "new" account; privacy audit #1).
   */
  skipTo(index: number) {
    if (index > this.s.nextIndex) this.s.nextIndex = index
  }

  /** a brand-new account at the next index (the money path funds it next) */
  allocate(purpose: HlAccountRecord['purpose'], label?: string, now = Date.now()): { record: HlAccountRecord; account: PrivateKeyAccount } {
    const index = this.s.nextIndex++
    const account = this.account(index)
    const record: HlAccountRecord = { index, address: account.address, purpose, ...(label ? { label } : {}), dexes: [], openedAt: now, state: 'open' }
    this.s.accounts.push(record)
    return { record, account }
  }

  /**
   * The account a new trade should use. perSession: the open session account (or a new one); perPosition: always a
   * new one unless `reuse` names an open account (adding to / closing an existing position stays on its account).
   */
  forTrade(o: { label?: string; reuse?: number } = {}): { record: HlAccountRecord; account: PrivateKeyAccount; isNew: boolean } {
    if (o.reuse !== undefined) {
      const r = this.record(o.reuse)
      if (!r || r.state !== 'open') throw new Error(`account #${o.reuse} is not open`)
      return { record: r, account: this.account(r.index), isNew: false }
    }
    if (this.s.mode === 'perSession') {
      const r = this.s.accounts.find((a) => a.purpose === 'session' && a.state === 'open')
      if (r) return { record: r, account: this.account(r.index), isNew: false }
      return { ...this.allocate('session', o.label), isNew: true }
    }
    return { ...this.allocate('position', o.label), isNew: true }
  }

  /** remember the HIP-3 dexes a trader used (call after trading; HlTrader.dexes) */
  noteDexes(index: number, dexes: Iterable<string>) {
    const r = this.record(index)
    if (!r) return
    for (const d of dexes) if (d && !r.dexes.includes(d)) r.dexes.push(d)
  }
  markClosing(index: number) {
    const r = this.record(index)
    if (r && r.state === 'open') r.state = 'closing'
  }
  markReturned(index: number, now = Date.now()) {
    const r = this.record(index)
    if (r) Object.assign(r, { state: 'returned', returnedAt: now })
  }
  /** back to 'open' (e.g. a failed return; the account still holds funds) */
  reopen(index: number) {
    const r = this.record(index)
    if (r) r.state = 'open'
  }

  toJSON(): HlAccountBookState {
    return { ...this.s, accounts: this.s.accounts.map((a) => ({ ...a, dexes: [...a.dexes] })) }
  }

  /**
   * Rebuild the book from the seed alone: scan indexes from `start` until `gapLimit` unused ones in a row. "Used" =
   * Hyperliquid has a ledger entry (deposit, transfer, withdrawal) for the address. Recovered accounts that still hold
   * funds are 'open', empty ones 'returned'. Costs ~20 request weight per index (Hyperliquid's IP budget is 1200/min).
   */
  static async recover(client: HyperliquidClient, keys: SottoKeys, o: { gapLimit?: number; start?: number; mode?: RotationMode; derive?: DeriveHlAccount; now?: number } = {}): Promise<HlAccountBook> {
    const derive = o.derive ?? perpsAccount
    const gap = o.gapLimit ?? 10
    const accounts: HlAccountRecord[] = []
    let i = o.start ?? 0
    let misses = 0
    let next = i
    while (misses < gap) {
      const address = derive(keys, i).address
      const ledger = await client.info<any[]>({ type: 'userNonFundingLedgerUpdates', user: address, startTime: 0 })
      if (Array.isArray(ledger) && ledger.length) {
        misses = 0
        next = i + 1
        const [perp, spot] = await Promise.all([
          client.info<any>({ type: 'clearinghouseState', user: address }),
          client.info<any>({ type: 'spotClearinghouseState', user: address }),
        ])
        const funded = Number(perp?.marginSummary?.accountValue ?? 0) > 0 || (spot?.balances ?? []).some((b: any) => Number(b.total) > 0)
        const first = Number(ledger[0]?.time ?? o.now ?? Date.now())
        accounts.push({ index: i, address, purpose: 'session', dexes: [], openedAt: first, state: funded ? 'open' : 'returned' })
      } else misses++
      i++
    }
    return new HlAccountBook(keys, { mode: o.mode ?? 'perSession', nextIndex: next, accounts }, derive)
  }
}

// ------------------------------------------------------------------ close everything + hand back to the money path

/**
 * What the money path implements (other worktree): take the USDC of one-time account #index back into the vault.
 * Called after closeEverything left the account flat with all USDC in `balance`. The account key signs the
 * Hyperliquid side (usdSend / withdraw3 / spotSend), so the hook gets the account itself.
 */
export interface MoneyPathHook {
  returnToVault(a: {
    index: number
    account: PrivateKeyAccount
    address: Address
    /** where closeEverything consolidated the USDC */
    balance: 'perp' | 'spot'
    /** withdrawable USDC in that balance (decimal string) */
    usdc: string
  }): Promise<unknown>
}

export interface CloseReport {
  cancelled: number
  closed: { coin: string; result: PlacedOrder | { error: string } }[]
  sold: { coin: string; result: PlacedOrder | { error: string } }[]
  /** positions / balances left (below the $10 minimum or failed) */
  leftovers: { coin: string; size: number; usdValue: number; reason: string }[]
  moved: string[]
  /** final state */
  summary: HlAccountSummary
  /** USDC in the consolidation balance after everything */
  usdc: number
  flat: boolean
}

export interface CloseOptions {
  /** where to gather the USDC for the money path, default 'perp' (usdSend / withdraw3 spend the perp balance) */
  consolidateTo?: 'perp' | 'spot'
  slippage?: number
  /** rounds of close attempts (IOC orders can fill partially), default 3 */
  rounds?: number
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Outcome shares that could not be sold (no bids) and are worth less than this at the mid are left behind when a
 * session ends (like USDC under the 1 USDC a return needs): a losing side near 0 with no buyers could otherwise hold an
 * account open until a market months away settles. Shares are always offered for sale first (closeEverything).
 */
export const OUTCOME_DUST_USD = 1

/**
 * Cancel all orders, close all perp positions (reduce-only IOC), sell spot tokens and HIP-4 outcome shares to USDC, pull HIP-3 dex collateral
 * back to the main perp balance and gather all USDC in one balance. Leaves dust it cannot trade (Hyperliquid's $10
 * minimum) and reports it. Never transfers anything out of the account.
 */
export async function closeEverything(t: HlTrader, o: CloseOptions = {}): Promise<CloseReport> {
  const to = o.consolidateTo ?? 'perp'
  const report: Omit<CloseReport, 'summary' | 'usdc' | 'flat'> = { cancelled: 0, closed: [], sold: [], leftovers: [], moved: [] }
  const c = await t.cancelAll()
  report.cancelled = c?.filter((s) => s.status !== 'error').length ?? 0

  for (let round = 0; round < (o.rounds ?? 3); round++) {
    const ps = await t.positions()
    if (!ps.length) break
    for (const p of ps) {
      try {
        report.closed.push({ coin: p.coin, result: await t.closePosition(p.coin, { slippage: o.slippage }) })
      } catch (e) {
        report.closed.push({ coin: p.coin, result: { error: errMsg(e) } })
      }
    }
  }

  for (const b of await t.spotBalances()) {
    if (b.coin === 'USDC' || b.total - b.hold <= 0) continue
    if (isOutcomeToken(b.coin)) {
      // HIP-4 outcome shares: ALWAYS offered at market on their own book, however little they are worth now (outcomes
      // have no $10 minimum, and a long shot at 1 cent still pays 1 USDC a share if it wins). Only what cannot be sold
      // and is worth under OUTCOME_DUST_USD is left behind (see `flat` below).
      if (b.total - b.hold < 1) {
        report.leftovers.push({ coin: b.coin, size: b.total, usdValue: b.usdValue, reason: 'less than one outcome share' })
        continue
      }
      try {
        report.sold.push({ coin: b.coin, result: await sellOutcomeAtMarket(t, b.coin, b.total - b.hold, { slippage: o.slippage }) })
      } catch (e) {
        report.sold.push({ coin: b.coin, result: { error: errMsg(e) } })
      }
      continue
    }
    const pair = t.markets.spotPairOf(b.coin)
    if (!pair) {
      report.leftovers.push({ coin: b.coin, size: b.total, usdValue: b.usdValue, reason: 'no USDC pair' })
      continue
    }
    if (b.usdValue < t.minOrderUsd) {
      report.leftovers.push({ coin: b.coin, size: b.total, usdValue: b.usdValue, reason: 'below the $10 minimum' })
      continue
    }
    try {
      report.sold.push({ coin: b.coin, result: await t.order({ coin: pair.coin, side: 'sell', size: b.total - b.hold, type: 'market', slippage: o.slippage }) })
    } catch (e) {
      report.sold.push({ coin: b.coin, result: { error: errMsg(e) } })
    }
  }

  // HIP-3 dex balances -> main perp balance (standard mode keeps them separate)
  for (const dex of t.dexes) {
    const d = t.markets.dex(dex)
    if (!d || d.collateral !== 'USDC') continue
    const bal = await t.perpBalance(dex)
    if (bal.positions.length) continue
    if (bal.withdrawable >= 0.000001) {
      try {
        await t.moveCollateral(dex, '', usdAmount(bal.withdrawable))
        report.moved.push(`${dex}->perp ${usdAmount(bal.withdrawable)}`)
      } catch (e) {
        report.leftovers.push({ coin: `${dex}:USDC`, size: bal.withdrawable, usdValue: bal.withdrawable, reason: errMsg(e) })
      }
    }
  }

  // gather USDC in one balance
  const [main, spot] = await Promise.all([t.perpBalance(''), t.spotBalances()])
  const spotUsdc = spot.find((b) => b.coin === 'USDC')
  const freeSpot = spotUsdc ? spotUsdc.total - spotUsdc.hold : 0
  if (to === 'perp' && freeSpot >= 0.000001) {
    await t.usdClassTransfer(usdAmount(freeSpot), true)
    report.moved.push(`spot->perp ${usdAmount(freeSpot)}`)
  } else if (to === 'spot' && main.positions.length === 0 && main.withdrawable >= 0.000001) {
    await t.usdClassTransfer(usdAmount(main.withdrawable), false)
    report.moved.push(`perp->spot ${usdAmount(main.withdrawable)}`)
  }

  const summary = await t.summary()
  for (const p of summary.perps.flatMap((x) => x.positions)) report.leftovers.push({ coin: p.coin, size: p.size, usdValue: Math.abs(p.positionValue), reason: 'position still open' })
  // outcome shares still held that are worth something: the account is not done (they would be left on an account the
  // wallet stops showing). Below OUTCOME_DUST_USD they are left, like spot dust under the $10 minimum.
  const outcomesLeft = summary.spot.filter((b) => isOutcomeToken(b.coin) && b.total > 0 && b.usdValue >= OUTCOME_DUST_USD)
  for (const b of outcomesLeft) {
    if (!report.leftovers.some((l) => l.coin === b.coin)) report.leftovers.push({ coin: b.coin, size: b.total, usdValue: b.usdValue, reason: 'outcome shares not sold: sell them or wait until the market settles' })
  }
  for (const b of summary.spot.filter((x) => isOutcomeToken(x.coin) && x.total > 0 && x.usdValue < OUTCOME_DUST_USD)) {
    if (!report.leftovers.some((l) => l.coin === b.coin)) report.leftovers.push({ coin: b.coin, size: b.total, usdValue: b.usdValue, reason: 'outcome shares no one would buy, worth less than $1 now: left on the account' })
  }
  const flat = summary.perps.every((p) => p.positions.length === 0) && summary.openOrders.length === 0 && outcomesLeft.length === 0
  const usdc = to === 'perp'
    ? summary.perps.find((p) => p.dex === '')?.withdrawable ?? 0
    : (summary.spot.find((b) => b.coin === 'USDC')?.total ?? 0) - (summary.spot.find((b) => b.coin === 'USDC')?.hold ?? 0)
  return { ...report, summary, usdc, flat }
}

/**
 * closeEverything, then hand the account to the money path (only when flat). Updates the book: closing -> returned,
 * or back to open when anything fails (the account still holds funds and stays recoverable).
 */
export async function closeAndReturn(t: HlTrader, hook: MoneyPathHook, o: CloseOptions & { book?: HlAccountBook; index: number }): Promise<CloseReport & { returned?: unknown }> {
  o.book?.markClosing(o.index)
  o.book?.noteDexes(o.index, t.dexes)
  try {
    const r = await closeEverything(t, o)
    if (!r.flat) throw new Error(`account #${o.index} is not flat: ${r.leftovers.map((l) => `${l.coin} (${l.reason})`).join(', ')}`)
    const returned = r.usdc > 0
      ? await hook.returnToVault({ index: o.index, account: t.account, address: t.address, balance: o.consolidateTo ?? 'perp', usdc: usdAmount(r.usdc) })
      : undefined
    o.book?.markReturned(o.index)
    return { ...r, returned }
  } catch (e) {
    o.book?.reopen(o.index)
    throw e
  }
}
