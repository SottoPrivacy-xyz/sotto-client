/** The Send page's withdrawal note for HYPE: the vault pays it out as WHYPE (wallets such as MetaMask show only HYPE). */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { WHYPE_ARRIVES, isPrivateHype } from '../src/popup/whype'

test('the WHYPE note shows for the private HYPE (named HYPE or WHYPE) only', () => {
  assert.equal(isPrivateHype({ symbol: 'HYPE' }), true)
  assert.equal(isPrivateHype({ symbol: 'WHYPE' }), true)
  assert.equal(isPrivateHype({ symbol: 'whype' }), true)
  assert.equal(isPrivateHype({ symbol: 'USDC' }), false)
  assert.equal(isPrivateHype({ symbol: 'kHYPE' }), false)
  assert.equal(isPrivateHype(null), false)
  assert.match(WHYPE_ARRIVES, /^Arrives as WHYPE \(wrapped HYPE, 1:1\)\. At your own public address, use Unwrap to HYPE on Home\. In another wallet, add the WHYPE token\.$/)
})
