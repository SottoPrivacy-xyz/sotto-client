/**
 * Mainnet-fork 2026-12-11 (wallet-core/test/stocks-fork.e2e.ts R2): wNVDAx received in three private notes, the only
 * private WHYPE in a quick-buy ticket. A swap / send of all of it merges two notes first; the merge asked for its fee in
 * wNVDAx (the relayer prices only WHYPE / USDC) and the whole action failed RELAYER_FEE_UNPRICEABLE, although the spend
 * itself already takes a ticket's WHYPE note (1.0.19). The click-time merge now does the same; a background merge still
 * leaves tickets alone. Same for a sell-all (includeFee) swap's fee plan.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toHex, type Address } from 'viem'
import { mockVault, relayerFee, WHYPE, USDC, MEME, LAUNCHPAD, E18, GWEI } from './mockVault'

const TO = '0x00000000000000000000000000000000000000f1' as Address
const fees = () => ({ swap: { [WHYPE]: relayerFee('swap', GWEI), [USDC]: 200_000n }, withdraw: { [WHYPE]: relayerFee('withdraw', GWEI), [USDC]: 200_000n }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) } })
const TICKET_WHYPE = (147n * E18) / 1000n

async function wallet(parts: bigint[]) {
  const m = mockVault({
    notes: [...parts.map((amount) => ({ amount, token: MEME })), { amount: TICKET_WHYPE, token: WHYPE }],
    deployment: { launchpad: LAUNCHPAD, USDC }, env: { fees: fees(), stream: 'included' },
  })
  const w = m.w as any
  const { notes } = await w.allNotes()
  const gas = notes.find((n: any) => n.amount === TICKET_WHYPE)
  w.tickets.reserved = () => new Set([toHex(gas.commitment, { size: 32 }).toLowerCase()]) // a ready ticket holds it
  // the relayer cannot price the stock: asking for a fee in it is the failure
  const fee = w.fee.bind(w)
  w.fee = async (token: Address, kind: string) => {
    if (token.toLowerCase() === MEME.toLowerCase()) throw Object.assign(new Error('RELAYER_FEE_UNPRICEABLE: the wallet cannot bound a relayer fee in this token'), { code: 'RELAYER_FEE_UNPRICEABLE' })
    return fee(token, kind)
  }
  return m
}

test('a withdrawal that merges three stock notes first pays the merge fee from the ticket-held WHYPE note', async () => {
  const { w, env } = await wallet([E18, E18, E18])
  // the mock indexer does not add the merge's output, so the withdrawal itself then finds too little: what counts is
  // that the merge was relayed with its fee from the WHYPE note (before: refused RELAYER_FEE_UNPRICEABLE, nothing sent)
  await w.withdrawTimed(MEME, 3n * E18, TO, { gasDrop: false }).catch((e: Error) => assert.doesNotMatch(e.message, /RELAYER_FEE_UNPRICEABLE|cannot price/))
  const merge = env.submitted[0]?.body.extData
  assert.ok(merge, 'the merge was relayed')
  assert.equal(BigInt(merge.fee), 0n, 'no fee in the stock')
  assert.ok(BigInt(merge.gasFee) > 0n, 'the fee came from the WHYPE gas note')
})

test('a background spend still never takes a ticket-held WHYPE note for a merge', async () => {
  const { w } = await wallet([E18, E18, E18])
  await assert.rejects(w.withdrawTimed(MEME, 3n * E18, TO, { gasDrop: false, noPreempt: true }), /RELAYER_FEE_UNPRICEABLE|cannot price|relayer fee/i)
})

test('sell all (includeFee) of a stock: the fee plan takes the ticket-held WHYPE note, the amount stays whole', async () => {
  const { w, env } = await wallet([E18])
  // one route (a stock is quoted by KyberSwap / v4 pools on mainnet): any calldata, the relayer is mocked
  ;(w as any).priceGuard = undefined
  ;(w as any).quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => [{ venue: 'kyberswap', description: 'r0', tokenIn, tokenOut, amountIn, amountOut: amountIn * 2n }]
  ;(w as any).routeExecution = async () => ({ target: LAUNCHPAD, callData: '0x', nativeIn: false, nativeOut: false, usePermit2: false })
  await w.swap(MEME, WHYPE, E18, { includeFee: true })
  const ext = env.submitted.at(-1)!.body.extData
  assert.equal(BigInt(ext.fee), 0n, 'no fee in the stock')
  assert.ok(BigInt(ext.gasFee) > 0n, 'paid from the WHYPE note')
  assert.equal(-BigInt(ext.extAmount), E18, 'the whole amount is swapped (no fee taken off it)')
})
