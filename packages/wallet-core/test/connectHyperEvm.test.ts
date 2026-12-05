/**
 * Sotto Connect -> HyperEVM (src/connect.ts sotto_hyperEvmQuote / sotto_hyperEvmSend / sotto_hyperEvmJobs) over the
 * REAL HyperEvmBridge (src/hyperEvm.ts) against a mocked keeper / Relay quote proxy / vault / chain: the same bridge
 * the popup's Swap uses. What is checked here is what the router lets through: the origin and the grant, the 5 USDC
 * minimum, the privacy rounding, the approval window on every send (never a session), the rule that a relayer fee in
 * USDC is never paid without the user's explicit yes, and single-use quotes. Also the capabilities the site reads to
 * tell an older extension ("update Sotto") from a current one.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeFunctionData, encodeFunctionData, keccak256, parseAbi, type Address } from 'viem'
import { SottoKeys, HYPEREVM, relayOrderId, MemoryStore } from '@sotto/client'
import { HyperEvmBridge } from '../src/hyperEvm'
import { SottoConnect, HYPEREVM_MIN_USDC, type ConnectBackend, type ConnectGrants, type ConnectWallet } from '../src/connect'

const LIVE = JSON.parse(readFileSync(new URL('../../client/test/fixtures-relay-hypercore.json', import.meta.url), 'utf8'))
const DEPOSIT = parseAbi(['function depositErc20(address,address,uint256,bytes32)'])
const keys = new SottoKeys(new TextEncoder().encode('bob'.padEnd(32, '_')))
const D = { perpsBridge: '0x561D7c06069cc069cfd10D9C15D014CbCE0396A5', USDC: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' }
const USDC = D.USDC as Address
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const TO = '0x3333333333333333333333333333333333333333' as Address
const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address
const SITE = 'https://sottoprivacy.xyz'
const EVIL = 'https://evil.example'
const T0 = 1_796_067_109_089 // the fixture's quote time: its deadlines are about 7 days later

function relayAnswer(body: any) {
  const x = JSON.parse(JSON.stringify(LIVE.fund))
  const od = x.protocol.v2.orderData
  od.inputs[0].payment.amount = body.amount
  od.inputs[0].refunds[0].recipient = body.user
  const cur = body.destinationCurrency
  // HYPE at $40: Relay pays native HYPE wei for the USDC
  const worth = cur === HYPEREVM.hype ? (BigInt(body.amount) * 10n ** 12n) / 40n : BigInt(body.amount)
  od.inputs[0].refunds[1] = { ...od.inputs[0].refunds[1], chainId: 'hyperevm', recipient: body.recipient, currency: cur }
  od.output.chainId = 'hyperevm'
  od.output.payments[0] = { recipient: body.recipient, currency: cur, minimumAmount: String((worth * 980n) / 1000n), expectedAmount: String((worth * 995n) / 1000n) }
  x.protocol.v2.orderId = relayOrderId(od)
  const d = decodeFunctionData({ abi: DEPOSIT, data: x.steps[1].items[0].data.data })
  x.steps[1].items[0].data.data = encodeFunctionData({ abi: DEPOSIT, args: [body.user, d.args[1], BigInt(body.amount), x.protocol.v2.orderId] })
  return x
}

interface Setup {
  c: SottoConnect
  t: { now: number }
  calls: string[]
  spent: { amount: bigint; allowVisibleFee: boolean }[]
  approvals: { kind: string; payload: any }[]
  answer: { reject: boolean }
  actions: any[]
  grants: ConnectGrants
}

/** `fee`: how the vault would pay the relayer (a private HYPE gas note, or the token itself = visible) */
function setup(o: { fee?: 'gas-note' | 'token'; noHyperEvm?: boolean; noKeeper?: boolean; share?: boolean; noHl?: boolean; hlPrice?: string } = {}): Setup {
  const t = { now: T0 }
  const calls: string[] = []
  const spent: Setup['spent'] = []
  const approvals: Setup['approvals'] = []
  const answer = { reject: false }
  const actions: any[] = []
  const grants: ConnectGrants = { [SITE]: { balancesShared: o.share ?? true, grantedAt: T0, lastUsed: T0 } }
  const f = (async (url: string, init?: any) => {
    const path = new URL(url).pathname
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/info') return Response.json({ HYPE: o.hlPrice ?? '40.0', BTC: '90000' })
    if (path === '/v1/bridge/quote') return Response.json(relayAnswer(JSON.parse(init.body)))
    if (path === '/v1/jobs' && init?.method === 'POST') return Response.json({ id: 'x', state: 'waiting' })
    if (path.startsWith('/v1/jobs/')) return Response.json({ state: 'forwarded', forwarded: true })
    return new Response('no', { status: 404 })
  }) as unknown as typeof fetch
  const bridge = new HyperEvmBridge({
    keys, store: new MemoryStore(), chainId: 99901, keeperUrl: o.noKeeper ? undefined : 'https://bridge.test', hlApi: o.noHl ? undefined : 'https://hl.test', deployment: D, fetch: f, now: () => t.now,
    vault: {
      async spendToAdapter(token, amount, _adapter, _data, x) {
        calls.push('vault')
        // the client library's own rule (vaultWallet.ts): a visible fee is refused unless allowed
        if (o.fee === 'token' && !x?.allowVisibleFee) throw Object.assign(new Error('No free private HYPE for the relayer fee: paying it in this token would make the token visible.'), { code: 'FEE_TOKEN_VISIBLE' })
        spent.push({ amount, allowVisibleFee: !!x?.allowVisibleFee })
        return '0xabc'
      },
      feePreview: async (token: Address) => (o.fee === 'token' ? { via: 'token' as const, fee: 500_000n, feeToken: token } : { via: 'gas-note' as const, fee: 2_000_000_000_000_000n, feeToken: WHYPE }),
    },
    chain: { forwarderCodeHash: async () => keccak256('0x01'), feeBps: async () => 5n },
  })
  const wallet = {
    ticketsAvailable: false,
    async balances() { return [] },
    async quote() { return { amountOut: 0n, route: '' } },
    async fee() { return 0n },
    // rounds to whole USDC (stand-in for the privacy rounding)
    async exitPreview(_token: Address, amount: bigint) {
      calls.push('exitPreview')
      const r = (amount / 1_000_000n) * 1_000_000n
      return { amount: r, requested: amount, rounded: r !== amount, leftover: amount - r, warnings: r !== amount ? [{ code: 'ROUNDED_EXIT', level: 'info', message: 'Rounded' }] : [] }
    },
    async swap() { throw new Error('no') },
    async buyFast() { throw new Error('no') },
    async sellFast() { throw new Error('no') },
    async tickets() { return [] },
    async warmTickets() {},
  } as unknown as ConnectWallet
  const b: ConnectBackend = {
    unlocked: () => true,
    ensureUnlocked: async () => {},
    grants: () => grants,
    saveGrants: async () => {},
    async approve(_origin, kind, payload) {
      approvals.push({ kind, payload })
      if (answer.reject) throw Object.assign(new Error('User rejected the request'), { code: 4001 })
      return (kind === 'sottoConnect' ? { balancesShared: true } : true) as never
    },
    publicAddress: () => ME,
    grantAccount: async () => {},
    revokeAccounts: async () => {},
    network: async () => ({ chainId: 99901, name: 'Elysium', whype: WHYPE, usdc: USDC }),
    wallet: () => wallet,
    perps: () => { throw new Error('Perps are not available here yet') },
    ...(o.noHyperEvm ? {} : { hyperEvm: () => bridge }),
    tokenInfo: async () => ({ symbol: 'USDC', decimals: 6 }),
    provisionTickets: () => {},
    run: (fn) => fn(),
    emit: () => {},
    now: () => t.now,
    onAction: (_o, a) => actions.push(a),
  }
  const c = new SottoConnect(b, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  return { c, t, calls, spent, approvals, answer, actions, grants }
}

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return (e as any).code
  }
  return 'resolved'
}
const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return (e as any).data?.reason
  }
  return 'resolved'
}

