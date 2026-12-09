/**
 * The numbers a swap shows against the swap that is made, through the REAL wallet (VaultWalletAdapter over
 * SottoVaultWallet) with a mocked relayer, indexer, RPC and prover: the official site (sotto_quote, sotto_swap,
 * sotto_submitPrepared, trading sessions) and the popup. What leaves the balance of the paid token, a fee paid in it
 * included, is never more than "You pay"; the minimum in the proof is never less than "At least".
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeAbiParameters, parseUnits, type Address } from 'viem'
import { VAULT_ORDER_ABI, type Route } from '@sotto/client'
import { ERR } from '../src/errors'
import { SottoConnect, type ConnectBackend, type ConnectGrants } from '../src/connect'
import { VaultWalletAdapter } from '../src/privateWallet'
import { chain } from './dappVault'
import { mockVault, ADAPTER, MEME, USDC, WHYPE } from '../../client/test/mockVault'

const SITE = 'https://sottoprivacy.xyz'
const U = 10n ** 6n
const E18 = 10n ** 18n
const W = 10n ** 15n
const F = 50_000n
const RUNS = 40
const ODD = 102_999_999_999n
const ROUND = 100_000n * U
const usdc = (...amounts: bigint[]) => amounts.map((amount) => ({ amount, token: USDC }))
const hype = (...amounts: bigint[]) => amounts.map((amount) => ({ amount, token: WHYPE }))
const GAS = hype(100n * W)

function setup(notes: { amount: bigint; token: Address }[]) {
  const fees = { swap: { [USDC]: F, [WHYPE]: W }, transfer: { [USDC]: F, [WHYPE]: W } } as Record<string, Record<string, bigint>>
  const m = mockVault({ notes, env: { fees }, options: { quick: { tickMs: 0 } } })
  const a = new VaultWalletAdapter({
    network: { chainId: 31337, name: 'Local', rpcUrl: 'http://rpc', currency: { name: 'H', symbol: 'H', decimals: 18 }, tokens: [], private: { deployment: m.w.dep } },
    indexerUrl: 'http://idx', relayerUrl: 'http://rel', artifacts: {},
  } as any, m.keys, 'x') as any
  a.w = m.w
  m.w.onProgress = (p) => a.progress(p)
  /** `rate`: output per 1000 of input; `t`: Connect's clock */
  const s = { t: 1_000_000, rate: 2_000n, quotes: 0, onWindow: (): unknown => true }
  const inner = m.w as any
  inner.quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => {
    s.quotes++
    return [{ venue: 'montra', description: 'test route', tokenIn, tokenOut, amountIn, amountOut: (amountIn * s.rate * 10n ** (tokenOut === USDC ? 0n : 12n)) / (1000n * 10n ** (tokenIn === USDC ? 0n : 12n)) } as unknown as Route]
  }
  inner.routeExecution = async () => ({ target: ADAPTER, callData: '0x', nativeIn: false, nativeOut: false, usePermit2: false })
  const grants: ConnectGrants = {}
  const windows: { kind: string; payload: any }[] = []
  const c = new SottoConnect({
    unlocked: () => true, ensureUnlocked: async () => {}, grants: () => grants, saveGrants: async () => {},
    approve: async (_o: string, kind: string, payload: any) => {
      windows.push({ kind, payload })
      if (kind === 'sottoConnect') return { balances: false }
      const r = kind === 'sottoAction' ? await s.onWindow() : true
      if (r instanceof Error) throw r
      return r
    },
    publicAddress: () => '0x', network: async () => ({ chainId: 31337, name: 'Local', whype: WHYPE, usdc: USDC }), wallet: () => a, perps: () => null,
    run: (fn: any) => fn(), emit() {}, now: () => s.t,
    tokenInfo: async (_c: number, t: Address) => ({ symbol: t === USDC ? 'USDC' : t === WHYPE ? 'WHYPE' : 'MEME', decimals: t === USDC ? 6 : 18 }),
    grantAccount: async () => ({ accounts: ['0x'], chainId: 31337 }), onAction() {},
  } as unknown as ConnectBackend, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  const req = (method: string, params?: unknown): Promise<any> => c.handle(SITE, { method, params })
  /** the last window's "You pay" and "At least" */
  const shown = (tokenIn: Address = USDC) => {
    const rows = Object.fromEntries(windows.at(-1)!.payload.rows) as Record<string, string>
    return { rows, pay: parseUnits(rows['You pay'].split(' ')[0], tokenIn === USDC ? 6 : 18), least: parseUnits(rows['At least'].split(' ')[0], 18) }
  }
  return { ...m, fees, a, c, req, windows, shown, s }
}
type X = ReturnType<typeof setup>

