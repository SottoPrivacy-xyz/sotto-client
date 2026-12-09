/**
 * Sotto Connect for third-party sites (connectDapps.ts, connectDappTier.ts). The site is the attacker: what it can call,
 * learn, spam or change. The wallet is a fake that records what would be sent; keys are generated here.
 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Address, Hex } from 'viem'
import { SottoKeys, encodeAddress, encodePaymentLink } from '@sotto/client'
import { SottoConnect, SOTTO_METHODS, QUOTE_TTL_MS, type ConnectBackend, type ConnectGrants, type ConnectWallet, type DappSpend } from '../src/connect'
import { DAPP_EVENTS, DAPP_LIMITS, DAPP_METHODS, cleanLine, cleanSymbol, dappOriginAllowed, parseLabel, parsePayTo, siteDomain, symbolLookalike } from '../src/connectDapps'
import { ERR } from '../src/errors'

const SITE = 'https://sottoprivacy.xyz'
const SHOP = 'https://shop.example'
const OTHER = 'https://other.example'
const BAD = 'https://phish.example'
const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const USDC = '0xb88339CB7199b77E23DB6E890353E22632Ba630f' as Address
const FAKE = '0x1111111111111111111111111111111111111111' as Address
const MEME = '0x2222222222222222222222222222222222222222' as Address
const BROKEN = '0x3333333333333333333333333333333333333333' as Address
const HASH: Hex = `0x${'ab'.repeat(32)}`
const keys = () => new SottoKeys(crypto.getRandomValues(new Uint8Array(32)))
const A = keys().address
const B = keys().address
const addr = (a: typeof A) => encodeAddress(a)
const link = (a: typeof A) => encodePaymentLink(a, { withKey: true })

interface Fake extends ConnectBackend {
  t: number
  locked: boolean
  data: ConnectGrants
  windows: { origin: string; kind: string; payload: any }[]
  answer: (kind: string, payload: any) => any
  events: { origin: string; event: string; data: unknown }[]
  sends: { token: string; to: string; amount: bigint }[]
  swaps: { tokenIn: string; tokenOut: string; amountIn: bigint; o: any }[]
  quotes: number
  names: Record<string, typeof A>
  balance: bigint
  fee: { via: 'gas-note' | 'token'; fee: bigint; feeToken: Address } | Error
  rate: bigint
  /** what the wallet really swaps of an amount */
  round: (x: bigint) => bigint
  /** how often a proof is handed to the relayer before `fail` */
  handOver: number
  /** the hash the relayer named before `fail` */
  told?: string
  fail?: Error
  /** what the chain says about a handed-over proof, one look after the other (the last one stays) */
  chain: ({ status: 'landed'; hash: Hex } | { status: 'dead' } | { status: 'open' } | Error)[]
  looks: number
  /** the records as they are on disk, and the account that is selected */
  disk: (DappSpend & { account: number })[]
  account: number
  diskFull: boolean
  hold?: Promise<void>
  accounts: string[]
  done: string[]
}

