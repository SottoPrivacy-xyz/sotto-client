/**
 * Popup / terminal actions of the Perps screens (chrome.runtime messages `{ ui: 'perps…', args }`). Arguments come
 * from an extension page but are still checked here: they reach code that signs. No key or signature ever goes back.
 * Kept apart from background/index.ts so it is unit-tested without Chrome (test/perps.test.ts).
 */
import type { JobAction, OrderRequest, PerpsService } from './perps'

export type PerpsResolver = () => Promise<PerpsService | { unavailable: string }>
type Run = <T>(fn: () => Promise<T>) => Promise<T>

const ACTIONS: JobAction[] = ['sendNow', 'cancel', 'retry', 'refund', 'complete', 'rescueIn', 'gasDropVault', 'gasDropAccount', 'dismiss']
const COIN = /^[A-Za-z0-9:/@._-]{1,40}$/
const DEX = /^[a-z0-9]{1,16}$/

const timing = (t: unknown): 'now' | 'private' => (t === 'now' ? 'now' : 'private')
const str = (v: unknown, what: string, max = 40) => {
  const s = String(v ?? '').trim()
  if (!s || s.length > max) throw new Error(`bad ${what}`)
  return s
}
const coin = (v: unknown) => {
  const s = str(v, 'market')
  if (!COIN.test(s)) throw new Error('bad market')
  return s
}

export function orderRequest(a: any): OrderRequest {
  if (a?.side !== 'buy' && a?.side !== 'sell') throw new Error('choose buy or sell')
  if (a?.type !== 'market' && a?.type !== 'limit') throw new Error('choose market or limit')
  const r: OrderRequest = {
    coin: coin(a.coin), side: a.side, type: a.type, size: str(a.size, 'size', 32), sizeIn: a.sizeIn === 'coin' ? 'coin' : 'usd',
    reduceOnly: !!a.reduceOnly,
  }
  if (a.type === 'limit') {
    r.price = str(a.price, 'limit price', 32)
    if (a.tif !== undefined) {
      if (!['Gtc', 'Alo', 'Ioc'].includes(a.tif)) throw new Error('bad time in force')
      r.tif = a.tif
    }
  }
  if (a.leverage !== undefined && a.leverage !== null && a.leverage !== '') {
    const l = Number(a.leverage)
    if (!Number.isInteger(l) || l < 1 || l > 100) throw new Error('leverage must be a whole number')
    r.leverage = l
  }
  if (a.marginMode !== undefined) r.marginMode = a.marginMode === 'isolated' ? 'isolated' : 'cross'
  if (a.tp) r.tp = str(a.tp, 'take-profit price', 32)
  if (a.sl) r.sl = str(a.sl, 'stop-loss price', 32)
  if (a.slippage !== undefined && a.slippage !== null && a.slippage !== '') {
    const s = Number(a.slippage)
    if (!(s > 0 && s <= 0.2)) throw new Error('slippage must be between 0 and 20 %')
    r.slippage = s
  }
  return r
}

/** the account the page shows: refused when another one is in use by then (older pages do not send it) */
const shown = (a: any): string | undefined => (a?.account === undefined ? undefined : str(a.account, 'account', 42))

/** the Perps action table; `run` wraps long operations (keep the worker alive while a proof / transfer runs) */
export function perpsActions(resolve: PerpsResolver, run: Run = (fn) => fn()): Record<string, (a?: any) => Promise<unknown>> {
  const svc = async () => {
    const s = await resolve()
    if ('unavailable' in s) throw new Error(s.unavailable)
    return s
  }
  return {
    async perpsStatus(a) {
      const s = await resolve()
      if ('unavailable' in s) return { available: false, reason: s.unavailable }
      return { available: true, ...(await s.status({ balances: !!a?.balances })) }
    },
    perpsMarkets: async (a) => (await svc()).marketRows({ minVolume: a?.minVolume === undefined ? undefined : Math.max(0, Number(a.minVolume) || 0), all: !!a?.all }),
    async perpsMids(a) {
      const dexes = (Array.isArray(a?.dexes) ? a.dexes : []).map(String).filter((d: string) => DEX.test(d)).slice(0, 8)
      return (await svc()).mids(dexes)
    },
    perpsSummary: async () => (await svc()).summary(),
    /** HIP-4 outcome (prediction) shares of the active account, named from the wallet's own catalog */
    perpsOutcomes: async () => (await svc()).outcomePositions(),
    perpsFills: async () => (await svc()).fills(),
    perpsFundQuote: async (a) => (await svc()).fundQuote(str(a?.amount, 'amount', 16)),
    perpsFund: async (a) => {
      const s = await svc()
      return run(() => s.fund(str(a?.quoteId, 'quote', 32)))
    },
    perpsOrder: async (a) => {
      const s = await svc()
      const r = orderRequest(a)
      return run(() => s.order(r, shown(a)))
    },
    /** the order ticket's confirmation: market name, asset id, price, size, notional (nothing is signed) */
    perpsOrderPreview: async (a) => (await svc()).orderPreview(orderRequest(a), shown(a)),
    perpsOrderConfirm: async (a) => {
      const s = await svc()
      const id = str(a?.id, 'order', 32)
      return run(() => s.confirmOrder(id))
    },
    perpsCancel: async (a) => (await svc()).cancel(coin(a?.coin), Number(a?.oid)),
    perpsCancelAll: async () => (await svc()).cancelAll(),
    perpsClose: async (a) => {
      const s = await svc()
      const size = a?.size ? Number(a.size) : undefined
      if (size !== undefined && !(size > 0)) throw new Error('bad size')
      return run(() => s.closePosition(coin(a?.coin), size, shown(a)))
    },
    perpsReturn: async (a) => {
      const s = await svc()
      return run(() => s.returnFunds({ amount: str(a?.amount, 'amount', 24), timing: timing(a?.timing), account: shown(a), ...(a?.index !== undefined ? { index: Number(a.index) } : {}) }))
    },
    perpsEndSession: async (a) => {
      const s = await svc()
      return run(() => s.endSession({ timing: timing(a?.timing), account: shown(a) }))
    },
    perpsJob: async (a) => {
      const s = await svc()
      const action = String(a?.action) as JobAction
      if (!ACTIONS.includes(action)) throw new Error('unknown action')
      return run(() => s.jobAction(str(a?.id, 'transfer', 32), action))
    },
    /** use another open one-time account */
    perpsSelect: async (a) => {
      const index = Number(a?.index)
      if (!Number.isSafeInteger(index)) throw new Error('bad account')
      return (await svc()).select(index)
    },
    perpsRecover: async () => {
      const s = await svc()
      return run(() => s.recover())
    },
  }
}
