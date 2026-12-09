/**
 * SOTTO CONNECT, dApp tier: the flows of the seven methods a third-party site may call (the rules, limits and error
 * texts are in connectDapps.ts). Built by SottoConnect only when its backend has `dapps` (the extension); the in-site
 * wallet has none, so every other origin still gets 4100 there.
 *
 *  - its own quotes and its own grants (`tier: 'dapp'`): nothing is shared with the official path;
 *  - no public address, balance, session or progress mark is ever returned or emitted;
 *  - a payment and a swap ALWAYS open a window. Every value in it was resolved by the wallet, it can be confirmed only when
 *    all of them are there, and what runs after the click is those values, not the site's params. Amount, floor and the most
 *    the relayer fees can be are limits of the proof itself (client exactIn, minOutPer, cap), not estimates;
 *  - a proof that was handed to the relayer counts as possibly sent, whatever the relayer answers: only the chain can say
 *    otherwise. It is on record (DappBook) before it is handed over, so a worker that dies leaves a trace;
 *  - before a window opens, only what is the same for every wallet is looked up: a token of the site can make each quote as
 *    slow as it likes, so a look-up that depends on the notes could be timed. Balance, fee, merges, the rounded amount, its
 *    price and earlier requests are worked out while the window is open (confirmed()), and a request ends with its window or
 *    page, not with that work. What does not work out leaves Confirm off, so the answer is the same 4001 as any refusal: a
 *    site cannot probe the private balance;
 *  - an equal request while an earlier one may still land spends a note of it: the chain accepts at most one of them.
 */
import { formatUnits, type Address, type Hex } from 'viem'
import type { SendOptions } from '@sotto/client'
import { ERR, ProviderRpcError, rpcError } from './errors'
import {
  CONNECT_VERSION, QUOTE_TTL_MS, connectError, paramsObject, parseAmount, parseSlippage, parseToken,
  type ConnectApprovalPayloads, type ConnectBackend, type ConnectDapps, type ConnectGrant, type ConnectNetwork, type ConnectWallet, type DappBook, type DappFeeView, type DappRepeat, type DappSpend, type DappTokenView,
} from './connect'
import type { ActionMark } from './speed'
import {
  DAPP_MAX_SLIPPAGE_BPS, DAPP_METHODS, DAPP_REPEAT_MS, DappLimits, cleanSymbol, dappError, dappFail, dappUnknown, parseLabel, parsePayTo, siteDomain, symbolLookalike, within,
} from './connectDapps'

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const MAX_QUOTES = 10
/** a window confirmed later than this is quoted again before the swap */
const REQUOTE_MS = 15_000
/** how long a request waits for the private balance (a first sync can take longer: then it cannot be confirmed yet) */
const BALANCE_MS = 20_000
/**
 * A page notices when its window opens (it loses the focus). Windows open in steps of this length after the request, so
 * that the moment says little about what the wallet still knew of other sites (token facts). Nothing of the notes is in it
 */
const WINDOW_STEP_MS = 500
/** the relayer fee may rise by this much between the window and the proof: the window shows the risen one ("up to") */
const feeRoom = (fee: bigint) => (fee * 120n) / 100n
/** looks at the chain after a spend without a clear end: at once, then after these pauses */
const LOOK_AGAIN_MS = [1_000, 2_000, 4_000]
const LOOK_MS = 8_000

interface DappQuote {
  id: string
  origin: string
  epoch: number
  chainId: number
  tokenIn: Address
  tokenOut: Address
  /** what the site asked for */
  amountIn: bigint
  slippageBps: number
  /** the least output for `amountIn` */
  minOut: bigint
  expiresAt: number
}

/** the relayer fees of one spend; `fee` is the most they can be */
interface Cost { via: 'gas-note' | 'token'; fee: bigint; feeToken: Address; merges: number; short?: boolean }
/** what the book says about equal requests: `open` can be excluded by the new one */
interface Before { repeat: DappRepeat[]; open: DappSpend[]; unclear: DappSpend[] }
type Relay = { onMark: (m: ActionMark) => void } & Pick<SendOptions, 'beforeRelay' | 'conflictWith'>
type DappWallet = ConnectWallet & Required<Pick<ConnectWallet, 'sendTimed' | 'spendPreview' | 'resolveRecipient' | 'roundExit' | 'spendOutcome'>>

