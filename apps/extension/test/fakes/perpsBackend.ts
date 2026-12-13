/**
 * A simulated Hyperliquid + Relay + bridge keeper + Elysium chain + vault for the Perps tests (unit and e2e).
 * Hyperliquid and Relay cannot run locally, so this stands in for them; the extension still runs the REAL client library code
 * against it: signing, quote checks (incl. the recomputed Relay orderId), keeper jobs, and every Hyperliquid request goes
 * through the real hl-proxy validation (services/hl-proxy/src/proxy.ts) before it reaches the simulator.
 *
 * Signatures are checked: an L1 action or user-signed action is credited to the address that signed it.
 */
import { readFileSync } from 'node:fs'
import {
  recoverTypedDataAddress, encodeFunctionData, decodeFunctionData, decodeAbiParameters, parseAbi, keccak256, toHex,
  formatUnits, type Address, type Hex,
} from 'viem'
import {
  HL_USER_SIGNED, actionHash, relayOrderId, RELAY, HYPERCORE, NONCE_MAPPING_TYPES, BRIDGE_OUT_ABI, bridgeAbi, outAddress,
  inAddress, parseOut, parseIn, parseBuilderFeeRate, type BridgeOut,
} from '@sotto/client'
import { createHlProxy } from '../../../../services/hl-proxy/src/proxy'

export const M = JSON.parse(readFileSync(new URL('../../../../packages/client/test/fixtures-hl-markets.json', import.meta.url), 'utf8'))
/** HIP-4 outcome markets: a trimmed real mainnet capture (outcomeMeta, outcomeTemplates, allMids, contexts, settledOutcome) */
export const O = JSON.parse(readFileSync(new URL('../../../../packages/client/test/fixtures-hl-outcomes.json', import.meta.url), 'utf8'))
const ZERO = '0x0000000000000000000000000000000000000000' as Address
const lc = (a: string) => a.toLowerCase()
export const FAKE_BRIDGE = '0x00000000000000000000000000000000000Bd9e5' as Address
export const FAKE_CODEHASH = keccak256(toHex('fake forwarder code')) as Hex
export const FAKE_BUILDER = '0x00000000000000000000000000000000000b1d00' as Address

// ------------------------------------------------------------------ Hyperliquid

interface Pos { szi: number; entryPx: number; leverage: number; cross: boolean }
interface Dex { usdc: number; positions: Map<string, Pos> }
interface Order { coin: string; oid: number; side: 'B' | 'A'; limitPx: string; sz: string; reduceOnly: boolean; isTrigger: boolean; triggerPx: string; timestamp: number }
export interface Acct { perp: Record<string, Dex>; spot: Map<string, number>; entryNtl?: Map<string, number>; orders: Order[]; abstraction: string; builderFee: number; ledger: any[]; fills: any[]; leverage: Map<string, { leverage: number; cross: boolean }> }

export class FakeHyperliquid {
  accounts = new Map<string, Acct>()
  sent: any[] = []
  oid = 1000
  /** the time of ledger entries (tests that move the clock) */
  now = () => Date.now()
  requireBuilder: { b: string; f: number } | null = null
  /** a sendAsset to Relay's HyperCore depository (a return / gas drop) */
  onRelayDeposit?: (user: Address, nonce: number, amount: string) => void
  mids: Record<string, Record<string, string>> = { '': {}, xyz: {} }
  private assets = new Map<number, { coin: string; dex: string; kind: 'perp' | 'spot'; base?: string; szDecimals: number; maxLeverage: number }>()

  constructor() {
    M.main[0].universe.forEach((u: any, i: number) => {
      this.assets.set(i, { coin: u.name, dex: '', kind: 'perp', szDecimals: u.szDecimals, maxLeverage: u.maxLeverage })
      this.mids[''][u.name] = String(M.main[1][i].midPx ?? M.main[1][i].markPx)
    })
    M.xyz[0].universe.forEach((u: any, i: number) => {
      this.assets.set(110000 + i, { coin: u.name, dex: 'xyz', kind: 'perp', szDecimals: u.szDecimals, maxLeverage: u.maxLeverage })
      this.mids.xyz[u.name] = String(M.xyz[1][i].midPx ?? M.xyz[1][i].markPx)
    })
    const tokens = new Map<number, any>(M.spot[0].tokens.map((t: any) => [t.index, t]))
    for (const u of M.spot[0].universe) {
      this.assets.set(10000 + u.index, { coin: u.name, dex: '', kind: 'spot', base: tokens.get(u.tokens[0]).name, szDecimals: tokens.get(u.tokens[0]).szDecimals, maxLeverage: 1 })
      const c = M.spot[1].find((x: any) => x.coin === u.name)
      if (c) this.mids[''][u.name] = String(c.midPx ?? c.markPx)
    }
    // outcome sides trade as spot: coin '#<10*outcome+side>', balance token '+<enc>', asset 100_000_000 + enc, whole shares
    for (const o of O.outcomeMeta.outcomes) {
      for (const side of [0, 1]) {
        const enc = 10 * o.outcome + side
        this.assets.set(100_000_000 + enc, { coin: `#${enc}`, dex: '', kind: 'spot', base: `+${enc}`, szDecimals: 0, maxLeverage: 1 })
        const m = O.allMids[`#${enc}`]
        if (m) this.mids[''][`#${enc}`] = m
      }
    }
  }

