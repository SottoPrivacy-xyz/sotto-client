import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RpcRequestError, HttpRequestError } from 'viem'
import { registerSecretsFromUrl, clearSecrets } from '@sotto/rpc'
import { createRpcProxy as createRpcProxyStrict, validateRpcCall as validateStrict, quoteTargets, RPC_PROXY_MAX_BATCH, RPC_PROXY_MAX_BODY, type RpcProxyConfig } from '../src/rpcProxy'
import { SaltedRateLimiter } from '../src/quoteProxy'

const TO = '0x' + 'aa'.repeat(20)
const FROM = '0x' + 'bb'.repeat(20)
const KEY = 'AbCdEfGh1234567890IjKlMnOp'
// these tests exercise the call / format rules: TO is an allowlisted quoting target for the selectors used below
const SEL = ['0x12345678', '0x01000000', '0x02000000', '0x03000000']
const TARGETS = quoteTargets({ extra: SEL.map((s) => `${'0x' + 'aa'.repeat(20)}:${s}`) })
const createRpcProxy = (cfg: RpcProxyConfig) => createRpcProxyStrict({ targets: TARGETS, ...cfg })
const validateRpcCall = (method: unknown, params: unknown) => validateStrict(method, params, TARGETS)
const RPC_URL = `https://elysium-mainnet.g.alchemy.com/v2/${KEY}`

function upstream(answer: (method: string, params: any) => unknown = (m) => (m === 'eth_chainId' ? '0x1863d' : '0x01')) {
  const calls: { method: string; params: any }[] = []
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    calls.push({ method, params })
    return answer(method, params)
  }
  return { calls, request }
}
const rq = (method: string, params?: unknown, id: unknown = 1) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
const call = (o: Record<string, unknown> = {}, tag: unknown = 'latest') => rq('eth_call', [{ to: TO, data: '0x12345678', ...o }, tag])
const GAS_CAP = '0x1c9c380'

test('rpc proxy: only eth_chainId / eth_blockNumber / eth_call / eth_getCode are forwarded (allowlisted fields only)', async () => {
  const up = upstream()
  const p = createRpcProxy({ request: up.request })
  for (const m of ['eth_sendRawTransaction', 'eth_getLogs', 'eth_getStorageAt', 'eth_accounts', 'debug_traceCall', 'eth_estimateGas', 'eth_sign']) {
    const r = await p(JSON.stringify(rq(m, [])))
    assert.equal(r.status, 200)
    assert.deepEqual((r.body as any).error, { code: -32601, message: 'method not allowed' }, m)
  }
  assert.equal(up.calls.length, 0, 'nothing forwarded')
  const ok = await p(JSON.stringify([
    rq('eth_chainId', [], 1), rq('eth_blockNumber', undefined, 2), call({ from: FROM, gas: '0x5208', value: '0x0' }),
    rq('eth_getCode', [TO, 'pending'], 'x'), call({}, 'pending'),
  ]))
  assert.equal(ok.status, 200)
  const out = ok.body as any[]
  assert.deepEqual(out.map((x) => x.id), [1, 2, 1, 'x', 1])
  assert.ok(out.every((x) => x.jsonrpc === '2.0' && x.result !== undefined && !x.error))
  assert.deepEqual(up.calls.map((c) => c.method), ['eth_chainId', 'eth_blockNumber', 'eth_call', 'eth_getCode', 'eth_call'])
  assert.deepEqual(up.calls[2].params, [{ to: TO, data: '0x12345678', from: FROM, gas: '0x5208', value: '0x0' }, 'latest'])
  assert.deepEqual(up.calls[4].params, [{ to: TO, data: '0x12345678', gas: GAS_CAP }, 'pending'], 'a missing gas is set to the 30M cap')
  // historical state is refused (review-3 M-8)
  for (const tag of [{ blockNumber: '0x10' }, { blockHash: '0x' + '11'.repeat(32), requireCanonical: true }, '0x2a', 'earliest']) {
    const r = await p(JSON.stringify(call({}, tag)))
    assert.match((r.body as any).error.message, /bad block tag/, JSON.stringify(tag))
  }
  assert.equal(up.calls.length, 5)
  assert.deepEqual(up.calls[1].params, [])
  // eth_chainId is asked upstream once
  await p(JSON.stringify(rq('eth_chainId')))
  assert.equal(up.calls.filter((c) => c.method === 'eth_chainId').length, 1)
  // a single request gets a single object back
  const one = await p(JSON.stringify(call({}, undefined)))
  assert.deepEqual(one.body, { jsonrpc: '2.0', id: 1, result: '0x01' })
  assert.deepEqual(up.calls.at(-1)!.params[1], 'latest', 'a missing block tag means latest')
})

