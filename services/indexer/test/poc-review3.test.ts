/**
 * Review-3 regression tests (indexer image proxy, L-4; were PoCs SRV-6a/b/c asserting the weakness). Local loopback
 * server only.
 *  SRV-6a  creator-chosen image URLs pointing at internal / link-local / loopback targets (in any spelling) are never
 *          fetched; redirects are handled manually (each hop re-validated).
 *  SRV-6b  a chunked body without content-length is read only up to the cap: the download is aborted, not buffered.
 *  SRV-6c  concurrent misses of one key share ONE upstream load.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fetchImage, ImageCache, IMAGE_MAX_BYTES } from '../src/imageProxy'

test('review-3 regression SRV-6a: internal / link-local https targets are never fetched; redirects are manual', async () => {
  const seen: { url: string; redirect?: string }[] = []
  const spy = (async (url: string, init: any) => {
    seen.push({ url, redirect: init?.redirect })
    return new Response('x', { status: 404 })
  }) as unknown as typeof fetch
  for (const u of ['https://127.0.0.1:8082/v1/info', 'https://169.254.169.254/hetzner/v1/userdata', 'https://[::1]/', 'https://2130706433/', 'https://10.0.0.5/'])
    assert.equal(await fetchImage(u, spy), null, u)
  assert.equal(seen.length, 0, 'no internal target was contacted')
  // a public host is fetched, with redirect: 'manual' (the proxy validates every hop itself)
  await fetchImage('https://cdn.example/logo.png', spy, { resolve: async () => ['93.184.216.34'] })
  assert.deepEqual(seen, [{ url: 'https://cdn.example/logo.png', redirect: 'manual' }])
})

test('review-3 regression SRV-6b: a chunked body without content-length is aborted at the size cap, not buffered', async () => {
  let served = 0
  let closed = false
  const srv = createServer((req, res) => {
    req.socket.on('close', () => { closed = true })
    res.writeHead(200, { 'content-type': 'image/png' }) // no content-length: chunked
    const chunk = Buffer.alloc(64 * 1024, 1)
    let n = 0
    const pump = () => {
      while (n < 384 && !res.destroyed) {
        n++
        served += chunk.length
        if (!res.write(chunk)) return void res.once('drain', pump)
      }
      res.end()
    }
    pump()
  })
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok))
  const port = (srv.address() as AddressInfo).port
  // stand-in for the attacker's https host: same fetch, the URL mapped to the loopback server; the host "resolves" to a
  // public address so the address check passes and the streaming cap is what is tested
  const viaLoopback = ((url: string, init: any) => fetch(url.replace(/^https:\/\/attacker\.example/, `http://127.0.0.1:${port}`), init)) as unknown as typeof fetch
  const r = await fetchImage('https://attacker.example/logo.png', viaLoopback, { resolve: async () => ['93.184.216.34'] })
  await new Promise((ok) => setTimeout(ok, 200))
  srv.close()
  assert.equal(r, null)
  console.log(`SRV-6b: cap ${IMAGE_MAX_BYTES} bytes, server wrote ${served} bytes before the proxy aborted (was 24 MB, buffered)`)
  assert.ok(closed, 'the download was aborted')
  assert.ok(served < 12 * IMAGE_MAX_BYTES, `stopped near the cap (socket buffers only), not after ${384 * 64} KB`)
})

test('review-3 regression SRV-6c: concurrent misses of one key share one upstream load', async () => {
  const c = new ImageCache()
  let loads = 0
  const slow = async () => { loads++; await new Promise((r) => setTimeout(r, 20)); return null }
  await Promise.all(Array.from({ length: 50 }, () => c.get('m:0xtoken', slow)))
  assert.equal(loads, 1)
})
