/**
 * Client-side orders in the service worker (wallet-core orders.ts): one OrderEngine per unlocked account + network,
 * created on first use after unlock and stopped on lock / account switch, and the popup's `orders*` actions.
 *
 * Privacy: the levels, schedules and plans live only in the engine's store, which index.ts makes an client EncryptedStore
 * over chrome.storage.local (keyed by the account's viewing key). Nothing about an order goes to a server: a price
 * check is the wallet's ordinary route quote at a fixed reference size, a fire is one ordinary private swap or
 * withdrawal. Nothing here logs levels or amounts.
 *
 * Wake-ups: while the worker runs, each engine runs its own loop (every 5 s, sooner when a part is due); index.ts also
 * calls `tick()` from a chrome.alarms alarm, which restarts the worker after Chrome stopped it.
 */
import { getAddress, isAddress, formatUnits, type Address } from 'viem'
import { describeOrder, OrderError, ORDERS_RUN_NOTE, type Order, type OrderEngine, type OrderEvent } from '@sotto/wallet-core/orders'
import { parseOrderForm, OrderFormError, type OrderForm } from '../shared/orderForm'

/** the unlocked account + network the orders belong to */
export interface OrdersScope {
  /** distinct per wallet + account + network: engines never mix accounts */
  key: string
  chainId: number
  /** WHYPE: what orders pay with / receive */
  payToken: Address
}

export type ScopeResult = OrdersScope | { unavailable: string; locked?: boolean }

export interface TokenMeta { symbol: string; decimals: number }

export interface OrdersHostDeps {
  /** the selected account on the popup's network, or why orders cannot run there now */
  scope(): Promise<ScopeResult>
  /** a new engine for this scope (store, price feed and executor wired by the caller); `onEvent` must reach the engine */
  engine(scope: OrdersScope, onEvent: (e: OrderEvent) => void): OrderEngine
  tokenInfo(scope: OrdersScope, token: Address): Promise<TokenMeta>
  /** the current price (pay token per 1 token) at the feed's fixed reference size; null = no route */
  price(scope: OrdersScope, token: Address): Promise<number | null>
  /** the popup hears about it (no levels, no amounts: it asks for the list) */
  notify(m: { type: 'orders'; event: OrderEvent['type']; id: string }): void
  /** a part was submitted / an order failed for good (activity log, balance refresh) */
  onEvent?(scope: OrdersScope, e: OrderEvent): void
  /** auto-lock minutes (orders pause with the lock) */
  autoLockMinutes?(): Promise<number>
  now?(): number
  /** engine loop interval while the worker is alive (default 5 s); 0 = no loop (tests) */
  intervalMs?: number
}

const ID = /^ord-[0-9a-z]{6,20}$/

export class OrdersHost {
  private engines = new Map<string, { scope: OrdersScope; engine: OrderEngine }>()
  /** stopped engines whose last pass may still be submitting: a new engine of the same scope waits for them */
  private draining = new Map<string, OrderEngine[]>()
  /** an engine being created (two calls at once must not make two engines of one scope) */
  private creating = new Map<string, Promise<{ scope: OrdersScope; engine: OrderEngine } | null>>()
  /** open orders left paused by an account / network switch (shown in the Orders tab) */
  private pausedElsewhere = new Map<string, number>()
  private readonly now: () => number

  constructor(private readonly d: OrdersHostDeps) {
    this.now = d.now ?? Date.now
  }