function fake(): Fake {
  /** like the real wallet: the confirmed limits, then beforeRelay before every submission, then the relayer's answer */
  const act = async (o: any, sent = () => {}) => {
    if (f.fee instanceof Error || f.fee.fee > o.cap.fee || f.fee.feeToken !== o.cap.feeToken) throw Object.assign(new Error('over'), { code: 'SPEND_OVER_CAP' })
    for (let i = 0; i < f.handOver; i++) await o.beforeRelay({ nullifiers: [`0x0${i}`], commitments: [`0x1${i}`] })
    sent()
    if (f.told) o.onMark?.({ op: 'x', mark: 'relayer-sent', at: 2, hash: f.told })
    await f.hold
    if (f.fail) throw f.fail
  }
  const w: ConnectWallet = {
    ticketsAvailable: true,
    balances: async () => [{ token: USDC, symbol: 'USDC', decimals: 6, balance: f.balance }, ...[WHYPE, FAKE, MEME].map((token) => ({ token, symbol: '?', decimals: 18, balance: 10n ** 18n }))],
    quote: async (_i, _o, amountIn, o) => {
      f.quotes++
      const used = o?.exact ? amountIn : f.round(amountIn)
      return { amountOut: used * f.rate, route: 'secret route', amountIn: used }
    },
    fee: async () => 1n,
    swap: async (tokenIn, tokenOut, amountIn, o) => {
      f.swaps.push({ tokenIn, tokenOut, amountIn, o })
      await act(o)
      return { hash: HASH, viaTicket: false, op: 'swap-1', timeline: [{ mark: 'click', at: 1 }] }
    },
    sendTimed: async (token, to, amount, o) => {
      await act(o, () => f.sends.push({ token, to, amount }))
      return { hash: HASH, op: 'send-1', timeline: [{ mark: 'click', at: 1 }], relayer: { totalMs: 5 } }
    },
    spendPreview: async (token, _k, amount) => {
      if (f.fee instanceof Error) throw f.fee
      const have = token === USDC ? f.balance : 10n ** 18n
      return { ...f.fee, merges: 0, ...(have < amount + (f.fee.feeToken === token ? f.fee.fee : 0n) ? { short: true } : {}) }
    },
    roundExit: (x) => f.round(x),
    spendOutcome: async () => {
      const e = f.chain[Math.min(f.looks++, f.chain.length - 1)]
      if (e instanceof Error) throw e
      return e
    },
    resolveRecipient: async (to) => {
      const a = to.startsWith('@') ? f.names[to] : [A, B].find((x) => to.includes(addr(x)))
      if (!a) throw new Error(`${to} is not registered`)
      return { address: addr(a), link: link(a) }
    },
    buyFast: async () => ({ hash: HASH, viaTicket: true }),
    sellFast: async () => ({ hash: HASH, viaTicket: true }),
    tickets: async () => [],
    warmTickets: async () => {},
  }
  const f: Fake = {
    t: 1_000_000, locked: false, data: {}, windows: [], answer: (k) => (k === 'sottoConnect' ? { balancesShared: true } : true), events: [], sends: [], swaps: [], quotes: 0,
    names: { '@alice': A }, balance: 1_000n * 10n ** 6n, fee: { via: 'gas-note', fee: 10n ** 15n, feeToken: WHYPE }, rate: 2n, round: (x) => x,
    handOver: 1, chain: [{ status: 'open' }], looks: 0, disk: [], account: 0, diskFull: false, accounts: [], done: [],
    unlocked: () => !f.locked,
    async ensureUnlocked(origin) {
      if (!f.locked) return
      f.windows.push({ origin, kind: 'unlock', payload: {} })
      const r = f.answer('unlock', {})
      if (r instanceof Error) throw r
      f.locked = false
    },
    grants: () => (f.locked ? null : f.data),
    saveGrants: async () => {},
    async approve(origin, kind, payload, _gone, rest) {
      const w = { origin, kind, payload }
      f.windows.push(w)
      if (rest) w.payload = await rest()
      const r = await f.answer(kind, w.payload)
      if (r instanceof Error) throw r
      return r
    },
    publicAddress: () => ME,
    async grantAccount(origin) { f.accounts.push(origin) },
    async revokeAccounts() {},
    network: async () => ({ chainId: 99901, name: 'Elysium', whype: WHYPE, usdc: USDC }),
    wallet: () => w,
    perps: () => { throw new Error('no perps') },
    tokenInfo: async () => { throw new Error('the guessing lookup must not be used for third parties') },
    provisionTickets: () => {},
    run: (fn) => fn(),
    emit: (origin, event, data) => { f.events.push({ origin, event, data }) },
    now: () => f.t,
    onAction: (origin, a) => { f.done.push(`${origin} ${a.kind}`) },
    extraMethods: { sotto_rewards: async () => ({ points: 5 }) },
    dapps: {
      blocked: async (o) => o === BAD,
      token: async (_c, t) => {
        if (t === BROKEN) throw new Error('no decimals')
        if (t === USDC) return { symbol: 'USDC', decimals: 6, verified: true }
        if (t === WHYPE) return { symbol: 'WHYPE', decimals: 18, verified: true }
        return t === FAKE ? { symbol: 'USDC', decimals: 6, verified: false } : { symbol: 'ME‮ME\n', decimals: 18, verified: false }
      },
      knownSymbols: () => ['USDC', 'HYPE', 'WHYPE'],
      address: () => ({ address: addr(B), link: link(B) }),
      seesAccount: () => false,
      wait: async () => {},
      book: () => {
        const account = f.account
        return {
          list: () => (f.locked ? [] : structuredClone(f.disk).map(({ account: a, ...x }) => ({ ...x, mine: a === account }))),
          save: async (x) => {
            if (f.locked || f.diskFull) throw new Error('cannot write')
            f.disk = [...f.disk.filter((y) => y.id !== x.id), { ...structuredClone(x), account }]
          },
        }
      },
    },
  }
  return f
}

let f: Fake
let c: SottoConnect
const gate = { officialDomains: ['sottoprivacy.xyz'], dev: false }
beforeEach(() => {
  f = fake()
  c = new SottoConnect(f, gate)
})
const req = (origin: string, method: string, params?: unknown): Promise<any> => c.handle(origin, { method, params })
const err = async (p: Promise<unknown>): Promise<{ code: number; message: string; data?: any }> => {
  try {
    await p
  } catch (e) {
    return e as any
  }
  throw new Error('expected an error')
}
const rejected = () => Object.assign(new Error('User rejected the request'), { code: ERR.userRejected })
const connected = async (origin = SHOP) => {
  await req(origin, 'sotto_connect')
  f.windows.length = 0
}
const PAY = { to: '@alice', token: 'USDC', amount: '25000000' }
const pass = (ms: number) => { f.t += ms }

// ------------------------------------------------------------------ who and what

test('origins: any canonical https origin; http only for *.localhost and [::1] in dev builds; opaque and odd ones never', () => {
  for (const ok of ['https://shop.example', 'https://shop.example:8443', 'https://xn--e1afmkfd.example', 'https://app.sottoprivacy.xyz']) assert.equal(dappOriginAllowed(ok, { dev: false }), true, ok)
  for (const bad of ['null', '', 'http://shop.example', 'http://shop.localhost:3000', 'http://localhost:3000', 'https://shop.example/', 'https://shop.example.', 'https://SHOP.example',
    'https://user@shop.example', 'file://', 'data:text/html,x', 'blob:https://shop.example/1', 'chrome-extension://abc', 'about:blank']) {
    assert.equal(dappOriginAllowed(bad, { dev: false }), false, bad)
  }
  assert.equal(dappOriginAllowed('http://shop.localhost:3000', { dev: true }), true)
  assert.equal(dappOriginAllowed('http://shop.example', { dev: true }), false)
  assert.equal(c.isDapp(SITE), false, 'the official origin is never of this tier')
  assert.equal(c.isDapp(SHOP), true)
})

test('a backend without `dapps` (the in-site wallet) stays official-only', async () => {
  const { dapps: _, ...rest } = f
  const site = new SottoConnect(rest as ConnectBackend, gate)
  for (const m of SOTTO_METHODS) assert.equal((await err(site.handle(SHOP, { method: m }))).code, 4100, m)
  for (const m of DAPP_METHODS) assert.equal((await err(site.handle(SHOP, { method: m }))).code, 4100, m)
})