  dexOf = (coin: string) => (coin.includes(':') ? coin.split(':')[0] : '')
  mid = (coin: string) => Number(this.mids[this.dexOf(coin)]?.[coin])
  acct(a: string): Acct {
    let x = this.accounts.get(lc(a))
    if (!x) {
      x = { perp: { '': { usdc: 0, positions: new Map() }, xyz: { usdc: 0, positions: new Map() } }, spot: new Map(), orders: [], abstraction: 'default', builderFee: 0, ledger: [], fills: [], leverage: new Map() }
      this.accounts.set(lc(a), x)
    }
    return x
  }
  /** USDC credited to the perps balance from outside (Relay's solver) */
  credit(a: string, usdc: number, from: string = '0x00000000000000000000000000000000005017e5') {
    const x = this.acct(a)
    x.perp[''].usdc += usdc
    x.ledger.push({ time: this.now(), hash: toHex(x.ledger.length, { size: 32 }), delta: { type: 'send', usdc: String(usdc), user: lc(from), destination: lc(a), token: 'USDC', amount: String(usdc) } })
  }
  setMid(coin: string, px: number) {
    this.mids[this.dexOf(coin)][coin] = String(px)
  }
  /** asset contexts follow the simulated mids (mark = oracle = mid), as on Hyperliquid */
  private atMid(c: any, coin: string, dex: string, oracle = false) {
    const mid = this.mids[dex]?.[coin]
    return mid ? { ...c, markPx: mid, midPx: mid, ...(oracle ? { oraclePx: mid } : {}) } : c
  }

  private posView(coin: string, p: Pos) {
    const mid = this.mid(coin)
    const value = Math.abs(p.szi) * mid
    const upnl = (mid - p.entryPx) * p.szi
    const liq = p.szi > 0 ? p.entryPx * (1 - 0.9 / p.leverage) : p.entryPx * (1 + 0.9 / p.leverage)
    return {
      type: 'oneWay',
      position: {
        coin, szi: String(p.szi), entryPx: String(p.entryPx), positionValue: String(value), unrealizedPnl: String(upnl),
        returnOnEquity: String(upnl / (Math.abs(p.szi) * p.entryPx / p.leverage)), liquidationPx: String(liq),
        leverage: { type: p.cross ? 'cross' : 'isolated', value: p.leverage }, marginUsed: String(value / p.leverage), maxLeverage: 25,
        cumFunding: { allTime: '0', sinceOpen: '0', sinceChange: '0' },
      },
    }
  }

  /** what resting spot orders hold: the base token of sells, USDC of buys (as on Hyperliquid) */
  spotHold(x: Acct, coin: string): number {
    let hold = 0
    for (const o of x.orders) {
      const as = [...this.assets.values()].find((a) => a.coin === o.coin)
      if (as?.kind !== 'spot' || o.isTrigger) continue
      if (o.side === 'A' && as.base === coin) hold += Number(o.sz)
      if (o.side === 'B' && coin === 'USDC') hold += Number(o.sz) * Number(o.limitPx)
    }
    return hold
  }

  /** a lying hl-proxy: rewrites any info answer (security tests) */
  lie?: (b: any, r: any) => any

  info = (b: any): unknown => {
    const r = this.honest(b)
    return this.lie ? this.lie(b, JSON.parse(JSON.stringify(r ?? null))) : r
  }