  /** the engine of the current scope (created and started on first use); stops engines of any other scope */
  async current(): Promise<{ scope: OrdersScope; engine: OrderEngine } | { unavailable: string; locked?: boolean }> {
    const s = await this.d.scope()
    if ('unavailable' in s) return s
    for (const [k, x] of this.engines) if (k !== s.key) this.retire(k, x.engine, true)
    this.pausedElsewhere.delete(s.key)
    const have = this.engines.get(s.key)
    if (have) return have
    let p = this.creating.get(s.key)
    if (!p) {
      const scope = s
      p = (async () => {
        // a stopped engine of this scope may still be submitting: its last save must land before the new one loads
        await Promise.all((this.draining.get(scope.key) ?? []).map((e) => e.idle()))
        this.draining.delete(scope.key)
        const engine = this.d.engine(scope, (e) => this.event(scope, e, engine))
        await engine.load()
        // the selection may have changed while this waited (drain, load): an engine of a scope that is no longer
        // selected (or a locked wallet) is never installed or started
        const now = await this.d.scope()
        if ('unavailable' in now || now.key !== scope.key) {
          engine.stop()
          return null
        }
        const x = { scope, engine }
        this.engines.set(scope.key, x)
        const interval = this.d.intervalMs ?? 5_000
        if (interval > 0) engine.start({ intervalMs: interval, onError: () => {} })
        return x
      })().finally(() => this.creating.delete(scope.key))
      this.creating.set(s.key, p)
    }
    const x = await p
    if (!x) {
      const again = await this.d.scope()
      return 'unavailable' in again ? again : { unavailable: 'Another account or network was selected: try again.' }
    }
    return x
  }

  /** stop an engine; keep it until its last pass is over (a new engine of its scope waits for that) */
  private retire(key: string, engine: OrderEngine, countOpen: boolean) {
    engine.stop()
    this.engines.delete(key)
    const list = this.draining.get(key) ?? []
    list.push(engine)
    this.draining.set(key, list)
    void engine.idle().then(async () => {
      const l = (this.draining.get(key) ?? []).filter((e) => e !== engine)
      if (l.length) this.draining.set(key, l)
      else this.draining.delete(key)
      if (countOpen) {
        const n = (await engine.open().catch(() => [])).length
        if (n > 0) this.pausedElsewhere.set(key, n)
      }
    })
  }

  /** open orders paused because another account / network is selected now (L6: the user is told) */
  pausedElsewhereCount(): number {
    let n = 0
    for (const v of this.pausedElsewhere.values()) n += v
    return n
  }

  private event(scope: OrdersScope, e: OrderEvent, engine?: OrderEngine) {
    // the activity log hears about every fill, also one from a stopped engine's last pass
    try {
      this.d.onEvent?.(scope, e)
    } catch {}
    if (engine && this.engines.get(scope.key)?.engine !== engine) return // the popup lists the current engine only
    try {
      this.d.notify({ type: 'orders', event: e.type, id: e.order.id })
    } catch {}
  }

  /** lock / account or wallet switch / new service URLs: every engine stops (orders stay in the encrypted store) */
  stopAll() {
    for (const [k, x] of [...this.engines]) this.retire(k, x.engine, false)
    this.engines.clear()
  }

  /** resolves once every stopped engine finished its last pass */
  async drained(): Promise<void> {
    await Promise.all([...this.draining.values()].flat().map((e) => e.idle()))
  }

  /** the lock: stop every engine NOW (synchronously), then count the open orders they held */
  async stopAndCount(): Promise<number> {
    const was = [...this.engines.values()]
    this.stopAll()
    let n = 0
    for (const x of was) n += (await x.engine.open().catch(() => [])).length
    return n
  }

  get running() {
    return this.engines.size
  }

  /** open orders of the running engines (counted while they are still in memory, e.g. right before a lock) */
  async openCount(): Promise<number> {
    let n = 0
    for (const x of this.engines.values()) n += (await x.engine.open()).length
    return n
  }

  /** the alarm: bring the current scope's engine up (worker restarted) and run one pass */
  async tick(): Promise<string[]> {
    const c = await this.current()
    if ('unavailable' in c) return []
    return c.engine.tick()
  }

  // ---------------------------------------------------------------- what the popup sees

  private metaCache = new Map<string, TokenMeta>()
  private async meta(scope: OrdersScope, token: Address): Promise<TokenMeta> {
    const k = `${scope.chainId}:${token.toLowerCase()}`
    let m = this.metaCache.get(k)
    if (!m) {
      m = await this.d.tokenInfo(scope, token).catch(() => ({ symbol: `${token.slice(0, 6)}…`, decimals: 18 }))
      this.metaCache.set(k, m)
    }
    return m
  }

