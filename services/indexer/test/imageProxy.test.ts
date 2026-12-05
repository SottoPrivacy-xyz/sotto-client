import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchImage, ImageCache, HL_ICON, hlIconUrl, imageHeaders, IMAGE_MAX_BYTES } from '../src/imageProxy'

const fake = (type: string, body: Uint8Array | string, status = 200) =>
  (async () => new Response(body, { status, headers: { 'content-type': type } })) as unknown as typeof fetch
// a public address for the test host (the real resolver is not asked)
const PUB = { resolve: async () => ['93.184.216.34'] }
const fetchImg = (url: string, f: typeof fetch) => fetchImage(url, f, PUB)

test('images only: png / svg pass, HTML (Hyperliquid answers unknown coins with its app page) and errors do not', async () => {
  assert.equal((await fetchImg('https://img.example/a.png', fake('image/png', new Uint8Array([1, 2, 3]))))?.type, 'image/png')
  assert.equal((await fetchImg('https://img.example/a.svg', fake('image/svg+xml; charset=utf-8', '<svg/>')))?.type, 'image/svg+xml')
  assert.equal(await fetchImg('https://img.example/a', fake('text/html', '<html>')), null)
  assert.equal(await fetchImg('https://img.example/a.png', fake('image/png', 'x', 404)), null)
  assert.equal(await fetchImg('http://img.example/a.png', fake('image/png', 'x')), null, 'https only')
  assert.equal(await fetchImg('https://img.example/big.png', fake('image/png', new Uint8Array(IMAGE_MAX_BYTES + 1))), null, 'size cap')
  // SVG: plain shapes pass (Hyperliquid's icons), anything active is refused (served sandboxed anyway)
  const hl = '<svg width="144" viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><style>.a{fill:url(#g)}</style></defs><path style="opacity:0.9" d="M1 1" fill="#97FCE4"/><use xlink:href="#p"/></svg>'
  assert.ok(await fetchImg('https://img.example/a.svg', fake('image/svg+xml', hl)))
  for (const bad of ['<svg><script>alert(1)</script></svg>', '<svg onload="x()"/>', '<svg><foreignObject/></svg>', '<svg><image href="https://evil/x.png"/></svg>',
    '<svg><a href="javascript:x"/></svg>', '<!DOCTYPE svg [<!ENTITY x "y">]><svg/>', '<svg><style>@import url(https://evil/x.css)</style></svg>',
    '<svg><rect fill="url(https://evil/x)"/></svg>', '<svg><use href="https://evil/s.svg#x"/></svg>', '<html><svg/></html>']) {
    assert.equal(await fetchImg('https://img.example/a.svg', fake('image/svg+xml', bad)), null, bad)
  }
})

test('hl icon names, URL and headers (CORP for the extension, sandboxed SVG)', () => {
  for (const ok of ['HYPE', 'PURR_spot', 'xyz:TSLA']) assert.ok(HL_ICON.test(ok), ok)
  for (const bad of ['../x', 'a/b', '', 'x'.repeat(40), 'a:b:c']) assert.ok(!HL_ICON.test(bad), bad)
  assert.equal(hlIconUrl('xyz:TSLA'), 'https://app.hyperliquid.xyz/coins/xyz:TSLA.svg')
  const h = imageHeaders('image/svg+xml')
  assert.equal(h['cross-origin-resource-policy'], 'cross-origin')
  assert.match(h['content-security-policy'], /sandbox/)
})

test('review-3 L-4: private / loopback / link-local / metadata / mapped addresses in any spelling are refused', async () => {
  const { isPrivateAddress } = await import('../src/imageProxy')
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', 'nope']) {
    assert.ok(isPrivateAddress(ip), ip)
  }
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) assert.ok(!isPrivateAddress(ip), ip)
  let fetched = 0
  const f = (async () => { fetched++; return new Response('x', { headers: { 'content-type': 'image/png' } }) }) as unknown as typeof fetch
  // a public-looking name that resolves to a private address (DNS rebinding style), and one private among several
  assert.equal(await fetchImage('https://rebind.example/a.png', f, { resolve: async () => ['10.0.0.5'] }), null)
  assert.equal(await fetchImage('https://mixed.example/a.png', f, { resolve: async () => ['93.184.216.34', '127.0.0.1'] }), null)
  assert.equal(await fetchImage('https://unresolvable.example/a.png', f, { resolve: async () => { throw new Error('ENOTFOUND') } }), null)
  for (const u of ['https://0x7f.0.0.1/a.png', 'https://0177.0.0.1/a.png', 'https://[::ffff:127.0.0.1]/a.png', 'https://localhost/a.png', 'https://img.example:8443/a.png', 'https://u:p@img.example/a.png']) {
    assert.equal(await fetchImage(u, f, PUB), null, u)
  }
  assert.equal(fetched, 0)
})

test('review-3 L-4: redirects are followed manually, at most 3 hops, each one re-validated', async () => {
  const seen: string[] = []
  const chain = (to: (n: number) => string | null) => (async (url: string, init: any) => {
    seen.push(url)
    assert.equal(init.redirect, 'manual')
    const next = to(seen.length)
    return next ? new Response(null, { status: 302, headers: { location: next } }) : new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
  }) as unknown as typeof fetch
  assert.ok(await fetchImage('https://a.example/1', chain((n) => (n < 3 ? `/hop${n}` : null)), PUB), 'two relative hops are fine')
  seen.length = 0
  assert.equal(await fetchImage('https://a.example/1', chain(() => '/again'), PUB), null, 'endless redirects stop')
  assert.equal(seen.length, 4)
  seen.length = 0
  assert.equal(await fetchImage('https://a.example/1', chain(() => 'http://relayer:8082/v1/info'), PUB), null, 'https -> http refused')
  seen.length = 0
  assert.equal(await fetchImage('https://a.example/1', chain(() => 'https://169.254.169.254/latest'), PUB), null, 'to metadata refused')
  assert.equal(seen.length, 1, 'the refused hop is never requested')
})

test('review-3 L-4: Hyperliquid icon fetches are budgeted; over budget = 404 without a fetch and without a cached miss', async () => {
  const { FetchBudget, hlIconLoader } = await import('../src/imageProxy')
  let t = 0
  const budget = new FetchBudget(2, () => t)
  let fetched = 0
  const f = (async () => { fetched++; return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }) }) as unknown as typeof fetch
  const c = new ImageCache()
  for (let i = 0; i < 20; i++) await c.get(`hl:RANDOM${i}`, hlIconLoader(`RANDOM${i}`, budget, f, PUB))
  assert.equal(fetched, 2, '20 random names -> 2 upstream fetches')
  t = 61_000
  assert.ok(await c.get('hl:RANDOM5', hlIconLoader('RANDOM5', budget, f, PUB)), 'not remembered as a miss: loads once the budget recovers')
})

test('cache keeps hits and remembers misses for a while', async () => {
  let t = 0
  let calls = 0
  const c = new ImageCache(1000, 100, 10, () => t)
  const load = async () => { calls++; return null }
  await c.get('k', load)
  await c.get('k', load)
  assert.equal(calls, 1)
  t = 200
  await c.get('k', load)
  assert.equal(calls, 2, 'a miss is retried after missMs')
})
