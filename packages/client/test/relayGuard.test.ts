import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress } from 'viem'
import {
  FeeGuard, RelayGuardError, trustedRelayer, isRelayGuardError, bucketUp, VAULT_GAS, GAS_DROP_TRANSFER_GAS, FEE_CAP_DEFAULTS,
} from '../src'
import { mockVault, relayerFee, WHYPE, USDC, MEME, RELAYER, EVIL, E18, GWEI, TICKET_ADAPTER } from './mockVault'

const code = (c: string) => (e: unknown) => isRelayGuardError(e) && e.code === c

// ------------------------------------------------------------------ pure pieces

test('trustedRelayer: pinned address wins, reported must match; else allowlist only', () => {
  assert.equal(trustedRelayer(RELAYER, { pinned: RELAYER }), RELAYER)
  assert.equal(trustedRelayer(undefined, { pinned: RELAYER.toLowerCase() }), RELAYER) // relayer unreachable: still the pinned one
  assert.throws(() => trustedRelayer(EVIL, { pinned: RELAYER }), code('RELAYER_NOT_TRUSTED'))
  assert.throws(() => trustedRelayer(EVIL, { pinned: RELAYER, allow: [EVIL] }), code('RELAYER_NOT_TRUSTED')) // the pin is not overridden
  assert.equal(trustedRelayer(RELAYER.toLowerCase(), { allow: [RELAYER] }), RELAYER)
  assert.throws(() => trustedRelayer(EVIL, { allow: [RELAYER] }), code('RELAYER_NOT_TRUSTED'))
  assert.throws(() => trustedRelayer(RELAYER, {}), code('RELAYER_NOT_TRUSTED'))
  assert.throws(() => trustedRelayer('not an address', { allow: ['not an address'] }), code('RELAYER_NOT_TRUSTED'))
})

/** the relayer's own formula (services/relayer: bucketUp(gas x price x margin), gas drop bucketed separately) */
function relayerQuote(kind: string, gp: bigint, marginBps = 3_000n, dropUnits = 1_000_000n) {
  const m = (x: bigint) => (x * (10_000n + marginBps)) / 10_000n
  if (kind === 'withdraw_gas') return bucketUp(m(VAULT_GAS.withdraw * gp) + m(GAS_DROP_TRANSFER_GAS * gp) + bucketUp(dropUnits * gp))
  return bucketUp(m(VAULT_GAS[kind] * gp))
}

test('fee cap: every legit bucketed quote fits, at any gas price below the absolute ceiling', async () => {
  for (const gp of [1n, 7n, 100_000_000n, 500_850_000n, GWEI, 1_234_567_891n, 3n * GWEI]) {
    const g = new FeeGuard({ client: { getGasPrice: async () => gp }, whype: WHYPE, gas: VAULT_GAS })
    for (const kind of ['transfer', 'withdraw', 'swap', 'ticket', 'withdraw_gas']) {
      const q = relayerQuote(kind, gp)
      const cap = await g.capWei(kind)
      assert.ok(q <= cap, `${kind} @ ${gp}: quote ${q} > cap ${cap}`)
      await g.check(WHYPE, kind, q)
      // a quote of 3x the gas cost is refused (the cap is 2x, bucketed)
      const greedy = bucketUp(((kind === 'withdraw_gas' ? VAULT_GAS.withdraw : VAULT_GAS[kind]) * gp * 3n) + 1n) * 2n
      if (greedy <= FEE_CAP_DEFAULTS.maxWei) await assert.rejects(g.check(WHYPE, kind, greedy), code('RELAYER_FEE_TOO_HIGH'))
    }
  }
})

