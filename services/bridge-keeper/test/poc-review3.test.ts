/**
 * Review-3 regression tests (bridge keeper; were PoCs SRV-3 / SRV-4 asserting the weakness). Mocked upstreams only.
 *  SRV-3 (M-8)  /v1/swap/rpc forwards eth_call only to the client library's quoting targets + selectors; an arbitrary target is
 *               refused without any upstream call. The proxy runs on its OWN failover (retryCount 0, as index.ts): a
 *               quoting call that reverts with a rate-limit-looking reason reaches one endpoint once and never marks
 *               the keeper's chain-ops endpoints down.
 *  SRV-4 (M-9)  POST /v1/jobs: no zero-fee jobs in arbitrary tokens, no never-expiring jobs, a cap on open jobs, a
 *               per-tick budget (most urgent first, idle backoff) and one job-file write per burst.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, keccak256, parseAbi, toHex, type Address, type Hex } from 'viem'
import { createFailover } from '@sotto/rpc'
import { UNISWAP } from '@sotto/client'
import { createRpcProxy, quoteTargets } from '../src/rpcProxy'
import { Keeper, DEFAULT_CONFIG, KeeperBusy, type ChainOps } from '../src/keeper'
import { createPersister } from '../src/store'
import { SaltedRateLimiter } from '../src/quoteProxy'

const URLS = ['https://primary.example/v2/abcdefghijklmnop0123456789', 'https://fallback.example']

test('review-3 regression SRV-3: arbitrary eth_call targets are refused; a revert never takes the keeper primary down or is replayed', async () => {
  const hits: string[] = []
  const fakeFetch = (async (url: string, init: any) => {
    const b = JSON.parse(init.body)
    hits.push(`${new URL(url).host} ${b.method} ${b.params?.[0]?.to ?? ''}`)
    // an attacker-influenced call: reverts with a chosen reason string (node answers code 3 + message, like geth / Nitro)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: 3, message: 'execution reverted: try again later', data: '0x08c379a0' } }))
  }) as unknown as typeof fetch
  // the keeper's chain-ops failover (as in the PoC) ...
  const keeperRpc = createFailover({ urls: URLS, retryCount: 3, retryDelayMs: 1, fetch: fakeFetch })
  // ... and the proxy's own one (index.ts: same endpoints, retryCount 0)
  const quoteRpc = createFailover({ urls: URLS, retryCount: 0, retryDelayMs: 1, fetch: fakeFetch })
  const proxy = createRpcProxy({ request: quoteRpc.request, timeoutMs: 5_000, targets: quoteTargets(), endpoints: 2 })

  // 1. any contract, not a router / quoter: refused, nothing forwarded
  const target = '0x' + '77'.repeat(20)
  const r = await proxy(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: target, data: '0x12345678', gas: '0x1c9c380' }, '0x1'] }))
  assert.equal(r.status, 200)
  assert.equal((r.body as any).error.code, -32602)
  assert.equal(hits.length, 0, 'no upstream call for a refused target')
  // historical state is refused too, even on an allowed target
  const quote = encodeFunctionData({
    abi: parseAbi(['function quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))']),
    args: [[[('0x' + '00'.repeat(20)) as Address, ('0x' + '5e'.repeat(20)) as Address, 0, 60, ('0x' + '00'.repeat(20)) as Address], true, 10n ** 18n, '0x']],
  })
  const old = await proxy(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_call', params: [{ to: UNISWAP.v4Quoter, data: quote }, '0x1'] }))
  assert.match((old.body as any).error.message, /bad block tag/)
  assert.equal(hits.length, 0)

  // 2. an allowed quoting call whose pool reverts with "try again later": one upstream call, the revert comes back
  let charged = 0
  const ok = await proxy(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'eth_call', params: [{ to: UNISWAP.v4Quoter, data: quote }, 'latest'] }), () => true, (n) => { charged += n })
  assert.equal((ok.body as any).error.code, 3)
  assert.equal(hits.length, 1, `one upstream call, not endpoints x rounds (${JSON.stringify(hits)})`)
  assert.equal(charged, 0, 'a revert costs one upstream call')
  assert.ok(!quoteRpc.stats().endpoints[0].down, 'a revert is not a rate limit: the primary stays up')
  // the keeper's own failover was never touched by the proxy
  assert.deepEqual(keeperRpc.stats().endpoints.map((e) => [e.down, e.failures, e.requests]), [[false, 0, 0], [false, 0, 0]])
})

class CountingChain implements ChainOps {
  balanceReads = 0
  completed: string[] = []
  funded = new Set<string>()
  constructor(public chainId: number, public bridge: Address, public codeHash: Hex) {}
  async balanceOf(_t: Address, holder: Address) {
    this.balanceReads++
    await new Promise((r) => setTimeout(r, 1))
    return this.funded.has(holder.toLowerCase()) ? 10n ** 9n : 0n
  }
  async isTarget() { return true }
  async isForwarded() { return false }
  async forward(): Promise<Hex> { return '0x01' }
  async refund(): Promise<Hex> { return '0x02' }
  async complete(i: any): Promise<Hex> { this.completed.push(String(i.sinkHash)); return '0x03' }
  async rescueIn(): Promise<Hex> { return '0x04' }
}

const USDC_LIKE = '0x' + 'aa'.repeat(20)
const inJob = (i: number, o: { token?: string; fee?: string; openUntil?: bigint } = {}) => {
  const sinkData = toHex(`job-${i}`)
  return {
    kind: 'in',
    in: {
      chainId: '99901', token: o.token ?? USDC_LIKE, minAmount: '1000', keeperFee: o.fee ?? '20000',
      openUntil: String(o.openUntil ?? BigInt(NOW + 86_400)), fallbackRecipient: '0x' + '66'.repeat(20), sinkHash: keccak256(sinkData),
    },
    sinkData,
  }
}
const NOW = 1_800_000_000

test('review-3 regression SRV-4: zero-fee / unknown-token / never-expiring jobs are refused; open jobs capped; ticks bounded and urgent-first; one write per burst', async () => {
  const ely = new CountingChain(99901, ('0x' + 'e1'.padStart(40, '0')) as Address, keccak256('0x01'))
  let persists = 0
  const persister = createPersister(() => { persists++ }, 60_000)
  const keeper = new Keeper([ely], async () => null, {
    ...DEFAULT_CONFIG, minKeeperFee: { [USDC_LIKE]: 20_000n }, maxJobs: 100, tickBudget: 50,
  }, () => {}, persister.schedule)

  // the PoC's job: a WHYPE-like token with no fee floor, fee 0, openUntil 2^62 -> refused before any work
  await assert.rejects(keeper.submit(inJob(0, { token: '0x' + '55'.repeat(20), fee: '0', openUntil: 2n ** 62n }), NOW), /token not served/)
  await assert.rejects(keeper.submit(inJob(0, { fee: '0' }), NOW), /keeper fee too low/)
  await assert.rejects(keeper.submit(inJob(0, { openUntil: 2n ** 62n }), NOW), /too far in the future/)
  assert.equal(ely.balanceReads, 0)

  // 500 valid-looking spam jobs: at most maxJobs are kept
  let busy = 0
  for (let i = 1; i <= 500; i++) {
    await keeper.submit(inJob(i), NOW).catch((e) => { if (e instanceof KeeperBusy) busy++; else throw e })
  }
  assert.equal(keeper.jobs.size, 100)
  assert.equal(busy, 400)
  // a burst of submits is ONE job-file write
  assert.equal(persists, 0)
  persister.flush()
  assert.equal(persists, 1)

  // a real job with the earliest window (and money on its forwarder) is served first, within the per-tick budget
  keeper.jobs.clear()
  for (let i = 1; i < 100; i++) await keeper.submit(inJob(i), NOW)
  const real = inJob(999, { openUntil: BigInt(NOW + 3_600) })
  const { id } = await keeper.submit(real, NOW)
  ely.funded.add(id.toLowerCase())
  await keeper.tick(NOW + 700)
  assert.ok(ely.balanceReads <= 50, `reads per tick bounded by the budget (${ely.balanceReads})`)
  assert.deepEqual(ely.completed, [real.in.sinkHash], 'the real job completed in the first tick despite the backlog')
  // idle backoff: jobs that saw nothing are not read again on the next tick
  const before = ely.balanceReads
  await keeper.tick(NOW + 701)
  assert.equal(ely.balanceReads - before, 50, 'the next 50 (not yet looked at) only')
  await keeper.tick(NOW + 702)
  assert.equal(ely.balanceReads, 100, 'every job read exactly once over the ticks, none twice (backoff)')

  // per-client submission caps (index.ts: per minute + per hour, salted hash)
  const hour = new SaltedRateLimiter(3, 3_600_000, 0, 3_600_000)
  assert.deepEqual([1, 2, 3, 4].map((m) => hour.limited('203.0.113.9', m * 10 * 60_000)), [false, false, false, true])
})
