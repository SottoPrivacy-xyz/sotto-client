/**
 * DEV BUILDS ONLY (dist/mock.html): the wallet screens on mock data, for design review and screenshots in a plain
 * browser tab. Replaces `chrome.*` with a stub that answers the popup's `{ ui, args }` messages from the tables below.
 * No keys, no network. Never packaged in release builds (build.ts builds it only with --dev / --live).
 */
import { toWire } from '../shared/json'
import { catalogFor, hlPickerTokens, swapSections, type HlRowLike } from '@sotto/wallet-core/tokenCatalog'
import { buildPortfolio, priceBook } from '@sotto/wallet-core/portfolio'
import { planHlSpotBuy } from '@sotto/wallet-core/hlSpot'
import deployment from '../../../../packages/client/deployments/99901.json'
import { applyAction, emptyProgress, rewardStatus } from '@sotto/wallet-core/rewards'
import { addContact, contactKind, removeContact, renameContact, sortContacts, type Contact } from '@sotto/wallet-core/contacts'

const D = deployment as Record<string, unknown>
const params = new URLSearchParams(location.search)
const locked = params.get('state') === 'locked'
const fresh = params.get('state') === 'empty'
const cat = catalogFor(99901, D)
const PRIV = 'sotto1444c65ee2ddd43e3c6391a4ada92ca5c436eeef70caba82c640d16479366bcb48b208f5df061159b5bebe82b32ac2e6967752e894892a94e652bff08e647c72eac0f58fc9c6f836b1a20d9ffb83a817eb6d22ed7375d98f96ff401036237ae94'
const PUB = '0x8a3F6b1C2d4E5f60718293a4B5c6D7e8F9012c4E'
const WHYPE = String(D.WHYPE).toLowerCase() as `0x${string}`
const USDC = String(D.USDC).toLowerCase() as `0x${string}`
const UBTC = '0xe9c29585eae4b9a55b02a9605aea892b40d972e8'
const MEMES = [
  { address: '0x6f1a7c0e5b1d0e2f9a1b2c3d4e5f6a7b8c9d0e1f', symbol: 'PURR', name: 'Purr', priceUsd: 0.1842, change24hPct: 12.4 },
  { address: '0x7a2b8d1f6c2e1f3a0b2c3d4e5f6a7b8c9d0e1f2a', symbol: 'HFUN', name: 'Hypurr Fun', priceUsd: 0.0731, change24hPct: -4.1 },
  { address: '0x8b3c9e2a7d3f2a4b1c3d4e5f6a7b8c9d0e1f2a3b', symbol: 'GLUE', name: 'Glue', priceUsd: 0.0029, change24hPct: 38.9 },
  { address: '0x9c4dAf3b8e4a3b5c2d4e5f6a7b8c9d0e1f2a3b4c', symbol: 'ELYS', name: 'Elysian Cat', priceUsd: 0.00041, change24hPct: -11.2 },
]
const perp = (coin: string, px: number, chg: number, vol: number, max: number, dex = ''): HlRowLike & any => ({
  coin, name: coin, kind: 'perp', category: dex ? 'hip3' : 'perp', dex, collateral: 'USDC', markPx: px, midPx: px, changePct: chg,
  dayVolumeUsd: vol, openInterestUsd: vol / 3, funding: 0.0000125, maxLeverage: max, isolatedOnly: !!dex, szDecimals: 4, pxDecimals: 2,
})
const spot = (coin: string, base: string, px: number, chg: number, vol: number): HlRowLike & any => ({
  coin, name: `${base}/USDC`, kind: 'spot', category: 'spot', dex: '', collateral: 'USDC', markPx: px, midPx: px, changePct: chg, dayVolumeUsd: vol, base,
  openInterestUsd: 0, funding: 0, maxLeverage: 1, isolatedOnly: false, szDecimals: 2, pxDecimals: 4,
})
const ROWS = [
  perp('BTC', 91_284.5, -1.82, 2.1e9, 40), perp('ETH', 3_142.7, 0.94, 1.2e9, 25), perp('HYPE', 41.36, 5.12, 8.4e8, 10), perp('SOL', 182.44, 2.31, 4.1e8, 20),
  perp('XRP', 2.214, -0.42, 1.9e8, 20), perp('DOGE', 0.3172, 3.9, 1.1e8, 10),
  perp('xyz:TSLA', 412.1, 1.94, 3.1e8, 10, 'xyz'), perp('xyz:NVDA', 151.8, -0.71, 2.2e8, 10, 'xyz'), perp('xyz:SPY', 741.2, 0.33, 9e7, 20, 'xyz'),
  spot('@107', 'HYPE', 41.38, 5.08, 5.2e8), spot('@142', 'UBTC', 91_290, -1.8, 9.1e7), spot('@151', 'UETH', 3_141, 0.9, 4.4e7),
  spot('@1', 'PURR', 0.1838, 12.1, 2.9e7), spot('@166', 'USDT0', 1.0002, 0.01, 1.1e8),
]
const prices = priceBook({ catalog: cat, hl: ROWS, memes: MEMES, deployment: D })
const e = (n: number, d: number) => BigInt(Math.round(n * 1e6)) * 10n ** BigInt(d - 6)
const portfolio = () => {
  const p = buildPortfolio({
    catalog: cat, prices,
    publicBalances: fresh ? [] : [
      { token: 'native', symbol: 'HYPE', decimals: 18, balance: e(1.8204, 18) },
      { token: USDC, symbol: 'USDC', decimals: 6, balance: 42_500_000n },
    ],
    privateBalances: fresh ? [] : [
      { token: WHYPE, symbol: 'WHYPE', decimals: 18, balance: e(24.5, 18) },
      { token: USDC, symbol: 'USDC', decimals: 6, balance: 1_250_000_000n },
      { token: UBTC as `0x${string}`, symbol: 'UBTC', decimals: 8, balance: 412_000n },
      { token: MEMES[0].address as `0x${string}`, symbol: 'PURR', decimals: 18, balance: e(18_400, 18) },
    ],
  })
  return { ...p, private: { ok: true, syncedAt: Date.now() - 42_000 } }
}