const UNREADABLE = 'Your private balance or the relayer fee could not be read. Reject this request and try again later.'

const walletChanged = () => dappFail(ERR.unauthorized, 'WALLET_CHANGED', 'The wallet was locked, switched or disconnected meanwhile. Nothing was sent.')
const quoteExpired = () => dappFail(ERR.quoteExpired, 'QUOTE_EXPIRED', 'The quote expired or the price moved: get a new quote')
const officialOnly = () => dappFail(ERR.unauthorized, 'OFFICIAL_ONLY', 'This Sotto Connect method is available only on the official Sotto site')

/** 'USDC' / 'HYPE' (the vault holds wrapped HYPE: 'WHYPE' is the same) mean the WALLET's addresses, never the site's */
type WireToken = 'USDC' | 'HYPE' | Address
function wireToken(v: unknown, what: string): WireToken {
  if (v === 'USDC') return 'USDC'
  if (v === 'HYPE' || v === 'WHYPE') return 'HYPE'
  try {
    return parseToken(v, what)
  } catch {
    throw rpcError(ERR.invalidParams, `${what} must be 'USDC', 'HYPE' or a token address`)
  }
}

export class DappConnect {
  readonly limits: DappLimits
  private readonly quotes = new Map<string, DappQuote>()
  /** sites seen connected while unlocked: only these hear "locked" (the grants themselves are encrypted then) */
  private readonly known = new Set<string>()
  /** spends that are running right now: their own code looks after their record */
  private readonly running = new Set<string>()
  /** moves when the keys behind the wallet may have changed: a request approved before that is not carried out */
  private epoch = 0

  constructor(
    private readonly b: ConnectBackend, private readonly d: ConnectDapps, private readonly now: () => number,
    private readonly changed: () => void,
  ) {
    this.limits = new DappLimits(now)
  }

  /** lock, account or wallet switch, other service URLs */
  dropped() {
    this.epoch++
    this.quotes.clear()
  }

  /** another wallet: its own list of connected sites */
  forgetSites() {
    this.known.clear()
  }

  /** the grant was removed */
  revoked(origin: string) {
    this.known.delete(origin)
    for (const [id, q] of this.quotes) if (q.origin === origin) this.quotes.delete(id)
  }

  async handle(origin: string, method: string, params: unknown, gone?: AbortSignal): Promise<unknown> {
    try {
      if (!DAPP_METHODS.has(method)) throw officialOnly()
      this.limits.call(origin)
      // parsed before the first await: nothing the page changes later is read
      const run = this.plan(origin, method, paramsObject(params), gone)
      if (method !== 'sotto_disconnect' && (await this.d.blocked(origin))) {
        throw dappFail(ERR.unauthorized, 'SITE_BLOCKED', 'This site is on a phishing list: the Sotto wallet does not talk to it')
      }
      return await run()
    } catch (e) {
      if (e instanceof ProviderRpcError) throw dappError(e)
      const code = (e as { code?: unknown })?.code
      if (code === 'SPEND_OVER_CAP' || code === 'FEE_TOKEN_VISIBLE') throw dappFail(ERR.serviceUnavailable, 'UNAVAILABLE', 'The relayer fee changed while the window was open. Nothing was sent.')
      // an internal error: only its class is kept, never its text
      throw dappError({ code: code === 'BEYOND_LEVEL' ? ERR.quoteExpired : connectError(e).code })
    }
  }