test('quote: rounded amount, costs in base units, what arrives, the public note; nothing signed, no window', async () => {
  const s = setup()
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '250400000', to: TO.toLowerCase() } })) as any
  assert.equal(q.recipient, TO, 'checksummed')
  assert.equal(q.requested, '250400000')
  assert.equal(q.amount, '250000000', 'rounded before the bridge plans it')
  assert.equal(q.rounded, true)
  assert.equal(q.spend, '250325000', '250 + 0.20 keeper + 0.05% bridge')
  assert.deepEqual(q.fees, { bridge: '125000', keeper: '200000', relay: q.fees.relay })
  assert.equal(q.minReceive, '245000000')
  assert.equal(q.asset, 'USDC')
  assert.equal(q.receiveDecimals, 6)
  assert.equal(q.feeVisible, false)
  assert.deepEqual(q.relayerFee, { amount: '2000000000000000', token: 'HYPE', decimals: 18 })
  assert.equal(q.minAmount, HYPEREVM_MIN_USDC.toString())
  assert.match(q.publicNote, /public transfer/)
  assert.ok(q.warnings.some((w: any) => w.code === 'ROUNDED_EXIT'))
  assert.equal(s.approvals.length, 0)
  assert.ok(!s.calls.includes('vault') && !s.calls.includes('POST /v1/jobs'))
})