/** the swap handed to the relayer: what leaves the paid token's balance, what is swapped, the minimum it accepts */
function made(x: X, i = x.env.submitted.length - 1) {
  const { extData } = x.env.submitted[i].body
  const [order] = decodeAbiParameters(VAULT_ORDER_ABI, extData.adapterData) as any
  return { swapped: -BigInt(extData.extAmount), leaves: -BigInt(extData.extAmount) + BigInt(extData.fee), fee: BigInt(extData.fee), gasFee: BigInt(extData.gasFee), minOut: order.minOut as bigint }
}
const within = (x: X, s: { pay: bigint; least: bigint }, why: string) => {
  const m = made(x)
  assert.ok(m.leaves <= s.pay, `${why}: ${m.leaves} left, shown ${s.pay}`)
  assert.ok(m.minOut >= s.least, `${why}: minimum ${m.minOut}, shown ${s.least}`)
  return m
}
/** at most 3 significant digits: the public amount tells nothing exact (privacy audit #3) */
const isRound = (v: bigint) => /^\d{1,3}0*$/.test(v.toString())
const fails = (p: Promise<unknown>) => p.then(() => assert.fail('expected an error'), (e) => e as { code: number; message: string })
async function connected(notes: Parameters<typeof setup>[0]) {
  const x = setup(notes)
  await x.req('sotto_connect')
  return x
}
const form = (amountIn: bigint, tokenIn: Address = USDC) => ({ tokenIn, tokenOut: MEME, amountIn: String(amountIn), slippageBps: 100 })

// ------------------------------------------------------------------ the site: sotto_quote, sotto_swap

for (const [name, notes] of [['the fee is paid in the token', usdc(200_000n * U)], ['a private HYPE note pays the fee', [...usdc(200_000n * U), ...GAS]]] as const) {
  test(`site swap, ${name}: the window and the quote are the limits (${RUNS} random roundings each)`, async () => {
    for (const amountIn of [ODD, ROUND]) {
      for (let i = 0; i < RUNS; i++) {
        const x = await connected([...notes])
        if (i % 2) {
          const q = await x.req('sotto_quote', form(amountIn))
          await x.req('sotto_swap', { quoteId: q.quoteId })
          assert.deepEqual([BigInt(q.amountIn), BigInt(q.minOut)], [x.shown().pay, x.shown().least], 'the site and the window show the same')
        } else await x.req('sotto_swap', form(amountIn))
        const m = within(x, x.shown(), `${amountIn}, run ${i}`)
        assert.ok(m.leaves <= amountIn)
        assert.ok(isRound(m.swapped), `${m.swapped} is a rounded public amount`)
        assert.equal(x.env.submitted.length, 1)
        assert.equal(x.env.proofs, 1)
      }
    }
  })
}

test('the fee row says where the relayer fee comes from; sotto_quote has no separate HYPE fee when "You pay" includes it', async () => {
  const x = await connected(usdc(200_000n * U))
  const q = await x.req('sotto_quote', form(ROUND))
  assert.equal(q.gasFee, undefined)
  await x.req('sotto_swap', { quoteId: q.quoteId })
  assert.equal(x.shown().rows['Swap fee'], '0.3 % and a relayer fee of up to 0.06 USDC (both included above)')
  const y = await connected([...usdc(200_000n * U), ...GAS])
  const r = await y.req('sotto_quote', form(ROUND))
  assert.deepEqual([r.gasFee, r.amountIn, r.transactions], [String((W * 12n) / 10n), String(ROUND), undefined])
  await y.req('sotto_swap', { quoteId: r.quoteId })
  assert.equal(y.shown().rows['Swap fee'], '0.3 % (included above) and a relayer fee of up to 0.0012 HYPE from your private HYPE')
  assert.equal(y.shown().rows['Transactions'], undefined)
  assert.deepEqual([made(y).fee, made(y).gasFee, made(y).swapped], [0n, W, ROUND])
})

test('a window confirmed 16 minutes later still swaps the amount it shows', async () => {
  for (let i = 0; i < 15; i++) {
    const x = await connected([...usdc(200_000n * U), ...GAS])
    const now = Date.now
    x.s.onWindow = () => { x.s.t += 16 * 60_000; Date.now = () => now() + 16 * 60_000; return true }
    try {
      await x.req('sotto_swap', form(ODD))
    } finally {
      Date.now = now
    }
    assert.equal(within(x, x.shown(), `run ${i}`).leaves, x.shown().pay)
  }
})

