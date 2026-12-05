/** mainnet 2026-12-01: a sell-all ("includeFee") must report why the WHYPE gas fee could not be quoted */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockVault, MEME, WHYPE, E18 } from './mockVault'

test('swap includeFee: a failing relayer fee quote surfaces as itself, not as RELAYER_FEE_UNPRICEABLE of the token', async () => {
  const { w } = mockVault({ notes: [{ amount: E18, token: MEME }, { amount: E18 / 10n, token: WHYPE }] })
  const calls: string[] = []
  ;(w as any).fee = async (token: string) => {
    calls.push(token)
    if (token === WHYPE) throw new Error('relayer unreachable: Failed to fetch')
    throw new Error('RELAYER_FEE_UNPRICEABLE: the wallet cannot bound a relayer fee in this token')
  }
  await assert.rejects(w.swap(MEME, WHYPE, E18, { includeFee: true }), /relayer unreachable/)
  assert.deepEqual(calls, [WHYPE]) // never fell through to a fee in the meme
})
