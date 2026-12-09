/** A quote service that accepts the request and never answers: every request ends after QUOTE_MS. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address, PublicClient } from 'viem'
import { MONTRA, coalescingFetch, isMontraHypeLaunch, kyberBuild, kyberRoute } from '../src/index'
import { QUOTE_MS } from '../src/quoteCache'

const A = '0x00000000000000000000000000000000000000a1' as Address
const B = '0x00000000000000000000000000000000000000b1' as Address
const launch = `0x363d3d373d3d3d363d73${MONTRA.tokenMaster.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`
/** never answers (and does not care about the signal), or stops in the middle of the answer */
const silent = (async () => new Promise(() => {})) as unknown as typeof fetch
const half = (async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"code":0,')) }))) as unknown as typeof fetch

const flush = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r))
}

for (const [name, fetchImpl] of [['no answer', silent], ['half an answer', half]] as const) {
  test(`${name}: the Kyber quote, the Kyber build and the Montra lookup end in time`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ends: string[] = []
    const ask = {
      quote: kyberRoute({ tokenIn: A, tokenOut: B, amountIn: 1n, adapter: A, fetchImpl }),
      build: kyberBuild({ _kyber: { summary: {}, router: A } } as any, { adapter: A, slippageBps: 50, deadline: 1n, fetchImpl }),
      // no answer = not known
      montra: isMontraHypeLaunch({ getCode: async () => launch } as unknown as PublicClient, B, { fetchImpl }),
    }
    for (const [k, p] of Object.entries(ask)) p.then(() => ends.push(k), (e: Error) => ends.push(/no answer in time/.test(e.message) ? k : `${k}: ${e.message}`))
    await flush()
    t.mock.timers.tick(QUOTE_MS - 1)
    await flush()
    assert.deepEqual(ends, [])
    t.mock.timers.tick(1)
    await flush()
    assert.deepEqual(ends.sort(), ['build', 'montra', 'quote'])
  })
}

test('a shared request that never answers is asked again after that time, not joined for ever', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  let n = 0
  const f = coalescingFetch((async () => (++n === 1 ? new Promise(() => {}) : new Response('ok'))) as unknown as typeof fetch)
  void f('https://x/q')
  void f('https://x/q')
  assert.equal(n, 1)
  t.mock.timers.tick(QUOTE_MS)
  assert.equal(await (await f('https://x/q')).text(), 'ok')
  assert.equal(n, 2)
})
