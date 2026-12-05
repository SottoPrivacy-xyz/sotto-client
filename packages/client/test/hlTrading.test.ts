// Variant A trading (src/hlTrading.ts, src/hlAccounts.ts).
// 1. Signing is byte-exact with Hyperliquid's official Python SDK:
//    - the hard-coded vectors of hyperliquid-python-sdk tests/signing_test.py (copied verbatim below), and
//    - fixtures-hl-trading.json, generated with hyperliquid-python-sdk 0.24.1 by scripts/hl/gen_vectors.py
//      (builder codes, HIP-3 / spot asset ids, TP/SL groupings, batchModify, approveBuilderFee, userSetAbstraction, sendAsset…).
// 2. Market metadata parsing against trimmed real mainnet responses (fixtures-hl-markets.json).
// 3. The trader, the notional cap, rotation and close-and-return against a small simulated Hyperliquid.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { privateKeyToAccount } from 'viem/accounts'
import { recoverTypedDataAddress, type Address, type Hex } from 'viem'
import {
  actionHash, signL1Action, signUserAction, signUserSignedAction, floatToWire, HL_USER_SIGNED, HyperliquidClient, SottoKeys, stealthAccount, perpsAccount,
  orderAction, orderWire, tickPrice, isValidPrice, lotSize, usdAmount, builderFeeRate, parseBuilderFeeRate, loadMarkets, filterLiquid,
  HlMarkets, HlTrader, NotionalCapError, HlAccountBook, closeAndReturn, perpAssetId, spotAssetId, type HlMarket, type MoneyPathHook,
  HlMarketPinError, HlPriceCheckError, HlSummaryError, HL_PINNED_MARKETS, assertSaneSummary, type HlAccountSummary,
} from '../src'

const V = JSON.parse(readFileSync(new URL('./fixtures-hl-trading.json', import.meta.url), 'utf8'))
const M = JSON.parse(readFileSync(new URL('./fixtures-hl-markets.json', import.meta.url), 'utf8'))
const w = privateKeyToAccount('0x0123456789012345678901234567890123456789012345678901234567890123')
const n = (s: { r: string; s: string; v: number }) => ({ r: BigInt(s.r), s: BigInt(s.s), v: s.v })
const same = (a: unknown, b: unknown, msg?: string) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg) // key order matters for msgpack

// ------------------------------------------------------------------ 1a. official SDK test vectors (signing_test.py)

test('official vectors: phantom agent of an IOC order (production hash)', () => {
  const a = orderAction([orderWire({ assetId: 4, isBuy: true, price: floatToWire(1670.1), size: floatToWire(0.0147), reduceOnly: false, type: { limit: { tif: 'Ioc' } } })])
  assert.equal(actionHash(a, 1677777606040), '0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908')
})

test('official vectors: L1 actions (dummy, order, cloid, vault, tpsl, sub-account, scheduleCancel)', async () => {
  const dummy = { type: 'dummy', num: 100000000000 } // float_to_int_for_hashing(1000)
  const order = (t: any, cloid?: Hex) => orderAction([orderWire({ assetId: 1, isBuy: true, price: '100', size: '100', reduceOnly: false, type: t, cloid })])
  const V1: [unknown, string | null, [string, string, number], [string, string, number]][] = [
    [dummy, null, ['0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298', '0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8', 27], ['0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510', '0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613', 28]],
    [order({ limit: { tif: 'Gtc' } }), null, ['0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e', '0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e', 28], ['0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54', '0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5', 27]],
    [order({ limit: { tif: 'Gtc' } }, '0x00000000000000000000000000000001'), null, ['0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3', '0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da', 27], ['0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d', '0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988', 28]],
    [dummy, '0x1719884eb866cb12b2287399b15f7db5e7d775ea', ['0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239', '0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c', 28], ['0xe281d2fb5c6e25ca01601f878e4d69c965bb598b88fac58e475dd1f5e56c362b', '0x7ddad27e9a238d045c035bc606349d075d5c5cd00a6cd1da23ab5c39d4ef0f60', 27]],
    [order({ trigger: { isMarket: true, triggerPx: floatToWire(103), tpsl: 'sl' } }), null, ['0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9', '0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405', 27], ['0x971c554d917c44e0e1b6cc45d8f9404f32172a9d3b3566262347d0302896a2e4', '0x206257b104788f80450f8e786c329daa589aa0b32ba96948201ae556d5637eac', 28]],
    [{ type: 'createSubAccount', name: 'example' }, null, ['0x51096fe3239421d16b671e192f574ae24ae14329099b6db28e479b86cdd6caa7', '0xb71f7d293af92d3772572afb8b102d167a7cef7473388286bc01f52a5c5b423', 27], ['0xa699e3ed5c2b89628c746d3298b5dc1cca604694c2c855da8bb8250ec8014a5b', '0x53f1b8153a301c72ecc655b1c315d64e1dcea3ee58921fd7507e35818fcc1584', 28]],
    [{ type: 'subAccountTransfer', subAccountUser: '0x1d9470d4b963f552e6f671a81619d395877bf409', isDeposit: true, usd: 10 }, null, ['0x43592d7c6c7d816ece2e206f174be61249d651944932b13343f4d13f306ae602', '0x71a926cb5c9a7c01c3359ec4c4c34c16ff8107d610994d4de0e6430e5cc0f4c9', 28], ['0xe26574013395ad55ee2f4e0575310f003c5bb3351b5425482e2969fa51543927', '0xefb08999196366871f919fd0e138b3a7f30ee33e678df7cfaf203e25f0a4278', 28]],
    [{ type: 'scheduleCancel' }, null, ['0x6cdfb286702f5917e76cd9b3b8bf678fcc49aec194c02a73e6d4f16891195df9', '0x6557ac307fa05d25b8d61f21fb8a938e703b3d9bf575f6717ba21ec61261b2a0', 27], ['0xc75bb195c3f6a4e06b7d395acc20bbb224f6d23ccff7c6a26d327304e6efaeed', '0x342f8ede109a29f2c0723bd5efb9e9100e3bbb493f8fb5164ee3d385908233df', 28]],
    [{ type: 'scheduleCancel', time: 123456789 }, null, ['0x609cb20c737945d070716dcc696ba030e9976fcf5edad87afa7d877493109d55', '0x16c685d63b5c7a04512d73f183b3d7a00da5406ff1f8aad33f8ae2163bab758b', 28], ['0x4e4f2dbd4107c69783e251b7e1057d9f2b9d11cee213441ccfa2be63516dc5bc', '0x706c656b23428c8ba356d68db207e11139ede1670481a9e01ae2dfcdb0e1a678', 27]],
  ]
  for (const [action, vault, main, testnet] of V1) {
    for (const [mainnet, [r, s, v]] of [[true, main], [false, testnet]] as const) {
      assert.deepEqual(n(await signL1Action(w, action, 0, mainnet, vault as Address | null)), n({ r, s, v }), `${JSON.stringify(action)} mainnet=${mainnet}`)
    }
  }
})