test('rpc proxy: the Montra route quoter override (exact address + bytecode) is the only one accepted', async () => {
  const { MONTRA_ROUTE_QUOTER_ADDRESS: Q, MONTRA_ROUTE_QUOTER_CODE: CODE, montraRouteQuoterAbi, MONTRA, RAMSES, WHYPE_MAINNET } = await import('@sotto/client')
  const { encodeFunctionData } = await import('viem')
  const quote = (lens: string) => encodeFunctionData({
    abi: montraRouteQuoterAbi, functionName: 'quote',
    args: [{ lens: lens as any, launchRouter: MONTRA.launchRouter, clFactory: RAMSES.factory, whype: WHYPE_MAINNET }, TO as any, true, 10n],
  })
  const ok = validateStrict('eth_call', [{ to: Q, data: quote(MONTRA.lens) }, 'latest', { [Q.toLowerCase()]: { code: CODE } }])
  assert.deepEqual(ok[2], { [Q]: { code: CODE } })
  // the quoter calls the venues it is given: only the mainnet ones
  assert.throws(() => validateStrict('eth_call', [{ to: Q, data: quote(TO) }, 'latest', { [Q]: { code: CODE } }]), /venues not allowed/)
  // and only with its override (without it the address has no code: nothing to quote)
  assert.throws(() => validateStrict('eth_call', [{ to: Q, data: quote(MONTRA.lens) }, 'latest']), /needs its code override/)
  for (const o of [
    { [Q]: { code: CODE.slice(0, -2) + '00' } },
    { [Q]: { code: CODE, balance: '0x1' } },
    { [Q]: { code: CODE }, [TO]: { code: '0x00' } },
    { [TO]: { code: CODE } },
    [{ address: Q, code: CODE }],
  ]) assert.throws(() => validateRpcCall('eth_call', [{ to: Q, data: '0x12' }, 'latest', o]), /state overrides are not allowed/)
})

test('rpc proxy: state overrides, extra call fields, gas above 30M and bad formats are refused', () => {
  const bad = (method: string, params: unknown, re: RegExp) => assert.throws(() => validateRpcCall(method, params), re)
  bad('eth_call', [{ to: TO, data: '0x' }, 'latest', { [TO]: { code: '0x00' } }], /state overrides are not allowed/)
  bad('eth_call', [{ to: TO, data: '0x12345678', gas: '0x1c9c381' }, 'latest'], /gas above 30000000/) // 30M + 1
  assert.doesNotThrow(() => validateRpcCall('eth_call', [{ to: TO, data: '0x12345678', gas: '0x1c9c380' }, 'latest']))
  bad('eth_call', [{ to: TO, data: '0x12345678', value: '0x1' }], /value not allowed/)
  bad('eth_call', [{ to: TO, data: '0x' }], /function not allowed/)
  bad('eth_call', [{ to: TO, data: '0xdeadbeef' }], /function not allowed/)
  bad('eth_call', [{ to: '0x' + '77'.repeat(20), data: '0x12345678' }], /target not allowed/)
  bad('eth_call', [{ to: TO, data: '0x', gasPrice: '0x1' }], /field not allowed: gasPrice/)
  bad('eth_call', [{ to: TO, data: '0x', stateOverride: {} }], /field not allowed/)
  bad('eth_call', [{ to: TO, data: '0x', accessList: [] }], /field not allowed/)
  bad('eth_call', [{ to: 'nope', data: '0x' }], /bad to/)
  bad('eth_call', [{ to: TO, data: '0x123' }], /bad data/)
  bad('eth_call', [{ to: TO, data: '0x12345678' }, 'earliest'], /bad block tag/)
  bad('eth_call', [{ to: TO, data: '0x12345678' }, { blockNumber: '0x1', extra: 1 }], /bad block tag/)
  bad('eth_call', [], /eth_call needs/)
  bad('eth_call', { to: TO }, /params must be an array/)
  bad('eth_getCode', ['0x12', 'latest'], /bad address/)
  bad('eth_getCode', [TO, 'latest', 'x'], /eth_getCode needs/)
  bad('eth_blockNumber', ['latest'], /no params/)
})