test('allowlist: exactly seven methods; every other sotto_* method, add-on and future one is 4100, connected or not', async () => {
  assert.deepEqual([...DAPP_METHODS].sort(), ['sotto_connect', 'sotto_disconnect', 'sotto_getState', 'sotto_quote', 'sotto_requestAddress', 'sotto_requestPayment', 'sotto_swap'])
  const closed = [...SOTTO_METHODS].filter((m) => !DAPP_METHODS.has(m)).concat('sotto_rewards', 'sotto_addedLater', 'sotto_constructor', 'sotto_')
  assert.ok(closed.length > 20)
  for (const connectedFirst of [false, true]) {
    if (connectedFirst) await connected()
    for (const m of closed) {
      const e = await err(req(SHOP, m, {}))
      assert.deepEqual([e.code, e.data.reason, e.data.sent], [4100, 'OFFICIAL_ONLY', false], m)
    }
  }
  assert.equal(f.windows.length, 0)
  // and the new methods are not official ones
  await req(SITE, 'sotto_connect', {})
  for (const m of ['sotto_requestPayment', 'sotto_requestAddress']) assert.equal((await err(req(SITE, m, PAY))).code, 4200, m)
})

test('connect: one window per origin; no public address, no balances, no eth_accounts grant, no rewards action', async () => {
  const r = await req(SHOP, 'sotto_connect', { wantBalances: true })
  assert.deepEqual(r, { version: '1', capabilities: ['dapp'], connected: true, locked: false })
  assert.deepEqual(f.windows.map((w) => w.kind), ['dappConnect'])
  assert.ok(!JSON.stringify(f.windows).includes(ME) && !JSON.stringify(r).includes('0x'))
  assert.deepEqual(f.accounts, [])
  assert.deepEqual(f.data[SHOP], { tier: 'dapp', balancesShared: false, grantedAt: f.t, lastUsed: f.t })
  await req(SHOP, 'sotto_connect')
  assert.equal(f.windows.length, 1, 'no second window')
  await new Promise((r2) => setTimeout(r2, 5))
  assert.deepEqual(f.done, [])
  assert.equal((await req(OTHER, 'sotto_getState')).connected, false, 'bound to its origin')
})

test('a grant of one tier gives nothing on the other', async () => {
  // a dApp grant on an origin that becomes official
  f.data[SITE] = { tier: 'dapp', balancesShared: true, grantedAt: 1, lastUsed: 1 }
  assert.equal((await req(SITE, 'sotto_getState')).connected, false)
  for (const m of ['sotto_getBalances', 'sotto_startSession', 'sotto_swap', 'sotto_perpsState', 'sotto_rewards']) assert.equal((await err(req(SITE, m, {}))).code, 4100, m)
  await assert.rejects(() => c.setBalancesShared(SITE, true))
  // an official grant on an origin that is not official (any more)
  f.data[SHOP] = { balancesShared: true, grantedAt: 1, lastUsed: 1 }
  assert.equal((await req(SHOP, 'sotto_getState')).connected, false)
  assert.equal((await err(req(SHOP, 'sotto_requestPayment', PAY))).data.reason, 'NOT_CONNECTED')
  await connected()
  await assert.rejects(() => c.setBalancesShared(SHOP, true), /official/)
  assert.equal(f.data[SHOP].balancesShared, false)
  assert.equal((await err(req(SHOP, 'sotto_getBalances'))).code, 4100)
})