test('official vectors: user-signed usdSend and withdraw (testnet)', async () => {
  const msg = () => ({ destination: '0x5e9ee1089755c3435139848e47e6635505d5a13a', amount: '1', time: 1687816341423 })
  const t = HL_USER_SIGNED
  assert.deepEqual(n(await signUserAction(w, msg(), [...t.usdSend.types], t.usdSend.primaryType, false)),
    n({ r: '0x637b37dd731507cdd24f46532ca8ba6eec616952c56218baeff04144e4a77073', s: '0x11a6a24900e6e314136d2592e2f8d502cd89b7c15b198e1bee043c9589f9fad7', v: 27 }))
  assert.deepEqual(n(await signUserAction(w, msg(), [...t.withdraw3.types], t.withdraw3.primaryType, false)),
    n({ r: '0x8363524c799e90ce9bc41022f7c39b4e9bdba786e5f9c72b20e43e1462c37cf9', s: '0x58b1411a775938b83e29182e8ef74975f9054c8e97ebf5ec2dc8d51bfc893881', v: 28 }))
})

// ------------------------------------------------------------------ 1b. vectors generated with the official SDK

test('generated vectors: every L1 action hash + signature (mainnet and testnet)', async () => {
  assert.equal(w.address, V.address)
  assert.ok(V.l1.length >= 26)
  for (const c of V.l1) {
    assert.equal(actionHash(c.action, c.nonce, c.vault, c.expiresAfter ?? undefined), c.hash, c.name)
    assert.deepEqual(n(await signL1Action(w, c.action, c.nonce, c.mainnet, c.vault, c.expiresAfter ?? undefined)), n(c.sig), `${c.name} mainnet=${c.mainnet}`)
  }
})

test('generated vectors: our builders produce the same actions as the official SDK', () => {
  const B = { b: '0x1234567890ABCDEF1234567890abcdef12345678' as Address, f: 25 }
  const get = (name: string) => V.l1.find((c: any) => c.name === name).action
  const lim = (tif: 'Gtc' | 'Ioc' | 'Alo') => ({ limit: { tif } })
  same(orderAction([orderWire({ assetId: 0, isBuy: true, price: tickPrice(91234.0, { pxDecimals: 1 }), size: lotSize(0.00123, 5), reduceOnly: false, type: lim('Ioc') })], 'na', B), get('order-ioc-builder'))
  same(orderAction([orderWire({ assetId: perpAssetId(1, 1), isBuy: false, price: '431.27', size: lotSize(1.5, 3), reduceOnly: false, type: lim('Alo'), cloid: '0x000000000000000000000000000000FF' })], 'na', B), get('order-hip3-alo-cloid'))
  same(orderAction([orderWire({ assetId: spotAssetId(107), isBuy: true, price: '0.0012345', size: '12.34', reduceOnly: false, type: lim('Gtc') })], 'na', B), get('order-spot-gtc'))
  same(orderAction([
    orderWire({ assetId: 1, isBuy: true, price: '3200.5', size: '0.05', reduceOnly: false, type: lim('Gtc') }),
    orderWire({ assetId: 1, isBuy: false, price: '3456.7', size: '0.05', reduceOnly: true, type: { trigger: { isMarket: true, triggerPx: tickPrice(3500, { pxDecimals: 2 }), tpsl: 'tp' } } }),
    orderWire({ assetId: 1, isBuy: false, price: '2700.1', size: '0.05', reduceOnly: true, type: { trigger: { isMarket: true, triggerPx: '2900', tpsl: 'sl' } } }),
  ], 'normalTpsl', B), get('order-entry-tp-sl'))
  same(orderAction([orderWire({ assetId: 5, isBuy: false, price: '1.2345', size: '10', reduceOnly: true, type: { trigger: { isMarket: false, triggerPx: '1.25', tpsl: 'tp' } } })], 'positionTpsl', B), get('order-position-tpsl'))
  for (const [k, v] of Object.entries(V.wire) as [string, string][]) if (k !== '-0.0') assert.equal(floatToWire(Number(k)), v, k)
})

test('generated vectors: user-signed actions (approveBuilderFee, userSetAbstraction, sendAsset, transfers, withdraw)', async () => {
  for (const c of V.user) {
    const { signatureChainId: _c, hyperliquidChain: _h, ...input } = c.action
    const a = { ...input }
    assert.deepEqual(n(await signUserSignedAction(w, a, c.mainnet)), n(c.sig), `${c.name} mainnet=${c.mainnet}`)
    assert.deepEqual(a, c.action, `${c.name}: posted action fields`)
  }
  assert.equal(builderFeeRate(25), '0.025%')
  assert.equal(builderFeeRate(1), '0.001%')
  assert.equal(parseBuilderFeeRate('0.025%'), 25)
})

// ------------------------------------------------------------------ 2. markets

type Handler = (body: any) => unknown
function mockFetch(info: Handler, exchange: Handler = () => ({ status: 'ok', response: { type: 'default' } })) {
  const calls: { path: string; body: any }[] = []
  const f = (async (url: string, init: any) => {
    const body = JSON.parse(init.body)
    const path = url.endsWith('/info') ? 'info' : 'exchange'
    calls.push({ path, body })
    const res = await (path === 'info' ? info(body) : exchange(body))
    if (res === undefined) return new Response('null', { status: 422 })
    return new Response(JSON.stringify(res), { status: 200 })
  }) as unknown as typeof fetch
  return { f, calls }
}

const marketInfo: Handler = (b) => {
  if (b.type === 'perpDexs') return M.perpDexs
  if (b.type === 'spotMetaAndAssetCtxs') return M.spot
  if (b.type === 'metaAndAssetCtxs') return b.dex ? M[b.dex] : M.main
  return undefined
}

async function markets(o: { nonUsdcDexes?: boolean } = {}) {
  const { f, calls } = mockFetch(marketInfo)
  const hl = new HyperliquidClient({ api: 'https://proxy.test', fetch: f })
  const m = await loadMarkets(hl, { dexes: ['xyz', 'hyna'], ...o })
  return { m, calls }
}

