/**
 * Privacy audit 2026-12-01:
 *  #2 a withdrawal never looks its recipient up on the RPC first (the gas drop is the caller's decision);
 *  #3 public exits (withdrawals, swap inputs, sell tickets) are rounded with a random pick among nearby round values,
 *     an exact public amount of this wallet is warned about, and a rounding leftover is never sold alone.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address } from 'viem'
import { roundExitAmount, isRoundAmount, exactAmountWarning, planSellTickets, defaultPrivacyConfig } from '../src'
import { mockVault, relayerFee, USDC, WHYPE, GWEI } from './mockVault'

const fees = () => ({
  transfer: { [WHYPE]: relayerFee('transfer', GWEI), [USDC]: 200_000n },
  withdraw: { [WHYPE]: relayerFee('withdraw', GWEI), [USDC]: 200_000n },
  swap: { [WHYPE]: relayerFee('swap', GWEI), [USDC]: 300_000n },
  ticket: { [WHYPE]: relayerFee('ticket', GWEI) },
})

const RECIPIENT = getAddress('0x00000000000000000000000000000000c0ffee01')
const U6 = 10n ** 6n

/** the mock client, recording every RPC call and its arguments */
function recorded(client: any) {
  const calls: string[] = []
  const proxy = new Proxy(client, {
    get(t, k) {
      const f = t[k]
      if (typeof f !== 'function') return f
      return (...a: unknown[]) => {
        calls.push(`${String(k)} ${JSON.stringify(a, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`)
        return f(...a)
      }
    },
  })
  return { proxy, calls }
}

test('roundExitAmount: down to 3 significant digits, random among nearby round values, idempotent', () => {
  const x = 1_041_564n // 1.041564 USDC: the exact swap output withdrawn on mainnet
  const seen = new Set<bigint>()
  for (let i = 0; i < 200; i++) {
    const r = roundExitAmount(x)
    assert.ok(r <= x && r >= 1_000_000n, String(r))
    assert.ok(isRoundAmount(r, 3))
    assert.equal(roundExitAmount(r), r, 'a rounded amount stays as it is')
    seen.add(r)
  }
  assert.ok(seen.size >= 2, 'a random pick, not a predictable floor')
  // floor3 and up to two steps below; floor2 (1.00) only when within 3 % (here it is 4 % below: not offered)
  for (const r of seen) assert.ok([1_040_000n, 1_030_000n, 1_020_000n].includes(r), String(r))
  // already round amounts (standard sizes, typed round numbers) are kept
  for (const v of [10n ** 17n, 5n * 10n ** 18n, 1_500_000n, 100_000_000n, 7n]) assert.equal(roundExitAmount(v), v)
  // an 18-decimal "rest of balance" (mainnet 0.060120187575613172 WHYPE)
  const rest = 60_120_187_575_613_172n
  for (let i = 0; i < 50; i++) assert.ok([60_100_000_000_000_000n, 60_000_000_000_000_000n, 59_900_000_000_000_000n].includes(roundExitAmount(rest)))
  // deterministic edges with a fixed rng
  assert.equal(roundExitAmount(x, () => 0), 1_040_000n)
  assert.equal(roundExitAmount(x, () => 0.999), 1_020_000n)
  assert.equal(roundExitAmount(9_059_999n, () => 0.999), 9_000_000n, 'floor2 joins the picks when within 3 %')
  assert.equal(defaultPrivacyConfig().roundPublicExits, true, 'on by default')
})

test('sell tickets: amounts are rounded with a random pick, so floor3 of the public buy does not predict them', () => {
  const buyOut = 489_041_498_307_045_529_404_390n // 489,041.498… tokens (mainnet ticket buy)
  const amounts = new Set<bigint>()
  for (let i = 0; i < 100; i++) amounts.add(planSellTickets(buyOut, [10_000], undefined, roundExitAmount)[0].amount)
  assert.ok(amounts.size >= 2)
  for (const a of amounts) assert.ok(a < buyOut && isRoundAmount(a, 3))
})