test('events: third parties get only sotto_disconnected; balances, perps, sessions, lock and progress never', async () => {
  await connected()
  await connected(OTHER)
  await req(SITE, 'sotto_connect', { wantBalances: true })
  // even a damaged grant that says "shared", with or without its tier
  f.data[SHOP].balancesShared = true
  f.data['https://third.example'] = { balancesShared: true, grantedAt: 1, lastUsed: 1 }
  f.events.length = 0
  c.balancesChanged()
  c.perpsChanged()
  c.sessions.start(SHOP, { kinds: ['swap'], maxSpendUsd: 5, ttlSec: 60 })
  c.sessions.endAll()
  await req(SHOP, 'sotto_requestPayment', PAY)
  const q = await req(SHOP, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1000000' })
  await req(SHOP, 'sotto_swap', { quoteId: q.quoteId })
  f.locked = true
  c.onLock([SITE, SHOP, OTHER])
  assert.deepEqual(f.events.filter((e) => e.origin !== SITE), [])
  assert.ok(f.events.some((e) => e.origin === SITE && e.event === 'sotto_locked') && f.events.some((e) => e.event === 'sotto_balancesChanged'), 'the official site still hears')
  f.locked = false
  f.events.length = 0
  await c.revoke(SHOP)
  assert.deepEqual(f.events, [{ origin: SHOP, event: 'sotto_disconnected', data: null }], 'only the site that was disconnected')
  assert.deepEqual([...DAPP_EVENTS], ['sotto_disconnected'])
})

// ------------------------------------------------------------------ locked state, spam

test('locked: a site that is not connected cannot tell; a connected one gets 4900 LOCKED; sotto_connect unlocks without a second window', async () => {
  const probe = async () => [
    await req(OTHER, 'sotto_getState'), (await err(req(OTHER, 'sotto_disconnect'))).message, (await err(req(OTHER, 'sotto_requestAddress'))).message,
    (await err(req(OTHER, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1' }))).message,
  ]
  await connected()
  const open = await probe()
  f.locked = true
  c.onLock([])
  assert.deepEqual(await probe(), open)
  assert.deepEqual(await req(SHOP, 'sotto_getState'), { version: '1', capabilities: ['dapp'], connected: true, locked: true })
  const e = await err(req(SHOP, 'sotto_requestPayment', PAY))
  assert.deepEqual([e.code, e.data], [4900, { reason: 'LOCKED', sent: false }])
  assert.equal(f.windows.length, 0)
  assert.equal((await req(SHOP, 'sotto_connect')).locked, false)
  assert.deepEqual(f.windows.map((w) => w.kind), ['unlock'])
})

test('windows: one at a time per site, three over all sites, and three refusals close the door for a while', async () => {
  const wait: ((v: unknown) => void)[] = []
  f.answer = () => new Promise((r) => wait.push(r))
  const open = ['https://a.example', 'https://pay.b.example', 'https://c.example'].map((o) => req(o, 'sotto_connect'))
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(f.windows.length, 3)
  const twice = await err(req('https://a.example', 'sotto_connect'))
  assert.deepEqual([twice.code, twice.data.reason], [-32002, 'PENDING'])
  assert.equal((await err(req('https://d.example', 'sotto_connect'))).data.reason, 'RATE_LIMITED')
  assert.equal(f.windows.length, 3)
  wait.forEach((r) => r(true))
  await Promise.all(open)

  f.windows.length = 0
  f.answer = () => rejected()
  for (let i = 0; i < DAPP_LIMITS.rejections; i++) assert.equal((await err(req(SHOP, 'sotto_connect'))).code, 4001)
  const e = await err(req(SHOP, 'sotto_connect'))
  assert.deepEqual([e.code, e.data.reason, e.data.sent], [5001, 'RATE_LIMITED', false])
  assert.ok(e.data.retryAfterMs > 0)
  assert.equal(f.windows.length, 3, 'no fourth window')
  pass(DAPP_LIMITS.rejectionMs + 1)
  f.answer = () => true
  assert.equal((await req(SHOP, 'sotto_connect')).connected, true)
})

test('calls and quotes are limited per site, and one site does not use up another one\'s share', async () => {
  await connected()
  await connected(OTHER)
  let quotes = 0
  for (let i = 0; i < 12; i++) await req(SHOP, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1000000' }).then(() => quotes++, (e) => assert.equal(e.data.reason, 'RATE_LIMITED'))
  assert.equal(quotes, DAPP_LIMITS.quotes.burst)
  assert.equal(f.quotes, DAPP_LIMITS.quotes.burst, 'a refused quote never reaches our services')
  await req(OTHER, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1000000' })
  let states = 0
  for (let i = 0; i < 100; i++) await req(SHOP, 'sotto_getState').then(() => states++, () => {})
  assert.ok(states < DAPP_LIMITS.calls.burst)
  pass(2_000)
  await req(SHOP, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1000000' })
})

test('a site on the phishing list gets nothing but a refusal', async () => {
  for (const m of ['sotto_connect', 'sotto_getState', 'sotto_requestAddress']) assert.deepEqual((await err(req(BAD, m))).data, { reason: 'SITE_BLOCKED', sent: false })
  f.data[BAD] = { tier: 'dapp', balancesShared: false, grantedAt: 1, lastUsed: 1 } // connected before it was listed
  assert.equal((await err(req(BAD, 'sotto_requestPayment', PAY))).data.reason, 'SITE_BLOCKED')
  assert.equal(f.windows.length, 0)
})

// ------------------------------------------------------------------ address

test('address: a window every time; not before connecting; a refusal returns nothing', async () => {
  assert.equal((await err(req(SHOP, 'sotto_requestAddress'))).data.reason, 'NOT_CONNECTED')
  await connected()
  assert.deepEqual(await req(SHOP, 'sotto_requestAddress'), { address: addr(B), link: link(B) })
  await req(SHOP, 'sotto_requestAddress')
  assert.deepEqual(f.windows.map((w) => w.kind), ['dappAddress', 'dappAddress'])
  f.answer = () => rejected()
  assert.equal((await err(req(SHOP, 'sotto_requestAddress'))).code, 4001)
})

// ------------------------------------------------------------------ payments

test('payment: the window shows the wallet\'s own values and exactly those are sent; the result carries nothing else', async () => {
  await connected()
  const r = await req(SHOP, 'sotto_requestPayment', { ...PAY, amount: '25000001', label: '  Order 1042 ' })
  assert.deepEqual(r, { hash: HASH, status: 'included' })
  assert.equal(f.windows.length, 1)
  assert.deepEqual(f.windows[0], {
    origin: SHOP, kind: 'dappPayment',
    payload: {
      chainId: 99901, network: 'Elysium', amount: '25.000001', token: { address: USDC, symbol: 'USDC', verified: true }, to: { address: addr(A), name: '@alice' },
      fee: { amount: '0.0012', symbol: 'WHYPE', visible: false, merges: 0 }, label: 'Order 1042', repeat: [],
    },
  })
  assert.deepEqual(f.sends, [{ token: USDC, to: link(A), amount: 25_000_001n }])
  assert.deepEqual(f.disk.map((x) => [x.origin, x.what, x.amount, x.status, x.hash]), [[SHOP, 'payment', '25.000001 USDC', 'confirmed', HASH]])
  // every payment has its own window
  await req(SHOP, 'sotto_requestPayment', { ...PAY, amount: '1' })
  assert.equal(f.windows.length, 2)
})

test('payment: an @name that changes while the window is open, or a page that edits its params, changes nothing', async () => {
  await connected()
  const params = { to: '@alice', token: 'USDC', amount: '5000000', label: 'x' }
  f.answer = () => {
    f.names['@alice'] = B
    Object.assign(params, { to: addr(B), amount: '999000000', token: FAKE })
    return true
  }
  await req(SHOP, 'sotto_requestPayment', params)
  assert.equal(f.windows[0].payload.to.address, addr(A))
  assert.deepEqual(f.sends, [{ token: USDC, to: link(A), amount: 5_000_000n }])
})

test('fake USDC: "USDC" is the wallet\'s address; another token is marked, named an imitation and shown by address', async () => {
  await connected()
  await req(SHOP, 'sotto_requestPayment', { ...PAY, token: FAKE, amount: '1' })
  assert.deepEqual(f.windows[0].payload.token, { address: FAKE, symbol: 'USDC', verified: false, imitates: 'USDC' })
  await req(SHOP, 'sotto_requestPayment', { ...PAY, token: MEME, amount: '1' })
  assert.deepEqual(f.windows[1].payload.token, { address: MEME, symbol: 'ME?ME?', verified: false })
  // decimals that cannot be read are never guessed
  assert.equal((await err(req(SHOP, 'sotto_requestPayment', { ...PAY, token: BROKEN }))).data.reason, 'UNAVAILABLE')
  assert.equal(f.windows.length, 2)
  assert.equal(symbolLookalike('u.s.d.c', ['USDC']), 'USDC')
  assert.equal(symbolLookalike('ＵＳＤＣ', ['USDC']), 'USDC')
  assert.equal(cleanSymbol('USDС'), 'USD?', 'a Cyrillic letter shows')
})

test('payment params: wrong ones are refused before any window', async () => {
  await connected()
  for (const bad of [{ ...PAY, amount: 5 }, { ...PAY, amount: '1.5' }, { ...PAY, amount: '0' }, { ...PAY, amount: '-1' }, { ...PAY, token: 'usdc' }, { ...PAY, token: '0x12' }, { ...PAY, to: ME },
    { ...PAY, to: '' }, { ...PAY, to: '@a b' }, { ...PAY, to: undefined }, { ...PAY, to: `${addr(A)}\n` + addr(B) }, { ...PAY, label: 'a\nb' }, { ...PAY, label: 7 }, [PAY, PAY], 'x']) {
    pass(1_000)
    const e = await err(req(SHOP, 'sotto_requestPayment', bad))
    assert.deepEqual([e.code, e.data.sent], [-32602, false], JSON.stringify(bad))
  }
  assert.equal((await err(req(SHOP, 'sotto_requestPayment', { ...PAY, to: '@nobody' }))).message, 'This @name cannot be paid')
  assert.equal(f.windows.length, 0)
  assert.deepEqual(parsePayTo(`sotto:${addr(A)}?pk=abc&token=USDC&amount=1&label=x`).to, `sotto:${addr(A)}?pk=abc&token=USDC&amount=1&label=x`)
  assert.deepEqual(parsePayTo(' @Alice '), { to: '@alice', name: '@alice' })
})

test('labels: one line of visible characters, at most 80; bidi, zero-width, control and invisible ones are refused', () => {
  assert.equal(parseLabel('Заказ №5 — 25 € ☕'), 'Заказ №5 — 25 € ☕')
  assert.equal(parseLabel('   '), undefined)
  assert.equal(parseLabel('x'.repeat(80))!.length, 80)
  // a network's name is under the same rules; one kept from before shows what is wrong with it
  assert.equal(parseLabel('Elysium', 'chainName', 40), 'Elysium')
  assert.throws(() => parseLabel('x'.repeat(41), 'chainName', 40), /chainName must be at most 40/)
  assert.equal(cleanLine('Ely\u202esium\n\u200b'), 'Ely?sium??')
  for (const bad of ['x'.repeat(81), 'a‮b', 'a⁦b', 'a​b', 'a\u0000b', 'a\tb', 'a\r\nb', 'a b', 'a­b', 'a﻿b', 'aㅤb', 'ab', 'a\ud800b', 'á́́́', 'a\u{e0041}b']) {
    assert.throws(() => parseLabel(bad), (e: any) => e.code === -32602, JSON.stringify(bad))
  }
})

test('no balance oracle: too little money looks to the site like any other refusal, and cannot be confirmed', async () => {
  await connected()
  f.balance = 10n
  f.answer = () => true // a click that should not be possible
  const poor = await err(req(SHOP, 'sotto_requestPayment', PAY))
  assert.ok(f.windows[0].payload.blocked.includes('too low'))
  assert.deepEqual(f.sends, [])
  f.balance = 10n ** 12n
  f.answer = () => rejected()
  const no = await err(req(SHOP, 'sotto_requestPayment', PAY))
  assert.equal(f.windows[1].payload.blocked, undefined)
  assert.deepEqual([poor.code, poor.message, poor.data], [no.code, no.message, no.data])
  // the fee counts when it is paid in the same token; an unknown fee cannot be confirmed either
  pass(60_000)
  f.answer = () => true
  f.balance = 25_000_000n
  f.fee = { via: 'token', fee: 1n, feeToken: USDC }
  await err(req(SHOP, 'sotto_requestPayment', PAY))
  assert.ok(f.windows[2].payload.blocked)
  assert.equal(f.windows[2].payload.fee.visible, true)
  f.fee = new Error('relayer down at http://10.0.0.1')
  f.data[SHOP] = { tier: 'dapp', balancesShared: false, grantedAt: 1, lastUsed: 1 }
  pass(DAPP_LIMITS.rejectionMs)
  assert.equal((await err(req(SHOP, 'sotto_requestPayment', PAY))).code, 4001)
  assert.deepEqual(f.sends, [])
})

test('double submit: the second request waits its turn (-32002), also while the first is being sent; a repeat is pointed out', async () => {
  await connected()
  let go!: () => void
  f.hold = new Promise((r) => { go = r })
  const first = req(SHOP, 'sotto_requestPayment', PAY)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(f.sends.length, 1)
  for (const m of ['sotto_requestPayment', 'sotto_requestAddress']) assert.equal((await err(req(SHOP, m, PAY))).data.reason, 'PENDING')
  go()
  await first
  await req(SHOP, 'sotto_requestPayment', PAY)
  assert.deepEqual(f.windows.map((w) => w.payload.repeat), [[], ['paid']])
  pass(11 * 60_000)
  await req(SHOP, 'sotto_requestPayment', PAY)
  assert.deepEqual(f.windows[2].payload.repeat, [])
})

test('after the click: another account, a lock, a disconnect or a higher fee stops the payment', async () => {
  const cases: [string, () => void][] = [
    ['account or wallet switched', () => c.walletsDropped()],
    ['locked', () => { f.locked = true; c.onLock([]) }],
    ['locked and unlocked again', () => { f.locked = true; c.onLock([]); f.locked = false }],
    ['disconnected in Sites', () => void c.revoke(SHOP)],
    ['fee moved', () => { f.fee = { via: 'gas-note', fee: 2n * 10n ** 15n, feeToken: WHYPE } }],
    ['fee now paid in the token', () => { f.fee = { via: 'token', fee: 1n, feeToken: USDC } }],
  ]
  for (const [name, change] of cases) {
    f = fake()
    c = new SottoConnect(f, gate)
    await connected()
    f.answer = () => { change(); return true }
    const e = await err(req(SHOP, 'sotto_requestPayment', PAY))
    assert.equal(e.data.sent, false, name)
    assert.ok(['WALLET_CHANGED', 'UNAVAILABLE'].includes(e.data.reason), name)
    assert.deepEqual(f.sends, [], name)
  }
})

test('outcome: "not sent" only when nothing was handed over or the chain proves it; a refusal of the relayer proves nothing', async () => {
  const secret = 'insufficient private balance: 12.5 USDC, note 0xdead at http://10.0.0.1:8082'
  const run = async (o: Partial<Fake>, message: string) => {
    f = fake()
    c = new SottoConnect(f, gate)
    await connected()
    Object.assign(f, o)
    f.fail = new Error(message)
    const e = await req(SHOP, 'sotto_requestPayment', PAY).catch((x) => x)
    assert.ok(!/12\.5|dead|10\.0\.0|relayer [45]/.test(JSON.stringify([e.message, e.data])), e.message)
    return e
  }
  const before = await run({ handOver: 0 }, secret)
  assert.deepEqual([before.code, before.data], [-32603, { reason: 'FAILED', sent: false }])
  assert.deepEqual([f.disk[0].status, f.looks], ['failed', 0])
  for (const m of ['relayer 400: HTTP request failed', 'relayer 400: refused: these notes are already being relayed', 'relayer 400: simulation reverted: already spent', 'relayer 409: temporarily refused',
    'relayer 504: gateway', 'fetch failed', 'transaction 0x reverted']) {
    for (const told of [undefined, HASH]) {
      const e = await run({ told }, m)
      assert.equal(e.code, ERR.outcomeUnknown, m)
      assert.deepEqual(e.data, { reason: 'OUTCOME_UNKNOWN', sent: 'unknown', ...(told ? { hash: HASH } : {}) })
      assert.equal(f.disk[0].status, 'pending')
      assert.ok(f.looks >= 4, 'the chain was asked more than once')
      // the next identical request warns, however late
      f.fail = undefined
      pass(60 * 60_000)
      await req(SHOP, 'sotto_requestPayment', PAY)
      assert.deepEqual(f.windows.at(-1)!.payload.repeat, ['open'])
    }
  }
  // the chain knows better than the relayer: it landed, or another transaction spent its notes
  const landed = { status: 'landed' as const, hash: HASH as Hex }
  assert.deepEqual(await run({ chain: [{ status: 'open' }, new Error('indexer down'), landed] }, 'relayer 400: rpc down'), { hash: HASH, status: 'included' })
  assert.deepEqual([f.disk[0].status, f.disk[0].hash], ['confirmed', HASH])
  assert.deepEqual((await run({ chain: [{ status: 'dead' }] }, 'relayer 400: already spent')).data, { reason: 'FAILED', sent: false })
  // two proofs were handed over: one that is dead says nothing about the other
  assert.equal((await run({ handOver: 2, chain: [{ status: 'dead' }, { status: 'open' }] }, 'relayer 400: x')).code, ERR.outcomeUnknown)
})

test('record: on disk with its fingerprints before the hand-over; a worker that dies leaves it, and it is settled later', async () => {
  await connected()
  let die!: () => void
  f.hold = new Promise((_, no) => { die = () => no(new Error('late')) })
  void req(SHOP, 'sotto_requestPayment', PAY).catch(() => {})
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(f.sends.length, 1)
  const atDeath = structuredClone(f.disk)
  assert.deepEqual(atDeath.map((x) => [x.status, x.amount, x.account, x.txs]), [['pending', '25 USDC', 0, [{ nullifiers: ['0x00'], commitments: ['0x10'] }]]])
  // a new worker with that disk: the same payment is pointed out (also from another account of the wallet)
  for (const account of [0, 1]) {
    const old = f
    f = fake()
    Object.assign(f, { disk: structuredClone(atDeath), data: old.data, account })
    c = new SottoConnect(f, gate)
    await req(SHOP, 'sotto_requestPayment', PAY)
    assert.deepEqual(f.windows[0].payload.repeat, [account === 0 ? 'open' : 'other'])
    assert.equal(f.looks > 0, account === 0, 'only the paying account can look it up')
    assert.equal(f.disk.find((x) => x.id === atDeath[0].id)!.account, 0)
  }
  // settled from the chain
  for (const [end, status] of [[{ status: 'landed', hash: HASH }, 'confirmed'], [{ status: 'dead' }, 'failed'], [{ status: 'open' }, 'pending']] as const) {
    f = fake()
    Object.assign(f, { disk: structuredClone(atDeath), chain: [end] })
    c = new SottoConnect(f, gate)
    await c.settleSpends(1)
    assert.equal(f.disk[0].status, 'pending', 'another network')
    await c.settleSpends(99901)
    assert.equal(f.disk[0].status, status)
  }
  die()
})

test('record: no disk, no payment; a lock or an account switch while it runs keeps it with the paying account', async () => {
  await connected()
  f.diskFull = true
  const e = await err(req(SHOP, 'sotto_requestPayment', PAY))
  assert.deepEqual([e.data.reason, e.data.sent, f.sends.length], ['UNAVAILABLE', false, 0])
  f.diskFull = false
  let go!: () => void
  f.hold = new Promise((r) => { go = r })
  const first = req(SHOP, 'sotto_requestPayment', PAY)
  await new Promise((r) => setTimeout(r, 10))
  f.account = 1
  c.walletsDropped()
  go()
  assert.deepEqual(await first, { hash: HASH, status: 'included' })
  assert.deepEqual(f.disk.map((x) => [x.status, x.account]), [['confirmed', 0]])
  // locked after the hand-over: the record cannot be finished now; the next unlock settles it
  f.hold = new Promise((r) => { go = r })
  const second = req(SHOP, 'sotto_requestPayment', { ...PAY, amount: '7000000' })
  await new Promise((r) => setTimeout(r, 10))
  f.locked = true
  c.onLock([])
  go()
  await second
  assert.equal(f.disk[1].status, 'pending')
  f.locked = false
  f.chain = [{ status: 'landed', hash: HASH }]
  await c.settleSpends(99901)
  assert.deepEqual([f.disk[1].status, f.disk[1].account], ['confirmed', 1])
})

test('the page goes away: its window closes, nothing is sent, and the place is free for another site', async () => {
  f.answer = (_k, p) => new Promise((_, no) => p.gone.addEventListener('abort', () => no(rejected())))
  const approve = f.approve
  f.approve = ((o: string, k: any, payload: any, gone: AbortSignal, rest: any) => approve(o, k, { ...payload, gone }, gone, rest)) as typeof f.approve
  const pages = ['https://a.example', 'https://b.example', 'https://c.example'].map((o) => ({ o, page: new AbortController() }))
  const open = pages.map(({ o, page }) => err(c.handle(o, { method: 'sotto_connect' }, page.signal)))
  await new Promise((r) => setTimeout(r, 5))
  assert.equal((await err(req(SHOP, 'sotto_connect'))).data.reason, 'RATE_LIMITED')
  pages[1].page.abort()
  assert.equal((await open[1]).code, 4001)
  f.answer = () => true
  assert.equal((await req(SHOP, 'sotto_connect')).connected, true)
  // gone before its window could open: none opens
  f.windows.length = 0
  assert.equal((await err(c.handle(SHOP, { method: 'sotto_requestPayment', params: PAY }, pages[1].page.signal))).code, 4001)
  assert.deepEqual([f.windows.length, f.sends.length], [0, 0])
  // confirmed, and gone while it is sent: it is finished and on record
  const page = new AbortController()
  f.answer = () => { setTimeout(() => page.abort(), 0); return true }
  await c.handle(SHOP, { method: 'sotto_requestPayment', params: PAY }, page.signal)
  assert.equal(f.disk.at(-1)!.status, 'confirmed')
  pages.forEach((p) => p.page.abort())
})

test('limits count per registrable domain: subdomains and ports share them; a payment being sent does not block other sites', async () => {
  for (const [host, site] of [['shop.example', 'shop.example'], ['a.b.shop.example', 'shop.example'], ['pay.shop.co.uk', 'shop.co.uk'], ['shop.co.uk', 'shop.co.uk'], ['x.com.au', 'x.com.au'], ['a.x.io', 'x.io'], ['co.io', 'co.io'],
    ['one.vercel.app', 'one.vercel.app'], ['x.one.vercel.app', 'one.vercel.app'], ['b.s3.amazonaws.com', 'b.s3.amazonaws.com'], ['10.0.0.1', '10.0.0.1'], ['[::1]', '[::1]'], ['localhost', 'localhost'], ['a.shop.localhost', 'shop.localhost'],
    // an ordinary name that reads like a second level elsewhere: one owner, one allowance
    ['a.web.io', 'web.io'], ['b.web.io', 'web.io'], ['a.id.me', 'id.me'], ['x.info.de', 'info.de'], ['a.co.com', 'co.com'], ['a.constructor', 'a.constructor'],
    // shared hosts: neighbours do not share
    ['evil.lovable.app', 'evil.lovable.app'], ['shop.lovable.app', 'shop.lovable.app'], ['x.notion.site', 'x.notion.site'], ['x.up.railway.app', 'x.up.railway.app'], ['a.x.up.railway.app', 'x.up.railway.app'],
    ['x.s3.eu-west-1.amazonaws.com', 'x.s3.eu-west-1.amazonaws.com'], ['x.s3-website-us-east-1.amazonaws.com', 'x.s3-website-us-east-1.amazonaws.com'], ['x.s3.dualstack.eu-west-1.amazonaws.com', 'x.s3.dualstack.eu-west-1.amazonaws.com'],
    ['app-1.a.run.app', 'app-1.a.run.app'], ['a.evilvercel.app', 'evilvercel.app'], ['a.vercelxapp.io', 'vercelxapp.io']]) {
    assert.equal(siteDomain(host), site, host)
  }
  f.answer = () => rejected()
  for (const o of ['https://a.shop.example', 'https://b.shop.example', 'https://shop.example:8443']) assert.equal((await err(req(o, 'sotto_connect'))).code, 4001)
  assert.equal((await err(req('https://c.shop.example', 'sotto_connect'))).data.reason, 'RATE_LIMITED')
  assert.equal(f.windows.length, 3)
  f.answer = () => true
  let go!: () => void
  f.hold = new Promise((r) => { go = r })
  const paying = ['https://p1.test', 'https://p2.test', 'https://p3.test'].map(async (o) => {
    await connected(o)
    return req(o, 'sotto_requestPayment', PAY)
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(f.sends.length, 3)
  assert.equal((await req(OTHER, 'sotto_connect')).connected, true)
  // but the same owner waits, on every subdomain
  assert.equal((await err(req('https://sub.p1.test', 'sotto_connect'))).data.reason, 'PENDING')
  go()
  await Promise.all(paying)
})

// ------------------------------------------------------------------ quotes and swaps

test('quote + swap: bound to the origin, single use, 30 s; always a window; the floor of the window is enforced', async () => {
  await connected()
  await connected(OTHER)
  f.round = (x) => x - 7n // the private rounding
  const ask = () => req(SHOP, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1000000', slippageBps: 100 })
  const q = await ask()
  assert.deepEqual({ ...q, quoteId: '' }, {
    quoteId: '', tokenIn: USDC, tokenOut: WHYPE, amountIn: '1000000', amountOut: '2000000', minOut: '1980000', slippageBps: 100, expiresAt: f.t + QUOTE_TTL_MS,
  })
  assert.equal(f.windows.length, 0)
  assert.equal((await err(req(OTHER, 'sotto_swap', { quoteId: q.quoteId }))).data.reason, 'QUOTE_EXPIRED')
  await req(SITE, 'sotto_connect', {})
  assert.equal((await err(req(SITE, 'sotto_swap', { quoteId: q.quoteId }))).code, 5002, 'nor on the official path')
  f.windows.length = 0
  // the site's own numbers are not read: only the quote id
  assert.deepEqual(await req(SHOP, 'sotto_swap', { quoteId: q.quoteId, tokenIn: FAKE, amountIn: '9', slippageBps: 1000 }), { hash: HASH, status: 'included' })
  assert.equal(f.windows.length, 1)
  assert.deepEqual(f.windows[0].payload, {
    chainId: 99901, network: 'Elysium', pay: '0.999993', tokenIn: { address: USDC, symbol: 'USDC', verified: true }, tokenOut: { address: WHYPE, symbol: 'WHYPE', verified: true },
    expected: '0.000000000001999986', atLeast: '0.000000000001979986', slippageBps: 100, fee: { amount: '0.0012', symbol: 'WHYPE', visible: false, merges: 0, inside: false }, repeat: [],
  })
  assert.equal(f.swaps.length, 1)
  assert.equal(f.swaps[0].amountIn, 999_993n, 'the amount of the window, not rounded again')
  assert.equal(f.swaps[0].o.exactIn, true)
  assert.deepEqual(f.swaps[0].o.cap, { feeToken: WHYPE, fee: 12n * 10n ** 14n, merges: 0 })
  assert.deepEqual(f.swaps[0].o.minOutPer, { out: 1_979_986n, per: 999_993n })
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: q.quoteId }))).data.reason, 'QUOTE_EXPIRED', 'single use')
  const late = await ask()
  pass(QUOTE_TTL_MS + 1)
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: late.quoteId }))).data.reason, 'QUOTE_EXPIRED')
})

