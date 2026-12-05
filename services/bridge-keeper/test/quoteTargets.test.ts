/**
 * The quote RPC proxy's target allowlist (review-3 M-8) against the client library's REAL quoting code: every route finder the
 * wallet runs through the keeper (findBestRoute incl. Montra / v2 / v3 / the Montra route quoter, launchpadVenueRoutes,
 * v4TwoHopRoutes) is run against a client whose every request must pass validateRpcCall. A new client read that the
 * allowlist does not know fails here instead of silently dropping routes in production.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createPublicClient, custom, encodeAbiParameters, encodeFunctionResult, getAddress, type Address, type Hex,
} from 'viem'
import {
  findBestRoute, launchpadVenueRoutes, v4TwoHopRoutes, montraRouteQuoterAbi, MONTRA, WHYPE_MAINNET, MONTRA_QUOTE_TOKENS,
} from '@sotto/client'
import { quoteTargets, validateRpcCall, QUOTE_SELECTORS } from '../src/rpcProxy'

const dep = JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/client/deployments/99901.json'), 'utf8'))
const targets = quoteTargets({ v3Quoter: dep.v3Quoter })
const WHYPE = getAddress(WHYPE_MAINNET)
const MEME = getAddress('0x' + '5e'.repeat(20))
const MEME2 = getAddress('0x' + '6e'.repeat(20))
const CLONE = `0x363d3d373d3d3d363d73${MONTRA.tokenMaster.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`
const u = (n: bigint) => encodeAbiParameters([{ type: 'uint256' }], [n])

function recordingClient() {
  const seen = new Set<string>()
  const refused: string[] = []
  const answer = (method: string, params: any[]): unknown => {
    if (method === 'eth_chainId') return '0x1863d'
    if (method === 'eth_blockNumber') return '0x10'
    if (method === 'eth_getCode') return CLONE
    const { to, data } = params[0] as { to: string; data: Hex }
    const s = data.slice(0, 10).toLowerCase()
    seen.add(`${to.toLowerCase()} ${s}`)
    const S = QUOTE_SELECTORS
    switch (s) {
      case S.v2GetAmountsOut: return encodeAbiParameters([{ type: 'uint256[]' }], [[1n, 2n, 3n]])
      case S.v3QuoteAllTiers: return encodeAbiParameters([{ type: 'uint24[4]' }, { type: 'uint256[4]' }], [[100, 500, 3000, 10000], [1n, 2n, 3n, 4n]])
      case S.montraQuoteExactIn: return u(5n)
      case S.v4QuoteExactInputSingle:
      case S.v4QuoteExactInput: return encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [6n, 1n])
      case S.extsload: return '0x' + '00'.repeat(31) + '01'
      case S.montraRouteQuote:
        return encodeFunctionResult({
          abi: montraRouteQuoterAbi, functionName: 'quote',
          result: [{ key: { currency0: MONTRA_QUOTE_TOKENS.KNTQ, currency1: MEME, fee: 0x800000, tickSpacing: 200, hooks: MONTRA.hook }, quote: MONTRA_QUOTE_TOKENS.KNTQ, tickSpacing: 50, mid: 1n, out: 7n }, 100, 8n],
        })
    }
    throw new Error('no answer for ' + s)
  }
  const client = createPublicClient({
    chain: { id: 99901, name: 'Elysium', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: ['https://keeper.example/v1/swap/rpc'] } } },
    transport: custom({
      async request({ method, params }: { method: string; params?: any }) {
        let p: unknown[]
        try {
          p = validateRpcCall(method, params, targets)
        } catch (e) {
          refused.push(`${method} ${JSON.stringify(params?.[0]?.to ?? '')} ${String(params?.[0]?.data ?? '').slice(0, 10)}: ${(e as Error).message}`)
          throw e
        }
        return answer(method, p as any[])
      },
    }),
  })
  return { client: client as any, seen, refused }
}

const montraApi = (async () => new Response(JSON.stringify({ quote: { address: '0x0000000000000000000000000000000000000000' } }))) as unknown as typeof fetch

test('quote targets: every client quoting read passes the proxy allowlist (findBestRoute, launchpad venues, v4 two-hop)', async () => {
  const { client, seen, refused } = recordingClient()
  const common = { client, amountIn: 10n ** 18n, whype: WHYPE }
  const buy = await findBestRoute({ ...common, tokenIn: WHYPE, tokenOut: MEME, v3Quoter: dep.v3Quoter, montraTwoHop: true, quoteProxyUrl: 'https://keeper.example', fetchImpl: montraApi })
  const cross = await findBestRoute({ ...common, tokenIn: MEME, tokenOut: MEME2, v3Quoter: dep.v3Quoter, montraTwoHop: true, quoteProxyUrl: 'https://keeper.example', fetchImpl: montraApi })
  const pads = await launchpadVenueRoutes({ ...common, tokenIn: WHYPE, tokenOut: MEME })
  const twoHop = await v4TwoHopRoutes({ ...common, tokenIn: WHYPE, tokenOut: MEME })
  assert.deepEqual(refused, [], 'an client quoting read was refused by the proxy')
  const venues = new Set([...buy, ...cross, ...pads, ...twoHop].map((r) => r.venue))
  for (const v of ['montra', 'uniswap-v2', 'uniswap-v3']) assert.ok(venues.has(v as any), `${v} route found (${[...venues]})`)
  assert.ok(pads.length > 0, 'launchpad venue routes found')
  // every allowlisted mainnet selector was exercised (the test launchpad is local-only)
  const used = new Set([...seen].map((x) => x.split(' ')[1]))
  for (const [name, s] of Object.entries(QUOTE_SELECTORS)) {
    if (name === 'launchpadQuoteExactIn') continue
    assert.ok(used.has(s), `${name} used by the client library`)
  }
  // ...and nothing outside the allowlist was asked
  for (const x of seen) {
    const [to, s] = x.split(' ')
    assert.ok(targets.get(to)?.has(s), x)
  }
})

test('quote targets: QUOTE_RPC_TARGETS extras; the route quoter only with mainnet venues and its override', () => {
  const t = quoteTargets({ extra: ['0x' + '12'.repeat(20) + ':0xdeadbeef', '0x' + '13'.repeat(20)] })
  assert.ok(t.get('0x' + '12'.repeat(20))!.has('0xdeadbeef'))
  assert.ok(t.get('0x' + '13'.repeat(20))!.has(QUOTE_SELECTORS.v3QuoteAllTiers))
  assert.throws(() => quoteTargets({ extra: ['nope'] }), /QUOTE_RPC_TARGETS/)
  // no default v3 quoter: the deployment's address must be given
  assert.equal(quoteTargets().get(dep.v3Quoter.toLowerCase()), undefined)
})
