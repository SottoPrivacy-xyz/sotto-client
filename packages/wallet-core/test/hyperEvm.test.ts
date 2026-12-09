/** Private send to HyperEVM (src/hyperEvm.ts) against a mocked keeper / Relay quote proxy / vault / chain. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeFunctionData, encodeFunctionData, keccak256, parseAbi, type Address } from 'viem'
import { SottoKeys, HYPEREVM, relayOrderId, MemoryStore, type KVStore } from '@sotto/client'
import { HyperEvmBridge } from '../src/hyperEvm'

const LIVE = JSON.parse(readFileSync(new URL('../../client/test/fixtures-relay-hypercore.json', import.meta.url), 'utf8'))
const DEPOSIT = parseAbi(['function depositErc20(address,address,uint256,bytes32)'])
const keys = new SottoKeys(new TextEncoder().encode('bob'.padEnd(32, '_')))
const D = { perpsBridge: '0x561D7c06069cc069cfd10D9C15D014CbCE0396A5', USDC: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' }
const TO = '0x3333333333333333333333333333333333333333' as Address
const T0 = 1_796_067_109_089 // the fixture's quote time: its deadlines are about 7 days later

/** Relay's answer to a body, shaped like the live quote (as the keeper's proxy would return it) */
function relayAnswer(body: any, o: { recipient?: string } = {}) {
  const x = JSON.parse(JSON.stringify(LIVE.fund))
  const od = x.protocol.v2.orderData
  od.inputs[0].payment.amount = body.amount
  od.inputs[0].refunds[0].recipient = body.user
  od.inputs[0].refunds[1] = { ...od.inputs[0].refunds[1], chainId: 'hyperevm', recipient: o.recipient ?? body.recipient, currency: HYPEREVM.usdc }
  od.output.chainId = 'hyperevm'
  od.output.payments[0] = { recipient: o.recipient ?? body.recipient, currency: HYPEREVM.usdc, minimumAmount: String((BigInt(body.amount) * 995n) / 1000n), expectedAmount: String((BigInt(body.amount) * 998n) / 1000n) }
  x.protocol.v2.orderId = relayOrderId(od)
  const d = decodeFunctionData({ abi: DEPOSIT, data: x.steps[1].items[0].data.data })
  x.steps[1].items[0].data.data = encodeFunctionData({ abi: DEPOSIT, args: [body.user, d.args[1], BigInt(body.amount), x.protocol.v2.orderId] })
  return x
}

function setup(o: { store?: KVStore; keeperFails?: boolean; vaultFails?: boolean; hijack?: boolean; fee?: { via: 'gas-note' | 'token'; fee: bigint } } = {}) {
  const calls: string[] = []
  const jobs: any[] = []
  const f = (async (url: string, init?: any) => {
    const path = new URL(url).pathname
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/v1/bridge/quote') return Response.json(relayAnswer(JSON.parse(init.body), o.hijack ? { recipient: '0x4444444444444444444444444444444444444444' } : {}))
    if (path === '/v1/jobs' && init?.method === 'POST') {
      if (o.keeperFails) return Response.json({ error: 'keeper fee too low' }, { status: 400 })
      jobs.push(JSON.parse(init.body))
      return Response.json({ id: 'x', state: 'waiting' })
    }
    if (path.startsWith('/v1/jobs/')) return Response.json({ state: 'forwarded', forwarded: true })
    return new Response('no', { status: 404 })
  }) as unknown as typeof fetch
  const spent: any[] = []
  const b = new HyperEvmBridge({
    keys, store: o.store ?? new MemoryStore(), chainId: 99901, keeperUrl: 'https://bridge.test', deployment: D, fetch: f, now: () => T0,
    vault: {
      async spendToAdapter(token, amount, adapter, data, x) { calls.push('vault'); if (o.vaultFails) throw new Error('relayer down'); spent.push({ token, amount, adapter, data, allowVisibleFee: !!x?.allowVisibleFee }); return '0xabc' },
      ...(o.fee ? { feePreview: async (token: Address) => ({ ...o.fee!, feeToken: o.fee!.via === 'token' ? token : ('0x5555555555555555555555555555555555555555' as Address) }) } : {}),
    },
    chain: { forwarderCodeHash: async () => keccak256('0x01'), feeBps: async () => 5n },
  })
  return { b, calls, jobs, spent }
}

