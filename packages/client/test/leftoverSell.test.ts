/**
 * Mainnet 2026-12-02 (function video): the extension's "Sell all" sold tiny rounding leftovers (713, 2.7, 0.014 and
 * 0.0001 MONDESKS), each linkable to the sale before it and each paying a relayer fee. The site refused this case; the
 * refusal now holds on every sell path (ticket, prepared, fallback) for every client.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, parseAbi, type Address } from 'viem'
import { saveJson, type Route } from '../src'
import { mockVault, relayerFee, WHYPE, MEME, LAUNCHPAD, TICKET_ADAPTER, TX_HASH, E18, GWEI } from './mockVault'

const lpAbi = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
const DUST = 713n * E18

function wallet() {
  const m = mockVault({
    notes: [{ amount: DUST, token: MEME }, { amount: E18, token: WHYPE }, { amount: 2n * 10n ** 16n, token: WHYPE }],
    deployment: { launchpad: LAUNCHPAD, ticketSwapAdapter: TICKET_ADAPTER },
    env: { fees: { swap: { [WHYPE]: relayerFee('swap', GWEI) }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) } }, stream: 'included' },
  })
  ;(m.w as any).quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<Route[]> => [{
    venue: 'montra', description: 'lp', tokenIn, tokenOut, amountIn, amountOut: E18 / 100n,
    build: (minOut, recipient, deadline) => ({ target: LAUNCHPAD, callData: encodeFunctionData({ abi: lpAbi, functionName: 'swapExactIn', args: [MEME, false, amountIn, minOut, recipient, deadline] }), nativeIn: false, nativeOut: true, usePermit2: false }),
  }]
  return m
}

test('a "sell all" of nothing but the last sale\'s rounding leftover is refused on the ticket path too', async () => {
  const { w, env } = wallet()
  await w.sync()
  await saveJson(w.store, 'exitLeftovers', { [MEME.toLowerCase()]: DUST.toString() })
  let ticketCalls = 0
  Object.defineProperty(w.tickets, 'available', { get: () => true })
  ;(w.tickets as any).sell = async () => (ticketCalls++, { hash: TX_HASH, ticket: '0x01', route: {}, amountIn: DUST })
  const sent = env.submitted.length
  await assert.rejects(w.sellFast(MEME, 10_000), (e: any) => e.code === 'LEFTOVER_ONLY')
  await assert.rejects(w.sellFast(MEME, 5_000), (e: any) => e.code === 'LEFTOVER_ONLY')
  assert.equal(ticketCalls, 0, 'no ticket order was even tried')
  assert.equal(env.submitted.length, sent, 'nothing was relayed')
  // the user can still sell it on purpose
  const r = await w.sellFast(MEME, 10_000, { allowLeftover: true })
  assert.equal(r.path, 'ticket')
})
