/**
 * Speed report 2, round 2 (2026-12-11): the independent price check's cold ladder reading took 7.5-15 s on the public
 * RPC. Measured cause: 110-230 single eth_calls per pair, about half refused by the RPC's rate limit (429, -32017) and
 * retried after a back-off, plus a v4 pool discovery that scanned the whole history at every reading of a new worker.
 * These tests pin the three fixes: reads of one moment go as Multicall3 aggregates with the same answers (rpcBatch.ts),
 * a call never fails because it shared an aggregate's gas, and pool discovery is kept and continued from the last block.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createPublicClient, custom, decodeFunctionData, RpcRequestError, encodeAbiParameters, encodeErrorResult, encodeFunctionResult, getAddress, parseAbi,
  type Address, type Hex, type PublicClient,
} from 'viem'
import { batchedReads, GAS_METER, MIN_GAS, MULTICALL3 } from '../src/rpcBatch'
import { v4PairPools, RESCAN_BLOCKS } from '../src/venues/v4Pairs'
import { poolId, NATIVE_HYPE } from '../src/venues/v4'
import { findBestRoute } from '../src/uniswap'
import { WHYPE } from './mockVault'

const mc3 = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
])
const abi = parseAbi(['function price(uint256 a) view returns (uint256)', 'error NoRoute(uint256 a)'])
const A = '0x00000000000000000000000000000000000000a1' as Address
const B = '0x00000000000000000000000000000000000000b2' as Address

type Answer = { ok: true; data: Hex } | { ok: false; data: Hex; gas?: bigint }
/**
 * A node: answers `price(a)` = 2a on A; on B reverts NoRoute(a) for a = 7, reverts empty for a = 8. `gasUsed` per call
 * (default 100k) drives the gas meter inside an aggregate (start: 50M, 63/64 forwarded).
 */
function node(o: { gasUsed?: (to: Address, a: bigint) => bigint; failAggregate?: boolean } = {}) {
  const sent: { method: string; params: any[] }[] = []
  const one = (to: Address, data: Hex): Answer & { used: bigint } => {
    const { args } = decodeFunctionData({ abi, data })
    const a = args[0] as bigint
    const used = o.gasUsed?.(to, a) ?? 100_000n
    if (getAddress(to) === getAddress(A)) return { ok: true, data: encodeFunctionResult({ abi, functionName: 'price', result: 2n * a }), used }
    if (a === 7n) return { ok: false, data: encodeErrorResult({ abi, errorName: 'NoRoute', args: [a] }), used }
    return { ok: false, data: '0x', used }
  }
  const request = async ({ method, params }: { method: string; params: any[] }) => {
    sent.push({ method, params })
    if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
    const [tx] = params
    if (getAddress(tx.to) === getAddress(MULTICALL3)) {
      if (o.failAggregate) throw Object.assign(new Error('gas cap'), { code: -32000 })
      assert.equal(params[2]?.[GAS_METER]?.code, '0x5a60005260206000f3', 'the gas meter is placed by the override')
      const { args } = decodeFunctionData({ abi: mc3, data: tx.data })
      let gas = 50_000_000n
      const out = (args[0] as readonly { target: Address; callData: Hex }[]).map((c) => {
        if (getAddress(c.target) === getAddress(GAS_METER)) return { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }], [(gas * 63n) / 64n]) }
        const given = (gas * 63n) / 64n
        const r = one(c.target, c.callData)
        if (r.used >= given) { gas -= given; return { success: false, returnData: '0x' as Hex } } // out of gas
        gas -= r.used
        return { success: r.ok, returnData: r.data }
      })
      return encodeFunctionResult({ abi: mc3, functionName: 'aggregate3', result: out })
    }
    const r = one(tx.to, tx.data)
    if (r.ok) return r.data
    // what viem's http transport throws for a reverted eth_call
    throw new RpcRequestError({ body: { method, params }, error: r.data !== '0x' ? { code: 3, message: 'execution reverted', data: r.data } : { code: -32000, message: 'execution reverted' }, url: 'node' })
  }
  const client = createPublicClient({ transport: custom({ request } as any, { retryCount: 0 }) }) as PublicClient
  return { client, sent }
}
const read = (c: PublicClient, to: Address, a: bigint) => c.readContract({ address: to, abi, functionName: 'price', args: [a] })

