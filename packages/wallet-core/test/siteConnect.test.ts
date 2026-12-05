/** Sotto Connect over the site wallet (src/siteConnect.ts): connect without a sheet, sessions and trades via the page. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore, Note, vaultCommitment } from '@sotto/client'

import { Keyring } from '../src/keyring'
import { MemoryKV } from '../src/kv'
import type { NetworkConfig } from '../src/networkTypes'
import { SiteConnect } from '../src/siteConnect'

const kdf = { N: 1024, r: 8, p: 1 }
const PHRASE = 'test test test test test test test test test test test junk'
const NET: NetworkConfig = {
  chainId: 99901, name: 'Elysium', rpcUrl: 'http://127.0.0.1:1', currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  tokens: [], builtin: true, private: { deployment: { vault: '0x1529da6884eF79aA8C585D91170c289931371aFc' } },
}

async function setup() {
  const ring = new Keyring(new MemoryKV(), { kdf })
  await ring.create(PHRASE, 'pw-123456')
  const asked: string[] = []
  const events: string[] = []
  let current: Keyring | null = ring
  const sc = new SiteConnect({
    origin: 'http://localhost:3300', ring: () => current, network: NET, prover: { prove: async () => { throw new Error('no prover in tests') } } as never,
    store: new MemoryStore(),
    approve: async (kind) => {
      asked.push(kind)
      return true as never
    },
    emit: (e) => events.push(e),
  })
  return { sc, ring, asked, events, lock: () => { current = null } }
}

test('connect is automatic with balances shared (the user\'s own wallet), no sheet', async () => {
  const { sc, ring, asked } = await setup()
  const r = (await sc.request('sotto_connect', { wantBalances: true })) as { publicAddress: string; balancesShared: boolean }
  assert.equal(r.balancesShared, true)
  assert.equal(r.publicAddress, ring.selected.address)
  assert.deepEqual(asked, [])
  const st = (await sc.request('sotto_getState')) as { connected: boolean; balancesShared: boolean }
  assert.deepEqual([st.connected, st.balancesShared], [true, true])
})

test('a session the user asks for goes to the confirm sheet; the quick-buy session does not', async () => {
  const { sc, asked } = await setup()
  await sc.request('sotto_connect', { wantBalances: true })
  await sc.request('sotto_startSession', { maxSpendUsd: 100, ttlSec: 600, kinds: ['swap'] })
  assert.deepEqual(asked, ['sottoSession'])
  const s = (await sc.quickSession(250)) as { maxSpendUsd: number; kinds: string[] }
  assert.deepEqual([s.maxSpendUsd, s.kinds], [250, ['ticket']])
  assert.deepEqual(asked, ['sottoSession'], 'no sheet for the limits session')
  assert.equal(await sc.quickSession(0), null)
})

test('locked: sotto_getState reports it and private calls answer 4900', async () => {
  const { sc, lock } = await setup()
  await sc.request('sotto_connect', { wantBalances: true })
  lock()
  const st = (await sc.request('sotto_getState')) as { locked: boolean }
  assert.equal(st.locked, true)
  await assert.rejects(sc.request('sotto_getBalances'), (e: { code?: number }) => e.code === 4900)
})

test('no indexer / relayer configured: balances fail with a readable 5003, not a crash', async () => {
  const { sc } = await setup()
  await sc.request('sotto_connect', { wantBalances: true })
  await assert.rejects(sc.request('sotto_getBalances'), (e: { code?: number; message?: string }) => e.code === 5003 && /vault|indexer|Private/i.test(e.message ?? ''))
})

test('deposit from another wallet: a one-time note for THIS wallet, decryptable by it, no sheet; locked = 4900', async () => {
  const { sc, ring, asked, lock } = await setup()
  await sc.request('sotto_connect', { wantBalances: true })
  const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'
  const r = (await sc.request('sotto_prepareDeposit', { token: USDC, amount: '25000000', from: '0x1111111111111111111111111111111111111111' })) as {
    vault: string; method: string; notes: { amount: string; notePubkey: string; blinding: string; encryptedOutput: string }[]
  }
  assert.equal(r.vault, '0x1529da6884eF79aA8C585D91170c289931371aFc')
  assert.equal(r.method, 'shield')
  assert.equal(r.notes.length, 1)
  const n = r.notes[0]
  assert.equal(n.amount, '25000000')
  // not the wallet's main (reused) key: a one-time key, so public calldata never repeats a pubkey
  assert.notEqual(BigInt(n.notePubkey), ring.sottoKeys().notePubkey)
  // the wallet finds it when it scans: the ciphertext decrypts to the same commitment with its own keys
  const commitment = vaultCommitment(25000000n, BigInt(n.notePubkey), BigInt(n.blinding), BigInt(USDC))
  const found = Note.tryDecrypt(ring.sottoKeys(), n.encryptedOutput, commitment, 0)
  assert.ok(found, 'decryptable by the receiving wallet')
  assert.equal(found!.amount, 25000000n)
  assert.deepEqual(asked, [], 'nothing is spent from this wallet: no sheet')
  await assert.rejects(sc.request('sotto_prepareDeposit', { token: USDC, amount: '0' }))
  await assert.rejects(sc.request('sotto_prepareDeposit', { token: USDC, amount: '1', from: 'nope' }), (e: { code?: number }) => e.code === -32602)
  lock()
  await assert.rejects(sc.request('sotto_prepareDeposit', { token: USDC, amount: '1' }), (e: { code?: number }) => e.code === 4900)
})

test('site wallet: HyperEVM and spot are in its capabilities when the services are configured; refusals come before any confirm sheet', async () => {
  const ring = new Keyring(new MemoryKV(), { kdf })
  await ring.create(PHRASE, 'pw-123456')
  const asked: string[] = []
  const net: NetworkConfig = {
    ...NET,
    private: { deployment: { vault: '0x1529da6884eF79aA8C585D91170c289931371aFc', perpsBridge: '0x561D7c06069cc069cfd10D9C15D014CbCE0396A5', USDC: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' }, indexerUrl: 'http://127.0.0.1:1', relayerUrl: 'http://127.0.0.1:1' },
    perps: { hlProxyUrl: 'http://127.0.0.1:1', keeperUrl: 'http://127.0.0.1:1' },
  }
  const sc = new SiteConnect({
    origin: 'http://localhost:3300', ring: () => ring, network: net, prover: { prove: async () => { throw new Error('no prover in tests') } } as never,
    store: new MemoryStore(), approve: async (kind) => { asked.push(kind); return true as never }, emit: () => {},
  })
  await sc.request('sotto_connect', { wantBalances: true })
  const st = (await sc.request('sotto_getState')) as { version?: string; capabilities?: string[] }
  assert.equal(st.version, '1')
  for (const c of ['swap', 'perps', 'hlSpot', 'hyperevm', 'balances']) assert.ok(st.capabilities?.includes(c), c)
  // an unknown quote is refused before any sheet; below 5 USDC is refused before any network call
  await assert.rejects(sc.request('sotto_hyperEvmSend', { quoteId: 'nope' }), (e: { code?: number }) => e.code === 5002)
  await assert.rejects(sc.request('sotto_hyperEvmQuote', { amount: '1000000', to: '0x3333333333333333333333333333333333333333' }), (e: { code?: number; data?: { reason?: string } }) => e.code === -32602 && e.data?.reason === 'BELOW_MINIMUM')
  assert.deepEqual(asked, [])
  // without the keeper: no hyperevm capability (the site shows "not available", not "update")
  const bare = new SiteConnect({
    origin: 'http://localhost:3300', ring: () => ring, network: NET, prover: { prove: async () => { throw new Error('no prover in tests') } } as never,
    store: new MemoryStore(), approve: async () => true as never, emit: () => {},
  })
  await bare.request('sotto_connect', { wantBalances: true })
  const st2 = (await bare.request('sotto_getState')) as { capabilities?: string[] }
  assert.ok(st2.capabilities && !st2.capabilities.includes('hyperevm'))
})