  /** the only dispatcher of this tier: a method that is not here cannot run, whatever the official one handles */
  private plan(origin: string, method: string, p: Record<string, unknown>, gone?: AbortSignal): () => Promise<unknown> {
    switch (method) {
      case 'sotto_getState': return async () => this.state(origin)
      case 'sotto_connect': return () => this.connect(origin, gone)
      case 'sotto_disconnect': return () => this.disconnect(origin)
      case 'sotto_requestAddress': return () => this.address(origin, gone)
      case 'sotto_requestPayment': {
        const token = wireToken(p.token, 'token')
        const amount = parseAmount(p.amount, 'amount')
        const to = parsePayTo(p.to)
        const label = parseLabel(p.label)
        return () => this.payment(origin, { token, amount, ...to, label }, gone)
      }
      case 'sotto_quote': {
        const tokenIn = wireToken(p.tokenIn, 'tokenIn')
        const tokenOut = wireToken(p.tokenOut, 'tokenOut')
        const amountIn = parseAmount(p.amountIn, 'amountIn')
        const slippageBps = parseSlippage(p.slippageBps)
        if (slippageBps > DAPP_MAX_SLIPPAGE_BPS) throw rpcError(ERR.invalidParams, `slippageBps must be an integer 1..${DAPP_MAX_SLIPPAGE_BPS}`)
        return () => this.quote(origin, { tokenIn, tokenOut, amountIn, slippageBps })
      }
      case 'sotto_swap': {
        const id = p.quoteId
        if (typeof id !== 'string' || id.length > 64) throw rpcError(ERR.invalidParams, 'quoteId must be a string')
        return () => this.swap(origin, id, gone)
      }
    }
    throw officialOnly()
  }

  // ---------------------------------------------------------------- connection

  /** the site's dApp grant while unlocked (an official grant is none of this tier's) */
  private grantOf(origin: string): ConnectGrant | null {
    if (!this.b.unlocked()) return null
    const g = this.b.grants()?.[origin]
    if (g?.tier === 'dapp') {
      this.known.add(origin)
      return g
    }
    this.known.delete(origin)
    return null
  }

  private need(origin: string): ConnectGrant {
    const g = this.grantOf(origin)
    if (g) {
      g.lastUsed = this.now()
      return g
    }
    if (!this.b.unlocked() && this.known.has(origin)) throw dappFail(ERR.disconnected, 'LOCKED', 'The Sotto wallet is locked: sotto_connect opens the unlock window')
    throw dappFail(ERR.unauthorized, 'NOT_CONNECTED', 'Not connected: call sotto_connect first')
  }

  /** a site that is not connected gets the same answer whether the wallet is locked or not */
  private state(origin: string) {
    const connected = !!this.grantOf(origin) || (!this.b.unlocked() && this.known.has(origin))
    return { version: CONNECT_VERSION, capabilities: ['dapp'], connected, ...(connected ? { locked: !this.b.unlocked() } : {}) }
  }

  /** a window for a page that is still there; it closes with the page (that counts as a refusal) */
  private async ask<K extends 'dappConnect' | 'dappAddress'>(origin: string, kind: K, payload: ConnectApprovalPayloads[K], gone?: AbortSignal) {
    if (gone?.aborted) throw rpcError(ERR.userRejected, 'the page is gone')
    await this.b.approve(origin, kind, payload, gone)
  }

  /**
   * The window of a payment or swap. It opens with `facts`, the same for every wallet; `work` starts when it is there and
   * adds the rest. The answer is what `work` found, so what runs is what was shown. It never throws for a reason of its own:
   * a window that could not be completed cannot be confirmed, and only the user, or the page that leaves, ends the request.
   * `go` stops the work of a window that is gone.
   */
  private async confirmed<K extends 'dappPayment' | 'dappSwap', R extends { cost?: Cost }>(
    origin: string, kind: K, facts: ConnectApprovalPayloads[K], gone: AbortSignal | undefined,
    work: (go: () => void) => Promise<R & { rest: Partial<ConnectApprovalPayloads[K]> }>,
  ): Promise<R & { cost: Cost }> {
    if (gone?.aborted) throw rpcError(ERR.userRejected, 'the page is gone')
    let over = false
    let found: (R & { cost: Cost }) | undefined
    const go = () => { if (over) throw new Error('the window is gone') }
    try {
      await this.b.approve(origin, kind, facts, gone, () => this.b.run(async () => {
        try {
          const r = await work(go)
          const blocked = r.rest.blocked ?? (r.cost ? undefined : UNREADABLE)
          if (!blocked) found = r as R & { cost: Cost }
          return { ...facts, ...r.rest, ...(blocked ? { blocked } : {}) }
        } catch {
          return { ...facts, blocked: UNREADABLE }
        }
      }))
    } finally {
      over = true
    }
    if (!found) throw rpcError(ERR.userRejected, 'rejected')
    return found
  }

