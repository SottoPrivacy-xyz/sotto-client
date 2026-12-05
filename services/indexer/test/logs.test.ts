import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeAbiParameters, encodeEventTopics, getAddress, toHex, type Address, type Hex } from 'viem'
import { hubAbi, poolAbi, vaultAbi, vaultExitsAbi } from '@sotto/client'
import { fetchRange, topic0 } from '../src/logs'

const HUB = getAddress('0x00000000000000000000000000000000000000a1')
const VAULT = getAddress('0x00000000000000000000000000000000000000b2')
const POOL = getAddress('0x00000000000000000000000000000000000000c3')
const NEWPOOL = getAddress('0x00000000000000000000000000000000000000d4')
const TOKEN = getAddress('0x00000000000000000000000000000000000000e5')
const vaultEvents = [...vaultAbi, ...vaultExitsAbi]

function log(address: Address, abi: any, eventName: string, args: any, block: number, index: number) {
  const ev = abi.find((x: any) => x.type === 'event' && x.name === eventName)
  const topics = encodeEventTopics({ abi: [ev], eventName, args } as any) as Hex[]
  const nonIndexed = ev.inputs.filter((i: any) => !i.indexed)
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i: any) => args[i.name]))
  return {
    address, topics, data, blockNumber: toHex(block), logIndex: toHex(index), transactionHash: `0x${String(block).padStart(64, '0')}`,
    transactionIndex: '0x0', blockHash: `0x${'ab'.repeat(32)}`, removed: false,
  }
}

const leaf = (i: number) => ({ commitment: `0x${String(i + 1).padStart(64, '0')}`, index: BigInt(i), encryptedOutput: '0x1234' })

test('one eth_getLogs for hub + vault + pools; logs decoded with their own contract ABI; chain order', async () => {
  const chain = [
    log(VAULT, vaultEvents, 'NewCommitment', leaf(1), 12, 1),
    log(HUB, hubAbi, 'PoolSet', { token: TOKEN, pool: POOL, enabled: true }, 10, 0),
    log(POOL, poolAbi, 'Shielded', { from: TOKEN, amount: 5n, protocolFee: 0n }, 11, 0),
    log(VAULT, vaultEvents, 'Shielded', { token: TOKEN, from: TOKEN, amount: 7n, protocolFee: 1n }, 12, 0),
    log(POOL, poolAbi, 'NewNullifier', { nullifier: `0x${'11'.repeat(32)}` }, 11, 1),
  ]
  const requests: any[] = []
  const request = async ({ params }: any) => {
    requests.push(params[0])
    const want = new Set(params[0].address.map((a: string) => a.toLowerCase()))
    return chain.filter((l) => want.has(l.address.toLowerCase()))
  }
  const r = await fetchRange(request as any, { hub: HUB, hubAbi, vault: VAULT, vaultAbi: vaultEvents, pools: [POOL], poolAbi }, 10n, 20n, async () => [POOL])
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].address, [HUB, VAULT, POOL])
  assert.deepEqual(requests[0].topics, [topic0({ hubAbi, vaultAbi: vaultEvents, poolAbi })])
  assert.equal(requests[0].fromBlock, '0xa')
  assert.equal(requests[0].toBlock, '0x14')
  assert.equal(r.poolSets.length, 1)
  assert.deepEqual(r.logs.map((l: any) => `${l.blockNumber}:${l.logIndex}:${l.eventName}`), ['11:0:Shielded', '11:1:NewNullifier', '12:0:Shielded', '12:1:NewCommitment'])
  // pool Shielded (from, amount, fee) and vault Shielded (token, from, amount, fee) are different events
  assert.equal(r.logs[0].args.amount, 5n)
  assert.equal(r.logs[2].args.token, TOKEN)
  assert.equal(r.logs[2].args.amount, 7n)
})