test('send: always the approval window (full recipient, fees, what arrives, public note), then keeper job, then the vault', async () => {
  const s = setup()
  // a trading session never covers a HyperEVM send
  await s.c.handle(SITE, { method: 'sotto_startSession', params: { maxSpendUsd: 10_000, ttlSec: 3600, kinds: ['swap', 'ticket', 'perps'] } })
  s.approvals.length = 0
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })) as any
  const r = (await s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId } })) as any
  assert.equal(s.approvals.length, 1)
  const w = s.approvals[0]
  assert.equal(w.kind, 'sottoAction')
  assert.equal(w.payload.action, 'hyperEvmSend')
  assert.equal(w.payload.title, 'Send to HyperEVM')
  const rows = Object.fromEntries(w.payload.rows)
  assert.equal(rows['Recipient on HyperEVM'], TO, 'the FULL recipient')
  assert.equal(rows['Leaves your private balance'], '5.2025 USDC')
  assert.match(rows['Relayer fee'], /HYPE \(private HYPE\)/)
  assert.match(rows['Arrives'], /at least/)
  assert.match(w.payload.note, /public transfer/)
  assert.match(w.payload.note, /cannot be undone/)
  assert.deepEqual(s.calls.slice(-2), ['POST /v1/jobs', 'vault'], 'keeper first, then the private payment')
  assert.equal(s.spent[0].allowVisibleFee, false)
  assert.deepEqual([r.stage, r.recipient, r.amount], ['sent', TO, '5000000'])
  assert.deepEqual(s.actions, [{ kind: 'hyperEvm', usd: 5 }])
  // single use
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId } })), 5002)
  const jobs = (await s.c.handle(SITE, { method: 'sotto_hyperEvmJobs' })) as any[]
  assert.equal(jobs[0].stage, 'forwarded')
})

test('a rejected window sends nothing (and uses up the quote)', async () => {
  const s = setup()
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })) as any
  s.answer.reject = true
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId } })), 4001)
  assert.ok(!s.calls.includes('vault') && !s.calls.includes('POST /v1/jobs'))
  s.answer.reject = false
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId } })), 5002)
})