  private honest = (b: any): unknown => {
    switch (b.type) {
      case 'perpDexs': return M.perpDexs
      case 'spotMetaAndAssetCtxs': return [M.spot[0], [...M.spot[1], ...O.outcomeCtxs].map((c: any) => this.atMid(c, c.coin, ''))]
      case 'outcomeMeta': return O.outcomeMeta
      case 'outcomeTemplates': return O.outcomeTemplates
      case 'settledOutcome': return O.settledOutcome[String(b.outcome)] ?? null
      case 'metaAndAssetCtxs': {
        const [meta, ctxs] = b.dex ? M[b.dex] ?? [{ universe: [], collateralToken: 0 }, []] : M.main
        return [meta, ctxs.map((c: any, i: number) => this.atMid(c, meta.universe[i]?.name, b.dex ?? '', true))]
      }
      case 'allMids': return this.mids[b.dex ?? ''] ?? {}
      case 'userAbstraction': return this.acct(b.user).abstraction
      case 'maxBuilderFee': return this.acct(b.user).builderFee
      case 'clearinghouseState': {
        const d = this.acct(b.user).perp[b.dex ?? ''] ?? { usdc: 0, positions: new Map() }
        const ps = [...d.positions].map(([coin, p]) => this.posView(coin, p))
        const upnl = ps.reduce((a, p) => a + Number(p.position.unrealizedPnl), 0)
        const margin = ps.reduce((a, p) => a + Number(p.position.marginUsed), 0)
        const ntl = ps.reduce((a, p) => a + Number(p.position.positionValue), 0)
        const value = d.usdc + upnl
        return { assetPositions: ps, marginSummary: { accountValue: String(value), totalMarginUsed: String(margin), totalNtlPos: String(ntl), totalRawUsd: String(d.usdc) }, withdrawable: String(Math.max(0, value - margin)), crossMaintenanceMarginUsed: String(margin / 2), time: Date.now() }
      }
      case 'spotClearinghouseState': {
        const x = this.acct(b.user)
        return { balances: [...x.spot].map(([coin, total]) => ({ coin, token: coin === 'USDC' ? 0 : 150, total: String(total), hold: String(this.spotHold(x, coin)), entryNtl: String(x.entryNtl?.get(coin) ?? 0) })) }
      }
      case 'frontendOpenOrders': return this.acct(b.user).orders.filter((o) => this.dexOf(o.coin) === (b.dex ?? '')).map((o) => ({ ...o, origSz: o.sz, orderType: o.isTrigger ? 'Stop Market' : 'Limit', tif: o.isTrigger ? null : 'Gtc', triggerCondition: o.isTrigger ? 'Price above' : 'N/A', isPositionTpsl: false }))
      case 'userFills': case 'userFillsByTime': return [...this.acct(b.user).fills].reverse()
      case 'userNonFundingLedgerUpdates': return this.acct(b.user).ledger.filter((e) => e.time >= (b.startTime ?? 0))
      case 'orderStatus': return { status: 'unknownOid' }
    }
    throw new Error(`fake hl: info ${b.type}`)
  }