test('swap: no session ever covers it; the price falls, the wallet changes or the window stays open too long', async () => {
  await connected()
  c.sessions.start(SHOP, { kinds: ['swap'], maxSpendUsd: 1_000, ttlSec: 600 })
  const ask = async () => {
    pass(20_000)
    return (await req(SHOP, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1000000' })).quoteId
  }
  f.rate = 100n
  await req(SHOP, 'sotto_swap', { quoteId: await ask() })
  assert.equal(f.windows.length, 1, 'a window, whatever the session map says')
  const id = await ask()
  f.rate = 90n
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: id }))).data.reason, 'QUOTE_EXPIRED')
  assert.equal(f.windows.length, 1)
  f.rate = 100n
  const id2 = await ask()
  f.answer = () => { pass(16_000); f.rate = 90n; return true }
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: id2 }))).data.reason, 'QUOTE_EXPIRED')
  f.answer = () => true
  const id3 = await ask()
  c.walletsDropped()
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: id3 }))).data.reason, 'QUOTE_EXPIRED')
  const id4 = await ask()
  f.fail = new Error('relayer 502: bad gateway')
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: id4 }))).code, 5004)
  assert.equal(f.swaps.length, 2)
})

test('swap with the fee paid in the token: it comes out of the amount, and the window counts with what is left', async () => {
  await connected()
  f.fee = { via: 'token', fee: 100_000n, feeToken: USDC }
  f.balance = 1_000_000n // exactly the amount: enough, the fee is inside
  const ask = () => req(SHOP, 'sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: '1000000', slippageBps: 100 })
  await req(SHOP, 'sotto_swap', { quoteId: (await ask()).quoteId })
  const p = f.windows[0].payload
  // the fee can rise by a fifth: that much is kept out of the swap, and "You pay" has it in
  assert.deepEqual([p.pay, p.expected, p.atLeast, p.blocked], ['1', '0.00000000000176', '0.0000000000017424', undefined])
  assert.deepEqual(p.fee, { amount: '0.12', symbol: 'USDC', visible: true, merges: 0, inside: true })
  assert.equal(f.swaps[0].amountIn, 880_000n)
  f.fee = { via: 'token', fee: 1_000_000n, feeToken: USDC }
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: (await ask()).quoteId }))).code, 4001)
  assert.match(f.windows[1].payload.blocked, /smaller than the relayer fee/)
  assert.equal(f.swaps.length, 1)
})