const positions = [
  { coin: 'BTC', dex: '', name: 'BTC', side: 'long', size: 0.0055, szi: 0.0055, entryPx: 89_910, positionValue: 502.06, unrealizedPnl: 7.56, returnOnEquity: 0.0753, liquidationPx: 74_120, leverage: 5, leverageType: 'cross', marginUsed: 100.4 },
  { coin: 'HYPE', dex: '', name: 'HYPE', side: 'short', size: 6, szi: -6, entryPx: 40.1, positionValue: 248.16, unrealizedPnl: -7.56, returnOnEquity: -0.152, liquidationPx: 47.9, leverage: 5, leverageType: 'cross', marginUsed: 49.6 },
]
const perpsStatus = {
  available: true, funding: { ok: true }, publicNote: '', builder: '0xdF23163Ba1BD39c49cfe2D2635347c1E84914C77', builderFeePct: '0.025', notionalCapUsd: 5000,
  accountCap: '5000', nominals: ['100', '500', '1000', '5000'],
  active: fresh ? null : { index: 2, address: '0x3c51a07d9F8e1B2c4D5e6F708192a3B4c5D6e7F8', openedAt: Date.now() - 86_400_000, funded: '500', headroom: '4500', dexes: [] },
  nextIndex: 3, others: [],
  summary: fresh ? null : { accountValueUsd: 512.3, unrealizedPnl: 0, exposureUsd: 750.2, perps: [{ dex: '', accountValue: 512.3, withdrawable: 362.3, marginUsed: 150, positions }], spot: [{ coin: 'USDC', total: 0, hold: 0, usdValue: 0 }], openOrders: [] },
  jobs: [],
}
const now = Date.now()
const activity = [
  { at: now - 9 * 60_000, kind: 'swap', title: 'Swapped USDC → WHYPE', detail: 'via KyberSwap', amount: '+4.81 WHYPE', status: 'confirmed', private: true },
  { at: now - 2 * 3600_000, kind: 'perpsOrder', title: 'Long BTC 5x', detail: 'Hyperliquid', amount: '$502.06', status: 'confirmed' },
  { at: now - 3 * 3600_000, kind: 'perpsFund', title: 'Added funds to trading', detail: 'Hyperliquid account #2', amount: '-500 USDC', status: 'confirmed', private: true },
  { at: now - 26 * 3600_000, kind: 'send', title: 'Sent privately', detail: 'to @mira', amount: '-120 USDC', status: 'confirmed', private: true },
  { at: now - 27 * 3600_000, kind: 'shield', title: 'Made private', detail: 'from Account 1', amount: '+2,000 USDC', status: 'confirmed' },
  { at: now - 50 * 3600_000, kind: 'bridge', title: 'Sent to HyperEVM', detail: 'to 0x91c4…7a2e', amount: '-250 USDC', status: 'pending', private: true },
]

