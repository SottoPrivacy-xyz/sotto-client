/** Sotto Connect client (src/sottoConnect.ts): EIP-6963 discovery by rdns and the typed request wrapper. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findSottoProvider, isSottoUnsupported, sottoSupports, SottoConnectClient, SottoConnectError, SOTTO_ERRORS, SOTTO_HYPEREVM_MIN_USDC, SOTTO_RDNS, type EventHost } from '../src/index'

function host(announce: { rdns: string; provider: any }[]): EventHost {
  const t = new EventTarget()
  t.addEventListener('eip6963:requestProvider', () => {
    for (const a of announce) {
      const e = new Event('eip6963:announceProvider') as any
      e.detail = { info: { uuid: crypto.randomUUID(), name: a.rdns, icon: 'data:,', rdns: a.rdns }, provider: a.provider }
      t.dispatchEvent(e)
    }
  })
  return t
}

const fakeProvider = (answer: (m: string, p: any) => any) => {
  const listeners = new Map<string, Set<(d: any) => void>>()
  return {
    calls: [] as any[],
    request(args: { method: string; params?: unknown }) {
      ;(this as any).calls.push(args)
      return Promise.resolve().then(() => answer(args.method, args.params))
    },
    on(e: string, fn: (d: any) => void) { (listeners.get(e) ?? listeners.set(e, new Set()).get(e)!).add(fn) },
    removeListener(e: string, fn: (d: any) => void) { listeners.get(e)?.delete(fn) },
    fire(e: string, d: any) { for (const fn of listeners.get(e) ?? []) fn(d) },
  }
}

test('findSottoProvider: picks the Sotto announcement among other wallets, null when absent', async () => {
  const mm = fakeProvider(() => null)
  const sotto = fakeProvider(() => null)
  const found = await findSottoProvider({ host: host([{ rdns: 'io.metamask', provider: mm }, { rdns: SOTTO_RDNS, provider: sotto }]) })
  assert.equal(found?.provider, sotto)
  assert.equal(found?.info.rdns, 'xyz.sottoprivacy.wallet')
  assert.equal(await findSottoProvider({ host: host([{ rdns: 'io.metamask', provider: mm }]), timeoutMs: 30 }), null)
  assert.equal(await findSottoProvider({ host: undefined, timeoutMs: 10 }), null, 'no window (server side)')
})

test('client: typed calls pass params as one object; errors keep the spec codes; on() unsubscribes', async () => {
  const p = fakeProvider((m) => {
    if (m === 'sotto_getState') return { locked: false, connected: true, balancesShared: false, session: null }
    if (m === 'sotto_ticket') throw Object.assign(new Error('Session limit'), { code: 5001, data: { spentUsd: 10 } })
    return true
  })
  const c = new SottoConnectClient(p)
  assert.deepEqual(await c.getState(), { locked: false, connected: true, balancesShared: false, session: null })
  assert.deepEqual(p.calls[0], { method: 'sotto_getState' })
  await c.startSession({ maxSpendUsd: 100, ttlSec: 3600, kinds: ['ticket'] })
  assert.deepEqual(p.calls[1], { method: 'sotto_startSession', params: { maxSpendUsd: 100, ttlSec: 3600, kinds: ['ticket'] } })
  await assert.rejects(c.ticket({ side: 'buy', token: '0x1111111111111111111111111111111111111111', amountIn: '100000000000000000' }), (e: any) =>
    e instanceof SottoConnectError && e.code === SOTTO_ERRORS.limitExceeded && (e.data as any).spentUsd === 10)
  const got: any[] = []
  const off = c.on('sotto_sessionChanged', (s) => got.push(s))
  p.fire('sotto_sessionChanged', null)
  off()
  p.fire('sotto_sessionChanged', null)
  assert.deepEqual(got, [null])
})

test('HyperEVM: typed quote / send / jobs; capabilities tell an older wallet ("update") from one that cannot ("no")', async () => {
  const p = fakeProvider((m, params) => {
    if (m === 'sotto_hyperEvmQuote') return { quoteId: 'q1', amount: params.amount, feeVisible: false }
    if (m === 'sotto_hyperEvmSend') return { jobId: 'j1', stage: 'sent', recipient: '0x3333333333333333333333333333333333333333', amount: '5000000' }
    if (m === 'sotto_hyperEvmJobs') return []
    return null
  })
  const c = new SottoConnectClient(p)
  const q = await c.hyperEvmQuote({ amount: SOTTO_HYPEREVM_MIN_USDC, to: '0x3333333333333333333333333333333333333333' })
  assert.equal(q.quoteId, 'q1')
  assert.deepEqual(p.calls[0], { method: 'sotto_hyperEvmQuote', params: { amount: '5000000', to: '0x3333333333333333333333333333333333333333' } })
  await c.hyperEvmSend({ quoteId: 'q1', allowVisibleFee: true })
  assert.deepEqual(p.calls[1], { method: 'sotto_hyperEvmSend', params: { quoteId: 'q1', allowVisibleFee: true } })
  assert.deepEqual(await c.hyperEvmJobs(), [])
  assert.deepEqual(p.calls[2], { method: 'sotto_hyperEvmJobs' })

  // extension 1.0.9: no capabilities in its state, no such method
  const old = new SottoConnectClient(fakeProvider(() => { throw Object.assign(new Error('Method sotto_hyperEvmQuote is not supported'), { code: 4200 }) }))
  const err = await old.hyperEvmQuote({ amount: '5000000', to: '0x3333333333333333333333333333333333333333' }).catch((e) => e)
  assert.equal(isSottoUnsupported(err), true)
  assert.equal(isSottoUnsupported(new SottoConnectError(4001, 'no')), false)
  assert.equal(sottoSupports('hyperevm', { capabilities: undefined }), 'update')
  assert.equal(sottoSupports('hlSpot', null, ['swap', 'perps']), 'update', '1.0.9 connect result: no hlSpot')
  assert.equal(sottoSupports('hyperevm', { capabilities: ['swap', 'hlSpot'] }), 'no', 'a current wallet without the service')
  assert.equal(sottoSupports('hlSpot', { capabilities: ['swap', 'perps', 'hlSpot', 'hyperevm'] }), 'yes')
})