test('the price falls while the window is open: within the slippage the shown minimum stays, beyond it nothing is sent (5002)', async () => {
  for (const notes of [usdc(200_000n * U), [...usdc(200_000n * U), ...GAS]]) {
    const x = await connected(notes)
    x.s.onWindow = () => { x.s.rate = 1_990n; return true }
    await x.req('sotto_swap', form(ROUND))
    assert.equal(made(x).minOut, x.shown().least)
    const y = await connected(notes)
    y.s.onWindow = () => { y.s.rate = 1_970n; return true }
    const e = await fails(y.req('sotto_swap', form(ROUND)))
    assert.deepEqual([e.code, y.env.submitted.length, y.env.proofs], [ERR.quoteExpired, 0, 0])
    assert.match(e.message, /price moved/i)
  }
})

test('the relayer raises its fee while the window is open: up to the shown fee it is paid, above it nothing is sent (5002)', async () => {
  for (const [fee, ok] of [[(F * 12n) / 10n, true], [(F * 12n) / 10n + 1n, false]] as const) {
    const x = await connected(usdc(200_000n * U))
    x.s.onWindow = () => { x.fees.swap[USDC] = fee; (x.w as any).relayer.dropFeeCache(); return true }
    const run = x.req('sotto_swap', form(ROUND))
    if (ok) {
      await run
      assert.equal(within(x, x.shown(), 'risen fee').fee, fee)
    } else assert.deepEqual([(await fails(run)).code, x.env.submitted.length], [ERR.quoteExpired, 0])
  }
})

test('the private HYPE for the fee is gone when the window is confirmed: the fee does not move into the token unasked', async () => {
  const x = await connected([...usdc(200_000n * U), ...GAS])
  const gas = [...(await (x.w as any).allNotes({ cached: true })).notes].find((n: any) => n.amount === 100n * W)!
  x.s.onWindow = () => { (x.w as any).pending.add?.(gas.commitment.toString()) ?? (x.w as any).pending.set(gas.commitment.toString(), Date.now()); return true }
  const e = await fails(x.req('sotto_swap', form(ROUND)))
  assert.deepEqual([e.code, x.env.submitted.length], [ERR.quoteExpired, 0])
})

test('speed: after a quick confirm one proof, at most the one quote of its route, no new fee table from the relayer', async () => {
  for (const [notes, byId] of [usdc(200_000n * U), [...usdc(200_000n * U), ...GAS]].flatMap((n) => [[n, true], [n, false]] as const)) {
    const x = await connected(notes)
    let before = { quotes: 0, asked: 0 }
    const asked = () => x.env.requests.filter((r) => r.includes('/vault/fees') || r.includes('/vault/quote')).length
    x.s.onWindow = () => { before = { quotes: x.s.quotes, asked: asked() }; return true }
    await x.req('sotto_swap', byId ? { quoteId: (await x.req('sotto_quote', form(ODD))).quoteId } : form(ODD))
    // with a quoteId the route comes from the background quote of the panel
    assert.deepEqual([x.s.quotes - before.quotes, asked() - before.asked, x.env.proofs], [byId ? 0 : 1, 0, 1])
  }
})

// ------------------------------------------------------------------ the fee from private HYPE is a limit too

test('a private HYPE note pays, and the relayer raises its fee while the window is open: up to the shown fee, else nothing is sent', async () => {
  for (const [tokenIn, amountIn] of [[USDC, 100n * U], [WHYPE, 1_000n * W]] as const) {
    for (const fee of [W, (W * 12n) / 10n, (W * 12n) / 10n + 1n, 3n * W, 10n * W, 50n * W]) {
      const x = await connected([...usdc(1_000n * U), ...hype(5_000n * W, 900n * W)])
      const q = await x.req('sotto_quote', form(amountIn, tokenIn))
      x.s.onWindow = () => { for (const k of ['swap', 'transfer']) x.fees[k][WHYPE] = fee; (x.w as any).relayer.dropFeeCache(); return true }
      const run = x.req('sotto_swap', { quoteId: q.quoteId })
      const why = `${tokenIn === USDC ? 'USDC' : 'HYPE'}, fee ${fee}`
      if (fee <= (W * 12n) / 10n) {
        await run
        const m = made(x)
        assert.equal(m.gasFee + m.fee, fee, why)
        if (tokenIn === WHYPE) assert.ok(m.leaves + m.gasFee <= BigInt(q.amountIn) && BigInt(q.amountIn) === x.shown(WHYPE).pay, why)
        else assert.ok(m.gasFee <= BigInt(q.gasFee), why)
        // 50 times: the wallet's own fee guard is the first to stop it
      } else assert.deepEqual([(await fails(run)).code, x.env.submitted.length, x.env.proofs], [fee === 50n * W ? ERR.serviceUnavailable : ERR.quoteExpired, 0, 0], why)
    }
  }
})