const ord = (o: any) => ({
  label: null, paySymbol: 'WHYPE', side: 'buy', createdAt: now - 3600_000, updatedAt: now - 60_000, expiresAt: null, lastPrice: null, lastCheckedAt: null,
  peak: null, next: null, armed: false, partsLeft: null, fills: [], failures: 0, lastError: null, canPause: o.status === 'active', canResume: o.status === 'paused',
  canCancel: o.status === 'active' || o.status === 'paused', ...o,
})
const HASH = '0x5f2c9a1e7b3d4c6a8e0f1b2d3c4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4'
const ORDERS = {
  open: [
    ord({ id: 'ord-a1', kind: 'exit', status: 'active', token: MEMES[0].address, symbol: 'PURR', line: 'TP 0.0089 · SL 0.0031 · trail 15 % · sell 100 %', side: 'sell', lastPrice: 0.004453, lastCheckedAt: now - 4_000, peak: 0.00471 }),
    ord({ id: 'ord-b2', kind: 'dca', status: 'active', token: MEMES[1].address, symbol: 'HFUN', line: 'DCA 0.5 WHYPE × 10 · 3/10 done', next: now + 5 * 3600_000, partsLeft: 7,
      fills: [{ at: now - 26 * 3600_000, hash: HASH, reason: 'slot', amount: '0.5 WHYPE', price: 0.00178 }, { at: now - 2 * 3600_000, hash: HASH, reason: 'slot', amount: '0.5 WHYPE', price: 0.00176 }] }),
    ord({ id: 'ord-c3', kind: 'limit-buy', status: 'paused', token: MEMES[2].address, symbol: 'GLUE', line: 'Buy 2 WHYPE at ≤ 0.00006', lastPrice: 0.0000701, lastCheckedAt: now - 3600_000 }),
  ],
  closed: [
    ord({ id: 'ord-d4', kind: 'withdraw-waves', status: 'done', token: USDC, symbol: 'USDC', paySymbol: null, side: 'sell', line: 'Withdraw 600 USDC in 3 waves · 3/3 done',
      fills: [{ at: now - 50 * 3600_000, hash: HASH, reason: 'wave', amount: '205 USDC', price: null }] }),
  ],
}

const status = () => ({
  brand: { name: 'Sotto' }, hasVault: true, unlocked: !locked, ...(locked ? { ordersPaused: 2 } : {}), settings: { autoLockMinutes: 20, openIn: 'popup', lockOnScreenLock: false },
  chainId: 99901, networks: [{ chainId: 99901, name: 'Elysium', testnet: false }, { chainId: 99902, name: 'Elysium Testnet', testnet: true }], pending: 0,
  accounts: [
    { index: 0, name: 'Account 1', address: PUB, privateAddress: PRIV },
    { index: 1, name: 'Trading', address: '0x51D2c9aE04b7F3e6A1c8D9e0F1a2B3c4D5e6F7a8', privateAddress: 'sotto1a191561849f0fb24e1631f3651b657d5c3a77c25d93b264d57ba19f5ce837de9ef7ec79cd0675e62a55e381aabf4862d694f3727aed77fb383ef7dd593676674afcc20149bb87a742121893f85345c073dd62436575914ca91023391cdfac011' },
  ],
  selected: 0, privateAddress: PRIV, privateLink: `sotto:${PRIV}`, pqKeyStatus: 'published', walletName: 'Main wallet',
  network: { chainId: 99901, name: 'Elysium', explorer: 'https://explorer.elysium.network', currency: { symbol: 'HYPE', decimals: 18 }, tokens: [] },
  private: { ok: true, indexerUrl: location.origin, relayerUrl: 'https://relayer.sottoprivacy.xyz' }, // the screenshot server proxies logos like the indexer
  perps: { hlProxyUrl: 'https://hl.sottoprivacy.xyz', keeperUrl: 'https://bridge.sottoprivacy.xyz' }, prover: 'in-worker',
})

