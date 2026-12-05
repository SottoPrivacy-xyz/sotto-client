/**
 * Mainnet 2026-12-02 (function video): a HyperEVM send paid the relayer in USDC while 0.13 private WHYPE sat in a
 * prepared quick trade, which made the token visible. A user's spend now takes the gas note back from a background
 * preparation, and an adapter spend (bridge / funding plan) never switches the fee to the token without a yes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, parseAbi, type Address } from 'viem'
import type { Route } from '../src'
import { mockVault, relayerFee, WHYPE, USDC, MEME, LAUNCHPAD, E18, GWEI } from './mockVault'

const BRIDGE = '0x000000000000000000000000000000000000b51d' as Address
const lpAbi = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
const fees = () => ({ swap: { [WHYPE]: relayerFee('swap', GWEI), [USDC]: 200_000n }, withdraw: { [WHYPE]: relayerFee('withdraw', GWEI), [USDC]: 200_000n }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) } })

function wallet(notes: { amount: bigint; token: Address }[]) {
  const m = mockVault({ notes, deployment: { launchpad: LAUNCHPAD, USDC }, env: { fees: fees(), stream: 'included' }, feeCap: { perToken: { [USDC]: 5_000_000n } } as any })
  ;(m.w as any).quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<Route[]> => [{
    venue: 'montra', description: 'lp', tokenIn, tokenOut, amountIn, amountOut: 10n * E18,
    build: (minOut, recipient, deadline) => ({ target: LAUNCHPAD, callData: encodeFunctionData({ abi: lpAbi, functionName: 'swapExactIn', args: [MEME, true, amountIn, minOut, recipient, deadline] }), nativeIn: true, nativeOut: false, usePermit2: false }),
  }]
  const events: string[] = []
  m.w.onProgress = (p: any) => events.push(p.stage)
  return { ...m, events }
}

test('a bridge spend takes the WHYPE gas note back from a background preparation instead of paying in USDC', async () => {
  const { w, env, events } = wallet([{ amount: 10_000_000n, token: USDC }, { amount: (13n * E18) / 100n, token: WHYPE }])
  const p = w.prepareSwap(WHYPE, MEME, E18 / 10n)
  await p.ready.catch(() => {})
  assert.equal(p.state, 'ready', 'the quick buy holds the only WHYPE note')
  events.length = 0 // (the preparation itself paid its fee from its WHYPE input: not what is tested here)
  const pv = await w.feePreview(USDC, 'swap')
  assert.equal(pv.via, 'gas-note', 'the preview counts a note a preparation holds')
  await w.spendToAdapter(USDC, 5_000_000n, BRIDGE, '0x')
  assert.equal(p.state, 'cancelled', 'the background preparation gave the note back')
  assert.ok(!events.includes('fee-visible'), 'the fee was paid from private HYPE')
  const ext = env.submitted.at(-1)!.body.extData
  assert.equal(BigInt(ext.fee), 0n, 'no fee in USDC')
})

test('no private HYPE at all: an adapter spend refuses a visible fee unless the user said yes', async () => {
  const { w, events } = wallet([{ amount: 10_000_000n, token: USDC }])
  assert.equal((await w.feePreview(USDC, 'swap')).via, 'token')
  await assert.rejects(w.spendToAdapter(USDC, 5_000_000n, BRIDGE, '0x'), (e: any) => e.code === 'FEE_TOKEN_VISIBLE')
  await w.spendToAdapter(USDC, 5_000_000n, BRIDGE, '0x', { allowVisibleFee: true })
  assert.ok(events.includes('fee-visible'))
})

test('N10: a background spend (an order fill) never cancels a prepared trade of the user for its gas note', async () => {
  const { w } = wallet([{ amount: 10_000_000n, token: USDC }, { amount: (13n * E18) / 100n, token: WHYPE }])
  const p = w.prepareSwap(WHYPE, MEME, E18 / 10n)
  await p.ready.catch(() => {})
  assert.equal(p.state, 'ready')
  await w.withdrawTimed(USDC, 5_000_000n, '0x00000000000000000000000000000000000000f1', { gasDrop: false, noPreempt: true })
  assert.equal(p.state, 'ready', 'the prepared quick buy of the user is untouched')
})