test('fee cap: absolute ceilings; gas price = highest own reading of the window; USDC and unknown tokens', async () => {
  let gp = 1_000n * GWEI // a gas spike (or a lying RPC): only the absolute ceiling holds
  const g = new FeeGuard({ client: { getGasPrice: async () => gp }, whype: WHYPE, usdc: USDC, usdcDecimals: async () => 6, gas: VAULT_GAS })
  assert.equal(await g.capWei('transfer'), FEE_CAP_DEFAULTS.maxWei)
  await assert.rejects(g.check(WHYPE, 'transfer', relayerQuote('transfer', gp)), code('RELAYER_FEE_TOO_HIGH'))
  assert.equal(await g.cap(USDC, 'swap'), 5_000_000n)
  await g.check(USDC, 'swap', 5_000_000n)
  await assert.rejects(g.check(USDC, 'swap', 5_000_001n), code('RELAYER_FEE_TOO_HIGH'))
  assert.equal(await g.cap(MEME, 'swap'), null)
  await assert.rejects(g.check(MEME, 'swap', 1n), code('RELAYER_FEE_UNPRICEABLE'))
  const custom = new FeeGuard({
    client: { getGasPrice: async () => GWEI }, whype: WHYPE, usdc: USDC, gas: VAULT_GAS,
    cap: { multiplier: 1.5, perToken: { [MEME.toLowerCase()]: 77n, [USDC]: 1_000_000n }, maxWei: 10n ** 15n },
  })
  assert.equal(await custom.cap(MEME, 'swap'), 77n)
  assert.equal(await custom.cap(USDC, 'swap'), 1_000_000n)
  assert.equal(await custom.capWei('transfer'), 10n ** 15n) // bucketUp(3.1M x 1 gwei x 1.5) = 5e15 > maxWei
  // the cap remembers the highest own reading: a quote priced a few blocks ago still fits after the price fell
  gp = 2n * GWEI
  const w = new FeeGuard({ client: { getGasPrice: async () => gp }, whype: WHYPE, gas: VAULT_GAS })
  const q = relayerQuote('swap', gp)
  await w.check(WHYPE, 'swap', q)
  gp = GWEI / 2n
  ;(w as any).readings[0].at -= 6_000 // the next call reads the RPC again
  await w.check(WHYPE, 'swap', q)
  // own RPC down: only the absolute ceiling
  const down = new FeeGuard({ client: { getGasPrice: async () => { throw new Error('rpc down') } }, whype: WHYPE, gas: VAULT_GAS })
  assert.equal(await down.capWei('ticket'), FEE_CAP_DEFAULTS.maxWei)
})

// ------------------------------------------------------------------ the wallet with a mocked relayer and RPC

const legitTable = (gp = GWEI) => ({
  transfer: { [WHYPE]: relayerFee('transfer', gp), [USDC]: 200_000n },
  withdraw: { [WHYPE]: relayerFee('withdraw', gp), [USDC]: 200_000n },
  swap: { [WHYPE]: relayerFee('swap', gp), [USDC]: 300_000n },
  ticket: { [WHYPE]: relayerFee('ticket', gp) },
})

test('wallet: a legit bucketed quote is paid to the pinned relayer', async () => {
  const { w, env, keys } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: legitTable() } })
  const bob = mockVault({ owner: 'bob' }).keys
  const h = await w.send(WHYPE, bob.address, E18 / 10n)
  assert.ok(h)
  assert.equal(env.submitted.length, 1)
  const ext = env.submitted[0].body.extData
  assert.equal(getAddress(ext.relayer), RELAYER)
  assert.equal(BigInt(ext.fee) + BigInt(ext.gasFee), relayerFee('transfer', GWEI))
  assert.ok(keys)
})

test('wallet: a quote above the cap is refused before anything is proved or sent', async () => {
  const fees = legitTable()
  fees.transfer[WHYPE] = E18 / 2n // half of the note
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees } })
  const bob = mockVault({ owner: 'bob' }).keys
  await assert.rejects(w.send(WHYPE, bob.address, E18 / 10n), (e: unknown) => e instanceof RelayGuardError && e.code === 'RELAYER_FEE_TOO_HIGH')
  assert.equal(env.submitted.length, 0)
})

test('wallet: a relayer reporting another address than the pinned one is refused', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: legitTable(), relayerReports: EVIL } })
  const bob = mockVault({ owner: 'bob' }).keys
  await assert.rejects(w.send(WHYPE, bob.address, E18 / 10n), code('RELAYER_NOT_TRUSTED'))
  assert.equal(env.submitted.length, 0)
})

test('wallet: without deployment.relayer only an allowlisted address is paid', async () => {
  const bob = mockVault({ owner: 'bob' }).keys
  const no = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { relayer: undefined }, env: { fees: legitTable() } })
  await assert.rejects(no.w.send(WHYPE, bob.address, E18 / 10n), code('RELAYER_NOT_TRUSTED'))
  assert.equal(no.env.submitted.length, 0)
  const other = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { relayer: undefined }, relayers: [RELAYER], env: { fees: legitTable(), relayerReports: EVIL } })
  await assert.rejects(other.w.send(WHYPE, bob.address, E18 / 10n), code('RELAYER_NOT_TRUSTED'))
  const ok = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { relayer: undefined }, relayers: [EVIL], env: { fees: legitTable(), relayerReports: EVIL } })
  await ok.w.send(WHYPE, bob.address, E18 / 10n)
  assert.equal(getAddress(ok.env.submitted[0].body.extData.relayer), EVIL)
})

