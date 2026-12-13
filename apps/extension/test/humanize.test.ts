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
    ['slippage: the price is beyond the order level', /price changed since the quote/],
    ['more than what was confirmed: the relayer fee is higher or paid in another token. Nothing was sent.', /network fee changed since the quote\. Nothing was sent/],
    ['The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account.', /Not enough HYPE/],
  ]
  for (const [raw, re] of cases) {
    const x = humanError(new Error(raw))
    assert.match(x.text, re, raw)
    assert.equal(x.detail, raw, `detail keeps the original for ${raw}`)
  }
})

test('after a hand-over: never "nothing was sent", always "may still go through" and what to check', () => {
  const hash = `0x${'ab'.repeat(32)}`
  const refused = `the relayer refused the transaction, but has it: it may still go through (${hash}). The same action with the same amount again excludes it, so that at most one of them happens`
  const lost = 'the relayer gave no clear answer: the transaction may still go through'
  for (const raw of [refused, lost, 'relayer tx timeout']) {
    const { text, detail } = humanError(new Error(raw))
    assert.match(text, /may still go through.*[Cc]heck your balance or Activity before you try again/, raw)
    assert.doesNotMatch(text, /nothing was|did not move|new quote|relayer|proof/i, raw)
    assert.equal(detail, raw)
  }
  assert.match(humanText(new Error(refused)), /refused/)
  assert.match(humanText(new Error(`${refused}. The relayer takes its notes again after 2:05:00 PM`)), /may still go through\. Check your balance or Activity first\. The same again works only after 2:05:00 PM\.$/)
  const landed = humanText(new Error(`your earlier try went through (${hash}): no second one was made. Do it again if you want another one`))
  assert.match(landed, /^Your earlier try went through, so no second one was made/)
  assert.doesNotMatch(landed, /fail|may still/i)
  // refused before the hand-over (client openActions.ts): not "this may still go through"
  const full = humanText(new Error('nothing was sent: too many earlier transactions can still land, because their notes are unspent. Try one of them again, or merge your notes, first'))
  assert.match(full, /^Nothing was sent/)
  assert.doesNotMatch(full, /may still go through/)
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

test('"made in another tab" and a damaged record keep their own words: not a network error, and never "try again"', () => {
  for (const s of ['the same action was made in another tab or client at the same time, or may have been: this one was not sent. Check the balance, and do it again only if you want another one',
    'the record of open transactions on this device is damaged: nothing was sent, because an earlier payment can still land. Check which of your last payments arrived before you start a new record']) {
    assert.equal(humanText(new Error(s)), `T${s.slice(1)}.`)
  }
})

test('the perps cap message keeps its figure (the terminal and the site show it)', () => {
  assert.match(humanText(new Error('Notional cap: this order would take exposure to $5,200 (cap $5,000)')), /\$5,000/)
})

test('no fee funds: the fee error says what to do (make a little HYPE private), the same text the quote shows', async () => {
  const { NO_FEE_FUNDS_TEXT } = await import('../src/popup/humanize')
  // mainnet fork 2026-12-11: the merge before a stock spend, with no private WHYPE note at all
  for (const raw of [
    '[RELAYER_FEE_UNPRICEABLE] relayer fee: cannot bound a relayer fee in 0x1126a6AfA1C0b3dE7dB2cB4C6b2D3a8c9e0F1234',
    'the relayer cannot price this token',
  ]) assert.equal(humanText(new Error(raw)), NO_FEE_FUNDS_TEXT, raw)
  assert.match(NO_FEE_FUNDS_TEXT, /Make a little HYPE private/)
  assert.doesNotMatch(NO_FEE_FUNDS_TEXT, /USDC/, 'USDC pays its own fee: never named as the missing fee token')
})
