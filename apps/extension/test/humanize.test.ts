/** popup error texts: technical messages become one plain sentence with the next step; the original stays as detail */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { humanError, humanText } from '../src/popup/humanize'

test('known worker / client messages read as plain sentences with the original kept as detail', () => {
  const cases: [string, RegExp][] = [
    ['relayer 503: {"error":"upstream"}', /relay service is not responding\. Nothing was sent/],
    ['relayer tx timeout', /may still go through/],
    ['temporarily refused after a failed attempt; retry after 14:05:00 (a transaction spending these notes reverted on-chain)', /rest until 14:05:00/],
    ['RELAYER_FEE_TOO_HIGH: fee 12 > cap 3', /unusually high/],
    ['KyberSwap pays 0xabc, not the adapter 0xdef', /safety check, so nothing was sent/],
    ['Value `abc` is not a valid decimal number.', /Enter the amount as a number/],
    ['HTTP request failed. URL: https://rpc.example Details: fetch failed', /Cannot reach the network/],
    ['indexer is behind (10/12)', /catching up/],
    ['no route for this pair', /No swap route/],
    ['The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account.', /Not enough HYPE/],
  ]
  for (const [raw, re] of cases) {
    const x = humanError(new Error(raw))
    assert.match(x.text, re, raw)
    assert.equal(x.detail, raw, `detail keeps the original for ${raw}`)
  }
})

test('simple wallet and input messages get a sentence without a technical detail', () => {
  assert.deepEqual(humanError(new Error('wrong password')), { text: 'Wrong password. Check the keyboard layout and Caps Lock, then try again.' })
  assert.match(humanText(new Error('too many attempts, wait 16 s')), /Wait 16 seconds/)
  assert.match(humanText(new Error('insufficient private balance')), /Not enough in your private balance/)
  assert.equal(humanError(new Error('@bob is not registered')).detail, undefined)
  assert.match(humanText(new Error('@bob is not registered')), /^@bob is not registered\. Check the name/)
})

test('unknown messages pass through as a sentence, without a duplicate detail', () => {
  assert.deepEqual(humanError(new Error('Return at least 1 USDC')), { text: 'Return at least 1 USDC.', detail: undefined })
  assert.deepEqual(humanError(new Error('This quote expired. Get a new quote.')).text, 'The price changed since the quote. Get a new quote and try again.')
  assert.equal(humanError(new Error('Already a sentence.')).detail, undefined)
  assert.equal(humanText('plain string error'), 'Plain string error.')
  assert.equal(humanText(''), 'Something went wrong. Try again.')
})

test('the perps cap message keeps its figure (the terminal and the site show it)', () => {
  assert.match(humanText(new Error('Notional cap: this order would take exposure to $5,200 (cap $5,000)')), /\$5,000/)
})