  private async signer(body: any): Promise<Address> {
    const { action: a, nonce, signature } = body
    const sig = (signature.r + signature.s.slice(2).padStart(64, '0') + signature.v.toString(16)) as Hex
    const t = (HL_USER_SIGNED as any)[a.type]
    if (t) {
      return recoverTypedDataAddress({ domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: parseInt(a.signatureChainId, 16), verifyingContract: ZERO }, types: { [t.primaryType]: t.types }, primaryType: t.primaryType, message: a, signature: sig } as any)
    }
    return recoverTypedDataAddress({ domain: { chainId: 1337, name: 'Exchange', verifyingContract: ZERO, version: '1' }, types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] }, primaryType: 'Agent', message: { source: 'a', connectionId: actionHash(a, nonce, null, body.expiresAfter ?? undefined) }, signature: sig })
  }

  exchange = async (body: any): Promise<unknown> => {
    this.sent.push(body)
    const user = await this.signer(body)
    const x = this.acct(user)
    const a = body.action
    const err = (m: string) => ({ status: 'err', response: m })
    if (!x.ledger.length) return err('User or API Wallet does not exist.')
    const ok = (data?: unknown) => ({ status: 'ok', response: data === undefined ? { type: 'default' } : { type: a.type, data } })
    switch (a.type) {
      case 'userSetAbstraction': x.abstraction = a.abstraction; return ok()
      case 'approveBuilderFee': x.builderFee = parseBuilderFeeRate(a.maxFeeRate); return ok()
      case 'updateLeverage': {
        const as = this.assets.get(a.asset)!
        x.leverage.set(as.coin, { leverage: a.leverage, cross: a.isCross })
        return ok()
      }
      case 'scheduleCancel': case 'updateIsolatedMargin': return ok()
      case 'usdClassTransfer': {
        const v = Number(a.amount)
        if (a.toPerp) { x.spot.set('USDC', (x.spot.get('USDC') ?? 0) - v); x.perp[''].usdc += v } else { x.perp[''].usdc -= v; x.spot.set('USDC', (x.spot.get('USDC') ?? 0) + v) }
        return ok()
      }
      case 'sendAsset': {
        const v = Number(a.amount)
        const from = a.sourceDex === 'spot' ? null : x.perp[a.sourceDex]
        if (from) from.usdc -= v
        else x.spot.set('USDC', (x.spot.get('USDC') ?? 0) - v)
        if (lc(a.destination) === lc(HYPERCORE.relayDepository)) {
          // as Hyperliquid reports it (read live 2026-12-08)
          x.ledger.push({ time: this.now(), hash: toHex(x.ledger.length, { size: 32 }), delta: { type: 'send', user: lc(user), destination: lc(a.destination), sourceDex: a.sourceDex, destinationDex: a.destinationDex, token: 'USDC', amount: a.amount, usdcValue: a.amount, fee: '0.0', nativeTokenFee: '0.0', nonce: Number(a.nonce), feeToken: '' } })
          this.onRelayDeposit?.(user, Number(a.nonce), a.amount)
          return ok()
        }
        if (lc(a.destination) !== lc(user)) return err('fake hl: sends to others are not simulated')
        if (a.destinationDex === 'spot') x.spot.set('USDC', (x.spot.get('USDC') ?? 0) + v)
        else x.perp[a.destinationDex].usdc += v
        return ok()
      }
      case 'cancel': return ok({ statuses: a.cancels.map((c: any) => { const i = x.orders.findIndex((o) => o.oid === c.o); if (i < 0) return { error: 'Order was never placed, already canceled, or filled.' }; x.orders.splice(i, 1); return 'success' }) })
      case 'order': {
        if (this.requireBuilder && (!a.builder || lc(a.builder.b) !== lc(this.requireBuilder.b) || a.builder.f < this.requireBuilder.f)) return err('order must carry the builder code')
        if (a.builder && x.builderFee < a.builder.f) return ok({ statuses: a.orders.map(() => ({ error: 'Builder fee has not been approved.' })) })
        return ok({ statuses: a.orders.map((o: any, i: number) => this.fill(x, o, i > 0 && a.grouping === 'normalTpsl', a.builder)) })
      }
    }
    throw new Error(`fake hl: action ${a.type}`)
  }

  private fill(x: Acct, o: any, child: boolean, builder?: { b: string; f: number }) {
    const as = this.assets.get(o.a)
    if (!as) return { error: 'Invalid asset' }
    const isTrigger = 'trigger' in o.t
    if (child || isTrigger) {
      x.orders.push({ coin: as.coin, oid: ++this.oid, side: o.b ? 'B' : 'A', limitPx: o.p, sz: o.s, reduceOnly: o.r, isTrigger: true, triggerPx: isTrigger ? o.t.trigger.triggerPx : '0', timestamp: Date.now() })
      return 'waitingForTrigger'
    }
    const sz = Number(o.s), mid = this.mid(as.coin), limit = Number(o.p)
    const crosses = o.b ? limit >= mid : limit <= mid
    if (!crosses) {
      if (o.t.limit.tif === 'Ioc') return { error: 'Order could not immediately match against any resting orders.' }
      x.orders.push({ coin: as.coin, oid: ++this.oid, side: o.b ? 'B' : 'A', limitPx: o.p, sz: o.s, reduceOnly: o.r, isTrigger: false, triggerPx: '0', timestamp: Date.now() })
      return { resting: { oid: this.oid } }
    }
    const px = mid
    const notional = sz * px
    const builderFee = builder ? notional * builder.f / 100_000 : 0
    let closedPnl = 0
    if (as.kind === 'spot') {
      const base = as.base!
      const usdc = x.spot.get('USDC') ?? 0
      if (o.b && usdc < notional + builderFee) return { error: 'Insufficient spot balance' }
      if (!o.b && (x.spot.get(base) ?? 0) - this.spotHold(x, base) < sz - 1e-12) return { error: 'Insufficient spot balance' }
      const held = x.spot.get(base) ?? 0
      x.entryNtl ??= new Map()
      x.entryNtl.set(base, o.b ? (x.entryNtl.get(base) ?? 0) + notional : (x.entryNtl.get(base) ?? 0) * (held ? (held - sz) / held : 0))
      x.spot.set(base, held + (o.b ? sz : -sz))
      if (Math.abs(x.spot.get(base)!) < 1e-12) x.spot.delete(base)
      x.spot.set('USDC', usdc + (o.b ? -notional : notional) - builderFee)
    } else {
      const d = x.perp[as.dex]
      const lev = x.leverage.get(as.coin) ?? { leverage: Math.min(20, as.maxLeverage), cross: true }
      const p = d.positions.get(as.coin) ?? { szi: 0, entryPx: px, leverage: lev.leverage, cross: lev.cross }
      const delta = o.b ? sz : -sz
      if (o.r && (p.szi === 0 || Math.sign(delta) === Math.sign(p.szi))) return { error: 'Reduce only order would increase position.' }
      const adds = p.szi === 0 || Math.sign(delta) === Math.sign(p.szi)
      if (adds) {
        const used = [...d.positions.values()].reduce((a, q) => a + Math.abs(q.szi) * q.entryPx / q.leverage, 0)
        if (d.usdc - used < notional / lev.leverage) return { error: 'Insufficient margin to place order. asset=' + o.a }
        p.entryPx = (Math.abs(p.szi) * p.entryPx + sz * px) / (Math.abs(p.szi) + sz)
        p.leverage = lev.leverage
        p.cross = lev.cross
      } else {
        const closed = Math.min(sz, Math.abs(p.szi))
        closedPnl = (px - p.entryPx) * closed * Math.sign(p.szi)
        d.usdc += closedPnl
      }
      p.szi = Number((p.szi + delta).toFixed(8))
      if (p.szi === 0) d.positions.delete(as.coin)
      else d.positions.set(as.coin, p)
      d.usdc -= builderFee
    }
    const oid = ++this.oid
    x.fills.push({ coin: as.coin, px: String(px), sz: o.s, side: o.b ? 'B' : 'A', time: Date.now(), oid, fee: '0', builderFee: String(builderFee), closedPnl: String(closedPnl), dir: o.b ? 'Open Long' : 'Open Short' })
    return { filled: { totalSz: o.s, avgPx: String(px), oid } }
  }
}

