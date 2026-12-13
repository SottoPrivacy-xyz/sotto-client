/**
 * Predictions in the extension (1.0.21): the popup's Perps tab lists the active account's HIP-4 outcome shares through
 * the `perpsOutcomes` UI action, and Sotto Connect reports the capability 'hlOutcomes' so the site's Predict page lets
 * the extension sign outcome orders. Simulated Hyperliquid (test/fakes/perpsBackend.ts: real SDK signing, a trimmed real
 * mainnet capture of the outcome markets); no real funds.
 *
 *   cd apps/extension && node --import tsx --test test/predictions.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { accountsFromMnemonic, EncryptedStore, MemoryStore, RELAY } from '@sotto/client'
import { PerpsService } from '../src/integrations/perps'
import { perpsActions } from '../src/background/perpsActions'
import { fakeBackend, FAKE_BRIDGE, FAKE_BUILDER } from './fakes/perpsBackend'

const keys = accountsFromMnemonic('test test test test test test test test test test test junk').keys
const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const YES = '#687360'

async function funded() {
  const b = fakeBackend()
  b.hl.requireBuilder = { b: FAKE_BUILDER, f: 25 }
  const svc = new PerpsService({
    keys, store: new EncryptedStore(new MemoryStore(), keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
    deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: b.fetch,
    returnDelay: { minMs: 60_000, maxMs: 120_000 }, scanPace: { weight: 1e9 },
  })
  const ui = perpsActions(async () => svc) as any
  await ui.perpsFund({ quoteId: (await ui.perpsFundQuote({ amount: '100' })).id })
  b.keeper.run()
  await svc.tick()
  return { b, svc, ui }
}

test('perpsOutcomes: empty before a buy, then the shares named from the wallet catalog, valued, with the win payout', async () => {
  const { svc, ui } = await funded()
  assert.deepEqual(await ui.perpsOutcomes(), [], 'no shares yet')
  const buy = await svc.outcomeOrder({ coin: YES, side: 'buy', type: 'market', shares: 40 })
  assert.equal((buy.entry as { status: string }).status, 'filled')
  const ps = await ui.perpsOutcomes()
  assert.equal(ps.length, 1)
  const p = ps[0]
  assert.equal(p.coin, YES)
  assert.equal(p.title, 'BTC at or above 47,468 on Dec 13, 2026 06:00 UTC?')
  assert.equal(p.sideName, 'Yes')
  assert.equal(p.shares, 40)
  assert.equal(p.payoutIfWin, 40, 'a winning share pays 1 USDC')
  assert.ok(p.value > 0 && p.value < 40, `value at the mid: ${p.value}`)
})

test('perpsOutcomes: no active account -> refused or empty, never another account', async () => {
  const b = fakeBackend()
  const svc = new PerpsService({
    keys, store: new EncryptedStore(new MemoryStore(), keys), chainId: 99901, hlApi: b.hlUrl, keeperUrl: b.keeperUrl, builder: FAKE_BUILDER,
    deployment: { perpsBridge: FAKE_BRIDGE, USDC: RELAY.usdc[99901], WHYPE }, vault: b.vault, chain: b.chain, fetch: b.fetch,
    returnDelay: { minMs: 60_000, maxMs: 120_000 }, scanPace: { weight: 1e9 },
  })
  const ui = perpsActions(async () => svc) as any
  const r = await ui.perpsOutcomes().catch((e: Error) => e)
  assert.ok(Array.isArray(r) ? r.length === 0 : r instanceof Error)
})