test('5 USDC minimum: below it is refused before any bridge quote, with BELOW_MINIMUM', async () => {
  const s = setup()
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '4999999', to: TO } })), -32602)
  assert.equal(await reasonOf(s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '4999999', to: TO } })), 'BELOW_MINIMUM')
  assert.ok(!s.calls.includes('POST /v1/bridge/quote'))
  // exactly 5 USDC is fine
  assert.equal(typeof (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })), 'object')
})

test('a relayer fee in USDC (no free private HYPE) is never paid without an explicit yes; with it the window says so again', async () => {
  const s = setup({ fee: 'token' })
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })) as any
  assert.equal(q.feeVisible, true)
  assert.deepEqual(q.relayerFee, { amount: '500000', token: 'USDC', decimals: 6 })
  assert.equal(q.spend, '5702500', 'the true total: 5.2025 + 0.5 USDC fee')
  assert.ok(q.warnings.some((w: any) => w.code === 'FEE_TOKEN_VISIBLE'))
  // no yes: refused before any window, nothing sent, the quote stays usable
  for (const allowVisibleFee of [undefined, false]) {
    const p = s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId, ...(allowVisibleFee === undefined ? {} : { allowVisibleFee }) } })
    assert.equal(await reasonOf(p), 'FEE_TOKEN_VISIBLE')
  }
  assert.equal(s.approvals.length, 0)
  assert.ok(!s.calls.includes('vault') && !s.calls.includes('POST /v1/jobs'))
  // a non-boolean is not a yes
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId, allowVisibleFee: 'yes' } })), -32602)
  // the yes: the window names the USDC fee, then the vault spend is allowed to pay it
  await s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId, allowVisibleFee: true } })
  const w = s.approvals[0].payload
  assert.equal(w.title, 'Send to HyperEVM (fee in USDC)')
  assert.match(Object.fromEntries(w.rows)['Relayer fee'], /0\.5 USDC \(paid in USDC: visible/)
  assert.equal(s.spent[0].allowVisibleFee, true)
})

test('a yes to a USDC fee counts only for a quote that showed it: a quote with private HYPE never pays in USDC', async () => {
  // the quote had private HYPE; by the send the gas note is gone: the vault refuses the visible fee even though the
  // site passed allowVisibleFee (the user was never shown a USDC fee)
  const s = setup()
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })) as any
  assert.equal(q.feeVisible, false)
  ;(s as any).spent.length = 0
  const send = s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId, allowVisibleFee: true } })
  await send
  assert.equal(s.spent[0].allowVisibleFee, false, 'allowVisibleFee is not passed through for a quote without a visible fee')
})

test('origin gate, grant and sharing: unknown origin 4100, not connected 4100, balances not shared 4100', async () => {
  const s = setup()
  assert.equal(await code(s.c.handle(EVIL, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })), 4100)
  assert.equal(await code(s.c.handle(EVIL, { method: 'sotto_hyperEvmSend', params: { quoteId: 'x' } })), 4100)
  assert.equal(await code(s.c.handle('https://sottoprivacy.xyz.evil.example', { method: 'sotto_hyperEvmSend', params: { quoteId: 'x' } })), 4100)
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })) as any
  // a quote belongs to its origin: after a disconnect it is gone
  delete s.grants[SITE]
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId } })), 4100)
  const n = setup({ share: false })
  assert.equal(await code(n.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })), 4100)
  assert.ok(!s.calls.includes('vault'))
})

test('params: amount in base units, a real 0x recipient, a known quote id; expired quotes are 5002', async () => {
  const s = setup()
  for (const params of [{ amount: '5', to: 'sotto1abc' }, { amount: 5_000_000, to: TO }, { amount: '5000000' }, { amount: '5000000', to: '0x0000000000000000000000000000000000000000' }]) {
    assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params })), -32602, JSON.stringify(params))
  }
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: {} })), -32602)
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: 'nope' } })), 5002)
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })) as any
  s.t.now += 61_000
  assert.equal(await code(s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId } })), 5002)
  assert.equal(s.approvals.length, 0)
})

