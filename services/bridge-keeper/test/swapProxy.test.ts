import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KYBER, MONTRA } from '@sotto/client'
import { createSwapProxy, validateKyberRoutes, validateKyberBuild } from '../src/swapProxy'

const TOKEN_IN = '0x' + 'aa'.repeat(20)
const TOKEN_OUT = '0x' + 'BB'.repeat(20)
const ADAPTER = '0x' + 'cc'.repeat(20)
const u = (pathAndQuery: string) => new URL(pathAndQuery, 'http://x')
const noBody = async () => { throw new Error('no body expected') }

type Call = { url: string; init: RequestInit }
function upstream(status = 200, body: unknown = { code: 0, data: { routeSummary: {} } }, raw?: string) {
  const calls: Call[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(raw ?? JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, f }
}
const proxyWith = (up: { f: typeof fetch }, extra: Partial<Parameters<typeof createSwapProxy>[0]> = {}) =>
  createSwapProxy({ kyberApi: KYBER.api + '/', montraApi: MONTRA.api, fetch: up.f, ...extra })

const goodBuild = () => ({
  routeSummary: { tokenIn: TOKEN_IN, amountOut: '123', route: [[{ exchange: 'uniswap-v3' }]] },
  sender: ADAPTER, recipient: ADAPTER, slippageTolerance: 50, deadline: 1_800_000_000, source: 'sotto',
})

test('kyber routes: only the four known parameters go upstream, no x-client-id when unset, status + JSON passthrough', async () => {
  const up = upstream(200, { code: 0, data: { routeSummary: { amountOut: '1' }, routerAddress: KYBER.router } })
  const r = await proxyWith(up)('GET', u(`/v1/swap/kyber/routes?tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=1000&excludeRFQSources=true&source=evil&clientData=x`), noBody)
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { code: 0, data: { routeSummary: { amountOut: '1' }, routerAddress: KYBER.router } })
  assert.equal(up.calls.length, 1)
  const url = new URL(up.calls[0].url)
  assert.equal(url.origin + url.pathname, `${KYBER.api}/routes`)
  assert.deepEqual([...url.searchParams.keys()], ['tokenIn', 'tokenOut', 'amountIn', 'excludeRFQSources'])
  assert.equal(url.searchParams.get('tokenOut'), TOKEN_OUT)
  assert.equal(up.calls[0].init.method, 'GET')
  assert.deepEqual(Object.keys(up.calls[0].init.headers as Record<string, string>), ['accept'], 'no client id, no forwarded-for')
  // excludeRFQSources is optional
  await proxyWith(up)('GET', u(`/v1/swap/kyber/routes?tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=1`), noBody)
  assert.deepEqual([...new URL(up.calls[1].url).searchParams.keys()], ['tokenIn', 'tokenOut', 'amountIn'])
})

test('kyber: KYBER_CLIENT_ID is added by the server when configured', async () => {
  const up = upstream()
  const p = proxyWith(up, { kyberClientId: 'server-id' })
  await p('GET', u(`/v1/swap/kyber/routes?tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=5`), noBody)
  await p('POST', u('/v1/swap/kyber/route/build'), async () => goodBuild())
  await p('GET', u(`/v1/swap/montra/tokens/${TOKEN_IN}`), noBody)
  assert.equal((up.calls[0].init.headers as Record<string, string>)['x-client-id'], 'server-id')
  assert.equal((up.calls[1].init.headers as Record<string, string>)['x-client-id'], 'server-id')
  assert.equal((up.calls[2].init.headers as Record<string, string>)['x-client-id'], undefined, 'Montra gets no Kyber id')
})

test('kyber routes: validation (400, nothing sent)', async () => {
  const up = upstream()
  const p = proxyWith(up)
  const q = (s: string) => p('GET', u(`/v1/swap/kyber/routes?${s}`), noBody)
  for (const s of [
    `tokenOut=${TOKEN_OUT}&amountIn=1`,
    `tokenIn=0x1234&tokenOut=${TOKEN_OUT}&amountIn=1`,
    `tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}`,
    `tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=-1`,
    `tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=1.5`,
    `tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=${'9'.repeat(79)}`,
    `tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=1&excludeRFQSources=yes`,
  ]) {
    const r = await q(s)
    assert.equal(r.status, 400, s)
  }
  assert.equal(up.calls.length, 0)
  assert.equal(validateKyberRoutes(new URLSearchParams(`tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=${'9'.repeat(78)}`)).get('amountIn'), '9'.repeat(78))
})