test('a pool registered inside the range: its logs of the same range are fetched with one more request', async () => {
  const chain = [
    log(HUB, hubAbi, 'PoolSet', { token: TOKEN, pool: NEWPOOL, enabled: true }, 10, 0),
    log(NEWPOOL, poolAbi, 'NewCommitment', leaf(0), 10, 1),
  ]
  const requests: any[] = []
  const request = async ({ params }: any) => {
    requests.push(params[0])
    const want = new Set(params[0].address.map((a: string) => a.toLowerCase()))
    return chain.filter((l) => want.has(l.address.toLowerCase()))
  }
  let registered: any[] = []
  const r = await fetchRange(request as any, { hub: HUB, hubAbi, vault: VAULT, vaultAbi: vaultEvents, pools: [], poolAbi }, 10n, 10n, async (sets) => {
    registered = sets
    return [NEWPOOL]
  })
  assert.equal(registered.length, 1)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].address, [NEWPOOL])
  assert.deepEqual(r.logs.map((l: any) => l.eventName), ['NewCommitment'])
  // a hub event other than PoolSet is never taken as a pool / vault event
  assert.ok(r.logs.every((l: any) => getAddress(l.address) !== HUB))
})

test('review 3 M-10: a sync pass reads head + logs from ONE endpoint; a lagging fallback never makes the cursor skip an event', async () => {
  const { createFailover } = await import('@sotto/rpc')
  const { syncPass } = await import('../src/logs')
  const PRIMARY_HEAD = 1000
  const FALLBACK_HEAD = 990
  const event = log(VAULT, vaultEvents, 'NewCommitment', leaf(7), 995, 0) // a leaf the fallback has not seen yet
  let primaryLogs429 = false
  const fakeFetch = (async (url: string, init: any) => {
    const b = JSON.parse(init.body)
    const primary = url.includes('primary')
    const reply = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }))
    if (b.method === 'eth_blockNumber') return reply(toHex(primary ? PRIMARY_HEAD : FALLBACK_HEAD))
    if (b.method === 'eth_getLogs') {
      if (primary && primaryLogs429) return new Response('{"error":"Too Many Requests"}', { status: 429 })
      // geth-style: a range beyond the node's head is answered with what it has
      const to = Math.min(Number(BigInt(b.params[0].toBlock)), primary ? PRIMARY_HEAD : FALLBACK_HEAD)
      const from = Number(BigInt(b.params[0].fromBlock))
      return reply(995 >= from && 995 <= to ? [event] : [])
    }
    throw new Error(b.method)
  }) as unknown as typeof fetch
  let t = 1_000_000
  const rpc = createFailover({ urls: ['https://primary.example/v2/abcdefghijklmnop0123456789', 'https://fallback.example'], retryCount: 0, fetch: fakeFetch, now: () => t })
  let cursor = 980n
  const leaves: bigint[] = []
  const s = { hub: HUB, hubAbi, vault: VAULT, vaultAbi: vaultEvents, pools: [] as Address[], poolAbi }
  const pass = () => syncPass({
    pin: () => rpc.pinned(), cursor: () => cursor, step: 10_000n,
    range: async (from, to, request) => {
      const { logs } = await fetchRange(request as any, s as any, from, to, async () => [])
      for (const l of logs) leaves.push(BigInt((l as any).args.index))
      cursor = to // committed with the range
    },
  })
  // the head comes from the primary, then its logs answer 429: the old per-request failover asked the lagging fallback
  // for 981..1000 (it returned nothing) and moved the cursor to 1000. Now the pass aborts, the cursor stays.
  let first = true
  const realPinned = rpc.pinned
  ;(rpc as any).pinned = () => {
    const p = realPinned()
    if (!first) return p
    first = false
    return { ...p, request: async (a: any) => { const r = await p.request(a); if (a.method === 'eth_blockNumber') primaryLogs429 = true; return r } }
  }
  await assert.rejects(pass())
  assert.equal(cursor, 980n)
  // next pass: the fallback is pinned (primary cooling down): only up to ITS head
  const r2 = await pass()
  assert.equal(r2.head, 990n)
  assert.equal(cursor, 990n)
  assert.deepEqual(leaves, [])
  // the primary is back: the event is read
  primaryLogs429 = false
  t += 60_000
  await pass()
  assert.equal(cursor, 1000n)
  assert.deepEqual(leaves, [7n])
})