test('quote shows the costs; confirm posts the keeper job BEFORE the private payment; the job then shows as forwarded', async () => {
  const { b, calls, jobs, spent } = setup()
  const q = await b.quote('250', TO)
  assert.equal(q.recipient, TO)
  assert.equal(q.costs.vaultOutflow, '250.325', '250 + 0.20 keeper + 0.05% bridge')
  assert.equal(q.costs.minArrival, '248.75')
  const job = await b.send(q.id)
  assert.equal(job.stage, 'sent')
  assert.deepEqual(calls.slice(-2), ['POST /v1/jobs', 'vault'], 'keeper first, then the vault')
  assert.equal(jobs[0].kind, 'out')
  assert.equal(spent[0].amount, 250_325_000n)
  assert.equal(spent[0].adapter, D.perpsBridge)
  await assert.rejects(b.send(q.id), /expired/, 'a quote is used once')
  const list = await b.jobs()
  assert.equal(list[0].stage, 'forwarded')
})

test('a quote that pays someone else is refused before anything is signed', async () => {
  const { b, calls } = setup({ hijack: true })
  await assert.rejects(b.quote('100', TO), /payout goes elsewhere/)
  assert.ok(!calls.includes('vault'))
})

test('keeper refuses -> nothing leaves the private balance; vault fails -> failed job', async () => {
  const k = setup({ keeperFails: true })
  const q = await k.b.quote('100', TO)
  await assert.rejects(k.b.send(q.id), /Nothing left your private balance/)
  assert.ok(!k.calls.includes('vault'))
  assert.equal((await k.b.jobs())[0].stage, 'failed')
  const v = setup({ vaultFails: true })
  const q2 = await v.b.quote('100', TO)
  await assert.rejects(v.b.send(q2.id), /private payment failed/)
})

test('unavailable without keeper or bridge', async () => {
  const b = new HyperEvmBridge({ keys, store: new MemoryStore(), chainId: 99901, deployment: D })
  assert.deepEqual(b.availability(), { ok: false, reason: 'Set the bridge keeper URL in Settings' })
})

test('mainnet 2026-12-02: the plan shows the true total and the relayer fee; a fee in USDC (no private HYPE) is never paid without a yes', async () => {
  // private HYPE for the fee: total = vault outflow, fee in HYPE, nothing to confirm
  const ok = setup({ fee: { via: 'gas-note', fee: 2_000_000_000_000_000n } })
  const q1 = await ok.b.quote('5', TO)
  assert.equal(q1.feeVisible, false)
  assert.equal(q1.costs.total, q1.costs.vaultOutflow)
  assert.equal(q1.costs.relayerFeeToken, 'HYPE')
  await ok.b.send(q1.id)
  assert.equal(ok.spent[0].allowVisibleFee, false, 'the vault spend itself refuses a visible fee')
  // no private HYPE: the total includes the 0.5 USDC fee, and sending needs the explicit yes
  const vis = setup({ fee: { via: 'token', fee: 500_000n } })
  const q2 = await vis.b.quote('5', TO)
  assert.equal(q2.feeVisible, true)
  assert.equal(Number(q2.costs.total), Number(q2.costs.vaultOutflow) + 0.5)
  assert.equal(q2.costs.relayerFee, '0.5')
  await assert.rejects(vis.b.send(q2.id), (e: any) => e.code === 'FEE_TOKEN_VISIBLE')
  assert.equal(vis.spent.length, 0, 'nothing left the vault')
  const q3 = await vis.b.quote('5', TO)
  await vis.b.send(q3.id, { allowVisibleFee: true })
  assert.equal(vis.spent[0].allowVisibleFee, true)
})

test('a payment that another tab made meanwhile is not paid here: the error goes through as it is, after one try', async () => {
  const x = setup()
  const asked: any[] = []
  ;(x.b as any).d.vault.spendToAdapter = async (...a: any[]) => {
    asked.push(a[4])
    throw Object.assign(new Error('made in another tab'), { code: 'MADE_ELSEWHERE', retryable: false })
  }
  await assert.rejects(x.b.send((await x.b.quote('100', TO)).id, { since: 5 }), (e: any) => e.code === 'MADE_ELSEWHERE' && e.message === 'made in another tab' && e.retryable === false)
  assert.deepEqual(asked.map((o) => o.since), [5])
  assert.deepEqual((await x.b.jobs()).map((j) => j.stage), ['failed'])
})