test('notes that have to be merged first: the window shows the number of transactions and the fees of all of them, and both hold', async () => {
  for (const [name, notes, tokenIn, amountIn] of [
    ['USDC in 6 notes, one HYPE note', [...usdc(...Array(6).fill(20n * U)), ...GAS], USDC, 90n * U],
    ['USDC in 6 notes, no HYPE', usdc(...Array(6).fill(20n * U)), USDC, 90n * U],
    ['HYPE in 8 notes', hype(...Array(8).fill(200n * W)), WHYPE, 900n * W],
    ['HYPE in 2 notes', hype(1_000n * W, 500n * W), WHYPE, 900n * W],
  ] as const) {
    const x = await connected([...notes])
    chain(x as any)
    const q = await x.req('sotto_quote', form(amountIn, tokenIn))
    await x.req('sotto_swap', { quoteId: q.quoteId })
    const s = x.shown(tokenIn)
    const all = x.env.submitted.map((_, i) => x.env.submitted[i].body.extData)
    const sum = (f: (e: any) => string) => all.reduce((a, e) => a + BigInt(f(e)), 0n)
    const [gas, fee, out] = [sum((e) => e.gasFee), sum((e) => e.fee), -sum((e) => e.extAmount)]
    const told = Number(/^up to (\d+)/.exec(s.rows.Transactions ?? 'up to 1')![1])
    assert.equal(q.transactions ?? 1, told, name)
    assert.ok(all.length <= told, `${name}: ${all.length} sent, ${told} shown`)
    assert.ok(out + fee + (tokenIn === WHYPE ? gas : 0n) <= s.pay, `${name}: ${out} + ${fee} + ${gas} left, ${s.pay} shown`)
    if (tokenIn === USDC && gas) assert.ok(gas <= BigInt(q.gasFee), `${name}: ${gas} HYPE paid, ${q.gasFee} shown`)
    assert.equal(name.includes('2 notes'), told === 1, name)
  }
})

test('a merge more than shown (a note went meanwhile) is not made', async () => {
  const x = await connected([...usdc(60n * U, 40n * U, 30n * U, 30n * U), ...GAS])
  chain(x as any)
  const q = await x.req('sotto_quote', form(90n * U))
  assert.equal(q.transactions, undefined)
  const big = (await (x.w as any).allNotes({ cached: true })).notes.find((n: any) => n.amount === 60n * U)
  x.s.onWindow = () => { (x.w as any).pending.add?.(big.commitment.toString()) ?? (x.w as any).pending.set(big.commitment.toString(), Date.now()); return true }
  assert.deepEqual([(await fails(x.req('sotto_swap', { quoteId: q.quoteId }))).code, x.env.submitted.length], [ERR.quoteExpired, 0])
})

test('a proof made ahead at a higher HYPE fee than the one shown since is not relayed', async () => {
  const x = await connected([...usdc(200_000n * U), ...GAS])
  x.s.t = Date.now()
  await x.req('sotto_startSession', { kinds: ['swap'], maxSpendUsd: 100_000, ttlSec: 3600 })
  x.fees.swap[WHYPE] = 3n * W
  const p = await x.req('sotto_prepare', { ...form(50_000n * U), wait: true })
  x.fees.swap[WHYPE] = W
  ;(x.w as any).relayer.dropFeeCache()
  const q = await x.req('sotto_quote', form(50_000n * U))
  assert.ok(BigInt(q.gasFee) < 3n * W)
  // and it is the relayer's fee again at the click
  x.fees.swap[WHYPE] = 3n * W
  ;(x.w as any).relayer.dropFeeCache()
  assert.deepEqual([(await fails(x.req('sotto_submitPrepared', { id: p.id }))).code, x.env.submitted.length], [ERR.quoteExpired, 0])
})

test('a quote from before the wallet knew its notes has no fee limit: no window for it, the site asks again', async () => {
  const x = await connected([...usdc(200_000n * U), ...GAS])
  const w = x.w as any
  const balance = w.localBalance
  w.localBalance = () => 0n
  const q = await x.req('sotto_quote', form(ROUND))
  assert.equal(q.gasFee, String(W), 'the fee now')
  w.localBalance = balance
  const windows = x.windows.length
  assert.deepEqual([(await fails(x.req('sotto_swap', { quoteId: q.quoteId }))).code, x.windows.length - windows], [ERR.quoteExpired, 0])
  const again = await x.req('sotto_quote', form(ROUND))
  await x.req('sotto_swap', { quoteId: again.quoteId })
  assert.ok(made(x).gasFee <= BigInt(again.gasFee))
})

test('more than the balance: the window is no limit to confirm, and the wallet says what is missing', async () => {
  const x = await connected([...usdc(50n * U), ...GAS])
  const e = await fails(x.req('sotto_swap', form(90n * U)))
  assert.match(e.message, /insufficient private balance/)
  assert.equal(x.env.submitted.length, 0)
})

