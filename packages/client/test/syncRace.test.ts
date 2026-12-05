/**
 * Final mainnet run 2026-12-02: a leaf that lands between the wallet's `nextIndex` read and its indexer download (any
 * other user's transaction, ~0.1 s blocks) made the indexer's answer one row longer than the count read a moment
 * before. The wallet called that a "stale indexer", threw and cleared its synced state; balances and quick trades
 * read during the full re-sync that followed were partial (a quick "sell all" sold only an older leftover note, the
 * Send page showed nothing to send). The count is read again instead; the wallet keeps its state.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Note, assetOf, SottoKeys } from '../src'
import { mockVault, seed, WHYPE, E18 } from './mockVault'

const hex32 = (x: bigint) => `0x${x.toString(16).padStart(64, '0')}` as `0x${string}`

test('sync: a leaf landing between the nextIndex read and the indexer download is not a stale indexer', async () => {
  const m = mockVault({ notes: [{ amount: E18, token: WHYPE }, { amount: 2n * E18, token: WHYPE }] })
  await m.w.sync()
  assert.equal(await m.w.balance(WHYPE), 3n * E18)
  // ... and another user's transaction lands right after the wallet read the on-chain count
  const bob = new SottoKeys(seed('bob'))
  const other = new Note({ owner: bob, keyIndex: 1, amount: E18, asset: assetOf(WHYPE) })
  const mine = new Note({ owner: m.keys, keyIndex: 7, amount: E18, asset: assetOf(WHYPE) })
  // a new note of ours (the wallet has to download it) ...
  m.env.rows.push({ index: m.env.rows.length, commitment: hex32(mine.commitment), encryptedOutput: mine.encrypt() as `0x${string}` })
  const read = m.client.readContract
  let lag = 1
  m.client.readContract = async (a: { functionName: string }) => {
    if (a.functionName === 'nextIndex' && lag > 0) {
      lag--
      const n = (await read(a)) as bigint
      m.env.rows.push({ index: m.env.rows.length, commitment: hex32(other.commitment), encryptedOutput: other.encrypt() as `0x${string}` })
      return n
    }
    return read(a)
  }
  await m.w.sync() // threw "indexer data does not match the chain (stale indexer)" and cleared the state before
  assert.ok((m.w as any).rows.length >= 3, 'the new leaves are synced')
  assert.equal(await m.w.balance(WHYPE), 4n * E18, 'the balance has the new note and nothing was lost')
})

test('sync: an indexer still ahead of the chain after the re-reads is cut to the chain, the state is kept', async () => {
  const m = mockVault({ notes: [{ amount: E18, token: WHYPE }] })
  await m.w.sync()
  const bob = new SottoKeys(seed('bob'))
  const other = new Note({ owner: bob, keyIndex: 2, amount: E18, asset: assetOf(WHYPE) })
  const mine = new Note({ owner: m.keys, keyIndex: 8, amount: E18, asset: assetOf(WHYPE) })
  m.env.rows.push({ index: m.env.rows.length, commitment: hex32(mine.commitment), encryptedOutput: mine.encrypt() as `0x${string}` })
  const read = m.client.readContract
  const onchain = m.env.rows.length
  // the indexer has a leaf the wallet's RPC node does not show yet (a lagging node)
  m.env.rows.push({ index: m.env.rows.length, commitment: hex32(other.commitment), encryptedOutput: other.encrypt() as `0x${string}` })
  m.client.readContract = async (a: { functionName: string }) => (a.functionName === 'nextIndex' ? BigInt(onchain) : read(a))
  await m.w.sync()
  assert.equal((m.w as any).rows.length, onchain, 'only the leaves the chain shows')
  assert.equal(await m.w.balance(WHYPE), 2n * E18)
})