  private async connect(origin: string, gone?: AbortSignal) {
    if (this.grantOf(origin)) return this.state(origin)
    return this.limits.window(origin, async (approved) => {
      await this.b.ensureUnlocked(origin, gone)
      if (!this.grantOf(origin)) {
        const epoch = this.epoch
        const net = await this.b.network(origin)
        await this.ask(origin, 'dappConnect', { chainId: net.chainId, network: net.name, seesAccount: this.d.seesAccount(origin) }, gone)
        const grants = this.b.grants()
        if (!grants || epoch !== this.epoch) throw walletChanged()
        const t = this.now()
        grants[origin] = { tier: 'dapp', balancesShared: false, grantedAt: t, lastUsed: t }
        await this.b.saveGrants()
      }
      approved()
      return this.state(origin)
    })
  }

  private async disconnect(origin: string) {
    this.need(origin)
    const grants = this.b.grants()
    if (grants) {
      delete grants[origin]
      await this.b.saveGrants()
    }
    this.revoked(origin)
    return true
  }

  /** after a window: the same keys, still unlocked, and the user did not disconnect the site meanwhile */
  private still(origin: string, epoch: number) {
    if (epoch !== this.epoch || !this.grantOf(origin)) throw walletChanged()
  }

  // ---------------------------------------------------------------- address

  private async address(origin: string, gone?: AbortSignal) {
    this.need(origin)
    return this.limits.window(origin, async (approved) => {
      const epoch = this.epoch
      const net = await this.b.network(origin)
      this.still(origin, epoch)
      const a = this.d.address()
      await this.ask(origin, 'dappAddress', { chainId: net.chainId, network: net.name, address: a.address, seesAccount: this.d.seesAccount(origin) }, gone)
      this.still(origin, epoch)
      approved()
      return { address: a.address, link: a.link }
    })
  }

  // ---------------------------------------------------------------- shared by payments and swaps

  private wallet(chainId: number): DappWallet {
    let w: ConnectWallet
    try {
      w = this.b.wallet(chainId)
    } catch {
      throw dappFail(ERR.serviceUnavailable, 'UNAVAILABLE', 'The private wallet is not available on this network')
    }
    if (!w.sendTimed || !w.spendPreview || !w.resolveRecipient || !w.roundExit || !w.spendOutcome) throw dappFail(ERR.unsupportedMethod, 'UNSUPPORTED', 'This wallet cannot do that')
    return w as DappWallet
  }

  private tokenOf(net: ConnectNetwork, t: WireToken): Address {
    const a = t === 'USDC' ? net.usdc : t === 'HYPE' ? net.whype : t
    if (!a) throw dappFail(ERR.serviceUnavailable, 'UNAVAILABLE', 'This token is not available on this network')
    return a
  }

