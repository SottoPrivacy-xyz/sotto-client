import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WAVES_HINT_USD, wavesHint, wavesHintText, withdrawWarnings } from '../src/privacyHints'

const w = (code: string, level = 'warn') => ({ code, level, message: code })

test('withdrawWarnings: rounding line and the own-address duplicate left out, danger first', () => {
  const list = [w('ROUNDED_EXIT', 'info'), w('TIMING_NEAR_DEPOSIT'), w('LOW_ANONYMITY', 'danger'), w('WITHDRAW_TO_DEPOSITOR', 'danger')]
  assert.deepEqual(withdrawWarnings(list).map((x) => x.code), ['LOW_ANONYMITY', 'WITHDRAW_TO_DEPOSITOR', 'TIMING_NEAR_DEPOSIT'])
  assert.deepEqual(withdrawWarnings(list, { ownAddressShown: true }).map((x) => x.code), ['LOW_ANONYMITY', 'TIMING_NEAR_DEPOSIT'])
  assert.deepEqual(withdrawWarnings(undefined), [])
})

test('wavesHint: pairing warnings or a large amount', () => {
  assert.equal(wavesHint({ usd: 50, warnings: [w('TIMING_NEAR_DEPOSIT')] }), 'pairing')
  assert.equal(wavesHint({ usd: 50, warnings: [w('EXACT_PUBLIC_AMOUNT')] }), 'pairing')
  assert.equal(wavesHint({ usd: WAVES_HINT_USD, warnings: [] }), 'large')
  assert.equal(wavesHint({ usd: WAVES_HINT_USD - 1, warnings: [w('LOW_ANONYMITY', 'danger')] }), null)
  assert.equal(wavesHint({ usd: null }), null)
  assert.equal(wavesHint({ usd: Number.NaN }), null)
  assert.match(wavesHintText('large'), /waves/)
  assert.match(wavesHintText('pairing'), /new address/)
})