  /** one order for the list: its line, status, last price, next part, fills (amounts formatted here) */
  async view(scope: OrdersScope, o: Order) {
    const s = o.spec
    const token = await this.meta(scope, s.token)
    const payAddr = (s.payToken ?? scope.payToken) as Address
    const pay = s.kind === 'withdraw-waves' ? null : await this.meta(scope, payAddr)
    const metaOf = (a: Address) => (a.toLowerCase() === s.token.toLowerCase() ? token : pay && a.toLowerCase() === payAddr.toLowerCase() ? pay : token)
    const amt = (a: Address, v: bigint) => `${trim(formatUnits(v, metaOf(a).decimals))} ${metaOf(a).symbol}`
    const line = describeOrder(o, { amount: amt, price: fmtPrice })
    // what a fill moved: buys spend the pay token, sells / withdrawals the token (fraction sells: "0", the share)
    const spentIn = s.kind === 'limit-buy' || s.kind === 'snipe' || s.kind === 'dca' || (s.kind === 'twap' && s.side === 'buy') ? payAddr : s.token
    const fills = o.fills.map((f) => ({
      at: f.at, hash: f.hash, reason: f.reason, price: f.price ?? null, unknown: !!f.unknown,
      ...(f.freshIndex !== undefined ? { freshIndex: f.freshIndex, to: f.to ?? null } : {}),
      amount: f.amount === '0' ? (s.kind === 'exit' ? `${(s.fractionBps ?? 10_000) / 100} % of the position` : '') : amt(spentIn, BigInt(f.amount)),
    }))
    const next = o.status === 'active' ? o.fireAt ?? o.retryAt ?? o.slots?.[0]?.at ?? null : null
    return {
      id: o.id, kind: s.kind, status: o.status, line, label: s.label ?? null,
      token: s.token, symbol: token.symbol, paySymbol: pay?.symbol ?? null,
      side: s.kind === 'twap' ? s.side : s.kind === 'exit' || s.kind === 'withdraw-waves' ? 'sell' : 'buy',
      createdAt: o.createdAt, updatedAt: o.updatedAt, expiresAt: s.expiresAt ?? null,
      lastPrice: o.lastPrice ?? null, lastCheckedAt: o.lastCheckedAt ?? null, peak: o.peak ?? null,
      next, armed: o.fireAt !== undefined, partsLeft: o.slots?.length ?? null,
      fills, failures: o.failures, lastError: o.lastError ?? null, note: o.note ?? null,
      canPause: o.status === 'active', canResume: o.status === 'paused', canCancel: o.status === 'active' || o.status === 'paused',
    }
  }

  // ---------------------------------------------------------------- popup actions (chrome.runtime messages)

