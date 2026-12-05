/**
 * Privacy audit 2026-12-01 #4: swap quotes went straight from the user's IP to KyberSwap and Montra, with the exact
 * amount and `x-client-id: sotto`. Wallets now quote through our server (services/bridge-keeper /v1/swap/*), send no
 * client id, and keep the client library transport hook (Tor / OHTTP). Direct mode stays as the fallback configuration.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type Address } from 'viem'
import { kyberRoute, kyberBuild, kyberBase, isMontraHypeLaunch, KYBER, MONTRA, WHYPE_MAINNET, USDC_MAINNET } from '../src'
import { ADAPTER, E18 } from './mockVault'

const KY = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures-kyber-build.json'), 'utf8'))
const PROXY = 'https://keeper.example/'

function recorder() {
  const seen: { url: string; headers: Record<string, string>; body?: string }[] = []
  const f = (async (url: string, init: RequestInit = {}) => {
    seen.push({ url: String(url), headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: init.body as string | undefined })
    return new Response(JSON.stringify(String(url).endsWith('/route/build') ? KY.build : KY.routes))
  }) as unknown as typeof fetch
  return { f, seen }
}

test('KyberSwap through the quote proxy: our server URL, no x-client-id, no source tag', async () => {
  const { f, seen } = recorder()
  const r = await kyberRoute({ tokenIn: WHYPE_MAINNET as Address, tokenOut: USDC_MAINNET as Address, amountIn: E18, adapter: ADAPTER, fetchImpl: f, quoteProxyUrl: PROXY })
  assert.ok(r)
  await kyberBuild(r!, { adapter: ADAPTER, slippageBps: 300, deadline: 1_900_000_000n, fetchImpl: f })
  assert.equal(seen.length, 2)
  assert.ok(seen[0].url.startsWith('https://keeper.example/v1/swap/kyber/routes?'))
  assert.equal(seen[1].url, 'https://keeper.example/v1/swap/kyber/route/build', 'the build follows the route through the proxy')
  for (const s of seen) {
    assert.ok(!s.url.includes('kyberswap.com'), 'nothing goes to KyberSwap directly')
    assert.equal(s.headers['x-client-id'], undefined)
  }
  assert.equal(JSON.parse(seen[1].body!).source, undefined)
})

test('KyberSwap direct mode (no proxy configured) is the fallback, still without a client id', async () => {
  const { f, seen } = recorder()
  const r = await kyberRoute({ tokenIn: WHYPE_MAINNET as Address, tokenOut: USDC_MAINNET as Address, amountIn: E18, adapter: ADAPTER, fetchImpl: f })
  assert.ok(r)
  assert.ok(seen[0].url.startsWith(`${KYBER.api}/routes?`))
  assert.equal(seen[0].headers['x-client-id'], undefined)
  assert.equal(kyberBase(), KYBER.api)
  assert.equal(kyberBase('https://k.example///'), 'https://k.example/v1/swap/kyber')
})

test('Montra token lookup goes through the proxy with the transport hook', async () => {
  const urls: string[] = []
  const f = (async (url: string) => {
    urls.push(String(url))
    return new Response(JSON.stringify({ quote: { address: '0x0000000000000000000000000000000000000000' } }))
  }) as unknown as typeof fetch
  const token = '0x00000000000000000000000000000000000ABCDE' as Address
  const master = MONTRA.tokenMaster.slice(2).toLowerCase()
  const client = { getCode: async () => `0x363d3d373d3d3d363d73${master}5af43d82803e903d91602b57fd5bf3` } as any
  assert.equal(await isMontraHypeLaunch(client, token, { quoteProxyUrl: PROXY, fetchImpl: f }), true)
  assert.deepEqual(urls, ['https://keeper.example/v1/swap/montra/tokens/0x00000000000000000000000000000000000abcde'])
})
