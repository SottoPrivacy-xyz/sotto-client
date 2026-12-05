import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HttpRequestError, RpcRequestError, createPublicClient, http } from 'viem'
import { redactUrl, redactText, sanitizeError, installConsoleRedaction, registerSecretsFromUrl, clearSecrets, createFailover, BlockWaker } from '../src'

const KEY = 'AbCdEfGh1234567890IjKlMnOp'
const HTTP = `https://elysium-mainnet.g.alchemy.com/v2/${KEY}`
const WS = `wss://elysium-mainnet.g.alchemy.com/v2/${KEY}`

test('redactUrl: nothing after /v2/, no query values, no user/password; host stays', () => {
  assert.equal(redactUrl(HTTP), 'https://elysium-mainnet.g.alchemy.com/v2/***')
  assert.equal(redactUrl(WS), 'wss://elysium-mainnet.g.alchemy.com/v2/***')
  assert.equal(redactUrl(`${HTTP}/`), 'https://elysium-mainnet.g.alchemy.com/v2/***/')
  assert.equal(redactUrl('https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef'), 'https://mainnet.infura.io/v3/***')
  assert.equal(redactUrl('https://x.quiknode.pro/a1b2c3d4e5f6a7b8c9d0e1f2a3b4/'), 'https://x.quiknode.pro/***/')
  assert.equal(redactUrl('https://node.example/rpc?apikey=secret123456'), 'https://node.example/rpc?***')
  assert.equal(redactUrl('https://user:pass@node.example/'), 'https://***@node.example/')
  assert.equal(redactUrl('https://rpc.elysium.kinetiq.xyz'), 'https://rpc.elysium.kinetiq.xyz/')
  assert.equal(redactUrl('https://rpc.hyperliquid.xyz/evm'), 'https://rpc.hyperliquid.xyz/evm')
  assert.equal(redactUrl('not a url'), '[rpc url]')
})

test('redactText: URLs with keys inside free text; ordinary links untouched; registered secrets anywhere', () => {
  clearSecrets()
  const t = `HTTP request failed.\n\nStatus: 429\nURL: ${HTTP}\nRequest body: {"method":"eth_blockNumber"}`
  const r = redactText(t)
  assert.ok(!r.includes(KEY))
  assert.ok(r.includes('URL: https://elysium-mainnet.g.alchemy.com/v2/***'))
  assert.equal(redactText('see https://github.com/MetaMask/eth-phishing-detect/blob/main/src/config.json.'), 'see https://github.com/MetaMask/eth-phishing-detect/blob/main/src/config.json.')
  assert.equal(redactText(`(${WS})`), '(wss://elysium-mainnet.g.alchemy.com/v2/***)')
  // the bare key (e.g. echoed by a provider) once the URL is configured
  registerSecretsFromUrl(HTTP)
  assert.equal(redactText(`invalid api key ${KEY}`), 'invalid api key ***')
  clearSecrets()
})

test('sanitizeError: viem errors (message, details, metaMessages, url, stack, cause chain) lose the key, keep class/code/data', () => {
  const inner = new RpcRequestError({ body: { method: 'eth_call' }, url: HTTP, error: { code: 3, message: 'execution reverted', data: '0xdead' } })
  const outer = new HttpRequestError({ body: { a: 1 }, url: HTTP, status: 503, details: `upstream ${HTTP} failed`, cause: inner })
  sanitizeError(outer)
  for (const e of [outer, inner] as any[]) {
    const all = [e.message, e.shortMessage, e.details, e.stack, e.url, ...(e.metaMessages ?? [])].join('\n')
    assert.ok(!all.includes(KEY), `key left in ${e.name}`)
  }
  assert.ok(outer instanceof HttpRequestError)
  assert.equal(inner.code, 3)
  assert.equal(inner.data, '0xdead')
})

test('console redaction: strings and errors printed by any console method', () => {
  const lines: string[] = []
  const fake = { log: (...a: any[]) => lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')) } as any
  for (const m of ['info', 'warn', 'error', 'debug', 'trace']) fake[m] = fake.log
  installConsoleRedaction(fake)
  fake.log(`connecting to ${HTTP}`)
  fake.error(new Error(`boom at ${WS}`))
  fake.warn('rpc', HTTP)
  assert.ok(lines.every((l) => !l.includes(KEY)), lines.join('\n'))
  assert.equal(lines.length, 3)
})

test('the failover transport never puts the key into an error, an event line or stats()', async () => {
  const lines: string[] = []
  const f = (async () => { throw Object.assign(new TypeError(`fetch failed for ${HTTP}`), { cause: { code: 'ECONNRESET' } }) }) as unknown as typeof fetch
  const fo = createFailover({ urls: [HTTP], fetch: f, retryCount: 0, onEvent: (e) => lines.push(JSON.stringify(e, (_, v) => (typeof v === 'bigint' ? v.toString() : v))) })
  const pub = createPublicClient({ transport: fo.transport })
  const err: any = await pub.getBlockNumber().catch((e) => e)
  const text = [err.message, err.stack, err.details, JSON.stringify(err, (_, v) => (typeof v === 'bigint' ? v.toString() : v))].join('\n')
  assert.ok(text.length > 0)
  assert.ok(!text.includes(KEY), 'key in the error')
  assert.ok(!JSON.stringify(fo.stats()).includes(KEY), 'key in stats')
  assert.ok(lines.length > 0 && lines.every((l) => !l.includes(KEY)), 'key in an event')
  assert.ok(JSON.stringify(fo.stats()).includes('elysium-mainnet.g.alchemy.com/v2/***'))
})

test('viem http transport would leak the key (why services use the failover transport)', async () => {
  const pub = createPublicClient({ transport: http(HTTP, { retryCount: 0, fetchFn: (async () => new Response('no', { status: 500 })) as any }) })
  const err: any = await pub.getBlockNumber().catch((e) => e)
  assert.ok(String(err.message).includes(KEY))
  assert.ok(!redactText(String(err.message)).includes(KEY))
})

test('the WebSocket waker shows the URL redacted in stats and logs', () => {
  const lines: string[] = []
  const w = new BlockWaker({ wsUrl: WS, mode: 'logs', filter: { address: [] }, pollMs: 1000, log: (l) => lines.push(l), WebSocket: () => { throw new Error(`cannot connect ${WS}`) } })
  w.start()
  w.stop()
  assert.equal(w.stats().url, 'wss://elysium-mainnet.g.alchemy.com/v2/***')
  assert.ok(lines.length > 0 && lines.every((l) => !l.includes(KEY)), lines.join('\n'))
})
