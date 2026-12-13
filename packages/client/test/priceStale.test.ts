/**
 * Click-path speed (2026-12-11): the independent price check decides on a recent reading while a new one loads, and
 * re-reads before it refuses; past the stale window it waits for a new reading.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { type Address } from 'viem'
import { PriceGuard, isPriceCheckError, type Route } from '../src'
import { WHYPE, MEME, E18 } from './mockVault'

const USDC6 = '0x000000000000000000000000000000000000c5dc' as Address
const cp = (a: bigint, price = 1_000n) => (a * price * 997n) / 1000n
const route = (amountIn: bigint, amountOut: bigint): Route => ({
  venue: 'uniswap-v2', description: 'test', tokenIn: WHYPE, tokenOut: MEME, amountIn, amountOut, build: () => { throw new Error('not built') },
})

function clockGuard() {
  let t = 1_000_000
  let price = 1_000n
  let reads = 0
  let hold: Promise<void> | null = null
  const g = new PriceGuard({
    whype: WHYPE, usdc: USDC6, now: () => t,
    quote: async (_i, _o, a) => {
      reads++
      if (hold) await hold
      return new Map([['v2', cp(a, price)]])
    },
  })
  return {
    g, advance: (ms: number) => { t += ms }, setPrice: (p: bigint) => { price = p },
    reads: () => reads, block: () => { let open!: () => void; hold = new Promise((r) => (open = r)); return () => { hold = null; open() } },
  }
}

test('price check: a reading past its TTL but within staleMs decides a passing check at once; a fresh one loads behind it', async () => {
  const c = clockGuard()
  await c.g.check(route(E18, cp(E18)), 300)
  const first = c.reads()
  c.advance(40_000) // past the 30 s TTL, within the 60 s stale window
  const open = c.block() // the background reading hangs: the check must not wait for it
  const t0 = Date.now()
  await c.g.check(route(E18, cp(E18)), 300)
  assert.ok(Date.now() - t0 < 200, 'decided on the held reading')
  assert.ok(c.reads() > first, 'a new reading was started')
  open()
})

test('price check: a stale reading never refuses by itself (a quote it would refuse is re-read first)', async () => {
  const c = clockGuard()
  await c.g.check(route(E18, cp(E18)), 300)
  c.advance(40_000)
  c.setPrice(500n) // the price halved since: the honest quote is now half the old reading
  await c.g.check(route(E18, cp(E18, 500n)), 300)
})

test('price check: past staleMs the check waits for a new reading (an understated quote is still refused)', async () => {
  const c = clockGuard()
  await c.g.check(route(E18, cp(E18)), 300)
  c.advance(70_000)
  c.setPrice(2_000n) // the price doubled: a quote at the old price is 50% below it
  await assert.rejects(c.g.check(route(E18, cp(E18, 1_000n)), 300), isPriceCheckError)
})