test('wallet: a main-token fee needs a ceiling; an unknown token is never even quoted', async () => {
  const bob = mockVault({ owner: 'bob' }).keys
  const fees = { ...legitTable(), transfer: { [WHYPE]: relayerFee('transfer', GWEI), [USDC]: 6_000_000n, [MEME]: 1n } }
  // USDC without a WHYPE gas note: 6 USDC > the 5 USDC default ceiling
  const u = mockVault({ notes: [{ amount: 100_000_000n, token: USDC }], env: { fees } })
  await assert.rejects(u.w.send(USDC, bob.address, 1_000_000n), code('RELAYER_FEE_TOO_HIGH'))
  assert.equal(u.env.submitted.length, 0)
  const m = mockVault({ notes: [{ amount: E18, token: MEME }], env: { fees } })
  await assert.rejects(m.w.send(MEME, bob.address, E18 / 10n), code('RELAYER_FEE_UNPRICEABLE'))
  assert.ok(!m.env.requests.some((r) => r.includes('/v1/vault/quote')), 'the wallet asked the relayer to price the meme')
  // with a configured ceiling it pays
  const ok = mockVault({ notes: [{ amount: E18, token: MEME }], env: { fees }, feeCap: { perToken: { [MEME]: 10n } } })
  await ok.w.send(MEME, bob.address, E18 / 10n)
  assert.equal(BigInt(ok.env.submitted[0].body.extData.fee), 1n)
  // ...and a meme transfer with a free WHYPE gas note pays in WHYPE, no ceiling needed
  const g = mockVault({ notes: [{ amount: E18, token: MEME }, { amount: E18 / 10n, token: WHYPE }], env: { fees } })
  await g.w.send(MEME, bob.address, E18 / 10n)
  assert.equal(BigInt(g.env.submitted[0].body.extData.gasFee), relayerFee('transfer', GWEI))
})

test('wallet: maintain() never pays above the cap (skips), and does its job with a legit quote', async () => {
  const notes = [{ amount: 3n * E18, token: WHYPE }, { amount: 2n * E18, token: WHYPE }]
  const fees = legitTable()
  fees.transfer[WHYPE] = E18 / 10n
  const bad = mockVault({ notes, env: { fees } })
  const r = await bad.w.maintain()
  assert.equal(r.action, 'none')
  assert.match(r.skipped ?? '', /RELAYER_FEE_TOO_HIGH/)
  assert.equal(bad.env.submitted.length, 0)
  // an untrusted relayer: skipped too
  const evil = mockVault({ notes, env: { fees: legitTable(), relayerReports: EVIL } })
  const r2 = await evil.w.maintain()
  assert.match(r2.skipped ?? '', /RELAYER_NOT_TRUSTED/)
  assert.equal(evil.env.submitted.length, 0)
  const good = mockVault({ notes, env: { fees: legitTable() } })
  const r3 = await good.w.maintain()
  assert.equal(r3.action, 'gas-split')
  assert.equal(good.env.submitted.length, 1)
})

test('wallet: ticket provisioning never proves a ticket with a fee above the cap', async () => {
  const fees = legitTable()
  fees.ticket[WHYPE] = E18 / 20n
  const { w, env } = mockVault({ notes: [{ amount: 3n * E18, token: WHYPE }], deployment: { ticketSwapAdapter: TICKET_ADAPTER }, env: { fees } })
  const done = await w.provisionTickets()
  assert.equal(done.length, 1)
  assert.match(done[0], /skipped: RELAYER_FEE_TOO_HIGH/)
  assert.equal(env.submitted.length, 0)
  assert.equal((await w.tickets.list()).length, 0)
})

test('wallet: a gas-drop withdrawal pays at most the withdraw_gas cap', async () => {
  const gp = GWEI
  const legit = relayerQuote('withdraw_gas', gp)
  const fees = { ...legitTable(), withdraw_gas: { [WHYPE]: legit } } as Record<string, Record<string, bigint>>
  const a = mockVault({ notes: [{ amount: 100_000_000n, token: USDC }, { amount: E18 / 10n, token: WHYPE }], env: { fees } })
  await a.w.withdraw(USDC, 10_000_000n, undefined, { freshIndex: 0 })
  assert.equal(BigInt(a.env.submitted[0].body.extData.gasFee), legit)
  assert.equal(a.env.submitted[0].body.gasDrop, true)
  const b = mockVault({ notes: [{ amount: 100_000_000n, token: USDC }, { amount: E18 / 10n, token: WHYPE }], env: { fees: { ...fees, withdraw_gas: { [WHYPE]: legit * 3n } } } })
  await assert.rejects(b.w.withdraw(USDC, 10_000_000n, undefined, { freshIndex: 0 }), code('RELAYER_FEE_TOO_HIGH'))
  assert.equal(b.env.submitted.length, 0)
})

test('wallet: a stale cached fee table is asked again once before a quote is refused', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }] })
  const stale = legitTable(3n * GWEI) // priced when gas was 3x higher
  let asked = 0
  Object.defineProperty(env, 'fees', { get: () => (asked++ === 0 ? stale : legitTable()) })
  const bob = mockVault({ owner: 'bob' }).keys
  await w.send(WHYPE, bob.address, E18 / 10n)
  assert.equal(asked, 2)
  assert.equal(BigInt(env.submitted[0].body.extData.gasFee) + BigInt(env.submitted[0].body.extData.fee), relayerFee('transfer', GWEI))
})