// ------------------------------------------------------------------ Elysium chain + vault

export class FakeChain {
  usdc = new Map<string, bigint>()
  native = new Map<string, bigint>()
  forwarded = new Set<string>()
  calls: { from: Address; fn: string }[] = []
  feeBpsValue = 5n
  add(map: Map<string, bigint>, a: string, v: bigint) {
    map.set(lc(a), (map.get(lc(a)) ?? 0n) + v)
  }
  erc20Balance = async (_t: Address, h: Address) => this.usdc.get(lc(h)) ?? 0n
  nativeBalance = async (h: Address) => this.native.get(lc(h)) ?? 0n
  isForwarded = async (_b: Address, f: Address) => this.forwarded.has(lc(f))
  forwarderCodeHash = async () => FAKE_CODEHASH
  feeBps = async () => this.feeBpsValue
  /** the helper's own transaction: refund / complete / rescueIn on the bridge (paid from its HYPE) */
  send = async (from: { address: Address }, to: Address, data: Hex): Promise<Hex> => {
    if (lc(to) !== lc(FAKE_BRIDGE)) throw new Error('fake chain: unexpected target')
    if ((this.native.get(lc(from.address)) ?? 0n) < 4n * 10n ** 13n) throw new Error('insufficient funds for gas')
    this.add(this.native, from.address, -4n * 10n ** 13n)
    const { functionName, args } = decodeFunctionData({ abi: bridgeAbi, data })
    this.calls.push({ from: from.address, fn: functionName })
    if (functionName === 'refund') {
      const fwd = outAddress(FAKE_BRIDGE, FAKE_CODEHASH, args[0] as BridgeOut)
      if (this.forwarded.has(lc(fwd)) || !(this.usdc.get(lc(fwd)) ?? 0n)) throw new Error('execution reverted: nothing to refund')
      this.usdc.set(lc(fwd), 0n)
    } else if (functionName === 'complete' || functionName === 'rescueIn') {
      const fwd = inAddress(FAKE_BRIDGE, FAKE_CODEHASH, args[0] as any)
      if (!(this.usdc.get(lc(fwd)) ?? 0n)) throw new Error('execution reverted: nothing arrived')
      this.usdc.set(lc(fwd), 0n)
    } else throw new Error(`fake chain: ${functionName}`)
    return keccak256(toHex(`tx${this.calls.length}`))
  }
}

export class FakeVault {
  spends: { token: Address; amount: bigint; adapter: Address; out: BridgeOut }[] = []
  unshields: { token: Address; amount: bigint; to: Address }[] = []
  fail = false
  constructor(readonly chain: FakeChain) {}
  spendToAdapter = async (token: Address, amount: bigint, adapter: Address, adapterData: Hex): Promise<Hex> => {
    if (this.fail) throw new Error('relayer: simulation failed')
    const [out] = decodeAbiParameters([BRIDGE_OUT_ABI], adapterData) as unknown as [BridgeOut]
    const fee = (out.amount * this.chain.feeBpsValue) / 10_000n
    if (amount !== out.amount + out.keeperFee + fee) throw new Error('fake vault: the bridge would revert (amount)')
    this.spends.push({ token, amount, adapter, out })
    this.chain.add(this.chain.usdc, outAddress(adapter, FAKE_CODEHASH, out), out.amount + out.keeperFee)
    return keccak256(toHex(`vault${this.spends.length}`))
  }
  fee = async () => 3n * 10n ** 14n
  unshield = async (token: Address, amount: bigint, to: Address, gasDrop: boolean): Promise<Hex> => {
    this.unshields.push({ token, amount, to })
    if (gasDrop) this.chain.add(this.chain.native, to, 5n * 10n ** 14n)
    return keccak256(toHex(`unshield${this.unshields.length}`))
  }
}

