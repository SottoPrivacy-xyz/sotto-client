/** meme terminal (2026-12-01): holder lookups run in bounded parallel, not one after another (40-57 s cold loads) */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address } from 'viem'
import { holderLinks, mapLimit, MEME_LOOKUP_CONCURRENCY } from '../src'

test('mapLimit keeps the order and never exceeds the limit', async () => {
  let inFlight = 0, peak = 0
  const out = await mapLimit([...Array(20).keys()], 4, async (x) => {
    inFlight++; peak = Math.max(peak, inFlight)
    await new Promise((r) => setTimeout(r, 5 + (x % 3)))
    inFlight--
    return x * 2
  })
  assert.deepEqual(out, [...Array(20).keys()].map((x) => x * 2))
  assert.equal(peak, 4)
})

test('holderLinks: funding-source lookups of 20 wallets run in parallel (bounded), results unchanged', async () => {
  let inFlight = 0, peak = 0
  const addr = (i: number) => getAddress(`0x${(0x1000 + i).toString(16).padStart(40, '0')}`) as Address
  const funder = addr(999)
  const fetchStub = (async (url: string) => {
    inFlight++; peak = Math.max(peak, inFlight)
    await new Promise((r) => setTimeout(r, 30))
    inFlight--
    const a = new URL(url).searchParams.get('address')!
    return new Response(JSON.stringify({ status: '1', message: 'OK', result: [{ from: funder, to: a, value: '1000', isError: '0', timeStamp: '1' }] }))
  }) as unknown as typeof fetch
  const holders = [...Array(20).keys()].map((i) => ({ address: addr(i), pct: 1, label: 'wallet' as const }))
  const t0 = Date.now()
  const r = await holderLinks(holders, { explorer: 'https://explorer.test/api', fetch: fetchStub })
  const ms = Date.now() - t0
  assert.equal(r.links.length, 20)
  assert.ok(r.links.every((l, i) => l.address === addr(i) && l.funder === funder && l.kind === 'direct'))
  assert.equal(r.clusters[0].members.length, 20)
  assert.ok(peak > 1 && peak <= MEME_LOOKUP_CONCURRENCY, `peak ${peak}`)
  assert.ok(ms < 20 * 30, `took ${ms} ms: sequential`)
})