test('rpc proxy: refusals come back per request (nothing forwarded); batch limit, empty batch, bad JSON -> 400', async () => {
  const up = upstream()
  const p = createRpcProxy({ request: up.request })
  const r = await p(JSON.stringify([call({}, 'latest'), rq('eth_call', [{ to: TO, data: '0x12345678' }, 'latest', {}], 7), { id: 3, method: 'eth_call' }]))
  const out = r.body as any[]
  assert.equal(out[0].result, '0x01')
  assert.deepEqual(out[1], { jsonrpc: '2.0', id: 7, error: { code: -32602, message: 'state overrides are not allowed' } })
  assert.deepEqual(out[2].error.code, -32600, 'jsonrpc 2.0 required')
  assert.equal(up.calls.length, 1)

  const max = await p(JSON.stringify(Array.from({ length: RPC_PROXY_MAX_BATCH }, (_, i) => rq('eth_blockNumber', [], i))))
  assert.equal(max.status, 200)
  assert.equal((max.body as any[]).length, RPC_PROXY_MAX_BATCH)
  const before = up.calls.length
  const over = await p(JSON.stringify(Array.from({ length: RPC_PROXY_MAX_BATCH + 1 }, (_, i) => rq('eth_blockNumber', [], i))))
  assert.deepEqual([over.status, (over.body as any).error.code], [400, -32600])
  assert.match((over.body as any).error.message, /batch too large \(max 20\)/)
  assert.equal(up.calls.length, before, 'an oversized batch forwards nothing')
  assert.equal((await p('[]')).status, 400)
  assert.deepEqual((await p('{not json')).body, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
  assert.equal((await p('"x"')).status, 400)
  assert.equal((await p('x'.repeat(RPC_PROXY_MAX_BODY + 1))).status, 413)
  // not configured (no BRIDGE_ELYSIUM): 503
  assert.equal((await createRpcProxy({})(JSON.stringify(rq('eth_blockNumber')))).status, 503)
})

test('rpc proxy: upstream errors keep code + revert data but never the RPC URL / key; transport failures are generic', async () => {
  registerSecretsFromUrl(RPC_URL)
  try {
    const revert = '0x08c379a0' + '00'.repeat(32)
    const up = upstream((method, params) => {
      const data = params?.[0]?.data?.slice(0, 4)
      if (data === '0x01') {
        throw new RpcRequestError({ body: {}, url: RPC_URL, error: { code: 3, message: `execution reverted (from ${RPC_URL})`, data: revert } })
      }
      if (data === '0x02') throw new HttpRequestError({ body: {}, url: RPC_URL, status: 503, details: `upstream ${RPC_URL} down` })
      if (data === '0x03') throw new Error(`fetch failed ${RPC_URL}`)
      return '0x'
    })
    const p = createRpcProxy({ request: up.request })
    const r = await p(JSON.stringify([call({ data: '0x01000000' }), call({ data: '0x02000000' }), call({ data: '0x03000000' })]))
    const text = JSON.stringify(r.body)
    assert.ok(!text.includes(KEY), text)
    assert.ok(!text.includes('/v2/'), text)
    const [a, b, c] = r.body as any[]
    assert.equal(a.error.code, 3)
    assert.match(a.error.message, /execution reverted/)
    assert.equal(a.error.data, revert)
    assert.deepEqual(b.error, { code: -32603, message: 'upstream unavailable' })
    assert.deepEqual(c.error, { code: -32603, message: 'upstream unavailable' })
  } finally {
    clearSecrets()
  }
})

test('rpc proxy: a hanging upstream call times out (-32603); the rate limit counts every call of a batch', async () => {
  const p = createRpcProxy({ request: () => new Promise(() => {}), timeoutMs: 50 })
  const t0 = Date.now()
  const r = await p(JSON.stringify(rq('eth_blockNumber')))
  assert.ok(Date.now() - t0 < 1_000)
  assert.deepEqual((r.body as any).error, { code: -32603, message: 'upstream unavailable' })

  const limiter = new SaltedRateLimiter(25)
  const q = createRpcProxy({ request: upstream().request })
  const batch = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => rq('eth_blockNumber', [], i)))
  const allow = (n: number) => !limiter.limited('203.0.113.9', Date.now(), n)
  assert.equal((await q(batch(20), allow)).status, 200)
  assert.equal((await q(batch(5), allow)).status, 200)
  assert.deepEqual(await q(batch(1), allow), { status: 429, body: { error: 'slow down' } })
  assert.ok(limiter.keys().every((k) => !k.includes('203.0.113.9')), 'salted hashes only')
})
