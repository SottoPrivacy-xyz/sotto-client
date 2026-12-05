import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyMessage, recoverTypedDataAddress } from 'viem'
import { SottoKeys, stealthAccount, signUsdSend, makeReturnTicket, ticketMessage } from '../src'

const keys = new SottoKeys(new TextEncoder().encode('alice'.padEnd(32, '_')))

test('stealth accounts are deterministic and distinct', () => {
  assert.equal(stealthAccount(keys, 0).address, stealthAccount(keys, 0).address)
  assert.notEqual(stealthAccount(keys, 0).address, stealthAccount(keys, 1).address)
})

test('usdSend is signed by the stealth account', async () => {
  const acc = stealthAccount(keys, 3)
  const body = await signUsdSend(acc, '0x00000000000000000000000000000000000000aa', 500_000_000n)
  assert.equal(body.action.amount, '500')
  assert.equal(body.nonce, body.action.time)
  const signer = await recoverTypedDataAddress({
    domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: 42161, verifyingContract: '0x0000000000000000000000000000000000000000' },
    types: { 'HyperliquidTransaction:UsdSend': [
      { name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' },
      { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' },
    ] },
    primaryType: 'HyperliquidTransaction:UsdSend',
    message: { hyperliquidChain: 'Mainnet', destination: body.action.destination, amount: '500', time: BigInt(body.action.time) },
    signature: { r: body.signature.r, s: body.signature.s, v: BigInt(body.signature.v) },
  })
  assert.equal(signer, acc.address)
})

test('return ticket verifies against the stealth address', async () => {
  const acc = stealthAccount(keys, 4)
  const t = await makeReturnTicket(acc, keys, 123_450_000n, 77)
  const { signature, ...rest } = t
  assert.ok(await verifyMessage({ address: acc.address, message: ticketMessage(rest), signature: signature! }))
})