test('exact public amount warning', () => {
  const w = exactAmountWarning(USDC, 1_041_564n, [5n, 1_041_564n], 1_030_000n)
  assert.equal(w?.code, 'EXACT_PUBLIC_AMOUNT')
  assert.match(w!.message, /rounded amount is used instead/)
  assert.equal(exactAmountWarning(USDC, 1_041_565n, [1_041_564n]), null)
})

test('withdrawal to a typed address: rounded public amount, no RPC or HTTP request names the recipient before the relayer', async () => {
  const swapOut = 1_041_564n
  const m = mockVault({ notes: [{ amount: 5n * U6, token: USDC }, { amount: swapOut, token: USDC }, { amount: 10n ** 17n, token: WHYPE }], env: { fees: fees() } })
  const { proxy, calls } = recorded(m.client)
  ;(m.w as any).client = proxy
  const p = await m.w.exitPreview(USDC, swapOut, { kind: 'withdraw' })
  assert.ok(p.rounded && p.amount < swapOut && p.leftover === swapOut - p.amount)
  assert.ok(p.warnings.some((w) => w.code === 'EXACT_PUBLIC_AMOUNT'), 'equals a note amount of this wallet (a public swap output)')
  assert.ok(p.warnings.some((w) => w.code === 'ROUNDED_EXIT'))
  const before = m.env.requests.length
  await m.w.withdraw(USDC, swapOut, RECIPIENT, { gasDrop: false }) // the gas drop is the caller's call, never a probe
  const rec = RECIPIENT.slice(2).toLowerCase()
  for (const c of calls) assert.ok(!c.toLowerCase().includes(rec), `RPC call names the recipient: ${c}`)
  for (const r of m.env.requests.slice(before)) assert.ok(!r.toLowerCase().includes(rec), `request names the recipient: ${r}`)
  assert.ok(!calls.some((c) => /^(getCode|getBalance|getTransactionCount)\b/.test(c)), 'no probe of any address')
  // the relayer (the only party that must know it) got it, with the previewed rounded amount
  const sub = m.env.submitted.at(-1)!
  const body = JSON.stringify(sub.body).toLowerCase()
  assert.ok(body.includes(rec))
  const ext = (sub.body as any).extData
  assert.equal(BigInt(ext.extAmount), -p.amount, 'the previewed amount is the one withdrawn (the pick is remembered)')
})

test('rounding can be turned off (setting): the amount is used exactly', async () => {
  const m = mockVault({ notes: [{ amount: 5n * U6, token: USDC }, { amount: 10n ** 17n, token: WHYPE }], env: { fees: fees() } })
  m.w.privacy.roundPublicExits = false
  const p = await m.w.exitPreview(USDC, 1_041_564n)
  assert.equal(p.amount, 1_041_564n)
  assert.equal(p.rounded, false)
})

test('a "sell all" rounding leftover is never sold alone (unless asked for)', async () => {
  const MEME = getAddress('0x000000000000000000000000000000000000b0b0') as Address
  const m = mockVault({ notes: [{ amount: 41_498_307_045_529_404_390n, token: MEME }, { amount: 10n ** 17n, token: WHYPE }], env: { fees: fees() } })
  await (m.w as any).setLeftover(MEME, 41_498_307_045_529_404_390n) // what a 100% sell left behind
  const p = await m.w.exitPreview(MEME, 41_498_307_045_529_404_390n, { kind: 'swap' })
  assert.ok(p.warnings.some((w) => w.code === 'LEFTOVER_ONLY'))
  await assert.rejects(m.w.sellFast(MEME, 10_000), /rounding leftover/)
  // a buy of the token clears it
  await (m.w as any).afterTrade(WHYPE, MEME)
  assert.equal(await (m.w as any).leftoverOf(MEME), 0n)
})