test('kyber build: allowlisted body fields only, validated', async () => {
  const up = upstream(200, { code: 0, data: { amountOut: '120' } })
  const r = await proxyWith(up)('POST', u('/v1/swap/kyber/route/build'), async () => ({ ...goodBuild(), referral: 'x', feeReceiver: ADAPTER, chargeFeeBy: 'currency_in' }))
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { code: 0, data: { amountOut: '120' } })
  assert.equal(up.calls[0].url, `${KYBER.api}/route/build`)
  assert.equal(up.calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(String(up.calls[0].init.body)), goodBuild(), 'extra fields dropped')
  assert.deepEqual(Object.keys(up.calls[0].init.headers as Record<string, string>).sort(), ['accept', 'content-type'])

  const bad: Record<string, unknown>[] = [
    { ...goodBuild(), routeSummary: undefined },
    { ...goodBuild(), routeSummary: [1] },
    { ...goodBuild(), sender: '0x12' },
    { ...goodBuild(), recipient: undefined },
    { ...goodBuild(), slippageTolerance: '50' },
    { ...goodBuild(), deadline: 1.5 },
    { ...goodBuild(), deadline: '1800000000' },
    { ...goodBuild(), source: 'a b' },
  ]
  for (const b of bad) assert.throws(() => validateKyberBuild(b), /bad /)
  assert.throws(() => validateKyberBuild([goodBuild()]), /object/)
  const r400 = await proxyWith(up)('POST', u('/v1/swap/kyber/route/build'), async () => ({ ...goodBuild(), sender: 'nope' }))
  assert.equal(r400.status, 400)
  const unreadable = await proxyWith(up)('POST', u('/v1/swap/kyber/route/build'), async () => { throw new SyntaxError('Unexpected token s, "secret" is not valid JSON') })
  assert.deepEqual(unreadable, { status: 400, body: { error: 'bad request body' } })
  assert.equal(up.calls.length, 1)
  // optional fields may be left out
  assert.deepEqual(validateKyberBuild({ routeSummary: {}, sender: ADAPTER, recipient: ADAPTER }), { routeSummary: {}, sender: ADAPTER, recipient: ADAPTER })
})

test('montra token info: lowercased address, nothing else', async () => {
  const up = upstream(200, { quote: { address: '0x0000000000000000000000000000000000000000' } })
  const r = await proxyWith(up, { montraApi: 'https://montra.test//' })('GET', u(`/v1/swap/montra/tokens/${TOKEN_OUT}?x=1`), noBody)
  assert.equal(r.status, 200)
  assert.equal(up.calls[0].url, `https://montra.test/api/tokens/${TOKEN_OUT.toLowerCase()}`)
  assert.equal((await proxyWith(up)('GET', u('/v1/swap/montra/tokens/0xnope'), noBody)).status, 400)
  assert.equal(up.calls.length, 1)
})

test('upstream status passes through; non-JSON, oversized, failing or timed-out upstream -> 502', async () => {
  const path = u(`/v1/swap/kyber/routes?tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=1`)
  const notFound = await proxyWith(upstream(404, { code: 4008, message: 'route not found' }))('GET', path, noBody)
  assert.deepEqual(notFound, { status: 404, body: { code: 4008, message: 'route not found' } })
  const limited = await proxyWith(upstream(429, { message: 'slow' }))('GET', path, noBody)
  assert.equal(limited.status, 429)

  const fixed = { status: 502, body: { error: 'swap upstream unavailable' } }
  assert.deepEqual(await proxyWith(upstream(200, null, '<html>oops</html>'))('GET', path, noBody), fixed)
  assert.deepEqual(await proxyWith(upstream(500, null, 'Internal Server Error'))('GET', path, noBody), fixed)
  assert.deepEqual(await proxyWith(upstream(200, null, '"just a string"'))('GET', path, noBody), fixed)
  assert.deepEqual(await proxyWith(upstream(200, { big: 'x'.repeat(5000) }), { maxBytes: 1000 })('GET', path, noBody), fixed)
  const throwing = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
  assert.deepEqual(await createSwapProxy({ kyberApi: KYBER.api, montraApi: MONTRA.api, fetch: throwing })('GET', path, noBody), fixed)
  // a hanging upstream is cut off by the timeout
  const hanging = ((_url: string, init: RequestInit) =>
    new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch
  assert.deepEqual(await createSwapProxy({ kyberApi: KYBER.api, montraApi: MONTRA.api, fetch: hanging, timeoutMs: 50 })('GET', path, noBody), fixed)
  // redirects are not followed
  const up = upstream()
  await proxyWith(up)('GET', path, noBody)
  assert.equal(up.calls[0].init.redirect, 'error')
})

test('unknown swap paths and wrong methods: 404, nothing sent', async () => {
  const up = upstream()
  const p = proxyWith(up)
  for (const [m, path] of [
    ['GET', '/v1/swap/kyber/route/build'],
    ['POST', `/v1/swap/kyber/routes?tokenIn=${TOKEN_IN}&tokenOut=${TOKEN_OUT}&amountIn=1`],
    ['GET', '/v1/swap/kyber/anything'],
    ['GET', `/v1/swap/montra/tokens/${TOKEN_IN}/holders`],
    ['GET', '/v1/swap/'],
  ] as const) {
    assert.equal((await p(m, u(path), noBody)).status, 404, `${m} ${path}`)
  }
  assert.equal(up.calls.length, 0)
})