test('quotes: at most 5 % slippage; priced for the amount asked, so the private rounding is not in them', async () => {
  await connected()
  await connected(OTHER)
  const q = (o: string, extra = {}) => req(o, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '123456789', ...extra })
  assert.equal((await err(q(SHOP, { slippageBps: 501 }))).code, -32602)
  assert.equal((await err(q(SHOP, { tokenOut: 'USDC' }))).code, -32602)
  f.round = () => assert.fail('a quote must not pick (or look up) the private rounding')
  const a = await q(SHOP)
  const b = await q(OTHER)
  assert.deepEqual([a.amountIn, a.amountOut, a.minOut], ['123456789', '246913578', '239506170'])
  assert.deepEqual([a.amountIn, a.amountOut, a.minOut], [b.amountIn, b.amountOut, b.minOut])
  assert.ok(!('route' in a) && !('usd' in a))
})

test('disconnect: only the site itself; its quotes go with it', async () => {
  await connected()
  await connected(OTHER)
  const q = await req(SHOP, 'sotto_quote', { tokenIn: 'USDC', tokenOut: 'HYPE', amountIn: '1000000' })
  assert.equal(await req(SHOP, 'sotto_disconnect'), true)
  assert.deepEqual(Object.keys(f.data), [OTHER])
  assert.equal((await err(req(SHOP, 'sotto_disconnect'))).data.reason, 'NOT_CONNECTED')
  await connected()
  assert.equal((await err(req(SHOP, 'sotto_swap', { quoteId: q.quoteId }))).data.reason, 'QUOTE_EXPIRED')
})
