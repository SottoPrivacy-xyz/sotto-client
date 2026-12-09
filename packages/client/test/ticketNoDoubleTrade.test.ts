/**
 * A ticket order that reached the relayer and may have been sent must not be followed, in the same buyFast / sellFast
 * call, by a fallback trade (it could buy / sell twice). Refusals before sending still fall back (the fallback excludes
 * the order: sotto-sdk/test/oneCall.test.ts).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, parseAbi, type Address } from 'viem'
import { ticketOutcomeUnknown, OpTimeline, RelayerCooldownError, type Route } from '../src'
import { mockVault, relayerFee, WHYPE, MEME, LAUNCHPAD, TICKET_ADAPTER, TX_HASH, E18, GWEI } from './mockVault'

const E17 = E18 / 10n
const lpAbi = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
const SENT = ('0x' + 'ab'.repeat(32)) as `0x${string}`

function route(tokenIn: Address, tokenOut: Address, amountIn: bigint): Route {
  const buy = tokenIn === WHYPE
  return {
    venue: 'montra', description: 'test launchpad', tokenIn, tokenOut, amountIn, amountOut: 10n * E18,
    build: (minOut, recipient, deadline) => ({ target: LAUNCHPAD, callData: encodeFunctionData({ abi: lpAbi, functionName: 'swapExactIn', args: [MEME, buy, amountIn, minOut, recipient, deadline] }), nativeIn: buy, nativeOut: !buy, usePermit2: false }),
  }
}

function wallet(notes: { amount: bigint; token: Address }[]) {
  const m = mockVault({ notes, deployment: { launchpad: LAUNCHPAD, ticketSwapAdapter: TICKET_ADAPTER }, env: { fees: { swap: { [WHYPE]: relayerFee('swap', GWEI) }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) } }, stream: 'included' }, options: { quick: { tickMs: 0 } } })
  ;(m.w as any).quoteRoutes = async (i: Address, o: Address, a: bigint) => [route(i, o, a)]
  return m
}

/** a ticket desk whose order fails the given way after `marks` */
const failingTicket = (marks: string[], err: Error, hash?: `0x${string}`) => async (_t: Address, _a: unknown, o: { op: OpTimeline }) => {
  for (const mk of marks) o.op.mark(mk as any, mk === 'relayer-sent' && hash ? { hash } : {})
  throw err
}

test('buyFast: ticket sent, then the connection broke -> OUTCOME_UNKNOWN, no second trade', async () => {
  const { w, env } = wallet([{ amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  Object.defineProperty(w.tickets, 'available', { get: () => true })
  ;(w.tickets as any).buy = failingTicket(['submitted', 'relayer-sent'], new Error('fetch failed'), SENT)
  const proofs = env.proofs
  await assert.rejects(w.buyFast(MEME, E17), (e: any) => e.code === 'OUTCOME_UNKNOWN' && e.hash === SENT)
  assert.equal(env.proofs, proofs, 'no fallback proof / swap')
})

test('buyFast: submitted, no answer (network error) -> OUTCOME_UNKNOWN; sellFast too', async () => {
  const { w } = wallet([{ amount: E18, token: WHYPE }, { amount: 5n * E18, token: MEME }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  Object.defineProperty(w.tickets, 'available', { get: () => true })
  ;(w.tickets as any).buy = failingTicket(['submitted'], new Error('socket hang up'))
  await assert.rejects(w.buyFast(MEME, E17), (e: any) => e.code === 'OUTCOME_UNKNOWN')
  ;(w.tickets as any).sell = failingTicket(['submitted', 'relayer-sent'], new Error('timeout'), SENT)
  await assert.rejects(w.sellFast(MEME, 10_000), (e: any) => e.code === 'OUTCOME_UNKNOWN')
})

test('buyFast: a relayer refusal before sending, or an on-chain revert, still falls back (path fallback)', async () => {
  for (const err of [new Error('relayer 400: {"error":"simulation reverted"}'), new RelayerCooldownError(Math.floor(Date.now() / 1000) + 60)]) {
    const { w } = wallet([{ amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
    Object.defineProperty(w.tickets, 'available', { get: () => true })
    ;(w.tickets as any).buy = failingTicket(['submitted'], err)
    const r = await w.buyFast(MEME, E17)
    assert.equal(r.path, 'fallback')
    assert.equal(r.hash, TX_HASH)
  }
  const { w } = wallet([{ amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
  Object.defineProperty(w.tickets, 'available', { get: () => true })
  ;(w.tickets as any).buy = failingTicket(['submitted', 'relayer-sent'], new Error(`transaction ${SENT} reverted`), SENT)
  assert.equal((await w.buyFast(MEME, E17)).path, 'fallback')
})

test('ticketOutcomeUnknown: failures before the relayer are never unknown', () => {
  const op = new OpTimeline('buy')
  op.mark('click')
  assert.equal(ticketOutcomeUnknown(op, 0, new Error('no route for this pair')), null)
})

test('R2: a relayer 502 / 504 after the ticket order was submitted is an unknown outcome, never a fallback trade', async () => {
  for (const msg of ['relayer 502: <html>Bad Gateway</html>', 'relayer 504: gateway timeout']) {
    const { w, env } = wallet([{ amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }])
    Object.defineProperty(w.tickets, 'available', { get: () => true })
    ;(w.tickets as any).buy = failingTicket(['submitted'], new Error(msg))
    const proofs = env.proofs
    await assert.rejects(w.buyFast(MEME, E17), (e: any) => e.code === 'OUTCOME_UNKNOWN')
    assert.equal(env.proofs, proofs)
  }
  const op = new OpTimeline('buy')
  op.mark('submitted')
  assert.equal(ticketOutcomeUnknown(op, 0, new Error('relayer 400: bad proof')), null)
  assert.equal(ticketOutcomeUnknown(op, 0, new Error('relayer: simulation reverted')), null)
})
