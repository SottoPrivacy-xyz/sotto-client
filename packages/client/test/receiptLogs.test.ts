import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeEventTopics, encodeAbiParameters, parseAbiParameters, keccak256, toHex, type Hex } from 'viem'
import { vaultAbi } from '../src'
import { mockVault, relayerFee, VAULT, TX_HASH, WHYPE, E18, GWEI, type MockLog } from './mockVault'

const h = (s: string) => keccak256(toHex(s))
function newCommitment(commitment: Hex, index: number, logIndex: number): MockLog {
  return {
    address: VAULT,
    topics: encodeEventTopics({ abi: vaultAbi, eventName: 'NewCommitment' }) as string[],
    data: encodeAbiParameters(parseAbiParameters('bytes32, uint256, bytes'), [commitment, BigInt(index), '0x1234']),
    logIndex,
  }
}
function newNullifier(n: Hex, logIndex: number): MockLog {
  return { address: VAULT, topics: encodeEventTopics({ abi: vaultAbi, eventName: 'NewNullifier' }) as string[], data: n, logIndex }
}

const GOOD = h('good leaf')
const EVIL_LEAF = h('evil leaf')
const EVIL_NULL = h('somebody else\'s nullifier')
const MINE = h('my input nullifier')
const relay = (w: any) => w.relayCore(async () => ({ hash: TX_HASH }), [1n], [MINE])

test('relayed tx: leaves and nullifiers come from the own RPC receipt, tampered relayer logs are ignored', async () => {
  const { w, env } = mockVault({
    env: {
      relayerLogs: [newCommitment(EVIL_LEAF, 0, 0), newNullifier(EVIL_NULL, 1)],
      receipt: { status: 'success', blockNumber: 9n, logs: [newCommitment(GOOD, 0, 0)] },
    },
  })
  assert.equal(await relay(w), TX_HASH)
  const rows = (w as any).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].commitment, GOOD)
  assert.equal(rows[0].block, 9)
  assert.deepEqual(w.indexer.spentLocal(VAULT, [EVIL_NULL, MINE]), [false, true])
  assert.ok(env.requests.some((r) => r.includes('/v1/status/')))
})

test('relayed tx: without an own receipt nothing from the relayer is inserted (the indexer fills in later)', async () => {
  const { w } = mockVault({ env: { relayerLogs: [newCommitment(EVIL_LEAF, 0, 0), newNullifier(EVIL_NULL, 1)], receipt: null } })
  assert.equal(await relay(w), TX_HASH)
  assert.equal((w as any).rows.length, 0)
  assert.deepEqual(w.indexer.spentLocal(VAULT, [EVIL_NULL, MINE]), [false, true]) // only the wallet's own inputs
  // no RPC at all: the same
  const n = mockVault({ env: { relayerLogs: [newCommitment(EVIL_LEAF, 0, 0)] } })
  ;(n.w as any).client = undefined
  await relay(n.w)
  assert.equal((n.w as any).rows.length, 0)
})

test('relayed tx: "success" from the relayer but reverted on the own RPC is an error', async () => {
  const { w } = mockVault({ env: { relayerLogs: [newCommitment(EVIL_LEAF, 0, 0)], receipt: { status: 'reverted', blockNumber: 9n, logs: [] } } })
  await assert.rejects(relay(w), /reverted \(own RPC\)/)
  assert.equal((w as any).rows.length, 0)
  assert.deepEqual(w.indexer.spentLocal(VAULT, [MINE]), [false])
})

test('a private send applies only its own-RPC receipt', async () => {
  const { w, env } = mockVault({ notes: [{ amount: E18, token: WHYPE }], env: { fees: { transfer: { [WHYPE]: relayerFee('transfer', GWEI) } } } })
  const bob = mockVault({ owner: 'bob' }).keys
  env.relayerLogs = [newCommitment(EVIL_LEAF, 1, 0), newNullifier(EVIL_NULL, 1)]
  env.receipt = { status: 'success', blockNumber: 9n, logs: [newCommitment(GOOD, 1, 0)] }
  await w.send(WHYPE, bob.address, E18 / 10n)
  const rows = (w as any).rows
  assert.equal(rows[1].commitment, GOOD)
  assert.ok(!rows.some((r: any) => r.commitment === EVIL_LEAF))
  assert.deepEqual(w.indexer.spentLocal(VAULT, [EVIL_NULL]), [false])
})