// ------------------------------------------------------------------ "sell all"

test('sell all: the whole balance is payable with the fee, in one or many notes, and only the rounding stays behind', async () => {
  const sets: { amountIn: bigint; tokenIn: Address; notes: { amount: bigint; token: Address }[] }[] = [
    { amountIn: ROUND, tokenIn: USDC, notes: usdc(ROUND) },
    { amountIn: ODD, tokenIn: USDC, notes: usdc(60_000n * U, ODD - 60_000n * U) },
    { amountIn: 90n * U, tokenIn: USDC, notes: usdc(30n * U, 25n * U, 20n * U, 15n * U) },
    { amountIn: ROUND, tokenIn: USDC, notes: [...usdc(ROUND), ...GAS] },
    { amountIn: 10n * E18, tokenIn: WHYPE, notes: hype(10n * E18) },
    { amountIn: 10n * E18, tokenIn: WHYPE, notes: hype(9n * E18, E18) },
  ]
  for (const { amountIn, tokenIn, notes } of sets) {
    for (let i = 0; i < 10; i++) {
      for (const way of ['site', 'popup'] as const) {
        const x = await connected(notes)
        const why = `${way}: ${notes.map((n) => n.amount).join(' + ')}, run ${i}`
        // a merge of own notes does not land in the mock: the limits of such a swap are the client library's spendCap tests
        if (notes.length > 2) {
          const q = await x.req('sotto_quote', form(amountIn, tokenIn))
          assert.ok(BigInt(q.amountIn) <= amountIn && BigInt(q.amountIn) >= (amountIn * 95n) / 100n, why)
          continue
        }
        if (way === 'site') {
          await x.req('sotto_swap', form(amountIn, tokenIn))
          within(x, x.shown(tokenIn), why)
        } else {
          const q = await x.a.quote(tokenIn, MEME, amountIn, { slippageBps: 300 })
          await x.a.swap(tokenIn, MEME, amountIn, { limit: q.limit })
          within(x, { pay: amountIn, least: q.minOut }, why)
        }
        const m = made(x)
        assert.ok(m.leaves + (tokenIn === WHYPE ? m.gasFee : 0n) <= amountIn, why)
        assert.ok(m.swapped >= (amountIn * 96n) / 100n, `${why}: ${m.swapped}`)
      }
    }
  }
})

// ------------------------------------------------------------------ HYPE as the paid token