test('batched reads: calls made at the same moment go as one Multicall3 call, answers and reverts as one call each', async () => {
  const { client, sent } = node()
  const b = batchedReads(client)
  const rs = await Promise.allSettled([read(b, A, 1n), read(b, A, 2n), read(b, B, 7n), read(b, B, 8n), read(b, A, 3n)])
  assert.equal(sent.length, 1, 'one request')
  assert.equal(getAddress(sent[0].params[0].to), getAddress(MULTICALL3))
  assert.deepEqual(rs.slice(0, 2).map((r) => (r as PromiseFulfilledResult<bigint>).value), [2n, 4n])
  assert.equal((rs[4] as PromiseFulfilledResult<bigint>).value, 6n)
  // the same errors as without batching: a decoded custom error and a plain revert
  const { client: plain } = node()
  const ref = await Promise.allSettled([read(plain, B, 7n), read(plain, B, 8n)])
  for (const [i, j] of [[2, 0], [3, 1]]) {
    assert.equal(rs[i].status, 'rejected')
    const e = (rs[i] as PromiseRejectedResult).reason, f = (ref[j] as PromiseRejectedResult).reason
    assert.equal(e.name, f.name)
    assert.equal(e.walk().name, f.walk().name)
    assert.equal(e.shortMessage, f.shortMessage)
  }
  assert.match(String((rs[2] as PromiseRejectedResult).reason), /NoRoute\(uint256 a\)/, "the custom error is decoded")
})

test('batched reads: a call that ran out of the shared gas (or started short) is read again on its own, never dropped', async () => {
  // a(5) on B burns everything it gets: the calls after it (1M gas each) get too little, then are read again alone
  const { client, sent } = node({ gasUsed: (to, a) => (getAddress(to) === getAddress(B) && a === 5n ? 10n ** 12n : 1_000_000n) })
  const b = batchedReads(client)
  const rs = await Promise.allSettled([read(b, A, 1n), read(b, B, 5n), read(b, A, 2n), read(b, A, 3n)])
  assert.equal((rs[0] as PromiseFulfilledResult<bigint>).value, 2n)
  assert.equal((rs[2] as PromiseFulfilledResult<bigint>).value, 4n, 'starved in the aggregate, answered alone')
  assert.equal((rs[3] as PromiseFulfilledResult<bigint>).value, 6n)
  assert.equal(rs[1].status, 'rejected', 'the burner itself fails as it would alone')
  const singles = sent.filter((s) => getAddress(s.params[0].to) !== getAddress(MULTICALL3)).map((s) => decodeFunctionData({ abi, data: s.params[0].data }).args[0])
  assert.deepEqual(singles.sort(), [2n, 3n, 5n], 'the burner and the starved ones were read alone')
  assert.ok(MIN_GAS > 3_000_000n)
})

test('batched reads: an aggregate refused as a whole is read call by call; other calls pass through unchanged', async () => {
  const { client, sent } = node({ failAggregate: true })
  const b = batchedReads(client)
  assert.deepEqual(await Promise.all([read(b, A, 1n), read(b, A, 2n)]), [2n, 4n])
  assert.equal(sent.filter((s) => getAddress(s.params[0].to) === getAddress(A)).length, 2)
  // with a sender: not aggregated (sent as it is)
  const n2 = node()
  const b2 = batchedReads(n2.client)
  await Promise.all([
    b2.call({ to: A, data: '0x' + '00'.repeat(4) as Hex, account: '0x00000000000000000000000000000000000000ee' }).catch(() => null),
    read(b2, A, 4n),
  ])
  assert.equal(n2.sent.length, 2)
  assert.ok(n2.sent.some((s) => s.params[0].from), 'the call with a sender went alone')
  // a client without JSON-RPC (a test stand-in) is used as it is
  const stub = { readContract: async () => 1n } as any
  assert.equal(batchedReads(stub), stub)
})

test('batched reads: calls with different state overrides never share an aggregate', async () => {
  const { client, sent } = node()
  const b = batchedReads(client)
  const o1 = [{ address: '0x0000000000000000000000000000000000002f02' as Address, code: '0x6001' as Hex }]
  const o2 = [{ address: '0x0000000000000000000000000000000000002f02' as Address, code: '0x6002' as Hex }]
  const call = (a: bigint, so: typeof o1) => b.readContract({ address: A, abi, functionName: 'price', args: [a], stateOverride: so } as any)
  assert.deepEqual(await Promise.all([call(1n, o1), call(2n, o1), call(3n, o2), call(4n, o2)]), [2n, 4n, 6n, 8n])
  const aggs = sent.filter((s) => getAddress(s.params[0].to) === getAddress(MULTICALL3))
  assert.equal(aggs.length, 2)
  const codes = aggs.map((s) => s.params[2]['0x0000000000000000000000000000000000002f02']?.code ?? s.params[2]['0x0000000000000000000000000000000000002F02']?.code).sort()
  assert.deepEqual(codes, ['0x6001', '0x6002'])
})