test('markets: asset ids for main perps, HIP-3 dexes and spot; flags; display names', async () => {
  const { m, calls } = await markets()
  assert.ok(calls.every((c) => c.path === 'info'))
  assert.deepEqual(calls.filter((c) => c.body.type === 'metaAndAssetCtxs').map((c) => c.body.dex ?? ''), ['', 'xyz', 'hyna'])
  const btc = m.get('BTC')
  assert.deepEqual([btc.assetId, btc.szDecimals, btc.pxDecimals, btc.maxLeverage, btc.marginMode, btc.kind, btc.dex], [0, 5, 1, 40, 'cross', 'perp', ''])
  assert.equal(m.get('ETH').assetId, 1)
  const tsla = m.get('xyz:TSLA')
  assert.deepEqual([tsla.assetId, tsla.name, tsla.dex, tsla.collateral, tsla.growthMode], [110001, 'TSLA', 'xyz', 'USDC', true])
  assert.equal(m.get('xyz:XYZ100').assetId, 110000)
  assert.ok(tsla.openInterestUsd > 1e7 && tsla.dayVolumeUsd > 1e7)
  const hype = m.get('HYPE/USDC')
  assert.deepEqual([hype.coin, hype.assetId, hype.kind, hype.base, hype.collateral, hype.szDecimals, hype.pxDecimals, hype.maxLeverage], ['@107', 10107, 'spot', 'HYPE', 'USDC', 2, 6, 1])
  assert.equal(m.get('PURR/USDC').assetId, 10000)
  assert.equal(m.spotPairOf('HYPE')?.coin, '@107')
  const hpos = m.get('HPOS')
  assert.deepEqual([hpos.marginMode, hpos.isolatedOnly, hpos.delisted], ['strictIsolated', true, true])
  assert.equal(m.find('hyna:BTC'), undefined, 'non-USDC collateral dexes are skipped by default')
  assert.deepEqual(m.dexes.map((d) => [d.name, d.index, d.collateral]), [['', 0, 'USDC'], ['xyz', 1, 'USDC']])
  const all = (await markets({ nonUsdcDexes: true })).m
  assert.equal(all.get('hyna:BTC').collateral, 'USDE')
  assert.equal(all.get('hyna:BTC').assetId, 100000 + 4 * 10000)
})

test('markets: liquidity filter (volume, open interest, delisted, collateral) is configurable', async () => {
  const { m } = await markets({ nonUsdcDexes: true })
  const liquid = m.liquid().map((x) => x.coin)
  for (const c of ['BTC', 'ETH', 'SOL', 'xyz:TSLA', 'xyz:NVDA', 'PURR/USDC', '@107']) assert.ok(liquid.includes(c), c)
  for (const c of ['DYDX', 'MATIC', 'HPOS', '@1', 'hyna:BTC']) assert.ok(!liquid.includes(c), c)
  assert.ok(filterLiquid(m.list, { perpMinDayVolumeUsd: 50_000, perpMinOpenInterestUsd: 0 }).some((x) => x.coin === 'DYDX'))
  assert.ok(!filterLiquid(m.list, { kinds: ['perp'] }).some((x) => x.kind === 'spot'))
  assert.deepEqual([...new Set(filterLiquid(m.list, { dexes: ['xyz'], kinds: ['perp'] }).map((x) => x.dex))], ['xyz'])
})

// ------------------------------------------------------------------ rounding

test('tick and lot rules (examples from the docs) + property: tickPrice always yields a valid price', () => {
  const perp = (sz: number) => ({ pxDecimals: 6 - sz }), spot = (sz: number) => ({ pxDecimals: 8 - sz })
  assert.ok(isValidPrice('1234.5', perp(0)) && !isValidPrice('1234.56', perp(0)))
  assert.ok(isValidPrice('0.001234', perp(0)) && !isValidPrice('0.0012345', perp(0)))
  assert.ok(isValidPrice('0.01234', perp(1)) && !isValidPrice('0.012345', perp(1)))
  assert.ok(isValidPrice('0.0001234', spot(0)) && isValidPrice('0.0001234', spot(1)) && !isValidPrice('0.0001234', spot(2)))
  assert.ok(isValidPrice('123456', perp(5)), 'integer prices are always valid')
  assert.equal(tickPrice(123456.7, perp(5)), '123457')
  assert.equal(tickPrice(3202.7625, perp(4)), '3202.8')
  assert.equal(tickPrice(0.123456789, perp(0)), '0.12346')
  assert.equal(tickPrice(0.0001234567, perp(2)), '0.0001')
  assert.throws(() => tickPrice(0.00000001, perp(4)))
  let seed = 7
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  for (let i = 0; i < 5000; i++) {
    const m = rnd() < 0.5 ? perp(Math.floor(rnd() * 6)) : spot(Math.floor(rnd() * 8))
    const px = 10 ** (rnd() * 10 - 4)
    let p: string
    try { p = tickPrice(px, m) } catch { continue }
    assert.ok(isValidPrice(p, m), `${px} -> ${p} (${m.pxDecimals})`)
    assert.ok(Math.abs(Number(p) - px) / px < 0.01 || px < 10 ** -m.pxDecimals * 100, `${px} -> ${p}`)
  }
  assert.equal(lotSize(0.0129, 2), '0.01')
  assert.equal(lotSize(0.3, 1), '0.3')
  assert.equal(lotSize(1.005, 2), '1')
  assert.equal(lotSize('2.5', 0), '2')
  assert.equal(lotSize(0.0129, 2, 'nearest'), '0.01')
  assert.throws(() => lotSize(0.0009, 3))
  assert.equal(usdAmount(13.1234567), '13.123456')
  assert.equal(usdAmount('100'), '100')
})

// ------------------------------------------------------------------ 3. a small simulated Hyperliquid

const BUILDER = '0x00000000000000000000000000000000000b1d00' as Address

interface Pos { szi: number; entryPx: number }
class Sim {
  mids: Record<string, Record<string, string>> = { '': { BTC: '97000.5', ETH: '3050.25', '@107': '64.408', 'PURR/USDC': '0.0719' }, xyz: { 'xyz:TSLA': '412.945', 'xyz:NVDA': '151.105' } }
  perp: Record<string, { usdc: number; positions: Map<string, Pos> }> = { '': { usdc: 0, positions: new Map() }, xyz: { usdc: 0, positions: new Map() } }
  spot = new Map<string, number>()
  orders: { coin: string; oid: number; side: 'B' | 'A'; limitPx: string; sz: string; reduceOnly: boolean; isTrigger: boolean }[] = []
  abstraction = 'default'
  builderFee = 0
  failReduceOnly = false
  ledger = new Set<string>()
  sent: any[] = []
  oid = 100
  /** mark / oracle price overrides of metaAndAssetCtxs (default: they follow the mids, as on Hyperliquid) */
  marks: Record<string, { markPx?: string; oraclePx?: string }> = {}
  /** a lying proxy: rewrite any info answer */
  lie?: (b: any, r: any) => any
  constructor(readonly m: HlMarkets, readonly signer: Address) {}

