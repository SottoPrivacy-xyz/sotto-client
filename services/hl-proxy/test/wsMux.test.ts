import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { createHlProxyServer } from '../src/server'
import { subscriptionKey, messageKey } from '../src/wsMux'

test('subscription keys: public streams only, canonical; message keys match them', () => {
  const k = (s: unknown) => { const r = subscriptionKey(s); return 'key' in r ? r.key : r.error }
  assert.equal(k({ type: 'l2Book', coin: 'ETH' }), 'l2Book|ETH||')
  assert.equal(k({ type: 'candle', coin: 'xyz:TSLA', interval: '1m' }), 'candle|xyz:TSLA|1m|')
  assert.equal(k({ type: 'allMids', dex: 'xyz' }), 'allMids|||xyz')
  assert.equal(k({ type: 'allMids' }), 'allMids|||')
  assert.match(k({ type: 'userFills', user: '0x' + '1'.repeat(40) }), /public market streams/)
  assert.match(k({ type: 'l2Book', coin: 'ETH', nSigFigs: 2 }), /unexpected field/)
  assert.match(k({ type: 'webData2', user: '0x' + '1'.repeat(40) }), /public/)
  assert.equal(messageKey({ channel: 'l2Book', data: { coin: 'ETH', levels: [] } }), 'l2Book|ETH||')
  assert.equal(messageKey({ channel: 'trades', data: [{ coin: '@107' }] }), 'trades|@107||')
  assert.equal(messageKey({ channel: 'candle', data: { s: 'xyz:TSLA', i: '1m' } }), 'candle|xyz:TSLA|1m|')
  assert.equal(messageKey({ channel: 'allMids', data: { mids: { 'xyz:TSLA': '1' } } }), 'allMids|||xyz')
  assert.equal(messageKey({ channel: 'allMids', data: { mids: { BTC: '1' } } }), 'allMids|||')
  assert.equal(messageKey({ channel: 'activeSpotAssetCtx', data: { coin: '@1' } }), 'activeAssetCtx|@1||')
  assert.equal(messageKey({ channel: 'subscriptionResponse', data: {} }), null)
  // HIP-4 outcome books ('#<encoding>'); balance tokens ('+…') are not streams
  assert.equal(k({ type: 'l2Book', coin: '#687360' }), 'l2Book|#687360||')
  assert.equal(k({ type: 'bbo', coin: '#687361' }), 'bbo|#687361||')
  assert.equal(messageKey({ channel: 'l2Book', data: { coin: '#687360', levels: [] } }), 'l2Book|#687360||')
  assert.match(k({ type: 'l2Book', coin: '+687360' }), /bad coin/)
  assert.match(k({ type: 'l2Book', coin: '#x' }), /bad coin/)
})

function next(ws: WebSocket, pred: (m: any) => boolean = () => true): Promise<any> {
  return new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('timeout')), 3000)
    const on = (raw: unknown) => {
      const m = JSON.parse(String(raw))
      if (pred(m)) { clearTimeout(t); ws.off('message', on); ok(m) }
    }
    ws.on('message', on)
  })
}
const opened = (ws: WebSocket) => new Promise<void>((ok, fail) => { ws.once('open', ok); ws.on('error', fail) })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('multiplexing: one upstream subscription for many clients, fan-out, snapshot for late joiners, unsubscribe when the last leaves', async () => {
  // fake Hyperliquid WebSocket
  const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((ok) => fake.on('listening', ok))
  const upMsgs: any[] = []
  let upSock = null as WebSocket | null
  let upConnections = 0
  const upHeaders: Record<string, unknown>[] = []
  fake.on('connection', (ws, req) => {
    upConnections++
    upHeaders.push(req.headers)
    upSock = ws
    ws.on('message', (raw) => upMsgs.push(JSON.parse(String(raw))))
  })
  const upUrl = `ws://127.0.0.1:${(fake.address() as AddressInfo).port}`
  const { server, mux } = createHlProxyServer({ upstream: 'https://unused.test', upstreamWs: upUrl, fetch: (async () => new Response('{}')) as any })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`
  const c1 = new WebSocket(url), c2 = new WebSocket(url)
  try {
    await Promise.all([opened(c1), opened(c2)])
    c1.send(JSON.stringify({ method: 'ping' }))
    assert.deepEqual(await next(c1), { channel: 'pong' })
    const sub = { method: 'subscribe', subscription: { type: 'l2Book', coin: 'ETH' } }
    c1.send(JSON.stringify(sub))
    assert.equal((await next(c1)).channel, 'subscriptionResponse')
    c2.send(JSON.stringify(sub))
    assert.equal((await next(c2)).channel, 'subscriptionResponse')
    await wait(100)
    assert.equal(upConnections, 1)
    assert.deepEqual(upMsgs.filter((m) => m.method === 'subscribe'), [{ method: 'subscribe', subscription: { type: 'l2Book', coin: 'ETH' } }])
    assert.ok(!JSON.stringify(upHeaders[0]).includes('x-forwarded-for'))

    const book = { channel: 'l2Book', data: { coin: 'ETH', time: 1, levels: [[{ px: '3050', sz: '1', n: 1 }], []] } }
    const p1 = next(c1, (m) => m.channel === 'l2Book'), p2 = next(c2, (m) => m.channel === 'l2Book')
    upSock!.send(JSON.stringify(book))
    upSock!.send(JSON.stringify({ channel: 'l2Book', data: { coin: 'BTC', levels: [] } })) // nobody watches BTC
    assert.deepEqual(await p1, book)
    assert.deepEqual(await p2, book)

    // late joiner gets the last snapshot at once
    const c3 = new WebSocket(url)
    await opened(c3)
    const snap = next(c3, (m) => m.channel === 'l2Book')
    c3.send(JSON.stringify(sub))
    assert.deepEqual(await snap, book)

    // user streams are refused and never reach Hyperliquid
    c3.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'userFills', user: '0x' + '1'.repeat(40) } }))
    assert.equal((await next(c3, (m) => m.channel === 'error')).channel, 'error')
    c3.send(JSON.stringify({ method: 'post', id: 1, request: { type: 'info', payload: { type: 'meta' } } }))
    assert.equal((await next(c3, (m) => m.channel === 'error')).channel, 'error')

    c1.send(JSON.stringify({ ...sub, method: 'unsubscribe' }))
    await next(c1, (m) => m.channel === 'subscriptionResponse')
    c2.close()
    c3.close()
    await wait(200)
    assert.deepEqual(upMsgs.filter((m) => m.method === 'unsubscribe'), [{ method: 'unsubscribe', subscription: { type: 'l2Book', coin: 'ETH' } }])
    assert.equal(mux!.stats().upstreamSubs, 0)
    assert.equal(upMsgs.some((m) => JSON.stringify(m).includes('userFills')), false)
  } finally {
    c1.close()
    server.close()
    fake.close()
  }
})

test('per-client connection limit on /ws', async () => {
  const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((ok) => fake.on('listening', ok))
  const { server } = createHlProxyServer({ upstreamWs: `ws://127.0.0.1:${(fake.address() as AddressInfo).port}`, wsPerClient: 2 })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`
  const a = new WebSocket(url), b = new WebSocket(url)
  try {
    await Promise.all([opened(a), opened(b)])
    const c = new WebSocket(url)
    await assert.rejects(opened(c))
    a.close()
    await wait(100)
    const d = new WebSocket(url)
    await opened(d)
    d.close()
  } finally {
    b.close()
    server.close()
    fake.close()
  }
})