// ------------------------------------------------------------------ Relay (quotes) + bridge keeper

const DEPOSIT = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)'])

interface RelayOrder { orderId: Hex; kind: 'fund' | 'return' | 'gas'; recipient: Address; expected: bigint; user: Address; nonce?: number; authorized?: boolean }

export class FakeKeeper {
  orders = new Map<string, RelayOrder>()
  jobs = new Map<string, { kind: 'out' | 'in'; state: string; out?: BridgeOut; inn?: any; orderId?: Hex; notBefore?: number }>()
  quotes = 0
  /** answer GET /v1/jobs/:id like a keeper before the observation flags ({ id, state } only) */
  legacyStatus = false
  /** the quote proxy returns this instead of a real quote (tamper tests) */
  tamper?: (q: any) => void
  /**
   * Hyperliquid's new-account fee as Relay prices it (1.2 USDC off the expected credit, live 2026-11-30): 'fresh' =
   * only to an account that has never received anything (as Relay does), 'always' = also to existing ones
   */
  activationFee: 'off' | 'fresh' | 'always' = 'off'
  private n = 0

  constructor(readonly hl: FakeHyperliquid, readonly chain: FakeChain) {
    hl.onRelayDeposit = (user, nonce, amount) => {
      const o = [...this.orders.values()].find((x) => lc(x.user) === lc(user) && x.nonce === nonce)
      if (!o || !o.authorized) return // Relay would refund an unmapped deposit to the depositor
      if (o.kind === 'gas') this.chain.add(this.chain.native, o.recipient, o.expected)
      else this.chain.add(this.chain.usdc, o.recipient, o.expected)
      void amount
    }
  }

  quote(b: any) {
    this.quotes++
    const deadline = Math.floor(Date.now() / 1000) + 7 * 86400
    const salt = keccak256(toHex(`salt${++this.n}`))
    const base = { version: 'v1', solverChainId: 'base', solver: '0xf70da97812cb96acdf810712aa562db8dfa3dbef', salt }
    let q: any
    if (b.destinationChainId === 1337) {
      const amount = BigInt(b.amount)
      const known = this.hl.accounts.get(lc(b.recipient))
      const activation = this.activationFee === 'always' || (this.activationFee === 'fresh' && !known?.ledger.length) ? 1_200_000n : 0n
      const fee = (amount * 15n) / 10_000n + 20_000n + activation
      const expected8 = (amount - fee) * 100n
      const order = {
        ...base,
        inputs: [{ payment: { chainId: 'elysium', currency: lc(b.originCurrency), amount: amount.toString(), weight: '1' }, refunds: [
          { chainId: 'elysium', recipient: b.refundTo, currency: lc(b.originCurrency), minimumAmount: '0', deadline, extraData: '0x' },
          { chainId: 'hyperliquid', recipient: b.recipient, currency: b.destinationCurrency, minimumAmount: '0', deadline, extraData: '0x' },
        ] }],
        output: { chainId: 'hyperliquid', payments: [{ recipient: b.recipient, currency: b.destinationCurrency, minimumAmount: ((expected8 * 98n) / 100n).toString(), expectedAmount: expected8.toString() }], calls: [], deadline, extraData: '0x' },
        fees: [],
      }
      const orderId = relayOrderId(order)
      this.orders.set(orderId, { orderId, kind: 'fund', recipient: b.recipient, expected: expected8 / 100n, user: b.user })
      q = {
        requestId: keccak256(orderId),
        steps: [{ id: 'deposit', kind: 'transaction', items: [{ status: 'incomplete', data: { from: b.user, to: RELAY.depository, data: encodeFunctionData({ abi: DEPOSIT, args: [b.user, b.originCurrency, amount, orderId] }), value: '0', chainId: b.originChainId } }] }],
        fees: { relayer: { currency: { chainId: b.originChainId }, amount: fee.toString() } },
        protocol: { v2: { orderId, orderData: order, paymentDetails: { chainId: 'elysium', depository: RELAY.depository, currency: lc(b.originCurrency), amount: amount.toString() } } },
      }
    } else if (b.originChainId === 1337) {
      const amount8 = BigInt(b.amount)
      const gas = b.destinationCurrency === ZERO
      const amount6 = amount8 / 100n
      const expected = gas ? 15n * 10n ** 15n : amount6 - ((amount6 * 2n) / 10_000n + 20_000n)
      const min = gas ? 14n * 10n ** 15n : (expected * 98n) / 100n
      const order = {
        ...base,
        inputs: [{ payment: { chainId: 'hyperliquid', currency: b.originCurrency, amount: amount8.toString(), weight: '1' }, refunds: [
          { chainId: 'hyperliquid', recipient: b.refundTo, currency: b.originCurrency, minimumAmount: '0', deadline, extraData: '0x' },
          { chainId: 'elysium', recipient: b.recipient, currency: lc(b.destinationCurrency), minimumAmount: '0', deadline, extraData: '0x' },
        ] }],
        output: { chainId: 'elysium', payments: [{ recipient: b.recipient, currency: lc(b.destinationCurrency), minimumAmount: min.toString(), expectedAmount: expected.toString() }], calls: [], deadline, extraData: '0x' },
        fees: [],
      }
      const orderId = relayOrderId(order)
      const nonce = Date.now() + this.n
      this.orders.set(orderId, { orderId, kind: gas ? 'gas' : 'return', recipient: b.recipient, expected, user: b.user, nonce })
      const value = { chainId: 'hyperliquid', wallet: b.user, nonce, id: orderId, depositor: b.user }
      q = {
        requestId: keccak256(orderId),
        steps: [
          { id: 'authorize', kind: 'signature', items: [{ status: 'incomplete', data: {
            sign: { signatureKind: 'eip712', domain: { name: 'RelayNonceMapping', version: '2', chainId: 1, verifyingContract: ZERO }, types: NONCE_MAPPING_TYPES, value, primaryType: 'NonceMapping' },
            post: { endpoint: '/authorize', method: 'POST', body: { type: 'nonce-mapping', walletChainId: 1337, wallet: b.user, nonce, id: orderId, depositor: b.user, signatureChainId: 1 } },
          } }] },
          { id: 'deposit', kind: 'transaction', items: [{ status: 'incomplete', data: { action: { type: 'sendAsset', parameters: {
            hyperliquidChain: 'Mainnet', destination: HYPERCORE.relayDepository, sourceDex: '', destinationDex: '', token: HYPERCORE.sendAssetToken,
            amount: formatUnits(amount8, 8), fromSubAccount: '', nonce,
          } }, nonce } }] },
        ],
        fees: { relayer: { currency: { chainId: 1337 }, amount: '4000000' } },
        protocol: { v2: { orderId, orderData: order, paymentDetails: { chainId: 'hyperliquid', depository: HYPERCORE.relayDepository, currency: b.originCurrency, amount: amount8.toString() } } },
      }
    } else throw new Error('fake relay: unsupported route')
    this.tamper?.(q)
    return q
  }