  /** symbol and decimals from the wallet's own list or the token contract; without its decimals no amount can be shown */
  private async token(chainId: number, address: Address): Promise<{ view: DappTokenView; decimals: number }> {
    let t: { symbol: string; decimals: number; verified: boolean }
    try {
      t = await this.d.token(chainId, address)
    } catch {
      throw dappFail(ERR.serviceUnavailable, 'UNAVAILABLE', 'The token could not be read')
    }
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) throw dappFail(ERR.invalidParams, 'INVALID', 'The token has no usable decimals')
    const imitates = t.verified ? undefined : symbolLookalike(t.symbol, this.d.knownSymbols(chainId))
    return { view: { address, symbol: cleanSymbol(t.symbol), verified: t.verified, ...(imitates ? { imitates } : {}) }, decimals: t.decimals }
  }

  /** the relayer fees of spending `amount` now, or why they are not known */
  private async cost(w: DappWallet, token: Address, kind: 'transfer' | 'swap', amount: bigint): Promise<Cost | undefined> {
    const c = await within(this.b.run(() => w.spendPreview(token, kind, amount)), BALANCE_MS)
    return c && { ...c, fee: feeRoom(c.fee) }
  }

  private pause(ms: number): Promise<void> {
    return this.d.wait?.(ms) ?? new Promise((ok) => setTimeout(ok, ms))
  }

  /** until the next WINDOW_STEP_MS after `since` */
  private step(since: number) {
    return this.pause(WINDOW_STEP_MS - (Math.max(0, this.now() - since) % WINDOW_STEP_MS))
  }

  /** why the user cannot confirm this now (shown in the window only, never told to the site) */
  private cannotPay(c: Cost | undefined, fee: DappFeeView | undefined): string | undefined {
    if (!c || !fee) return UNREADABLE
    return c.short ? 'Your private balance of this token is too low for this.' : undefined
  }

  private async feeView(chainId: number, c: Cost | undefined): Promise<DappFeeView | undefined> {
    const t = c && (await this.token(chainId, c.feeToken).catch(() => undefined))
    return c && t && { amount: formatUnits(c.fee, t.decimals), symbol: t.view.symbol, visible: c.via === 'token', merges: c.merges }
  }

  /** the window's fees as limits of the spend */
  private limitsOf(c: Cost): Pick<SendOptions, 'cap' | 'noVisibleFee'> {
    return { cap: { feeToken: c.feeToken, fee: c.fee, merges: c.merges }, ...(c.via === 'gas-note' ? { noVisibleFee: true } : {}) }
  }

  /**
   * Runs the approved spend. "Not sent" is said only when nothing was handed to the relayer, or when the chain shows that
   * none of what was handed over can land any more (another transaction spent its notes). A refusal of the relayer is no
   * such proof: it may have sent the transaction before the error, and anyone who has the proof can submit it later.
   *
   * `open`: equal requests that may still land. The new proof spends a note of each, so this is ONE payment until the chain
   * has decided: when an earlier one landed, its hash is the answer (`earlier`), and as long as one is open so is the answer.
   */
  private async spend(
    x: Pick<DappSpend, 'origin' | 'what' | 'chainId' | 'amount' | 'key'> & { epoch: number; w: DappWallet; book: DappBook; open: DappSpend[] },
    run: (o: Relay) => Promise<{ hash: string }>,
  ): Promise<{ hash: string; status: 'included'; earlier?: true }> {
    const rec: DappSpend = { id: crypto.randomUUID(), at: this.now(), origin: x.origin, what: x.what, chainId: x.chainId, amount: x.amount, key: x.key, status: 'pending', txs: [] }
    /** a lock or a full disk after the money moved: the saved record stays pending and is settled later */
    const keep = (o: Partial<DappSpend>) => x.book.save(Object.assign(rec, o)).catch(() => {})
    let hash: string | undefined
    let handed = 0
    const done = async (hash: string) => {
      const landed = await this.look(x.w, x.book, x.open, hash)
      const earlier = x.open.length > 0 && (landed || !handed)
      if (!earlier) await keep({ status: 'confirmed', hash })
      else if (handed) await keep({ status: 'failed' })
      this.changed()
      return { hash, status: 'included' as const, ...(earlier ? { earlier } : {}) }
    }
    this.running.add(rec.id)
    try {
      const r = await this.b.run(() => run({
        onMark: (m) => { if (m.hash) hash = m.hash },
        beforeRelay: async (a) => {
          this.still(x.origin, x.epoch)
          rec.txs.push({ nullifiers: [...a.nullifiers], commitments: [...a.commitments] })
          try {
            await x.book.save(rec)
          } catch {
            throw dappFail(ERR.serviceUnavailable, 'UNAVAILABLE', 'The wallet could not save the payment. Nothing was sent.')
          }
          this.still(x.origin, x.epoch)
          handed = rec.txs.length
        },
        ...(x.open.length ? { conflictWith: x.open.flatMap((y) => y.txs) } : {}),
      }))
      return await done(r.hash)
    } catch (e) {
      rec.txs.length = handed
      const out = handed || x.open.length ? await this.outcome(x.w, [{ txs: rec.txs, hash }, ...x.open], handed ? LOOK_AGAIN_MS : []) : { status: 'dead' as const }
      if (out?.status === 'landed') return await done(out.hash)
      await this.look(x.w, x.book, x.open)
      if (!handed || out) await keep({ status: 'failed' })
      if (out) throw handed ? dappFail(ERR.internal, 'FAILED', 'The wallet could not complete the request. Nothing was sent.') : e
      if (handed) await keep({ unclear: true, ...(hash ? { hash } : {}) })
      this.changed()
      throw dappUnknown(hash ?? x.open.find((y) => y.hash)?.hash)
    } finally {
      this.running.delete(rec.id)
    }
  }

  /** what the chain says about proofs of which at most one can land; undefined: nothing certain yet */
  private async outcome(w: DappWallet, recs: readonly Pick<DappSpend, 'txs' | 'hash'>[], pauses: readonly number[] = []): Promise<{ status: 'landed'; hash: string } | { status: 'dead' } | undefined> {
    const all = recs.flatMap((r) => r.txs.map((t) => ({ ...t, ...(r.hash ? { hash: r.hash as Hex } : {}) })))
    for (let i = 0; ; i++) {
      const ends = await Promise.all(all.map((t) => within(w.spendOutcome(t), LOOK_MS)))
      for (const e of ends) if (e?.status === 'landed') return e
      if (ends.length && ends.every((e) => e?.status === 'dead')) return { status: 'dead' }
      if (i >= pauses.length) return undefined
      await this.pause(pauses[i])
    }
  }

  /** looks open records up and writes down how they ended; `hash`: a transaction that may be one of them. Did one land? */
  private async look(w: DappWallet, book: DappBook, open: readonly DappSpend[], hash?: string, o: Partial<DappSpend> = {}): Promise<boolean> {
    let landed = false
    for (const x of open) {
      const end = await this.outcome(w, [{ txs: x.txs, hash: hash ?? x.hash }])
      if (end?.status === 'landed') landed = true
      if (end) await book.save({ ...x, ...(end.status === 'landed' ? { ...o, status: 'confirmed', hash: end.hash } : { status: 'failed' }) }).catch(() => {})
    }
    return landed
  }

  /** looks up the open records of the selected account: after a restart, for Activity, and before a repeat is judged */
  async settle(chainId: number, only?: string) {
    if (!this.b.unlocked()) return
    const book = this.d.book()
    const open = book.list().filter((x) => x.mine && x.chainId === chainId && x.status === 'pending' && !this.running.has(x.id) && (only === undefined || x.key === only))
    // nobody was told about this end: the next equal request points it out, however late
    if (open.length) await this.look(this.wallet(chainId), book, open.map(({ mine: _, ...x }) => x), undefined, { unclear: true })
  }

  /** equal requests of this site: paid just now (or without a clear answer then), or still open, also of another account */
  private async before(book: DappBook, chainId: number, key: string): Promise<Before> {
    await this.settle(chainId, key).catch(() => {})
    const same = book.list().filter((x) => x.key === key)
    const pending = same.filter((x) => x.status === 'pending')
    const paid = same.filter((x) => x.status === 'confirmed' && (x.unclear || this.now() - x.at < DAPP_REPEAT_MS))
    const own = (l: typeof same) => l.filter((x) => x.mine).map(({ mine: _, ...x }) => x)
    return {
      repeat: [...(pending.some((x) => !x.mine) ? ['other' as const] : []), ...(pending.some((x) => x.mine) ? ['open' as const] : []), ...(paid.length ? ['paid' as const] : [])],
      open: own(pending), unclear: own(paid).filter((x) => x.unclear),
    }
  }

  /** the user confirmed below the warning: from now on these count like any other payment */
  private async seen(book: DappBook, b: Before) {
    for (const { unclear: _, ...x } of b.unclear) await book.save(x).catch(() => {})
  }

  // ---------------------------------------------------------------- payment

  private async payment(origin: string, p: { token: WireToken; amount: bigint; to: string; name?: string; label?: string }, gone?: AbortSignal) {
    this.need(origin)
    return this.limits.window(origin, async (approved) => {
      const since = this.now()
      const epoch = this.epoch
      const net = await this.b.network(origin)
      this.still(origin, epoch)
      const w = this.wallet(net.chainId)
      const token = this.tokenOf(net, p.token)
      const t = await this.token(net.chainId, token)
      // resolved ONCE: the window shows this address and the payment goes to it, whatever the @name says later
      let to: { address: string; link: string }
      try {
        to = await w.resolveRecipient(p.to)
      } catch (e) {
        if (connectError(e).code === ERR.serviceUnavailable) throw e
        throw dappFail(ERR.invalidParams, 'INVALID', p.name ? 'This @name cannot be paid' : 'This address or payment link cannot be paid')
      }
      const amount = formatUnits(p.amount, t.decimals)
      const key = ['payment', siteDomain(new URL(origin).hostname), net.chainId, to.address, token, p.amount].join('|').toLowerCase()
      this.still(origin, epoch)
      const book = this.d.book()
      await this.step(since)
      this.still(origin, epoch)
      const { cost, before } = await this.confirmed(origin, 'dappPayment', {
        chainId: net.chainId, network: net.name, amount, token: t.view, to: { address: to.address, ...(p.name ? { name: p.name } : {}) },
        ...(p.label ? { label: p.label } : {}), repeat: [],
      }, gone, async (go) => {
        const cost = await this.cost(w, token, 'transfer', p.amount)
        const fee = await this.feeView(net.chainId, cost)
        go()
        const before = await this.before(book, net.chainId, key)
        const blocked = this.cannotPay(cost, fee)
        return { cost, before, rest: { ...(fee ? { fee } : {}), ...(blocked ? { blocked } : {}), repeat: before.repeat } }
      })
      approved()
      this.still(origin, epoch)
      await this.seen(book, before)
      return this.spend({ origin, what: 'payment', chainId: net.chainId, amount: `${amount} ${t.view.symbol}`, key, epoch, w, book, open: before.open }, (o) =>
        w.sendTimed(token, to.link, p.amount, { ...o, ...this.limitsOf(cost) }))
    })
  }

  // ---------------------------------------------------------------- swap

  /** the output for exactly `amountIn` */
  private async quoted(w: ConnectWallet, q: { tokenIn: Address; tokenOut: Address }, amountIn: bigint): Promise<bigint> {
    const out = (await w.quote(q.tokenIn, q.tokenOut, amountIn, { exact: true })).amountOut
    if (out <= 0n) throw dappFail(ERR.serviceUnavailable, 'UNAVAILABLE', 'No route for this pair')
    return out
  }

  private async quote(origin: string, p: { tokenIn: WireToken; tokenOut: WireToken; amountIn: bigint; slippageBps: number }) {
    this.need(origin)
    return this.limits.quote(origin, async () => {
      const epoch = this.epoch
      const net = await this.b.network(origin)
      this.still(origin, epoch)
      const w = this.wallet(net.chainId)
      const tokenIn = this.tokenOf(net, p.tokenIn)
      const tokenOut = this.tokenOf(net, p.tokenOut)
      if (eq(tokenIn, tokenOut)) throw rpcError(ERR.invalidParams, 'tokenIn and tokenOut must differ')
      // priced for the site's own amount. What a swap really uses is rounded for privacy, and that pick is made in swap():
      // a site whose pool pays out whatever it likes could otherwise read it here, and two sites could compare it
      const out = await this.quoted(w, { tokenIn, tokenOut }, p.amountIn)
      this.still(origin, epoch)
      const q: DappQuote = {
        id: crypto.randomUUID(), origin, epoch, chainId: net.chainId, tokenIn, tokenOut, amountIn: p.amountIn, slippageBps: p.slippageBps,
        minOut: (out * BigInt(10_000 - p.slippageBps)) / 10_000n, expiresAt: this.now() + QUOTE_TTL_MS,
      }
      for (const [id, x] of this.quotes) if (x.expiresAt <= this.now()) this.quotes.delete(id)
      const mine = [...this.quotes.values()].filter((x) => x.origin === origin)
      if (mine.length >= MAX_QUOTES) this.quotes.delete(mine[0].id)
      this.quotes.set(q.id, q)
      return {
        quoteId: q.id, tokenIn, tokenOut, amountIn: p.amountIn.toString(), amountOut: out.toString(), minOut: q.minOut.toString(),
        slippageBps: p.slippageBps, expiresAt: q.expiresAt,
      }
    })
  }

  private async swap(origin: string, id: string, gone?: AbortSignal) {
    this.need(origin)
    return this.limits.window(origin, async (approved) => {
      const since = this.now()
      const net = await this.b.network(origin)
      const q = this.quotes.get(id)
      if (!q || q.origin !== origin || q.chainId !== net.chainId || q.epoch !== this.epoch || q.expiresAt <= this.now()) throw quoteExpired()
      this.quotes.delete(id) // single use
      const w = this.wallet(net.chainId)
      const [ti, to] = await Promise.all([this.token(net.chainId, q.tokenIn), this.token(net.chainId, q.tokenOut)])
      // the price, for the site's own amount: the same answer for every wallet, and the only quote before the window
      if ((await this.quoted(w, q, q.amountIn)) < q.minOut) throw quoteExpired()
      const key = ['swap', siteDomain(new URL(origin).hostname), net.chainId, q.tokenIn, q.tokenOut, q.amountIn].join('|').toLowerCase()
      this.still(origin, q.epoch)
      const book = this.d.book()
      await this.step(since)
      this.still(origin, q.epoch)
      const { cost, before, swapped, atLeast, pay, quotedAt } = await this.confirmed(origin, 'dappSwap', {
        chainId: net.chainId, network: net.name, tokenIn: ti.view, tokenOut: to.view, slippageBps: q.slippageBps, repeat: [],
      }, gone, async (go) => {
        // the one amount of this swap is chosen here: quoted, shown and proved as it is. A fee in the token itself comes out
        // of the site's amount (WHYPE: on top of it)
        const isW = !!net.whype && eq(q.tokenIn, net.whype)
        const first = await this.cost(w, q.tokenIn, 'swap', q.amountIn)
        const base = first?.via === 'token' && !isW ? q.amountIn - first.fee : q.amountIn
        const tiny = base <= 0n
        const swapped = tiny ? q.amountIn : w.roundExit(base)
        go()
        const cost = await this.cost(w, q.tokenIn, 'swap', swapped)
        const inside = !!cost && eq(cost.feeToken, q.tokenIn)
        const pay = formatUnits(swapped + (inside && !tiny ? cost.fee : 0n), ti.decimals)
        // the price per unit must still be at least what the quote promised
        const atLeast = (swapped * q.minOut) / q.amountIn
        go()
        const quotedAt = this.now()
        const out = await within(this.quoted(w, q, swapped), BALANCE_MS)
        const worse = atLeast <= 0n || out === undefined || out < atLeast
        const fee = await this.feeView(net.chainId, cost)
        go()
        const before = await this.before(book, net.chainId, key)
        const blocked = tiny ? 'The amount is smaller than the relayer fee.'
          : this.cannotPay(cost, fee) ?? (worse ? 'The price for the amount your wallet would swap is worse than the price this site was given. Reject this request and start the swap again.' : undefined)
        return {
          cost, before, swapped, atLeast, pay, quotedAt,
          rest: {
            pay, expected: formatUnits(out ?? atLeast, to.decimals), atLeast: formatUnits(atLeast, to.decimals),
            ...(fee ? { fee: { ...fee, inside } } : {}), ...(blocked ? { blocked } : {}), repeat: before.repeat,
          },
        }
      })
      approved()
      this.still(origin, q.epoch)
      if (this.now() - quotedAt >= REQUOTE_MS && (await this.quoted(w, q, swapped)) < atLeast) throw quoteExpired()
      this.still(origin, q.epoch)
      await this.seen(book, before)
      return this.spend({ origin, what: 'swap', chainId: net.chainId, amount: `${pay} ${ti.view.symbol}`, key, epoch: q.epoch, w, book, open: before.open }, (o) =>
        w.swap(q.tokenIn, q.tokenOut, swapped, { exactIn: true, slippageBps: q.slippageBps, minOutPer: { out: atLeast, per: swapped }, ...o, ...this.limitsOf(cost) }))
    })
  }
}
