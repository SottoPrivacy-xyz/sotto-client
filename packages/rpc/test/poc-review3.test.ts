/**
 * Review-3 regression tests (@sotto/rpc failover). Formerly PoCs that asserted the weakness; now they assert the fix.
 *  SRV-5 (L-6)  a contract call that REVERTS with a reason string containing "try again later" / "upstream" /
 *               "capacity" / "timeout" / "rate limit" is final: not retryable, no endpoint is marked down, not replayed.
 *  SRV-7 (M-10) one sync pass reads the head and the logs from ONE pinned endpoint: a 429 on that endpoint aborts the
 *               pass (cursor unchanged); a lagging fallback pinned for the next pass serves only up to its own head;
 *               no event is ever skipped.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFailover, isRetryable } from '../src/transport'
import { RpcRequestError } from 'viem'

test('review-3 regression SRV-5 (L-6): an ordinary revert whose reason looks like a rate-limit text is final', async () => {
  for (const reason of ['try again later', 'upstream error', 'insufficient capacity', 'timeout', 'rate limit']) {
    const e = new RpcRequestError({ body: {}, url: 'x', error: { code: 3, message: `execution reverted: ${reason}` } })
    assert.equal(isRetryable(e), false, reason)
    // the same text as a -32000 "execution reverted" (geth without data) or with revert data is final as well
    const e2 = new RpcRequestError({ body: {}, url: 'x', error: { code: -32000, message: `execution reverted: ${reason}` } })
    assert.equal(isRetryable(e2), false, reason)
    const e3 = new RpcRequestError({ body: {}, url: 'x', error: { code: -32603, message: reason, data: '0x08c379a0' } })
    assert.equal(isRetryable(e3), false, reason)
  }
  // a provider rate limit is still retryable
  assert.equal(isRetryable(new RpcRequestError({ body: {}, url: 'x', error: { code: -32005, message: 'limit exceeded' } })), true)
  assert.equal(isRetryable(new RpcRequestError({ body: {}, url: 'x', error: { code: -32000, message: 'header not found' } })), true)
  // an unknown code with rate-limit words (e.g. a contract-chosen message) is not
  assert.equal(isRetryable(new RpcRequestError({ body: {}, url: 'x', error: { code: 12345, message: 'try again later' } })), false)

  // end to end: one revert -> one upstream call, primary stays up
  const hits: string[] = []
  const fakeFetch = (async (url: string, init: any) => {
    const b = JSON.parse(init.body)
    hits.push(new URL(url).host)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: 3, message: 'execution reverted: try again later', data: '0x08c379a0' } }))
  }) as unknown as typeof fetch
  const f = createFailover({ urls: ['https://primary.example/v2/abcdefghijklmnop0123456789', 'https://fallback.example'], retryCount: 3, retryDelayMs: 1, fetch: fakeFetch })
  await assert.rejects(f.request({ method: 'eth_call', params: [{ to: '0x' + '77'.repeat(20), data: '0x12345678' }, 'latest'] }), /try again later/)
  assert.equal(hits.length, 1, 'not replayed')
  assert.equal(f.stats().endpoints[0].down, false, 'the primary is not marked down by a revert')
})

test('review-3 regression SRV-7 (M-10): head and logs of a pass come from one pinned endpoint; nothing is skipped', async () => {
  const PRIMARY_HEAD = 1000
  const FALLBACK_HEAD = 990
  const logAt = 995 // an event (e.g. ExitQueued / NewCommitment) in a block the fallback has not seen yet
  let primaryLogsLimited = false
  const fakeFetch = (async (url: string, init: any) => {
    const b = JSON.parse(init.body)
    const primary = url.includes('primary')
    const reply = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }))
    if (b.method === 'eth_blockNumber') return reply('0x' + (primary ? PRIMARY_HEAD : FALLBACK_HEAD).toString(16))
    if (b.method === 'eth_getLogs') {
      if (primary && primaryLogsLimited) return new Response('{"error":"Too Many Requests"}', { status: 429 })
      const to = Math.min(Number(BigInt(b.params[0].toBlock)), primary ? PRIMARY_HEAD : FALLBACK_HEAD) // clamp to own head
      const from = Number(BigInt(b.params[0].fromBlock))
      return reply(logAt >= from && logAt <= to ? [{ blockNumber: '0x' + logAt.toString(16), logIndex: '0x0', data: '0x', topics: [] }] : [])
    }
    throw new Error(b.method)
  }) as unknown as typeof fetch
  let t = 1_000_000
  const f = createFailover({ urls: ['https://primary.example/v2/abcdefghijklmnop0123456789', 'https://fallback.example'], retryCount: 0, fetch: fakeFetch, now: () => t, cooldownMs: 30_000 })
  let cursor = 980
  const seen: number[] = []
  /** one sync pass exactly like indexer syncToHead / guardian tick (pinned endpoint) */
  async function pass() {
    const p = f.pinned()
    const head = Number(BigInt((await p.request({ method: 'eth_blockNumber' })) as string))
    if (head <= cursor) return
    const logs = (await p.request({ method: 'eth_getLogs', params: [{ fromBlock: '0x' + (cursor + 1).toString(16), toBlock: '0x' + head.toString(16) }] })) as any[]
    for (const l of logs) seen.push(Number(BigInt(l.blockNumber)))
    cursor = head
  }
  // pass 1: head 1000 from the primary, then a 429 burst on the primary's logs -> the pass aborts, cursor unchanged
  const p1 = f.pinned()
  assert.equal(p1.label, 'primary')
  const head = Number(BigInt((await p1.request({ method: 'eth_blockNumber' })) as string))
  assert.equal(head, 1000)
  primaryLogsLimited = true
  await assert.rejects(p1.request({ method: 'eth_getLogs', params: [{ fromBlock: '0x' + (cursor + 1).toString(16), toBlock: '0x' + head.toString(16) }] }))
  assert.equal(cursor, 980, 'the cursor did not move past unread blocks')
  // pass 2: the primary cools down, the lagging fallback is pinned: it serves only up to ITS head (990)
  await pass()
  assert.equal(cursor, 990)
  assert.deepEqual(seen, [])
  // pass 3: the primary is back: the rest of the range, the event at 995 is read
  primaryLogsLimited = false
  t += 31_000
  await pass()
  assert.equal(cursor, 1000)
  assert.deepEqual(seen, [995], 'the event in block 995 was read')
})