  async authorize(b: any) {
    const id = b?.body?.id as Hex
    const o = this.orders.get(id)
    if (!o) return { status: 400, json: { error: 'unknown order' } }
    const signer = await recoverTypedDataAddress({
      domain: { name: 'RelayNonceMapping', version: '2', chainId: 1, verifyingContract: ZERO }, types: NONCE_MAPPING_TYPES, primaryType: 'NonceMapping',
      message: { chainId: 'hyperliquid', wallet: b.body.wallet, depositor: b.body.depositor, id, nonce: BigInt(b.body.nonce) }, signature: b.signature,
    })
    if (lc(signer) !== lc(o.user)) return { status: 401, json: { error: 'bad signature' } }
    o.authorized = true
    return { status: 200, json: { message: 'ok' } }
  }

  submit(b: any) {
    if (b.kind === 'out') {
      const out = parseOut(b.out)
      const id = outAddress(FAKE_BRIDGE, FAKE_CODEHASH, out)
      const { args } = decodeFunctionData({ abi: DEPOSIT, data: b.data })
      if (!this.jobs.has(lc(id))) this.jobs.set(lc(id), { kind: 'out', state: 'waiting', out, orderId: args[3] as Hex, notBefore: b.notBefore })
      return { id, state: this.jobs.get(lc(id))!.state }
    }
    const inn = parseIn(b.in)
    const id = inAddress(FAKE_BRIDGE, FAKE_CODEHASH, inn)
    if (!this.jobs.has(lc(id))) this.jobs.set(lc(id), { kind: 'in', state: 'waiting', inn })
    return { id, state: this.jobs.get(lc(id))!.state }
  }