  actions(): Record<string, (a: any) => Promise<unknown>> {
    const need = async () => {
      const c = await this.current()
      if ('unavailable' in c) throw new Error(c.unavailable)
      return c
    }
    const id = (a: any) => {
      const v = String(a?.id ?? '')
      if (!ID.test(v)) throw new Error('unknown order')
      return v
    }
    const token = (a: any) => {
      const v = String(a?.token ?? '').trim()
      if (!isAddress(v, { strict: false })) throw new Error('bad token')
      return getAddress(v)
    }
    const friendly = async <T>(fn: () => Promise<T>) => {
      try {
        return await fn()
      } catch (e) {
        if (e instanceof OrderError) throw new Error(e.code === 'UNKNOWN_ORDER' ? 'This order no longer exists.' : e.code === 'ORDER_CLOSED' ? `This order is already ${e.message.replace(/^order is /, '')}.` : e.message)
        throw e
      }
    }
    return {
      /** can orders run now (unlocked, private wallet available), the run note, the auto-lock that pauses them */
      ordersStatus: async () => {
        const c = await this.current()
        const autoLockMinutes = (await this.d.autoLockMinutes?.().catch(() => undefined)) ?? null
        const pausedElsewhere = this.pausedElsewhereCount()
        if ('unavailable' in c) return { available: false, reason: c.unavailable, locked: !!c.locked, note: ORDERS_RUN_NOTE, autoLockMinutes, pausedElsewhere }
        return { available: true, running: c.engine.isRunning, note: ORDERS_RUN_NOTE, autoLockMinutes, payToken: c.scope.payToken, pausedElsewhere }
      },
      /** open orders and recent closed ones, newest first */
      ordersList: async () => {
        const c = await need()
        const all = await c.engine.list()
        const views = await Promise.all(all.map((o) => this.view(c.scope, o)))
        return { open: views.filter((v) => v.canCancel), closed: views.filter((v) => !v.canCancel).slice(0, 30) }
      },
      /** the current price of `token` (WHYPE per token) for the form, fetched once at the fixed reference size */
      ordersPrice: async (a) => {
        const c = await need()
        const t = token(a)
        const [p, m, pay] = await Promise.all([this.d.price(c.scope, t).catch(() => null), this.meta(c.scope, t), this.meta(c.scope, c.scope.payToken)])
        return { price: p, symbol: m.symbol, decimals: m.decimals, paySymbol: pay.symbol }
      },
      /** the form (strings as typed) -> spec -> engine; the order runs from the next pass */
      ordersCreate: async (a) => {
        const c = await need()
        const f = (a?.form ?? {}) as OrderForm
        const t = token(f)
        const [m, pay] = await Promise.all([this.meta(c.scope, t), this.meta(c.scope, c.scope.payToken)])
        // relative levels ("+50 %") need the price now; plain prices do not ask for it
        const relative = [f.maxPrice, f.takeProfit, f.stopLoss, f.limitPrice].some((v) => typeof v === 'string' && v.trim().endsWith('%'))
        const exitCheck = f.kind === 'exit'
        const refPrice = relative || exitCheck ? await this.d.price(c.scope, t).catch(() => null) : null
        let spec
        try {
          spec = parseOrderForm({ ...f, token: t }, { now: this.now(), tokenDecimals: m.decimals, payDecimals: pay.decimals, refPrice })
        } catch (e) {
          if (e instanceof OrderFormError) throw new Error(e.message)
          throw e
        }
        if (spec.kind !== 'withdraw-waves') spec = { ...spec, payToken: c.scope.payToken }
        if (spec.kind !== 'withdraw-waves' && t.toLowerCase() === c.scope.payToken.toLowerCase()) throw new Error('Pick a token other than WHYPE.')
        const o = await friendly(() => c.engine.create(spec))
        void c.engine.tick().catch(() => {}) // first check now, not in 5 s
        return this.view(c.scope, o)
      },
      ordersCancel: async (a) => {
        const c = await need()
        return this.view(c.scope, await friendly(() => c.engine.cancel(id(a))))
      },
      ordersPause: async (a) => {
        const c = await need()
        return this.view(c.scope, await friendly(() => c.engine.pause(id(a))))
      },
      ordersResume: async (a) => {
        const c = await need()
        return this.view(c.scope, await friendly(() => c.engine.resume(id(a))))
      },
      /** forget finished orders (done / cancelled / failed / expired) */
      ordersClear: async () => {
        const c = await need()
        return { cleared: await c.engine.clearClosed() }
      },
    }
  }
}

/**
 * A new one-time withdrawal address of this seed from the client library wallet inside the wallet-core adapter (client
 * `SottoVaultWallet.freshAddress()`: random index, recorded in the encrypted store). VaultWalletAdapter does not expose
 * it (yet), so this reaches its client wallet; it refuses rather than guess when that is missing.
 */
export function sdkFreshAddress(adapter: unknown): Promise<Address> {
  const sdk = (adapter as { w?: { freshAddress?: () => Promise<{ address: Address }> } } | null)?.w
  if (!sdk || typeof sdk.freshAddress !== 'function') return Promise.reject(new Error('this wallet cannot make one-time addresses'))
  return sdk.freshAddress().then((r) => getAddress(r.address))
}

const trim = (s: string) => {
  const [i, f = ''] = s.split('.')
  const ff = f.slice(0, Number(i) === 0 ? 8 : 4).replace(/0+$/, '')
  return ff ? `${i}.${ff}` : i
}

/** a price for lists: 4 significant digits, never in exponent notation (0.0000021) */
export function fmtPrice(p: number): string {
  if (!Number.isFinite(p)) return '—'
  return p.toLocaleString('en-US', { maximumSignificantDigits: 4, useGrouping: p >= 10_000 })
}