// the address book (shape checks only here; the background checks addresses with the client library)
let contacts: Contact[] = fresh ? [] : [
  { id: 'c1', name: 'Alice', address: PRIV, kind: 'private', addedAt: 1 },
  { id: 'c2', name: 'Exchange deposit', address: '0x71C2a9E04b7F3e6A1c8D9e0F1a2B3c4D5e6F7b19', kind: 'public', addedAt: 2 },
]
const contactsSet = (l: Contact[]) => sortContacts((contacts = l))

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms))
const handlers: Record<string, (a: any) => unknown> = {
  status,
  walletsList: () => [{ id: 'main', name: 'Main wallet', address: PUB, selected: true }, { id: 'x1', name: 'Memes', address: '0x2f7E9a1B3c5D7e9F1a3B5c7D9e1F3a5B7c9D1e3F', selected: false }],
  portfolio,
  privateBalances: () => portfolio().rows.filter((r) => r.private > 0n).map((r) => ({ token: r.token, symbol: r.symbol, decimals: r.decimals, balance: r.private, notes: 2 })),
  swapTokens: (a) => swapSections({
    catalog: a?.dest === 'hyperliquid' ? [] : cat, memes: a?.dest === 'hyperliquid' ? [] : MEMES, hl: a?.dest === 'elysium' ? [] : hlPickerTokens(ROWS), prices, query: a?.query, limitPerSection: a?.query ? 20 : 8,
  }),
  swapQuote: (a) => {
    const pin = prices[String(a.tokenIn).toLowerCase()]?.usd ?? 1
    const t = cat.find((x) => String(x.address).toLowerCase() === String(a.tokenOut).toLowerCase())
    const pout = prices[String(a.tokenOut).toLowerCase()]?.usd ?? 1
    const out = (Number(a.amount) * pin * 0.997) / pout
    const amountOut = BigInt(Math.floor(out * 1e6)) * 10n ** BigInt((t?.decimals ?? 18) - 6)
    const minOut = (amountOut * 97n) / 100n
    const spent = BigInt(Math.round(Number(a.amount) * 1e6)) * 10n ** BigInt(Number(a.decimals ?? 18) - 6)
    return { amountIn: spent, amountOut, minOut, route: 'KyberSwap', spent, limit: { amountIn: String(spent), minOut: String(minOut), feeToken: '0x5555555555555555555555555555555555555555', fee: String(5n * 10n ** 14n), merges: 0 } }
  },
  // From: Public (wallet-core publicSwap.ts): no Sotto fee, an approval first for an ERC-20, gas in HYPE
  publicSwapQuote: (a) => {
    const price = (t: string) => prices[(t === 'native' ? String(cat.find((x) => x.symbol === 'WHYPE')?.address) : t).toLowerCase()]?.usd ?? 1
    const t = cat.find((x) => String(x.address).toLowerCase() === String(a.tokenOut).toLowerCase())
    const out = (Number(a.amount) * price(String(a.tokenIn))) / price(String(a.tokenOut))
    const amountOut = BigInt(Math.floor(out * 1e6)) * 10n ** BigInt((t?.decimals ?? 18) - 6)
    return {
      kind: 'kyber', target: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5', amountIn: '0', amountOut: String(amountOut), minOut: String((amountOut * 97n) / 100n), slippageBps: 300, route: 'KyberSwap (uniswap-v3)',
      needsApproval: a.tokenIn !== 'native', balance: '0', nativeBalance: '0', gasCostWei: String(4n * 10n ** 14n), problem: null, quotedAt: Date.now(),
    }
  },
  publicSwap: () => delay({ hash: HASH, approveHash: null, amountOut: '0', minOut: '0' }, 900),
  // finished actions (they return to Home with a notice): a hash after a short wait
  shield: () => delay(HASH, 900),
  sendPublic: () => delay(HASH, 700),
  unwrapQuote: (a) => ({ ok: true, amount: String(BigInt(Math.round(Number(a.amount) * 1e6)) * 10n ** 12n), maxFee: String(3n * 10n ** 13n), from: PUB }),
  unwrapWhype: () => delay(HASH, 700),
  hlSpotPlan: (a) => planHlSpotBuy(perpsStatus as any, a.coin, Number(a.usd)),
  // the withdraw preview with the deposit checks (a deposit of 100 an hour ago; few depositors of anything but HYPE / USDC)
  exitPreview: (a) => {
    const n = Number(a.amount)
    const warnings: { code: string; level: string; message: string }[] = []
    if (n >= 99 && n <= 101) {
      warnings.push({ code: 'AMOUNT_MATCHES_DEPOSIT', level: 'warn', message: 'The amount is close to one of your deposits of this token: anyone can pair the two. Withdraw a different amount, or in waves.' })
      warnings.push({ code: 'TIMING_NEAR_DEPOSIT', level: 'warn', message: 'You deposited this token an hour ago: a withdrawal this soon is easy to pair with it by time. Wait longer (a day or more), or withdraw in waves over several hours.' })
    }
    return { amount: String(Math.round(n * 1e6)), requested: String(Math.round(n * 1e6)), rounded: false, leftover: '0', previewId: 'pv1', warnings }
  },
  bridgeQuote: (a) => ({ id: 'b1', spend: a.amount, rounded: false, receive: (Number(a.amount) * 0.9955 - 0.2).toFixed(2), receiveSymbol: 'USDC', fees: '≈ 0.65 USDC', eta: 'about a minute', recipient: a.to === 'fresh' ? '0x71C2a9E04b7F3e6A1c8D9e0F1a2B3c4D5e6F7b19' : a.to }),
  perpsStatus: () => perpsStatus,
  perpsOutcomes: () => [{ coin: '#687360', token: '+687360', outcome: 68736, side: 0, title: 'NFL: Washington Commanders v Houston Texans', payout: 'binary', sideName: 'WAS', shares: 200, hold: 0, cost: 79.86, avgPx: 0.3993, value: 81.2, payoutIfWin: 200 }],
  perpsMarkets: () => ROWS,
  perpsFundQuote: (a) => ({ id: 'q1', accountIndex: 2, account: '0x3c51…', newAccount: false, expiresAt: Date.now() + 60_000, costs: { amount: a.amount, vaultOutflow: (Number(a.amount) * 1.0005 + 0.2).toFixed(2), bridgeFee: (Number(a.amount) * 0.0005).toFixed(2), keeperFee: '0.20', relayFee: '0.31', expectedCredit: (Number(a.amount) - 0.31).toFixed(2), minCredit: (Number(a.amount) - 1.5).toFixed(2) } }),
  perpsOrderPreview: (a) => ({ id: 'p1', coin: a.coin, name: a.coin, side: a.side, size: (Number(a.size) / 91284).toFixed(5), notional: Number(a.size), price: 91_284.5, worstPrice: 91_284.5 * 1.01, markPx: 91_280, leverage: a.leverage, marginMode: 'cross' }),
  activity: () => (fresh ? [] : activity),
  ordersStatus: () => ({ available: true, running: true, autoLockMinutes: 20, note: 'Orders run on this device only: their levels and schedules never leave it. They execute only while this wallet is running (browser open / tab open).' }),
  ordersList: () => (fresh ? { open: [], closed: [] } : ORDERS),
  ordersPrice: (a) => {
    const m = MEMES.find((x) => x.address.toLowerCase() === String(a.token).toLowerCase())
    return { price: m ? m.priceUsd / 41.36 : null, symbol: m?.symbol ?? 'TOKEN', decimals: 18, paySymbol: 'WHYPE' }
  },
  ordersCreate: () => ORDERS.open[0],
  sites: () => [{ origin: 'https://sottoprivacy.xyz', accounts: [PUB], grantedAt: now, connect: { balancesShared: true, session: null } }, { origin: 'https://app.montra.finance', accounts: [PUB], grantedAt: now }],
  contactsList: () => sortContacts(contacts),
  contactsAdd: (a) => {
    const kind = contactKind(String(a.address ?? ''))
    if (!kind) throw new Error('Not an address: use a private address (sotto1…) or a public one (0x…).')
    return contactsSet(addContact(contacts, { id: `c${Date.now()}`, name: String(a.name ?? ''), address: String(a.address).trim(), kind, addedAt: Date.now() }))
  },
  contactsRename: (a) => contactsSet(renameContact(contacts, String(a.id), String(a.name ?? ''))),
  contactsRemove: (a) => contactsSet(removeContact(contacts, String(a.id))),
  generate: () => 'abandon ability able about above absent absorb abstract absurd abuse access accident',
  // the optional points tab (build.ts --rewards): a wallet past station 2, a pool with nothing in it yet
  rewardsStatus: () => rewardStatus(([
    { kind: 'shield' }, { kind: 'send', usd: 4 }, { kind: 'swap', usd: 84 }, { kind: 'memeBuy', usd: 20 }, { kind: 'memeSell', usd: 21 },
    { kind: 'withdraw', usd: 12, fresh: true }, { kind: 'orderPlaced' },
  ] as const).reduce((p, a, i) => applyAction(p, a, now + i, { extension: true }), emptyProgress(now))),
  rewardsChain: () => ({
    pool: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0', address: PUB, amounts: ['100000000000000000', '150000000000000000', '300000000000000000'],
    paused: false, available: '0', queued: '0', queueLength: '0', claim: null, gas: '20000000000000000', minDepositsCents: [2000, 5000, 10000],
  }),
  // the check before claiming (POST /api/rewards/check): $320 held, 334 verified points; the meme sell and the fresh
  // withdrawal not found on chain; one transaction not shown to be this wallet's
  rewardsCheck: () => ({
    address: PUB, heldCents: 32_000, points: 334,
    tasks: [
      ['make-private', 1, 1, 50, 'verified'], ['private-send', 1, 1, 50, 'verified'], ['private-swap', 1, 1, 100, 'verified'],
      ['withdraw-fresh', 0, 1, 0, 'withdraw-not-fresh'], ['meme-round', 0, 1, 0, 'meme-sell-missing'], ['perps-round', 0, 1, 0, 'none-found'],
      ['hyperevm-send', 0, 1, 0, 'none-found'], ['swap-volume', 84, 200, 84, 'partial'], ['meme-volume', 20, 100, 20, 'partial'], ['withdraw-volume', 0, 100, 0, 'withdraw-not-fresh'],
    ].map(([id, value, target, points, hint]) => ({ id, value, target, points, hint, verified: hint === 'verified', unit: Number(target) > 1 ? 'usd' : 'count', maxPoints: { 'make-private': 50, 'private-send': 50, 'swap-volume': 200, 'perps-round': 125 }[id as string] ?? 100 })),
    stations: [
      { level: 0, ok: false, reason: 'claimed', missing: [], requiredCents: 15_000, requiredPoints: 100 },
      { level: 1, ok: false, reason: 'low-held', missing: [], requiredCents: 40_000, requiredPoints: 300 },
      { level: 2, ok: false, reason: 'low-held', missing: [], requiredCents: 60_000, requiredPoints: 700 },
    ],
    counted: { notes: 2, txs: 6 }, bound: { notes: 0, txs: 0 }, notCounted: [{ reason: 'not-yours', n: 1 }], detail: null,
  }),
}