test('a payment that was handed over and may still land stays watched; one that was not is failed', async () => {
  const err = (code: string, x = {}) => Object.assign(new Error('the transaction may still go through'), { code, ...x })
  const run = async (e: Error | undefined) => {
    const x = setup()
    const d = (x.b as any).d
    const view = { state: 'waiting', funded: false, forwarded: false, refunded: false } as Record<string, unknown>
    const f = (x.b as any).f
    ;(x.b as any).f = (url: string, init?: any) => (init?.method !== 'POST' && url.includes('/v1/jobs/') ? Promise.resolve(Response.json(view)) : f(url, init))
    const pay = d.vault.spendToAdapter
    const asked: any[] = []
    d.vault.spendToAdapter = async (...a: any[]) => {
      asked.push(a[4])
      if (e) throw e
      return pay(...a)
    }
    const send = async () => x.b.send((await x.b.quote('100', TO)).id)
    return { ...x, d, view, asked, send, works: () => { e = undefined }, stage: async () => (await x.b.jobs()).map((j) => j.stage) }
  }
  for (const refused of [true, false]) {
    const a = await run(err('OUTCOME_UNKNOWN', { open: [{}], refused }))
    await assert.rejects(a.send(), (e: any) => e.code === 'OUTCOME_UNKNOWN' && /may still go through/.test(e.message))
    assert.equal(a.asked[0].repeatOf, `${TO}:USDC`)
    assert.deepEqual(await a.stage(), ['submitting'])
    a.view.funded = true
    assert.deepEqual(await a.stage(), ['sent'])
    assert.equal((await a.b.jobs())[0].error, undefined)
    a.view.forwarded = true
    assert.deepEqual(await a.stage(), ['forwarded'])
  }
  // it never arrives: failed once its deadline is well over, not before
  const b = await run(err('OUTCOME_UNKNOWN', { open: [{}], refused: false }))
  await assert.rejects(b.send())
  const deadline = (await b.b.jobs())[0].deadline!
  ;(b.b as any).now = () => deadline * 1000
  assert.deepEqual(await b.stage(), ['submitting'])
  ;(b.b as any).now = () => deadline * 1000 + 2 * 3_600_000
  assert.deepEqual(await b.stage(), ['failed'])
  // the second try went through: it excluded the first one
  const c = await run(err('OUTCOME_UNKNOWN', { open: [{}], refused: true }))
  await assert.rejects(c.send())
  c.works()
  await c.send()
  assert.deepEqual((await c.stage()).sort(), ['failed', 'sent'])
  // this call handed over nothing
  for (const e of [new Error('insufficient private balance'), err('OUTCOME_UNKNOWN', { open: [{}], refused: true, repeat: true }), err('EARLIER_LANDED', { hash: '0x1' })]) {
    const n = await run(e)
    await assert.rejects(n.send(), (x: any) => x.code === (e as any).code)
    assert.deepEqual(await n.stage(), ['failed'])
  }
})

test('sends that two tabs make at the same moment, while both look at the list, are all on record', async () => {
  const wait = () => new Promise((r) => setTimeout(r, 2))
  const m = new MemoryStore()
  const store: KVStore = { id: m.id, get: async (k) => (await wait(), m.get(k)), set: async (k, v) => (await wait(), m.set(k, v)), delete: (k) => m.delete(k) }
  const [a, b] = [setup({ store }), setup({ store })]
  const ids: string[] = []
  for (let i = 0; i < 3; i++) {
    const [p, q] = await Promise.all([a.b.quote('100', TO), b.b.quote('250', TO)])
    const [x, y] = await Promise.all([a.b.send(p.id), b.b.send(q.id), a.b.jobs(), b.b.jobs()])
    ids.push(x.id, y.id)
  }
  assert.equal(new Set(ids).size, 6)
  for (const t of [a, b]) assert.deepEqual((await t.b.jobs()).map((j) => j.id).sort(), [...ids].sort())
})
