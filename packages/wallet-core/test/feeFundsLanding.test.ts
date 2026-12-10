/**
 * Two site-wallet bugs of mainnet 2026-12-10, through the REAL wallet (VaultWalletAdapter over SottoVaultWallet) with
 * a mocked relayer, indexer, RPC and prover:
 *  - a token that cannot pay its own relayer fee (not WHYPE / USDC) and no private WHYPE: the quote says so before the
 *    click (`noFeeFunds`, no "network fee up to … HYPE"), and the swap is refused as -32602 NO_FEE_FUNDS — not 5003
 *    "try again in a minute", which never helps. The form's "Max" (maxSpend) says it too.
 *  - a swap the relayer reported included is a success even when a later step fails (a service down for a moment):
 *    never "Failed" on the page. Not when the wallet's own RPC saw it revert.
 *
 *   cd packages/wallet-core && node --import tsx --test test/feeFundsLanding.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import type { Route } from '@sotto/client'
import { RelayGuardError } from '../../client/src/relayGuard'
import { ERR } from '../src/errors'
import { SottoConnect, connectError, type ConnectBackend, type ConnectGrants } from '../src/connect'
import { VaultWalletAdapter } from '../src/privateWallet'
import { mockVault, ADAPTER, MEME, USDC, WHYPE } from '../../client/test/mockVault'

const SITE = 'https://sottoprivacy.xyz'
const E18 = 10n ** 18n
const W = 10n ** 15n

function setup(notes: { amount: bigint; token: Address }[], env: Record<string, unknown> = {}) {
  const fees = { swap: { [USDC]: 50_000n, [WHYPE]: W }, transfer: { [USDC]: 50_000n, [WHYPE]: W }, withdraw: { [USDC]: 50_000n, [WHYPE]: W } } as Record<string, Record<string, bigint>>
  const m = mockVault({ notes, env: { fees, ...env }, options: { quick: { tickMs: 0 } } })
  const a = new VaultWalletAdapter({
    network: { chainId: 31337, name: 'Local', rpcUrl: 'http://rpc', currency: { name: 'H', symbol: 'H', decimals: 18 }, tokens: [], private: { deployment: m.w.dep } },
    indexerUrl: 'http://idx', relayerUrl: 'http://rel', artifacts: {},
  } as any, m.keys, 'x') as any
  a.w = m.w
  m.w.onProgress = (p) => a.progress(p)
  const inner = m.w as any
  inner.quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => [
    { venue: 'montra', description: 'test route', tokenIn, tokenOut, amountIn, amountOut: tokenOut === USDC ? amountIn / 10n ** 12n : amountIn } as unknown as Route,
  ]
  inner.routeExecution = async () => ({ target: ADAPTER, callData: '0x', nativeIn: false, nativeOut: false, usePermit2: false })
  const grants: ConnectGrants = {}
  const progress: { mark: string; hash?: string }[] = []
  const c = new SottoConnect({
    unlocked: () => true, ensureUnlocked: async () => {}, grants: () => grants, saveGrants: async () => {},
    approve: async (_o: string, kind: string) => (kind === 'sottoConnect' ? { balances: true } : true),
    publicAddress: () => '0x', network: async () => ({ chainId: 31337, name: 'Local', whype: WHYPE, usdc: USDC }), wallet: () => a, perps: () => null,
    run: (fn: () => Promise<unknown>) => fn(),
    emit: (_o: string, event: string, data: { mark: string; hash?: string }) => void (event === 'sotto_progress' && progress.push(data)),
    now: () => Date.now(),
    tokenInfo: async (_c: number, t: Address) => ({ symbol: t === USDC ? 'USDC' : t === WHYPE ? 'WHYPE' : 'MEME', decimals: t === USDC ? 6 : 18 }),
    grantAccount: async () => ({ accounts: ['0x'], chainId: 31337 }), onAction() {},
  } as unknown as ConnectBackend, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  const req = (method: string, params?: unknown): Promise<any> => c.handle(SITE, { method, params })
  return { ...m, a, req, progress }
}
const form = (tokenIn: Address, amountIn: bigint, tokenOut: Address = USDC) => ({ tokenIn, tokenOut, amountIn: String(amountIn), slippageBps: 100 })
const fails = (p: Promise<unknown>) => p.then(() => assert.fail('expected an error'), (e) => e as { code: number; message: string; data?: { reason?: string } })

// ------------------------------------------------------------------ no private HYPE for the fee

test('no private WHYPE and a token that cannot pay its fee: the quote says noFeeFunds (no HYPE fee row), the swap is -32602 NO_FEE_FUNDS', async () => {
  const x = setup([{ amount: E18, token: MEME }])
  await x.req('sotto_connect')
  const q = await x.req('sotto_quote', form(MEME, E18))
  assert.equal(q.noFeeFunds, true)
  assert.equal(q.gasFee, undefined, 'no "network fee up to … HYPE" for HYPE the wallet does not have')
  const e = await fails(x.req('sotto_swap', { quoteId: q.quoteId }))
  assert.equal(e.code, ERR.invalidParams)
  assert.equal(e.data?.reason, 'NO_FEE_FUNDS')
  assert.equal(x.env.submitted.length, 0, 'nothing was sent')
})

test('a private WHYPE note pays the fee: the quote has its gasFee and no noFeeFunds', async () => {
  const x = setup([{ amount: E18, token: MEME }, { amount: 100n * W, token: WHYPE }])
  await x.req('sotto_connect')
  const q = await x.req('sotto_quote', form(MEME, E18))
  assert.equal(q.noFeeFunds, undefined)
  assert.ok(BigInt(q.gasFee) > 0n)
})

test('connectError: RELAYER_FEE_UNPRICEABLE and "cannot price this token" are NO_FEE_FUNDS; a fee above the cap stays 5003', () => {
  const unpriceable = new RelayGuardError('RELAYER_FEE_UNPRICEABLE', 'the wallet cannot bound a relayer fee in 0xb0b0 (no feeCap.perToken ceiling): pay it from a private WHYPE gas note')
  assert.equal(connectError(unpriceable).code, ERR.invalidParams)
  assert.equal((connectError(unpriceable).data as { reason?: string }).reason, 'NO_FEE_FUNDS')
  assert.equal((connectError(new Error('the relayer cannot price this token: keep some private WHYPE for fees')).data as { reason?: string }).reason, 'NO_FEE_FUNDS')
  assert.equal(connectError(new RelayGuardError('RELAYER_FEE_TOO_HIGH', 'the relayer asks 5 (swap) in WHYPE, the wallet\'s cap is 1')).code, ERR.serviceUnavailable)
})

test('maxSpend (a form\'s Max): the whole balance when a gas note pays, the balance less the fee when the token pays, noFeeFunds when nothing can', async () => {
  const meme = setup([{ amount: E18, token: MEME }, { amount: 100n * W, token: WHYPE }])
  assert.deepEqual(await meme.a.maxSpend(MEME, 'transfer').then((r: { amount: bigint }) => r.amount), E18)
  const usdc = setup([{ amount: 122_999_708n, token: USDC }])
  const u = await usdc.a.maxSpend(USDC, 'transfer')
  assert.equal(u.amount, 122_999_708n - u.fee)
  assert.ok(u.fee > 0n)
  const whype = setup([{ amount: E18, token: WHYPE }])
  const h = await whype.a.maxSpend(WHYPE, 'transfer')
  assert.ok(h.amount > 0n && h.amount + h.fee <= E18, `${h.amount} + ${h.fee} fits in the balance`)
  const none = setup([{ amount: E18, token: MEME }])
  assert.deepEqual(await none.a.maxSpend(MEME, 'transfer'), { amount: E18, fee: 0n, feeToken: null, noFeeFunds: true })
})

// ------------------------------------------------------------------ landed, then a later step failed

test('a swap the relayer reported included is a success although a later step throws (a service down): never "Failed"', async () => {
  const x = setup([{ amount: 1000n * W, token: WHYPE }, { amount: 100n * W, token: WHYPE }])
  await x.req('sotto_connect')
  // after the relayer's success: the bookkeeping step fails like a request to a service that cannot be reached
  ;(x.w as any).afterSwap = async () => {
    throw new TypeError('fetch failed')
  }
  const r = await x.req('sotto_swap', form(WHYPE, 100n * W))
  assert.equal(r.status, 'included')
  assert.equal(r.confirmed, false)
  assert.match(r.hash, /^0x[0-9a-f]{64}$/)
  assert.equal(x.env.submitted.length, 1, 'exactly one swap')
  assert.ok(x.progress.some((m) => m.mark === 'included'))
})

test('...but not when the wallet\'s own RPC saw the transaction revert', async () => {
  const x = setup([{ amount: 1000n * W, token: WHYPE }, { amount: 100n * W, token: WHYPE }], { receipt: { status: 'reverted', blockNumber: 7n, logs: [] } })
  await x.req('sotto_connect')
  const e = await fails(x.req('sotto_swap', form(WHYPE, 100n * W)))
  assert.notEqual((e as { status?: string }).status, 'included')
  assert.ok(e.code !== undefined)
})

test('the same for a prepared swap (sotto_submitPrepared)', async () => {
  const x = setup([{ amount: 1000n * W, token: WHYPE }, { amount: 100n * W, token: WHYPE }])
  await x.req('sotto_connect')
  const p = await x.req('sotto_prepare', { kind: 'swap', ...form(WHYPE, 100n * W) })
  await (x.a as any).preparedReady?.(p.id)
  ;(x.w as any).afterSwap = async () => {
    throw new TypeError('fetch failed')
  }
  const r = await x.req('sotto_submitPrepared', { id: p.id })
  assert.equal(r.status, 'included')
  assert.equal(r.confirmed, false)
  assert.equal(x.env.submitted.length, 1)
})