// the Onchain tab: market lists, a token page (with a seeded 1-minute chart), quick buys from ready tickets
const ocAddr = (i: number) => `0x${(0xa11ce000 + i).toString(16).padStart(8, '0')}${'7c3e91d2b4a6f8e0c1d3a5b7c9e1f3a5'}` as const
const ocRow = (i: number, symbol: string, name: string, stage: 'new' | 'almost' | 'graduated', mc: number, vol: number, holders: number, ageMin: number, progress: number, privateBuy: boolean | null) => ({
  address: ocAddr(i), symbol, name, stage, launchpad: i % 3 === 0 ? 'eleos' : 'montra', createdAt: now - ageMin * 60_000, priceUsd: mc / 1e9, marketCapUsd: mc,
  liquidityUsd: mc * 0.31, volume24hUsd: vol, holders, progressPct: progress, top10HoldPct: 18 + (i % 7) * 4.5, devHoldPct: (i % 4) * 1.5, buys24h: Math.round(vol / 41), sells24h: Math.round(vol / 57), privateBuy,
})
const OC = {
  enabled: true, updatedAt: now, stale: false,
  new: [
    ocRow(1, 'MOTH', 'Night Moth', 'new', 6_120, 2_340, 14, 1, 6, true), ocRow(2, 'FOGGY', 'Foggy Dog', 'new', 4_880, 910, 9, 2, 3, true),
    ocRow(3, 'RIVER', 'River Cat', 'new', 3_410, 400, 6, 4, 2, null), ocRow(4, 'HUSH', 'Hush Puppy', 'new', 8_900, 5_600, 31, 6, 11, true),
    ocRow(5, 'ECHO', 'Echo', 'new', 2_950, 120, 3, 9, 1, null), ocRow(6, 'WISP', 'Will-o-Wisp', 'new', 5_300, 1_870, 17, 12, 5, true),
    ocRow(7, 'GLOOM', 'Gloom Frog', 'new', 3_020, 75, 2, 15, 0, null),
  ],
  almost: [
    ocRow(11, 'MIST', 'Morning Mist', 'almost', 41_200, 38_100, 212, 48, 91, true), ocRow(12, 'OWL', 'Barn Owl', 'almost', 36_700, 22_900, 164, 75, 84, true),
    ocRow(13, 'TIDE', 'Low Tide', 'almost', 30_100, 19_400, 140, 110, 76, true), ocRow(14, 'SHADE', 'Shade', 'almost', 27_400, 8_300, 96, 160, 68, false),
    ocRow(15, 'DUSK', 'Dusk Bird', 'almost', 24_900, 11_000, 120, 220, 61, true),
  ],
  graduated: [
    ocRow(21, 'HFUN', 'Hypurr Fun', 'graduated', 7_310_000, 1_240_000, 8_412, 60 * 24 * 41, 100, true), ocRow(22, 'GLUE', 'Glue', 'graduated', 2_900_000, 412_000, 3_120, 60 * 24 * 12, 100, true),
    ocRow(23, 'ELYS', 'Elysian Cat', 'graduated', 410_000, 96_300, 1_204, 60 * 24 * 3, 100, true), ocRow(24, 'CORE', 'Core Coin', 'graduated', 88_000, 29_900, 412, 60 * 7, 100, false),
    ocRow(25, 'RIVER', 'River', 'graduated', 61_500, 14_200, 300, 60 * 2, 100, true),
  ],
}
const ocAll = () => [...OC.new, ...OC.almost, ...OC.graduated]
const ocCandles = (seed: number, base: number) => {
  let x = seed >>> 0
  const rnd = () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32)
  let p = base * 0.7
  const t0 = Math.floor(now / 60_000) * 60 - 60 * 60
  return Array.from({ length: 60 }, (_, i) => {
    const o = p
    p = Math.max(base * 0.1, p * (1 + (rnd() - 0.44) * 0.09))
    return { time: t0 + i * 60, open: o, high: Math.max(o, p) * (1 + rnd() * 0.03), low: Math.min(o, p) * (1 - rnd() * 0.03), close: p, volume: rnd() * 900 }
  })
}
const ocHeld = new Map<string, bigint>([[ocAddr(11).toLowerCase(), e(1_250_000, 18)]])
Object.assign(handlers, {
  onchainBoard: () => OC,
  pricesShown: () => true,
  onchainSearch: (a: any) => ocAll().filter((r) => `${r.symbol} ${r.name}`.toLowerCase().includes(String(a.query ?? '').toLowerCase())),
  onchainToken: (a: any) => {
    const row = ocAll().find((r) => r.address.toLowerCase() === String(a.token).toLowerCase()) ?? null
    const tradable = row ? row.privateBuy : null
    return {
      row, symbol: row?.symbol ?? 'TOKEN', name: row?.name ?? '', decimals: 18, tradable,
      warnings: tradable === false ? ['Bought in simulation but could not sell (no sell route).'] : [],
      candles: ocCandles(row ? row.address.charCodeAt(9) * 97 : 7, row?.priceUsd ?? 0.00001),
    }
  },
  ticketStock: () => [{ kind: 'buy', tokenIn: WHYPE, amount: 10n ** 17n, health: 'ok' }, { kind: 'buy', tokenIn: WHYPE, amount: 5n * 10n ** 17n, health: 'ok' }],
  quickPrepare: (a: any) => ({ token: a.token, buy: a.buyAmount ? { state: 'ready', amountIn: e(Number(a.buyAmount), 18), amountOut: e(Number(a.buyAmount) * 41.36 * 1e5, 18) } : null, sell: a.sellBps ? { state: 'ready' } : null }),
  buyFast: (a: any) => {
    const k = String(a.token).toLowerCase()
    ocHeld.set(k, (ocHeld.get(k) ?? 0n) + e(Number(a.amount) * 41.36 * 1e5, 18))
    const t = Date.now()
    return delay({ hash: HASH, viaTicket: true, path: 'ticket', timeline: [{ mark: 'click', at: t }, { mark: 'signed', at: t + 12 }, { mark: 'relayer-sent', at: t + 560 }, { mark: 'included', at: t + 612 }] }, 650)
  },
  sellFast: (a: any) => {
    const k = String(a.token).toLowerCase()
    ocHeld.set(k, ((ocHeld.get(k) ?? 0n) * BigInt(10_000 - Number(a.fractionBps))) / 10_000n)
    const t = Date.now()
    return delay({ hash: HASH, viaTicket: false, path: 'prepared', timeline: [{ mark: 'click', at: t }, { mark: 'relayer-sent', at: t + 590 }, { mark: 'included', at: t + 640 }] }, 680)
  },
  privateBalances: () => [
    ...portfolio().rows.filter((r) => r.private > 0n).map((r) => ({ token: r.token, symbol: r.symbol, decimals: r.decimals, balance: r.private, notes: 2 })),
    ...[...ocHeld].filter(([, v]) => v > 0n).map(([k, v]) => ({ token: k, symbol: ocAll().find((r) => r.address.toLowerCase() === k)?.symbol ?? '?', decimals: 18, balance: v, notes: 1 })),
  ],
})

const listeners: ((m: any) => void)[] = []
;(globalThis as any).chrome = {
  runtime: {
    id: 'mock',
    connect: () => ({ postMessage() {}, onMessage: { addListener() {} }, onDisconnect: { addListener() {} } }),
    onMessage: { addListener: (f: any) => listeners.push(f), removeListener: (f: any) => { const i = listeners.indexOf(f); if (i >= 0) listeners.splice(i, 1) } },
    getURL: (p: string) => new URL(p, location.href).href,
    getManifest: () => ({ version: '0.2.0' }),
    async sendMessage(m: any) {
      const f = handlers[m?.ui]
      if (!f) return delay({ ok: true, result: true })
      try {
        return delay({ ok: true, result: toWire(await f(m.args ?? {})) })
      } catch (err) {
        return { ok: false, error: (err as Error).message }
      }
    },
  },
  tabs: { create: (o: any) => window.open(o.url) },
  windows: { getCurrent: async () => ({ id: 1 }) },
  storage: { local: { get: async () => ({}), set: async () => {} } }, // logo cache (ui.ts) is a no-op here
}
