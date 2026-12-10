/**
 * Mainnet 2026-12-10: 0.147 private WHYPE sat in quick-buy tickets (TicketDesk.reserved) and a wNVDAx send was refused
 * "the relay cannot take its fee in this token" (the relayer prices only WHYPE / USDC). A user's spend now takes a
 * ticket's WHYPE note for the fee when no other WHYPE note can pay it; a background spend still leaves tickets alone.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toHex, type Address } from 'viem'
import { mockVault, relayerFee, WHYPE, USDC, MEME, LAUNCHPAD, E18, GWEI } from './mockVault'

const TO = '0x00000000000000000000000000000000000000f1' as Address
const fees = () => ({ swap: { [WHYPE]: relayerFee('swap', GWEI), [USDC]: 200_000n }, withdraw: { [WHYPE]: relayerFee('withdraw', GWEI), [USDC]: 200_000n }, transfer: { [WHYPE]: relayerFee('transfer', GWEI) } })

async function wallet() {
  const m = mockVault({ notes: [{ amount: 5n * E18, token: MEME }, { amount: (147n * E18) / 1000n, token: WHYPE }], deployment: { launchpad: LAUNCHPAD, USDC }, env: { fees: fees(), stream: 'included' } })
  const w = m.w as any
  const { notes } = await w.allNotes()
  const gas = notes.find((n: any) => n.amount === (147n * E18) / 1000n)
  const key = toHex(gas.commitment, { size: 32 }).toLowerCase()
  w.tickets.reserved = () => new Set([key]) // a ready quick-buy ticket holds the only WHYPE note
  return { ...m, gas }
}

test('a user spend of a token the relayer cannot price pays its fee from a ticket-held WHYPE note', async () => {
  const { w, env } = await wallet()
  const pv = await w.spendPreview(MEME, 'withdraw', E18)
  assert.equal(pv.via, 'gas-note', 'the preview takes the ticket note back too')
  await w.withdrawTimed(MEME, E18, TO, { gasDrop: false })
  const ext = env.submitted.at(-1)!.body.extData
  assert.equal(BigInt(ext.fee), 0n, 'no fee in the token')
})

test('a background spend never takes a ticket-held WHYPE note', async () => {
  const { w } = await wallet()
  await assert.rejects(w.withdrawTimed(MEME, E18, TO, { gasDrop: false, noPreempt: true }))
})