  /** the keeper's loop: forward funded Out forwarders (Relay credits HyperCore), complete arrived In forwarders */
  run(o: { forward?: boolean; complete?: boolean; relaySuccess?: boolean } = { forward: true, complete: true, relaySuccess: true }) {
    for (const [id, j] of this.jobs) {
      if (j.kind === 'out' && j.state === 'waiting' && o.forward) {
        const bal = this.chain.usdc.get(id) ?? 0n
        if (bal < j.out!.amount + j.out!.keeperFee) continue
        this.chain.usdc.set(id, 0n)
        this.chain.forwarded.add(id)
        j.state = 'forwarded'
        const ord = this.orders.get(j.orderId!)!
        this.hl.credit(ord.recipient, Number(formatUnits(ord.expected, 6)))
      } else if (j.kind === 'out' && j.state === 'forwarded' && o.relaySuccess) j.state = 'done'
      else if (j.kind === 'in' && j.state === 'waiting' && o.complete) {
        const bal = this.chain.usdc.get(id) ?? 0n
        if (bal >= BigInt(j.inn.minAmount) && bal > 0n) {
          this.chain.usdc.set(id, 0n)
          j.state = 'done'
        }
      }
    }
  }

  async handle(method: string, path: string, body: any): Promise<{ status: number; json: unknown }> {
    try {
      if (method === 'POST' && path === '/v1/bridge/quote') return { status: 200, json: this.quote(body) }
      if (method === 'POST' && path === '/v1/bridge/authorize') return this.authorize(body)
      if (method === 'POST' && path === '/v1/jobs') return { status: 200, json: this.submit(body) }
      const m = path.match(/^\/v1\/jobs\/(0x[0-9a-fA-F]{40})$/)
      if (method === 'GET' && m) {
        const j = this.jobs.get(lc(m[1]))
        if (!j) return { status: 404, json: { error: 'unknown job' } }
        // the keeper's observation flags (services/bridge-keeper GET /v1/jobs/:id): wallets read these, not the RPC
        const bal = this.chain.usdc.get(lc(m[1])) ?? 0n
        if (this.legacyStatus) return { status: 200, json: { id: m[1], state: j.state } }
        return {
          status: 200,
          json: j.kind === 'out'
            ? { id: m[1], state: j.state, funded: j.state !== 'waiting' || bal >= j.out!.amount + j.out!.keeperFee, forwarded: j.state !== 'waiting', refunded: false }
            : { id: m[1], state: j.state, arrived: j.state === 'done' || (bal > 0n && bal >= BigInt(j.inn.minAmount)), completed: j.state === 'done', rescued: false },
        }
      }
      return { status: 404, json: { error: 'not found' } }
    } catch (e) {
      return { status: 400, json: { error: (e as Error).message } }
    }
  }
}

// ------------------------------------------------------------------ wiring

export interface FakeBackend {
  hl: FakeHyperliquid
  keeper: FakeKeeper
  chain: FakeChain
  vault: FakeVault
  /** the REAL hl-proxy request validation in front of the simulator */
  proxy: ReturnType<typeof createHlProxy>
  /** requests the proxy refused (must stay empty: the extension only sends what the proxy allows) */
  refused: { path: string; status: number; body: string }[]
  fetch: typeof fetch
  hlUrl: string
  keeperUrl: string
}

export function fakeBackend(o: { hlUrl?: string; keeperUrl?: string } = {}): FakeBackend {
  const hl = new FakeHyperliquid()
  const chain = new FakeChain()
  const keeper = new FakeKeeper(hl, chain)
  const vault = new FakeVault(chain)
  const upstream = (async (url: string, init: any) => {
    const body = JSON.parse(init.body)
    try {
      const r = url.endsWith('/info') ? hl.info(body) : await hl.exchange(body)
      return new Response(JSON.stringify(r), { status: 200 })
    } catch (e) {
      return new Response((e as Error).message, { status: 422 })
    }
  }) as unknown as typeof fetch
  const proxy = createHlProxy({ upstream: 'http://fake-hyperliquid', fetch: upstream, weightPerMinute: 0, cacheMs: { fast: 0, meta: 0 } })
  const refused: FakeBackend['refused'] = []
  const hlUrl = o.hlUrl ?? 'https://hl-proxy.test'
  const keeperUrl = o.keeperUrl ?? 'https://keeper.test'
  const f = (async (input: any, init: any = {}) => {
    const url = String(input)
    const method = String(init.method ?? 'GET').toUpperCase()
    if (url.startsWith(hlUrl)) {
      const path = url.slice(hlUrl.length)
      const r = path === '/info' ? await proxy.info(String(init.body)) : path === '/exchange' ? await proxy.exchange(String(init.body)) : { status: 404, body: '{"error":"not found"}' }
      if (r.status === 400 || r.status === 413) refused.push({ path, status: r.status, body: String(init.body).slice(0, 300) })
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } })
    }
    if (url.startsWith(keeperUrl)) {
      const path = url.slice(keeperUrl.length)
      const r = await keeper.handle(method, path, init.body ? JSON.parse(String(init.body)) : undefined)
      return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`fake backend: no route for ${url}`)
  }) as unknown as typeof fetch
  return { hl, keeper, chain, vault, proxy, refused, fetch: f, hlUrl, keeperUrl }
}