test('v4 discovery with a store: the whole history once, then only the blocks since the last scan (pools merged)', async () => {
  const PM = '0x00000000000000000000000000000000000000aa' as Address
  const TOK = '0x00000000000000000000000000000000000000d4' as Address
  const [c0, c1] = BigInt(NATIVE_HYPE) < BigInt(TOK) ? [NATIVE_HYPE, TOK] : [TOK, NATIVE_HYPE]
  const k1 = { currency0: getAddress(c0), currency1: getAddress(c1), fee: 3000, tickSpacing: 60, hooks: NATIVE_HYPE }
  const k2 = { ...k1, fee: 500, tickSpacing: 10 }
  const log = (k: typeof k1) => ({ args: { id: poolId(k), currency0: k.currency0, currency1: k.currency1, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks } })
  const kv = new Map<string, string>()
  const store = { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => void kv.set(k, v) }
  const mk = (head: bigint, logs: (from: bigint) => ReturnType<typeof log>[]) => {
    const froms: bigint[] = []
    const client = {
      getLogs: async (a: any) => (froms.push(a.fromBlock), logs(a.fromBlock)),
      getBlockNumber: async () => head,
      readContract: async () => encodeAbiParameters([{ type: 'uint256' }], [10n ** 18n]),
    } as any
    return { client, froms }
  }
  const first = mk(1_000_000n, () => [log(k1)])
  const p1 = await v4PairPools(first.client, WHYPE, TOK, WHYPE, { poolManager: PM, store })
  assert.equal(p1.length, 1)
  assert.ok(first.froms.every((f) => f === 0n), 'first time: from block 0')
  // a new worker (new client, memory cache empty): only the blocks since, the known pool is kept, a new one is added
  const second = mk(1_000_500n, (from) => (from > 0n ? [log(k2)] : [log(k1), log(k2)]))
  const p2 = await v4PairPools(second.client, WHYPE, TOK, WHYPE, { poolManager: PM, store })
  assert.ok(second.froms.length > 0 && second.froms.every((f) => f === 1_000_000n - RESCAN_BLOCKS), `from ${second.froms}`)
  assert.deepEqual(p2.map((p) => p.key.fee).sort(), [3000, 500].sort())
  // a stored key that no longer passes the filters (e.g. its hook left PRICE_HOOKS) is not used
  const bad = JSON.parse([...kv.values()][0])
  bad.keys.push({ c0: k1.currency0, c1: k1.currency1, f: 100, s: 1, h: '0x00000000000000000000000000000000000000c0' })
  kv.set([...kv.keys()][0], JSON.stringify(bad))
  const third = mk(1_000_600n, () => [])
  const p3 = await v4PairPools(third.client, WHYPE, TOK, WHYPE, { poolManager: PM, store })
  assert.ok(p3.every((p) => getAddress(p.key.hooks) === getAddress(NATIVE_HYPE)))
})

test('findBestRoute: the venues are quoted at the same time (not one after the other), same routes', async () => {
  let inFlight = 0, most = 0
  const slow = async <T>(v: T) => { inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 20)); inFlight--; return v }
  const T = '0x00000000000000000000000000000000000000d5' as Address
  const client = {
    chain: { id: 31337 },
    getCode: async () => slow('0x'),
    readContract: async ({ args }: any) => slow([args[0], 5n]),
    simulateContract: async () => slow({ result: [[500, 3000], [7n, 9n]] }),
  } as any
  const t = Date.now()
  const rs = await findBestRoute({ client, tokenIn: WHYPE, tokenOut: T, amountIn: 100n, v3Quoter: '0x00000000000000000000000000000000000000f1', whype: WHYPE, montraTwoHop: false })
  assert.ok(most >= 3, `at most ${most} at once`)
  assert.ok(Date.now() - t < 200)
  assert.deepEqual(rs.map((r) => `${r.venue}:${r.amountOut}`), ['uniswap-v3:9', 'uniswap-v2:5'])
})