  dexOf = (coin: string) => (coin.includes(':') ? coin.split(':')[0] : '')
  mid = (coin: string) => Number(this.mids[this.dexOf(coin)][coin])

  info = (b: any): unknown => {
    const r = this.honest(b)
    return this.lie ? this.lie(b, JSON.parse(JSON.stringify(r))) : r
  }

  /** metaAndAssetCtxs with mark / oracle / mid at the simulator's prices */
  private ctxs(b: any) {
    const [meta, ctxs] = marketInfo(b) as any[]
    const mids = this.mids[b.dex ?? ''] ?? {}
    const coinOf = (c: any, i: number) => (b.type === 'spotMetaAndAssetCtxs' ? c.coin : meta.universe[i]?.name)
    return [meta, ctxs.map((c: any, i: number) => {
      const coin = coinOf(c, i)
      const mid = mids[coin]
      if (!mid) return c
      return { ...c, markPx: this.marks[coin]?.markPx ?? mid, midPx: mid, ...(b.type === 'metaAndAssetCtxs' ? { oraclePx: this.marks[coin]?.oraclePx ?? mid } : {}) }
    })]
  }

  private honest = (b: any): unknown => {
    if (b.type === 'metaAndAssetCtxs' || b.type === 'spotMetaAndAssetCtxs') return this.ctxs(b)
    const r = marketInfo(b)
    if (r !== undefined) return r
    switch (b.type) {
      case 'allMids': return this.mids[b.dex ?? '']
      case 'userAbstraction': return this.abstraction
      case 'maxBuilderFee': return this.builderFee
      case 'clearinghouseState': {
        const d = this.perp[b.dex ?? ''] ?? { usdc: 0, positions: new Map() }
        const ps = [...d.positions].map(([coin, p]) => {
          const value = Math.abs(p.szi) * this.mid(coin)
          return { type: 'oneWay', position: { coin, szi: String(p.szi), entryPx: String(p.entryPx), positionValue: String(value), unrealizedPnl: String((this.mid(coin) - p.entryPx) * p.szi), returnOnEquity: '0', liquidationPx: String(p.entryPx * (p.szi > 0 ? 0.5 : 1.5)), leverage: { type: 'cross', value: 5 }, marginUsed: String(value / 5), maxLeverage: 25, cumFunding: { sinceOpen: '-0.5' } } }
        })
        const ntl = ps.reduce((a, p) => a + Number(p.position.positionValue), 0)
        return { assetPositions: ps, marginSummary: { accountValue: String(d.usdc), totalMarginUsed: String(ntl / 5), totalNtlPos: String(ntl) }, withdrawable: String(Math.max(0, d.usdc - ntl / 5)), crossMaintenanceMarginUsed: '0' }
      }
      case 'spotClearinghouseState': return { balances: [...this.spot].map(([coin, total]) => ({ coin, token: coin === 'USDC' ? 0 : 150, total: String(total), hold: '0' })) }
      case 'frontendOpenOrders': return this.orders.filter((o) => this.dexOf(o.coin) === (b.dex ?? '')).map((o) => ({ ...o, origSz: o.sz, orderType: o.isTrigger ? 'Stop Market' : 'Limit', tif: o.isTrigger ? null : 'Gtc', triggerPx: '0', triggerCondition: 'N/A', isPositionTpsl: false, timestamp: 1 }))
      case 'userNonFundingLedgerUpdates': return this.ledger.has(b.user.toLowerCase()) ? [{ time: 1700000000000, delta: { type: 'send' } }] : []
    }
    throw new Error(`sim: info ${b.type}`)
  }

