/**
 * 1.0.20: proofs are made in the offscreen document with bb.js threads by default (a vault proof in the real extension,
 * 8 cores: median 0.39 s against 1.15 s in the service worker's single thread, test/e2e/prover-bench.ts, 5 rounds,
 * docs/speed/prover-ext.jsonl); any failure of it falls back to the in-worker prover.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AutoProver } from '../src/integrations/provers'
import type { Prover } from '../src/integrations/prover'

const proof = (by: string) => ({ proof: new Uint8Array([1]), publicInputs: [by], timings: { witness: 0, prove: 0 } }) as any
function fake(id: 'in-worker' | 'offscreen', o: { fail?: () => boolean; hang?: boolean } = {}) {
  const calls: string[] = []
  const p: Prover = {
    id,
    prove: async () => {
      calls.push('prove')
      if (o.hang) return new Promise(() => {})
      if (o.fail?.()) throw new Error(`${id} broke`)
      return proof(id)
    },
    warmup: async () => { calls.push('warmup'); if (o.fail?.()) throw new Error(`${id} broke`) },
  }
  return { p, calls }
}

test('auto prover: offscreen first; a failure is proved in the worker and the offscreen prover is skipped for a while', async () => {
  let now = 0
  let broken = true
  const fast = fake('offscreen', { fail: () => broken })
  const safe = fake('in-worker')
  const a = new AutoProver(fast.p, safe.p, { now: () => now, retryMs: 1_000 })
  assert.equal((await a.prove({} as any)).publicInputs[0], 'in-worker', 'fell back')
  assert.match(a.lastFailure!.error, /offscreen broke/)
  assert.equal(a.usingFast, false)
  await a.prove({} as any)
  assert.equal(fast.calls.length, 1, 'skipped while it is marked broken')
  broken = false
  now = 1_000
  assert.equal((await a.prove({} as any)).publicInputs[0], 'offscreen', 'tried again after the pause')
})

test('auto prover: no answer in time counts as a failure; inputs both refuse are an error, not a broken offscreen prover', async () => {
  const a = new AutoProver(fake('offscreen', { hang: true }).p, fake('in-worker').p, { timeoutMs: 30 })
  assert.equal((await a.prove({} as any)).publicInputs[0], 'in-worker')
  const b = new AutoProver(fake('offscreen', { fail: () => true }).p, fake('in-worker', { fail: () => true }).p)
  await assert.rejects(b.prove({} as any), /in-worker broke/)
  assert.equal(b.usingFast, true, 'the offscreen prover is not blamed for inputs nobody can prove')
})

test('auto prover: warmup falls back too', async () => {
  const fast = fake('offscreen', { fail: () => true })
  const safe = fake('in-worker')
  const a = new AutoProver(fast.p, safe.p)
  await a.warmup()
  assert.deepEqual(safe.calls, ['warmup'])
  assert.equal(a.usingFast, false)
})
