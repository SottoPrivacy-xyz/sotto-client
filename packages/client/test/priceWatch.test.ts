/**
 * Speed report 2, round 2: the price check's ladder is read as soon as a pair is shown (an Onchain row in view, a
 * token page, a swap form's chosen pair), not first at the tap. Those background readings must never slow a click:
 * one pair at a time, after the readings of quotes and clicks, no second reading of a pair read in the last ttlMs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { PriceGuard } from '../src'
import { WHYPE } from './mockVault'

const T = (i: number) => `0x00000000000000000000000000000000000000${(0xa0 + i).toString(16)}` as Address
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function guard(now = () => Date.now()) {
  const reads: string[] = []
  const g = new PriceGuard({
    whype: WHYPE, now,
    quote: async (a, b, x) => {
      const pair = `${a}>${b}`
      if (!reads.includes(pair)) reads.push(pair)
      await sleep(10)
      return new Map([['v', x * 2n]])
    },
  })
  return { g, reads }
}

test('pairs shown: read in the background one pair at a time, newest first, a fresh reading is not read again', async () => {
  const { g, reads } = guard()
  for (let i = 0; i < 3; i++) g.prefetch(WHYPE, T(i), { background: true })
  await sleep(150)
  // the first one starts at once, then the newest shown first, one after the other
  assert.deepEqual(reads, [`${WHYPE}>${T(0)}`, `${WHYPE}>${T(2)}`, `${WHYPE}>${T(1)}`])
  // shown again while fresh: nothing read
  g.prefetch(WHYPE, T(1), { background: true })
  await sleep(40)
  assert.equal(reads.length, 3)
})

test('pairs shown never delay a click: a quote / click reading runs at once, the background waits for it', async () => {
  const { g, reads } = guard()
  for (let i = 0; i < 5; i++) g.prefetch(WHYPE, T(i), { background: true })
  // a click arrives while the first background pair is being read
  await sleep(2)
  const t = Date.now()
  await g.curve(WHYPE, T(9))
  assert.ok(Date.now() - t < 60, 'the click reading did not wait for the backlog of shown pairs')
  await sleep(200)
  assert.ok(reads.includes(`${WHYPE}>${T(9)}`))
  assert.equal(new Set(reads).size, 6, 'every shown pair was read once')
})

test('pairs shown: a long backlog keeps only the newest 16 (the screen moved on)', async () => {
  const { g, reads } = guard()
  for (let i = 0; i < 30; i++) g.prefetch(WHYPE, `0x${(0x1000 + i).toString(16).padStart(40, '0')}` as Address, { background: true })
  await sleep(600)
  assert.ok(reads.length <= 17, `${reads.length} read`)
})