  exchange = async (body: any): Promise<unknown> => {
    this.sent.push(body)
    const { action: a, nonce, signature } = body
    const sig = (signature.r + signature.s.slice(2) + signature.v.toString(16)) as Hex
    const t = (HL_USER_SIGNED as any)[a.type]
    const signer = t
      ? await recoverTypedDataAddress({ domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: 0x66eee, verifyingContract: '0x0000000000000000000000000000000000000000' }, types: { [t.primaryType]: t.types }, primaryType: t.primaryType, message: a, signature: sig } as any)
      : await recoverTypedDataAddress({ domain: { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' }, types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] }, primaryType: 'Agent', message: { source: 'a', connectionId: actionHash(a, nonce) }, signature: sig })
    assert.equal(signer, this.signer, `${a.type} must be signed by the one-time account`)
    const ok = (data?: unknown) => ({ status: 'ok', response: data === undefined ? { type: 'default' } : { type: a.type, data } })
    switch (a.type) {
      case 'userSetAbstraction': this.abstraction = a.abstraction; return ok()
      case 'approveBuilderFee': this.builderFee = parseBuilderFeeRate(a.maxFeeRate); return ok()
      case 'updateLeverage': case 'scheduleCancel': case 'updateIsolatedMargin': return ok()
      case 'usdClassTransfer': {
        const x = Number(a.amount)
        if (a.toPerp) { this.spot.set('USDC', (this.spot.get('USDC') ?? 0) - x); this.perp[''].usdc += x } else { this.perp[''].usdc -= x; this.spot.set('USDC', (this.spot.get('USDC') ?? 0) + x) }
        return ok()
      }
      case 'sendAsset': this.perp[a.sourceDex].usdc -= Number(a.amount); this.perp[a.destinationDex].usdc += Number(a.amount); return ok()
      case 'cancel': return ok({ statuses: a.cancels.map((c: any) => { const i = this.orders.findIndex((o) => o.oid === c.o); if (i < 0) return { error: 'Order was never placed, already canceled, or filled.' }; this.orders.splice(i, 1); return 'success' }) })
      case 'batchModify': return ok({ statuses: a.modifies.map(() => ({ resting: { oid: ++this.oid } })) })
      case 'order': {
        if (a.grouping !== 'positionTpsl' && (!a.builder || a.builder.b !== BUILDER || a.builder.f !== 25)) return ok({ statuses: a.orders.map(() => ({ error: 'Builder fee has not been approved.' })) })
        return ok({ statuses: a.orders.map((o: any, i: number) => this.fill(o, i > 0 && a.grouping === 'normalTpsl')) })
      }
    }
    throw new Error(`sim: action ${a.type}`)
  }

  fill(o: any, child: boolean) {
    const m = this.m.asset(o.a)!
    if (child || 't' in o && 'trigger' in o.t) { this.orders.push({ coin: m.coin, oid: ++this.oid, side: o.b ? 'B' : 'A', limitPx: o.p, sz: o.s, reduceOnly: o.r, isTrigger: true }); return 'waitingForTrigger' }
    const sz = Number(o.s), px = this.mid(m.coin)
    if (o.t.limit.tif !== 'Ioc') { this.orders.push({ coin: m.coin, oid: ++this.oid, side: o.b ? 'B' : 'A', limitPx: o.p, sz: o.s, reduceOnly: o.r, isTrigger: false }); return { resting: { oid: this.oid } } }
    if (o.r && this.failReduceOnly) return { error: 'Reduce only order would increase position.' }
    if (m.kind === 'spot') {
      const base = m.base!
      this.spot.set(base, (this.spot.get(base) ?? 0) + (o.b ? sz : -sz))
      if (this.spot.get(base) === 0) this.spot.delete(base)
      this.spot.set('USDC', (this.spot.get('USDC') ?? 0) + (o.b ? -sz * px : sz * px))
    } else {
      const d = this.perp[m.dex]
      const p = d.positions.get(m.coin) ?? { szi: 0, entryPx: px }
      p.szi = Number((p.szi + (o.b ? sz : -sz)).toFixed(8))
      if (p.szi === 0) d.positions.delete(m.coin)
      else d.positions.set(m.coin, p)
    }
    return { filled: { totalSz: o.s, avgPx: String(px), oid: ++this.oid } }
  }
}

async function setupSim(o: { cap?: number; account?: ReturnType<typeof privateKeyToAccount> } = {}) {
  const { m } = await markets()
  const account = o.account ?? privateKeyToAccount(('0x' + '42'.repeat(32)) as Hex)
  const sim = new Sim(m, account.address)
  const { f, calls } = mockFetch(sim.info, sim.exchange as any)
  const client = new HyperliquidClient({ api: 'https://proxy.test', fetch: f })
  const t = new HlTrader({ client, account, markets: m, builder: { address: BUILDER }, notionalCapUsd: o.cap })
  return { sim, t, calls, m, account }
}

test('setup: standard account mode + builder fee approval, signed by the account, idempotent', async () => {
  const { sim, t } = await setupSim()
  const r = await t.setup()
  assert.deepEqual(r, { abstraction: 'disabled', builderFeeTenthsBps: 25, actions: ['userSetAbstraction', 'approveBuilderFee'] })
  const [abs, fee] = sim.sent.map((b) => b.action)
  assert.deepEqual(abs, { type: 'userSetAbstraction', user: t.address.toLowerCase(), abstraction: 'disabled', nonce: abs.nonce, signatureChainId: '0x66eee', hyperliquidChain: 'Mainnet' })
  assert.deepEqual([fee.type, fee.maxFeeRate, fee.builder], ['approveBuilderFee', '0.025%', BUILDER])
  assert.deepEqual((await t.setup()).actions, [], 'nothing to do the second time')
  assert.equal(sim.sent.length, 2)
})

test('market order: IOC at mid ± slippage, rounded, builder fee attached, TP/SL as normalTpsl children', async () => {
  const { sim, t } = await setupSim()
  sim.perp[''].usdc = 1000
  const r = await t.order({ coin: 'ETH', side: 'buy', size: 0.01234, type: 'market', tp: { triggerPx: 3500 }, sl: { triggerPx: 2900, limitPx: 2890 } })
  assert.equal(r.entry.status, 'filled')
  assert.deepEqual([r.tp, r.sl], [{ status: 'waiting', detail: 'waitingForTrigger' }, { status: 'waiting', detail: 'waitingForTrigger' }])
  same(sim.sent[0].action, {
    type: 'order',
    orders: [
      { a: 1, b: true, p: '3202.8', s: '0.0123', r: false, t: { limit: { tif: 'Ioc' } } },
      { a: 1, b: false, p: '3325', s: '0.0123', r: true, t: { trigger: { isMarket: true, triggerPx: '3500', tpsl: 'tp' } } },
      { a: 1, b: false, p: '2890', s: '0.0123', r: true, t: { trigger: { isMarket: false, triggerPx: '2900', tpsl: 'sl' } } },
    ],
    grouping: 'normalTpsl', builder: { b: BUILDER, f: 25 },
  })
  assert.equal(sim.sent[0].vaultAddress, null)
  const pos = await t.positions()
  assert.deepEqual(pos.map((p) => [p.coin, p.side, p.size]), [['ETH', 'long', 0.0123]])
  assert.equal(pos[0].fundingSinceOpen, 0.5)
})

test('HIP-3 and spot orders use their asset ids and dex mids; leverage rules; modify; cancelAll across dexes', async () => {
  const { sim, t, calls } = await setupSim()
  sim.perp.xyz.usdc = 500
  await t.order({ coin: 'xyz:TSLA', side: 'sell', size: 0.1, type: 'market' })
  assert.equal(sim.sent.at(-1).action.orders[0].a, 110001)
  assert.equal(sim.sent.at(-1).action.orders[0].p, '392.3', '412.945 * 0.95, 5 significant figures')
  assert.ok(calls.some((c) => c.body.type === 'allMids' && c.body.dex === 'xyz'))
  assert.deepEqual([...t.dexes], ['xyz'])
  await t.limitOrder('HYPE/USDC', 'buy', 1, 60, { tif: 'Alo' })
  same(sim.sent.at(-1).action.orders[0], { a: 10107, b: true, p: '60', s: '1', r: false, t: { limit: { tif: 'Alo' } } })
  await t.limitOrder('BTC', 'buy', 0.001, 90000)
  const open = await t.openOrders()
  assert.deepEqual(open.map((o) => o.coin).sort(), ['@107', 'BTC'])
  await t.modify(open.find((o) => o.coin === 'BTC')!.oid, { coin: 'BTC', side: 'buy', size: 0.001, price: 91000.4 })
  same(sim.sent.at(-1).action, { type: 'batchModify', modifies: [{ oid: open.find((o) => o.coin === 'BTC')!.oid, order: { a: 0, b: true, p: '91000', s: '0.001', r: false, t: { limit: { tif: 'Gtc' } } } }] })
  await t.cancelAll()
  same(sim.sent.at(-1).action.cancels.map((c: any) => c.a).sort(), [0, 10107])
  assert.equal(await t.cancelAll(), null)

  await assert.rejects(t.setLeverage('ETH', 26), /1-25/)
  await assert.rejects(t.setLeverage('ETH', 2.5), /integer/)
  await t.setLeverage('xyz:TSLA', 10, 'isolated')
  same(sim.sent.at(-1).action, { type: 'updateLeverage', asset: 110001, isCross: false, leverage: 10 })
  const iso: HlMarket = { ...t.markets.get('ETH'), coin: 'ISO', name: 'ISO', assetId: 222, marginMode: 'noCross', isolatedOnly: true }
  const t2 = new HlTrader({ client: t.client, account: t.account, markets: new HlMarkets([...t.markets.list, iso], t.markets.dexes, t.markets.spotTokens), builder: null })
  await assert.rejects(t2.setLeverage('ISO', 3, 'cross'), /isolated-only/)
  await t.updateIsolatedMargin('xyz:TSLA', -12.5)
  same(sim.sent.at(-1).action, { type: 'updateIsolatedMargin', asset: 110001, isBuy: true, ntli: -12500000 })
})

test('guards: $10 minimum, notional cap per account (reduce-only and position-reducing orders pass)', async () => {
  const { sim, t } = await setupSim({ cap: 5000 })
  sim.perp[''].usdc = 2000
  sim.perp[''].positions.set('BTC', { szi: 0.05, entryPx: 95000 }) // $4,850 at 97,000.5
  const before = sim.sent.length
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.001, type: 'market' }), /\$10 minimum/)
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.1, type: 'market' }), (e: unknown) => e instanceof NotionalCapError && e.capUsd === 5000 && e.addedUsd > 300)
  await assert.rejects(t.order({ coin: 'HYPE/USDC', side: 'buy', size: 5, type: 'market' }), NotionalCapError)
  assert.equal(sim.sent.length, before, 'refused orders are never signed or sent')
  await t.order({ coin: 'BTC', side: 'sell', size: 0.01, type: 'market' }) // reduces the long: adds no exposure
  await t.order({ coin: 'ETH', side: 'buy', size: 0.03, type: 'market' }) // $91.5 fits now (BTC $3,880)
  await t.closePosition('BTC')
  assert.equal(sim.sent.at(-1).action.orders[0].r, true)
  sim.perp[''].positions.set('BTC', { szi: 1, entryPx: 95000 }) // far above the cap (e.g. price moved)
  await t.order({ coin: 'BTC', side: 'sell', size: 0.5, type: 'market', reduceOnly: true })
  const s = await t.summary()
  assert.ok(s.exposureUsd > 5000)
  const unlimited = new HlTrader({ client: t.client, account: t.account, markets: t.markets, builder: { address: BUILDER }, notionalCapUsd: Infinity })
  await unlimited.order({ coin: 'ETH', side: 'buy', size: 1, type: 'market' })
})

