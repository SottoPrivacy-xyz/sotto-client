/**
 * Mainnet 2026-12-02 (function video): a prepared site swap was refused ~0.5 s after the click and re-proved (5.7 s).
 * A held prepared transaction whose inputs went stale is now made again BEFORE the click (same id), and a retry's
 * reason travels in the timeline.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OpTimeline } from '@sotto/client'
import { VaultWalletAdapter, PREPARED_REMAKE_MIN_MS } from '../src/privateWallet'
import { wireTiming } from '../src/speed'

const A = '0x1111111111111111111111111111111111111111' as const
const B = '0x2222222222222222222222222222222222222222' as const

function fakePrepared(n: number, stale: { reason?: string }) {
  let state = 'preparing'
  const ready = Promise.resolve().then(() => void (state = 'ready'))
  return {
    id: `prepared-swap-${n}`, kind: 'swap', amountIn: 5n, amountOut: 9n, minOut: 8n, expiresAt: Date.now() + 60_000,
    get state() { return state },
    ready,
    check: () => undefined,
    stale: () => stale.reason,
    cancel: () => void (state = 'cancelled'),
    submit: async () => ({ hash: `0x${String(n).padStart(64, '0')}`, reproved: false, amountIn: 5n, timeline: [{ mark: 'click', at: 1 }] }),
    n,
  }
}

test('a stale prepared swap is made again before the click, under the same id; the click relays the new proof', async () => {
  const stale: { reason?: string } = {}
  let made = 0
  const a = Object.create(VaultWalletAdapter.prototype) as VaultWalletAdapter
  Object.assign(a, {
    preparedById: new Map(), opListeners: new Map(), opHash: new Map(), markListeners: new Set(),
    w: { prepareSwap: () => fakePrepared(++made, stale), dep: { WHYPE: B } },
  })
  const info = a.prepareSwap(A, B, 5n)
  await a.preparedReady(info.id)
  assert.deepEqual(a.refreshPrepared(), [], 'nothing stale: nothing made again')
  stale.reason = 'an input note was spent'
  const t0 = Date.now()
  assert.deepEqual(a.refreshPrepared(t0), [info.id])
  assert.equal(made, 2)
  assert.equal(a.preparedInfo(info.id)!.id, info.id, 'the caller keeps its id')
  assert.deepEqual(a.refreshPrepared(t0 + 1_000), [], `no more than once per ${PREPARED_REMAKE_MIN_MS} ms`)
  stale.reason = undefined
  await a.preparedReady(info.id)
  const r = await a.submitPrepared(info.id)
  assert.equal(r.hash, `0x${'2'.padStart(64, '0')}`, 'the remade proof was relayed')
})

test('a retry in the timeline carries its reason on the wire', () => {
  const op = new OpTimeline('swap')
  op.mark('click')
  op.retry('prepared swap: the relayer refused it: relayer 400: simulation reverted: nullifier already spent')
  const w = wireTiming(op.result(), op.id)
  const retry = w.timeline!.find((e) => e.mark === 'retry') as { reason?: string }
  assert.match(retry.reason!, /nullifier already spent/)
  assert.match(w.retryReason!, /nullifier already spent/)
})