test('a buy with HYPE: the typed amount is bought; a fee that no separate note pays is in "You pay"; the prepared quick buy is used', async () => {
  const x = await connected(hype(50n * E18))
  await x.req('sotto_swap', form(E18, WHYPE))
  assert.equal(x.shown(WHYPE).pay, E18 + (W * 12n) / 10n)
  assert.equal(within(x, x.shown(WHYPE), 'one note').swapped, E18)
  // a separate HYPE note pays the fee: it leaves the same balance, so "You pay" has it too
  const y = await connected(hype(50n * E18, 100n * W))
  await y.req('sotto_swap', form(E18, WHYPE))
  assert.deepEqual([y.shown(WHYPE).pay, made(y).swapped, made(y).fee, made(y).gasFee], [E18 + (W * 12n) / 10n, E18, 0n, W])
  // proved ahead while the token was on screen, at a slightly lower price: the quote says the minimum of that proof
  for (const notes of [hype(50n * E18), hype(50n * E18, 100n * W)]) {
    const z = await connected(notes)
    z.s.rate = 1_995n
    z.a.quickSet(MEME, { buy: E18, slippageBps: 100 })
    for (let i = 0; i < 50 && z.a.quickStatus(MEME).buy?.state !== 'ready'; i++) {
      await (z.w as any).quick.tick()
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(z.a.quickStatus(MEME).buy?.state, 'ready')
    z.s.rate = 2_000n
    const proofs = z.env.proofs
    const q = await z.req('sotto_quote', form(E18, WHYPE))
    const r = await z.req('sotto_swap', { quoteId: q.quoteId })
    assert.deepEqual([r.path, z.env.proofs - proofs], ['prepared', 0])
    within(z, z.shown(WHYPE), 'prepared quick buy')
    assert.equal(BigInt(q.minOut), z.shown(WHYPE).least)
    z.a.quickStop()
  }
})

// ------------------------------------------------------------------ sotto_prepare, sotto_submitPrepared

for (const [name, notes] of [['the fee is paid in the token', usdc(200_000n * U)], ['a private HYPE note pays the fee', [...usdc(200_000n * U), ...GAS]]] as const) {
  test(`prepared swap, ${name}: the window shows what the proof does; proved again it keeps to the window`, async () => {
    for (const amountIn of [ODD, ROUND]) {
      for (const refused of [false, true]) {
        for (let i = 0; i < 15; i++) {
          const x = await connected([...notes])
          const p = await x.req('sotto_prepare', { ...form(amountIn), wait: true })
          x.s.t = Date.now()
          const quotes = x.s.quotes
          if (refused) x.env.submitErrorOnce = { status: 400, body: { error: 'simulation reverted: route' } }
          x.s.onWindow = () => { x.s.rate = 1_999n; return true }
          const r = await x.req('sotto_submitPrepared', { id: p.id })
          const why = `${amountIn}, refused ${refused}, run ${i}`
          assert.equal(r.reproved, refused, why)
          within(x, x.shown(), why)
          assert.ok(x.shown().pay <= amountIn, why)
          assert.deepEqual([BigInt(p.amountIn), BigInt(p.minOut)], [x.shown().pay, x.shown().least], why)
          if (!refused) assert.deepEqual([x.s.quotes - quotes, x.env.proofs], [0, 1], why)
        }
      }
    }
  })
}

test('prepared swap with an old quote: the window is still the limit, without another proof unless the price fell below it', async () => {
  for (const [rate, proofs] of [[2_005n, 1], [1_995n, 1], [1_960n, 2]] as const) {
    const x = await connected(usdc(200_000n * U))
    const p = await x.req('sotto_prepare', { ...form(ODD), wait: true })
    x.s.t = Date.now() + 40_000
    x.s.rate = rate
    if (proofs > 1) x.env.submitErrorOnce = { status: 400, body: { error: 'simulation reverted: slippage' } }
    await x.req('sotto_submitPrepared', { id: p.id })
    within(x, x.shown(), `rate ${rate}`)
    assert.equal(x.env.proofs, proofs, `rate ${rate}`)
  }
})

test('a click while the proof is still being made: the window shows the numbers of that proof', async () => {
  for (let i = 0; i < 15; i++) {
    const x = await connected(usdc(200_000n * U))
    x.s.t = Date.now()
    const p = await x.req('sotto_prepare', form(ODD))
    await x.req('sotto_submitPrepared', { id: p.id })
    within(x, x.shown(), `run ${i}`)
    assert.deepEqual([x.env.proofs, x.s.quotes], [1, 1])
  }
})

test('a prepared swap made again while the window is open keeps to the window', async () => {
  const x = await connected(usdc(200_000n * U))
  const p = await x.req('sotto_prepare', { ...form(ODD), wait: true })
  x.s.t = Date.now()
  x.s.onWindow = async () => {
    x.s.rate = 1_992n
    const e = x.a.preparedById.get(p.id)
    Object.defineProperty(e.p, 'stale', { value: () => 'its root is getting old' })
    assert.deepEqual(x.a.refreshPrepared(), [p.id])
    await x.a.preparedReady(p.id)
    return true
  }
  const r = await x.req('sotto_submitPrepared', { id: p.id })
  within(x, x.shown(), 'made again')
  assert.deepEqual([r.reproved, x.env.proofs], [false, 2])
})

test('a prepared swap the relayer refused, and the price fell beyond the window: no second one, and not "get a new quote" (5004: the first may still land)', async () => {
  const x = await connected(usdc(200_000n * U))
  const p = await x.req('sotto_prepare', { ...form(ROUND), wait: true })
  x.s.t = Date.now()
  x.env.submitErrorOnce = { status: 400, body: { error: 'simulation reverted: slippage' } }
  x.s.onWindow = () => { x.s.rate = 1_900n; return true }
  const e: any = await fails(x.req('sotto_submitPrepared', { id: p.id }))
  assert.deepEqual([e.code, e.data.refused, e.data.sent], [ERR.outcomeUnknown, true, 'unknown'])
  assert.equal(x.env.submitted.length, 1, 'only the refused one')
})

// ------------------------------------------------------------------ trading sessions: no window

test('session swaps: no window, the limits are the numbers the site was given; the USD cap counts what leaves', async () => {
  for (const notes of [usdc(200_000n * U), [...usdc(200_000n * U), ...GAS]]) {
    for (const way of ['quoteId', 'params', 'prepared', 'prepared again'] as const) {
      for (let i = 0; i < 15; i++) {
        const x = await connected(notes)
        x.s.t = Date.now()
        await x.req('sotto_startSession', { kinds: ['swap'], maxSpendUsd: 1_000, ttlSec: 3600 })
        const amountIn = 999_999_999n
        const why = `${way}, run ${i}`
        const q = await x.req('sotto_quote', form(amountIn))
        const windows = x.windows.length
        if (way === 'quoteId') {
          x.s.rate = 1_995n
          await x.req('sotto_swap', { quoteId: q.quoteId })
        } else if (way === 'params') await x.req('sotto_swap', form(amountIn))
        else {
          x.s.rate = 1_995n
          const p = await x.req('sotto_prepare', { ...form(amountIn), wait: true })
          if (way === 'prepared again') x.env.submitErrorOnce = { status: 400, body: { error: 'simulation reverted: route' } }
          const quotes = x.s.quotes
          const r = await x.req('sotto_submitPrepared', { id: p.id })
          assert.equal(r.reproved, way === 'prepared again', why)
          if (way === 'prepared') assert.deepEqual([x.s.quotes - quotes, x.env.proofs], [0, 1], why)
        }
        assert.equal(x.windows.length, windows, why)
        const m = within(x, { pay: BigInt(q.amountIn), least: BigInt(q.minOut) }, why)
        assert.ok(x.c.sessions.get(SITE)!.spentUsd * 1e6 >= Number(m.leaves), why)
      }
    }
  }
})

test('session: a HYPE buy that pays its fee from the same note counts the fee; a token priced by a quote is not undercounted', async () => {
  const x = await connected(hype(50n * E18))
  await x.req('sotto_startSession', { kinds: ['swap'], maxSpendUsd: 1_000, ttlSec: 3600 })
  const price = await x.c.usdValue(SITE, WHYPE, E18)
  await x.req('sotto_swap', form(E18, WHYPE))
  assert.ok(x.c.sessions.get(SITE)!.spentUsd >= price! * 1.001 - 1e-9)
  for (let i = 0; i < 10; i++) {
    const y = await connected([...hype(50n * E18), { amount: 2_000n * E18, token: MEME }])
    await y.req('sotto_startSession', { kinds: ['swap'], maxSpendUsd: 100_000, ttlSec: 3600 })
    await y.req('sotto_swap', { tokenIn: MEME, tokenOut: USDC, amountIn: String(1_029_999n * W), slippageBps: 100 })
    const one = (await y.c.usdValue(SITE, MEME, E18))!
    // MEME -> WHYPE -> USDC at 2 each, without the 0.3 % of either quote
    assert.ok(Math.abs(one - 4 / 0.997 ** 2) / one < 1e-6, `${one}`)
  }
})

// ------------------------------------------------------------------ it ends with an error: the limit, the code, the words

const spent = (x: X) => x.c.sessions.get(SITE)!.spentUsd
const limited = async (notes = [...usdc(200_000n * U), ...GAS]) => {
  const x = await connected(notes)
  x.s.t = Date.now()
  await x.req('sotto_startSession', { kinds: ['swap', 'ticket'], maxSpendUsd: 1_000, ttlSec: 3600 })
  return x
}

test('session limit: kept after a hand-over, whatever the answer; the code is 5004 and never "get a new quote"', async () => {
  for (const way of ['swap', 'prepared'] as const) {
    for (const [answer, refused] of [[{ status: 400, body: { error: 'simulation reverted: slippage' } }, true], [{ status: 502, body: 'bad gateway' }, false]] as const) {
      const x = await limited()
      const p = way === 'prepared' ? await x.req('sotto_prepare', { ...form(600n * U), wait: true }) : undefined
      x.env.submitError = answer as any
      const e: any = await fails(p ? x.req('sotto_submitPrepared', { id: p.id }) : x.req('sotto_swap', form(600n * U)))
      const why = `${way}, ${answer.status}: ${e.code} ${e.message}`
      assert.ok(x.env.submitted.length > 0, why)
      assert.deepEqual([e.code, e.data.reason, e.data.sent, e.data.refused], [ERR.outcomeUnknown, 'OUTCOME_UNKNOWN', 'unknown', refused], why)
      assert.match(e.message, /may still go through/, why)
      assert.doesNotMatch(e.message, /nothing was sent|new quote|simulation/i, why)
      assert.ok(spent(x) >= 590, `${why}: ${spent(x)} counted`)
      // what was handed over still counts: the rest of the limit does not cover another one of this size
      assert.equal((await fails(x.req('sotto_swap', form(700n * U)))).code, ERR.limitExceeded, why)
    }
  }
})

test('session limit: given back when nothing was handed over', async () => {
  const x = await limited()
  const a = x.a.swap
  for (const code of ['SPEND_OVER_CAP', 'BEYOND_LEVEL', 'NOTES_COOLDOWN', undefined]) {
    x.a.swap = async () => { throw Object.assign(new Error('stopped before anything was handed over'), code ? { code } : {}) }
    const e = await fails(x.req('sotto_swap', form(600n * U)))
    if (code === 'SPEND_OVER_CAP' || code === 'BEYOND_LEVEL') assert.equal(e.code, ERR.quoteExpired)
    assert.equal(spent(x), 0, String(code))
  }
  // an earlier equal try is open and this one handed over nothing: the earlier one keeps its own share
  const unknown = (o: object) => Object.assign(new Error('the relayer gave no clear answer: the transaction may still go through'), { code: 'OUTCOME_UNKNOWN', open: [], refused: false, ...o })
  x.a.swap = async () => { throw unknown({ repeat: true }) }
  assert.equal((await fails(x.req('sotto_swap', form(600n * U)))).code, ERR.outcomeUnknown)
  assert.equal(spent(x), 0)
  // the earlier one went through: no second one, and it says which
  const hash = `0x${'ab'.repeat(32)}`
  x.a.swap = async () => { throw Object.assign(new Error(`your earlier try went through (${hash}): no second one was made`), { code: 'EARLIER_LANDED', hash }) }
  const e: any = await fails(x.req('sotto_swap', form(600n * U)))
  assert.deepEqual([e.code, e.data, spent(x)], [ERR.outcomeUnknown, { reason: 'EARLIER_LANDED', sent: false, hash }, 0])
  assert.match(e.message, /earlier try went through/)
  x.a.swap = a
})

test('session limit of fast trades: a buy with a lost answer stays counted', async () => {
  const x = await limited([...hype(50n * E18, 100n * W)])
  x.a.buyFast = async () => { throw Object.assign(new Error('may still go through'), { code: 'OUTCOME_UNKNOWN', open: [], refused: false, hash: '0x12' }) }
  const e: any = await fails(x.req('sotto_ticket', { side: 'buy', token: MEME, amountIn: String(E18) }))
  assert.deepEqual([e.code, e.data.hash], [ERR.outcomeUnknown, '0x12'])
  const used = spent(x)
  assert.ok(used > 0)
  x.a.buyFast = async () => { throw new Error('no route') }
  await fails(x.req('sotto_ticket', { side: 'buy', token: MEME, amountIn: String(E18) }))
  assert.equal(spent(x), used)
})

// ------------------------------------------------------------------ the popup

test('popup swap: never more than the typed amount, never less than the shown minimum; quoted once, proved once', async () => {
  for (const notes of [usdc(200_000n * U), [...usdc(200_000n * U), ...GAS]]) {
    for (const amountIn of [ODD, ROUND]) {
      for (const way of ['swap', 'prepared', 'prepared, refused once'] as const) {
        for (let i = 0; i < 15; i++) {
          const x = setup(notes)
          const why = `${way} ${amountIn}, run ${i}`
          const q = await x.a.quote(USDC, MEME, amountIn, { slippageBps: 300 })
          assert.equal(q.minOut, (q.amountOut * 97n) / 100n)
          x.s.rate = 1_995n
          if (way === 'swap') await x.a.swap(USDC, MEME, amountIn, { limit: q.limit })
          else {
            const p = x.a.prepareSwap(USDC, MEME, amountIn)
            await x.a.preparedReady(p.id)
            if (way !== 'prepared') x.env.submitErrorOnce = { status: 400, body: { error: 'simulation reverted: route' } }
            const r = await x.a.submitPrepared(p.id, { limit: q.limit })
            assert.equal(r.reproved, way !== 'prepared', why)
          }
          within(x, { pay: amountIn, least: q.minOut }, why)
          assert.ok(isRound(made(x).swapped))
          if (way !== 'prepared, refused once') assert.equal(x.env.proofs, 1, why)
        }
      }
    }
  }
})

test('popup: the quote on screen is refreshed after the proof was made: it never promises more than the ready proof', async () => {
  const x = setup(usdc(200_000n * U))
  await x.a.quote(USDC, MEME, ODD, { slippageBps: 300 })
  const p = x.a.prepareSwap(USDC, MEME, ODD)
  await x.a.preparedReady(p.id)
  x.s.rate = 2_010n
  const q = await x.a.quote(USDC, MEME, ODD, { slippageBps: 300 })
  const r = await x.a.submitPrepared(p.id, { limit: q.limit })
  assert.deepEqual([r.reproved, x.env.proofs], [false, 1])
  within(x, { pay: ODD, least: q.minOut }, 'refreshed')
})

test('an amount that does not cover the relayer fee says so at the quote', async () => {
  const x = await connected(usdc(200n * U))
  assert.match((await fails(x.req('sotto_quote', form(40_000n)))).message, /smaller than the relayer fee/)
  // nothing held, or a token the relayer cannot price: the quote still answers (the click says what is missing)
  const y = await connected([])
  assert.equal((await y.req('sotto_quote', form(ROUND))).amountIn, String(ROUND))
  const z = await connected([{ amount: 100n * E18, token: MEME }])
  assert.equal((await z.req('sotto_quote', { tokenIn: MEME, tokenOut: WHYPE, amountIn: String(10n * E18) })).amountIn, String(10n * E18))
})