test('summary: perps of every used dex + spot valued at mids + open orders; collateral moves', async () => {
  const { sim, t } = await setupSim()
  sim.perp[''].usdc = 300
  sim.spot.set('USDC', 50).set('HYPE', 2)
  await t.moveCollateral('', 'xyz', 100)
  const mv = sim.sent.at(-1).action
  assert.deepEqual([mv.type, mv.sourceDex, mv.destinationDex, mv.token, mv.amount, mv.destination, mv.fromSubAccount], ['sendAsset', '', 'xyz', 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054', '100', t.address.toLowerCase(), ''])
  await t.order({ coin: 'xyz:NVDA', side: 'buy', size: 1, type: 'market' })
  await t.limitOrder('ETH', 'buy', 0.01, 3000)
  const s = await t.summary()
  assert.deepEqual(s.perps.map((p) => [p.dex, p.accountValue]), [['', 200], ['xyz', 100]])
  assert.equal(s.perps[1].positions[0].name, 'NVDA')
  assert.ok(Math.abs(s.spot.find((b) => b.coin === 'HYPE')!.usdValue - 128.816) < 1e-6)
  assert.ok(Math.abs(s.accountValueUsd - (300 + 50 + 128.816)) < 1e-6)
  assert.ok(Math.abs(s.exposureUsd - (151.105 + 128.816 + 30)) < 1e-6)
  await t.usdClassTransfer(50, true)
  same(sim.sent.at(-1).action, { type: 'usdClassTransfer', amount: '50', toPerp: true, nonce: sim.sent.at(-1).action.nonce, signatureChainId: '0x66eee', hyperliquidChain: 'Mainnet' })
  const risk = await t.liquidationRisk()
  assert.equal(risk.length, 1)
})

// ------------------------------------------------------------------ a lying proxy (security review M-6)

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
/** fixture answers with main-dex universe entries i and j swapped (names and contexts) */
const swapped = (i: number, j: number) => {
  const main = clone(M.main)
  ;[main[0].universe[i], main[0].universe[j]] = [main[0].universe[j], main[0].universe[i]]
  ;[main[1][i], main[1][j]] = [main[1][j], main[1][i]]
  return main
}
async function marketsFrom(info: Handler, o: { testnet?: boolean; previous?: HlMarkets } = {}) {
  const { f } = mockFetch(info)
  return loadMarkets(new HyperliquidClient({ api: 'https://proxy.test', fetch: f, testnet: o.testnet }), { dexes: ['xyz'], previous: o.previous })
}

test('M-6 pins: the shipped mainnet asset ids match real data; a reordered or relabelled universe is refused', async () => {
  const { m } = await markets()
  for (const p of HL_PINNED_MARKETS.mainnet) {
    const x = m.find(p.coin)
    if (x) assert.deepEqual([x.assetId, x.name], [p.assetId, p.name], p.coin)
  }
  assert.ok(HL_PINNED_MARKETS.mainnet.some((p) => p.coin === 'HYPE' && p.assetId === 159))
  assert.deepEqual(HL_PINNED_MARKETS.testnet, [], 'testnet ids differ: nothing pinned')
  // "ETH" served at index 0: an ETH order would be signed for asset 0 (BTC)
  const lie = (b: any) => (b.type === 'metaAndAssetCtxs' && !b.dex ? swapped(0, 1) : marketInfo(b))
  await assert.rejects(marketsFrom(lie), (e: unknown) => e instanceof HlMarketPinError && /(ETH has asset id 0, pinned 1|BTC has asset id 1, pinned 0)/.test((e as Error).message))
  // spot pair @107 relabelled: the pair's base token swapped to PURR
  const relabel = (b: any) => {
    if (b.type !== 'spotMetaAndAssetCtxs') return marketInfo(b)
    const sp = clone(M.spot)
    sp[0].universe.find((u: any) => u.name === '@107').tokens[0] = 1
    return sp
  }
  await assert.rejects(marketsFrom(relabel), /@107 is shown as "PURR\/USDC", pinned "HYPE\/USDC"/)
  // testnet: no shipped pins, the same answer loads
  assert.equal((await marketsFrom(lie, { testnet: true })).get('ETH').assetId, 0)
})

test('M-6 pins: an unpinned coin may not change its asset id between loads (previous load / trader first sight)', async () => {
  const first = await marketsFrom(marketInfo)
  assert.equal(first.get('MATIC').assetId, 3)
  const moved = (b: any) => (b.type === 'metaAndAssetCtxs' && !b.dex ? swapped(3, 20) : marketInfo(b)) // MATIC <-> RNDR, both unpinned
  assert.equal((await marketsFrom(moved)).get('MATIC').assetId, 20, 'without history the swap is invisible')
  await assert.rejects(marketsFrom(moved, { previous: first }), /(MATIC|RNDR) changed asset id/)
  await assert.rejects(marketsFrom(moved, { testnet: true, previous: first }), HlMarketPinError, 'first-sight pinning also on testnet')

  // the trader remembers what it signed for: a later market list that moves a coin is refused before signing
  const { sim, t, m } = await setupSim()
  const listing = (assetId: number) => new HlMarkets([...m.list, { ...m.get('ETH'), coin: 'NEWC', name: 'NEWC', assetId }], m.dexes, m.spotTokens)
  ;(t as any).markets = listing(300) // a coin listed after the SDK shipped: not pinned
  await t.setLeverage('NEWC', 3)
  assert.equal(sim.sent.at(-1).action.asset, 300)
  ;(t as any).markets = listing(301)
  const before = sim.sent.length
  await assert.rejects(t.setLeverage('NEWC', 3), /NEWC changed asset id 300 -> 301/)
  await assert.rejects(t.limitOrder('NEWC', 'buy', 1, 1000), HlMarketPinError)
  await assert.rejects(t.cancel('NEWC', 1), HlMarketPinError)
  assert.equal(sim.sent.length, before, 'nothing signed')
})

test('M-6 price: market orders are refused when the mid is > 5% from markPx or oraclePx; the fresh universe must still name the coin', async () => {
  const { sim, t } = await setupSim()
  sim.perp[''].usdc = 2000
  sim.spot.set('HYPE', 1)
  const eth = sim.mid('ETH')
  const before = sim.sent.length
  sim.marks.ETH = { markPx: String(eth * 1.06) } // mid 6% below the mark
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' }), (e: unknown) => e instanceof HlPriceCheckError && /mark price/.test((e as Error).message))
  await assert.rejects(t.checkedMid('ETH'), HlPriceCheckError)
  sim.marks.ETH = { oraclePx: String(eth * 0.94) }
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' }), /oracle price/)
  sim.marks = {}
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market', refPx: eth * 2 }), HlPriceCheckError, 'a caller reference is checked too')
  // the spot context has no oracle: mark only
  sim.marks['@107'] = { markPx: String(sim.mid('@107') * 1.1) }
  await assert.rejects(t.order({ coin: 'HYPE/USDC', side: 'sell', size: 1, type: 'market', reduceOnly: true }), HlPriceCheckError)
  assert.equal(sim.sent.length, before, 'nothing signed')
  sim.marks = { ETH: { markPx: String(eth * 1.04), oraclePx: String(eth * 0.96) } } // within 5%
  assert.equal(await t.checkedMid('ETH'), eth)
  assert.equal((await t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' })).entry.status, 'filled')
  sim.marks.ETH = { markPx: String(eth * 2) }
  assert.equal((await t.limitOrder('ETH', 'buy', 0.01, eth * 0.5)).entry.status, 'resting', 'limit orders use the user\'s price, no mid')
  // a context answer whose universe no longer names the coin at its index
  sim.marks = {}
  sim.lie = (b, r) => (b.type === 'metaAndAssetCtxs' && !b.dex ? swapped(1, 2) : r)
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' }), /asset id 1 is "ATOM" now, not ETH/)
  sim.lie = (b, r) => { if (b.type === 'metaAndAssetCtxs' && !b.dex) r[1][1].markPx = null; return r }
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' }), /no mark price/)
  sim.lie = undefined
  const lax = new HlTrader({ client: t.client, account: t.account, markets: t.markets, builder: { address: BUILDER }, maxPriceDeviation: Infinity })
  sim.marks.ETH = { markPx: String(eth * 3) }
  assert.equal((await lax.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' })).entry.status, 'filled', 'Infinity disables the check')
})

test('M-6 summary: the cap is never checked against absurd account data', async () => {
  const { sim, t, m } = await setupSim({ cap: 5000 })
  sim.perp[''].usdc = 2000
  sim.perp[''].positions.set('BTC', { szi: 0.05, entryPx: 95000 })
  const good = await t.summary()
  assert.doesNotThrow(() => assertSaneSummary(good, m))
  const bad = (f: (s: HlAccountSummary) => void, re: RegExp) => {
    const s = clone(good)
    f(s)
    assert.throws(() => assertSaneSummary(s, m), (e: unknown) => e instanceof HlSummaryError && re.test((e as Error).message), re.source)
  }
  bad((s) => { s.exposureUsd = -1 }, /exposure is negative/)
  bad((s) => { s.exposureUsd = NaN }, /exposure is not a finite/)
  bad((s) => { s.accountValueUsd = Infinity }, /account value is not a finite/)
  bad((s) => { s.exposureUsd = 1 }, /below positions/)
  bad((s) => { s.perps[0].withdrawable = 1e9 }, /withdrawable exceeds/)
  bad((s) => { s.perps[0].marginUsed = -5 }, /margin used is negative/)
  bad((s) => { s.perps[0].positions[0].size = 5 }, /does not match its signed size/)
  bad((s) => { s.perps[0].positions[0].side = 'short' }, /side does not match/)
  bad((s) => { s.perps[0].notional = 1 }, /notional 1 does not match/)
  bad((s) => { const p = s.perps[0].positions[0]; p.positionValue /= 10; s.perps[0].notional /= 10; s.perpNotionalUsd /= 10; s.exposureUsd /= 10 }, /valued at .* mark/)
  bad((s) => { s.perpNotionalUsd = 0 }, /perp notional does not match/)
  bad((s) => { s.spot.push({ coin: 'HYPE', tokenIndex: 150, total: 10, hold: 11, usdValue: 644 }) }, /more on hold/)
  bad((s) => { s.spot.push({ coin: 'HYPE', tokenIndex: 150, total: 100, hold: 0, usdValue: 1 }) }, /spot balance HYPE is valued/)
  bad((s) => { s.openOrders.push({ ...({} as any), oid: 7, size: -1, limitPx: 1 }) }, /open order 7 size is negative/)

  // through the proxy: a BTC position reported at 1 % of its value would slip under the cap -> refused
  const before = sim.sent.length
  sim.lie = (b, r) => {
    if (b.type !== 'clearinghouseState' || b.dex) return r
    for (const p of r.assetPositions) p.position.positionValue = String(Number(p.position.positionValue) / 100)
    r.marginSummary.totalNtlPos = String(Number(r.marginSummary.totalNtlPos) / 100)
    return r
  }
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.2, type: 'market' }), HlSummaryError)
  sim.lie = (b, r) => { if (b.type === 'clearinghouseState' && !b.dex) r.withdrawable = '-3'; return r }
  await assert.rejects(t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' }), /withdrawable is negative/)
  assert.equal(sim.sent.length, before, 'nothing signed')
  sim.lie = undefined
  await t.order({ coin: 'ETH', side: 'buy', size: 0.01, type: 'market' })
  await t.order({ coin: 'BTC', side: 'sell', size: 0.01, type: 'market', reduceOnly: true }) // reduce-only: no cap, no summary
})

// ------------------------------------------------------------------ rotation + close and return

const keys = new SottoKeys(new TextEncoder().encode('hl-trading-test'.padEnd(32, '_')))

test('account book: per-session reuses, per-position rotates, JSON round trip, keys re-derived from the seed', () => {
  const b = new HlAccountBook(keys)
  const a = b.forTrade(), a2 = b.forTrade()
  assert.equal(a.record.index, 0)
  assert.ok(a.isNew && !a2.isNew && a2.record.index === 0)
  assert.equal(a.account.address, perpsAccount(keys, 0).address)
  b.mode = 'perPosition'
  const p1 = b.forTrade({ label: 'ETH' }), p2 = b.forTrade({ label: 'BTC' })
  assert.deepEqual([p1.record.index, p2.record.index, p1.record.purpose], [1, 2, 'position'])
  assert.equal(b.forTrade({ reuse: 1 }).record.index, 1)
  b.noteDexes(1, ['xyz', '', 'xyz'])
  b.markReturned(2)
  assert.throws(() => b.forTrade({ reuse: 2 }), /not open/)
  const json = JSON.parse(JSON.stringify(b.toJSON()))
  assert.ok(!JSON.stringify(json).match(/privateKey|0x[0-9a-f]{64}/i), 'no keys in the stored state')
  const r = new HlAccountBook(keys, json)
  assert.deepEqual([r.mode, r.open().map((x) => x.index), r.record(1)!.dexes], ['perPosition', [0, 1], ['xyz']])
  assert.equal(r.forTrade().record.index, 3)
})

test('account book: recovery from the seed scans until the gap limit', async () => {
  const used = new Set([0, 2, 5].map((i) => perpsAccount(keys, i).address.toLowerCase()))
  const funded = perpsAccount(keys, 5).address.toLowerCase()
  const { f, calls } = mockFetch((b) => {
    if (b.type === 'userNonFundingLedgerUpdates') return used.has(b.user.toLowerCase()) ? [{ time: 1, delta: {} }] : []
    if (b.type === 'clearinghouseState') return { marginSummary: { accountValue: b.user.toLowerCase() === funded ? '12.5' : '0' } }
    if (b.type === 'spotClearinghouseState') return { balances: [] }
  })
  const book = await HlAccountBook.recover(new HyperliquidClient({ api: 'https://proxy.test', fetch: f }), keys, { gapLimit: 3 })
  assert.deepEqual(book.all().map((a) => [a.index, a.state]), [[0, 'returned'], [2, 'returned'], [5, 'open']])
  assert.equal(book.toJSON().nextIndex, 6)
  assert.equal(calls.filter((c) => c.body.type === 'userNonFundingLedgerUpdates').length, 9, 'indexes 0..8 (3 misses after #5)')
})

test('closeAndReturn: cancel, close perps on all dexes, sell spot, pull HIP-3 collateral, gather USDC, then the money-path hook', async () => {
  const book = new HlAccountBook(keys)
  const { record, account } = book.forTrade()
  const { sim, t } = await setupSim({ account })
  sim.perp[''].usdc = 400
  sim.spot.set('USDC', 20).set('HYPE', 1).set('PURR', 10) // PURR worth $0.72: dust
  sim.perp[''].positions.set('ETH', { szi: -0.1, entryPx: 3100 })
  await t.moveCollateral('', 'xyz', 100)
  sim.perp.xyz.positions.set('xyz:TSLA', { szi: 0.2, entryPx: 400 })
  await t.limitOrder('BTC', 'buy', 0.001, 80000)
  const calls: any[] = []
  const hook: MoneyPathHook = { returnToVault: async (a) => { calls.push(a); return 'withdraw-id' } }
  const r = await closeAndReturn(t, hook, { book, index: record.index })
  assert.equal(r.flat, true)
  assert.equal(r.cancelled, 1)
  assert.deepEqual(r.closed.map((c) => c.coin).sort(), ['ETH', 'xyz:TSLA'])
  assert.deepEqual(r.sold.map((c) => c.coin), ['HYPE'])
  assert.deepEqual(r.leftovers.map((l) => [l.coin, l.reason]), [['PURR', 'below the $10 minimum']])
  assert.ok(r.moved.some((x) => x.startsWith('xyz->perp')) && r.moved.some((x) => x.startsWith('spot->perp')))
  assert.equal(sim.perp.xyz.usdc, 0)
  assert.equal(calls.length, 1)
  assert.deepEqual([calls[0].index, calls[0].address, calls[0].balance, calls[0].account.address], [0, account.address, 'perp', account.address])
  assert.equal(calls[0].usdc, usdAmount(sim.perp[''].usdc))
  assert.equal(r.returned, 'withdraw-id')
  assert.equal(book.record(0)!.state, 'returned')
  assert.deepEqual(book.record(0)!.dexes, ['xyz'])
})

test('closeAndReturn: a position that cannot be closed keeps the account open and never calls the hook', async () => {
  const book = new HlAccountBook(keys)
  const { record, account } = book.forTrade()
  const { sim, t } = await setupSim({ account })
  sim.perp[''].usdc = 100
  sim.perp[''].positions.set('ETH', { szi: 0.1, entryPx: 3000 })
  sim.failReduceOnly = true
  let called = false
  await assert.rejects(closeAndReturn(t, { returnToVault: async () => { called = true } }, { book, index: record.index, rounds: 2 }), /not flat.*ETH/)
  assert.equal(called, false)
  assert.equal(book.record(0)!.state, 'open')
})

test('trading and the money path use the same one-time account for the same index', async () => {
  const { HlAccountBook, perpsAccount, SottoKeys } = await import('../src')
  const keys = new SottoKeys(new Uint8Array(32).fill(7))
  const book = new HlAccountBook(keys)
  for (const i of [0, 1, 5]) assert.equal(book.account(i).address, perpsAccount(keys, i).address)
})