test("own public address: allowed, with a warning that it links the payout", async () => {
  const s = setup()
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: ME } })) as any
  assert.ok(q.warnings.some((w: any) => w.code === 'OWN_ADDRESS'))
})

test('capabilities: sotto_getState and sotto_connect carry hyperevm when the bridge is there; a wallet without it answers 4200', async () => {
  const s = setup()
  const st = (await s.c.handle(SITE, { method: 'sotto_getState' })) as any
  assert.equal(st.version, '1')
  assert.ok(st.capabilities.includes('hyperevm'))
  assert.ok(!st.capabilities.includes('hlSpot'), 'no perps here: no spot either')
  const k = setup({ noKeeper: true })
  assert.ok(!((await k.c.handle(SITE, { method: 'sotto_getState' })) as any).capabilities.includes('hyperevm'))
  assert.equal(await code(k.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })), 5003)
  const old = setup({ noHyperEvm: true })
  assert.equal(await code(old.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: TO } })), 4200)
  // a disconnected site learns nothing about the wallet
  delete s.grants[SITE]
  assert.equal(((await s.c.handle(SITE, { method: 'sotto_getState' })) as any).capabilities, undefined)
})

test('HYPE payout: the recipient gets native HYPE, the floor comes from the Hyperliquid price, the window says HYPE', async () => {
  const s = setup()
  const st = (await s.c.handle(SITE, { method: 'sotto_getState' })) as any
  assert.ok(st.capabilities.includes('hyperevmHype'))
  const q = (await s.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '100000000', to: TO, asset: 'HYPE' } })) as any
  assert.equal(q.asset, 'HYPE')
  assert.equal(q.receiveDecimals, 18)
  assert.equal(q.spend, '100250000', 'the private balance pays USDC: 100 + 0.20 keeper + 0.05% bridge')
  assert.equal(q.receive, String((100n * 10n ** 18n * 995n) / 40n / 1000n), '≈ 2.4875 HYPE at $40')
  assert.ok(s.calls.includes('POST /info'), 'the HYPE price came from the HL proxy')
  const r = (await s.c.handle(SITE, { method: 'sotto_hyperEvmSend', params: { quoteId: q.quoteId } })) as any
  assert.equal(r.asset, 'HYPE')
  const w = s.approvals.at(-1)!
  assert.equal(w.payload.title, 'Send to HyperEVM as HYPE')
  assert.ok(w.payload.rows.some(([k, v]: [string, string]) => k === 'Arrives' && /HYPE/.test(v) && !/USDC/.test(v)))
  assert.equal(s.spent.at(-1)!.amount, 100_250_000n)
  const jobs = (await s.c.handle(SITE, { method: 'sotto_hyperEvmJobs' })) as any[]
  assert.equal(jobs[0].asset, 'HYPE')
})

test('HYPE payout: a quote paying less than 95% of the USDC at the HL price is refused; no HL proxy = no hyperevmHype; a bad asset is invalid', async () => {
  // HL says $20 while Relay pays as if $40: half of what the money is worth -> refused before anything is signed
  const low = setup({ hlPrice: '20' })
  assert.notEqual(await code(low.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '100000000', to: TO, asset: 'HYPE' } })), 'resolved')
  assert.ok(!low.calls.includes('POST /v1/jobs') && !low.calls.includes('vault'))
  const n = setup({ noHl: true })
  const st = (await n.c.handle(SITE, { method: 'sotto_getState' })) as any
  assert.ok(st.capabilities.includes('hyperevm') && !st.capabilities.includes('hyperevmHype'))
  assert.equal(await reasonOf(n.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '100000000', to: TO, asset: 'HYPE' } })), 'ASSET_UNSUPPORTED')
  assert.equal(await code(low.c.handle(SITE, { method: 'sotto_hyperEvmQuote', params: { amount: '100000000', to: TO, asset: 'ETH' } })), -32602)
})
