import { getAddress, type Address, type Hex } from 'viem'
import type { Route } from './uniswap'
import { INTEGRATOR_ID } from './domains'
import { bounded } from './clients'
import { QUOTE_MS } from './quoteCache'

/**
 * KyberSwap Aggregator on Elysium (chain slug "elysium"): routes across every DEX it indexes on the chain
 * (Uniswap v2/v3/v4 incl. hooked v4 pools such as ElysPump and Montra, Ramses v3, ...).
 * The router pulls ERC-20 input with a plain approve, so the SwapAdapter uses its approve path (no Permit2).
 * Privacy: the API sees the pair, the amount and the adapter as sender/recipient, never the user's address. The
 * amount and pair of the swap that follows are public, so a direct call lets KyberSwap match the caller's IP to the
 * private swap: wallets pass `quoteProxyUrl` (services/bridge-keeper `/v1/swap/kyber/*`, KyberSwap then sees our
 * server's IP). The client sends no `x-client-id` (privacy audit #4); the proxy may add one server-side. Without a
 * proxy URL the API is called directly (fallback, e.g. local tests). `fetchImpl` is the client library's transport hook
 * (Tor / OHTTP).
 */
export const KYBER = {
  api: 'https://aggregator-api.kyberswap.com/elysium/api/v1',
  router: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5', // MetaAggregationRouterV2 (as returned by the API)
  /** integrator id: only the server-side proxy may send it (KYBER_CLIENT_ID); clients never do */
  clientId: INTEGRATOR_ID,
} as const

/** base URL of the KyberSwap API: our quote proxy when configured, else KyberSwap itself */
export const kyberBase = (quoteProxyUrl?: string) =>
  quoteProxyUrl ? `${quoteProxyUrl.replace(/\/+$/, '')}/v1/swap/kyber` : KYBER.api

export async function kyberRoute(opts: {
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  adapter: Address
  fetchImpl?: typeof fetch
  /** services/bridge-keeper base URL: quote through its /v1/swap/kyber proxy (recommended for wallets) */
  quoteProxyUrl?: string
}): Promise<Route | null> {
  const f = opts.fetchImpl ?? fetch
  const q = new URLSearchParams({
    tokenIn: opts.tokenIn,
    tokenOut: opts.tokenOut,
    amountIn: opts.amountIn.toString(),
    excludeRFQSources: 'true', // RFQ quotes bind a taker address and expire fast
  })
  const j = await bounded(async (signal) => {
    const r = await f(`${kyberBase(opts.quoteProxyUrl)}/routes?${q}`, { signal })
    return r.ok ? ((await r.json()) as any) : null
  }, QUOTE_MS, 'kyber quote: no answer in time (timeout)')
  if (j?.code !== 0 || !j.data?.routeSummary) return null
  const summary = j.data.routeSummary
  const router = getAddress(j.data.routerAddress)
  // only the known MetaAggregationRouterV2: its calldata is decoded and checked before proving (routeCheck.ts)
  if (router !== getAddress(KYBER.router)) return null
  const tokenIn = getAddress(opts.tokenIn)
  const tokenOut = getAddress(opts.tokenOut)
  const sources = new Set<string>()
  for (const path of summary.route ?? []) for (const hop of path) sources.add(hop.exchange)

  return {
    venue: 'kyberswap' as any,
    description: `KyberSwap (${[...sources].join(', ') || 'aggregated'})`,
    tokenIn,
    tokenOut,
    amountIn: opts.amountIn,
    amountOut: BigInt(summary.amountOut),
    // NOTE: Kyber calldata is built by its API; build() is async here, see kyberBuild()
    build: () => {
      throw new Error('use kyberBuild() for KyberSwap routes')
    },
    // one /routes call again (its new routeSummary is what kyberBuild needs)
    requote: () => kyberRoute(opts),
    // carried for kyberBuild
    ...({ _kyber: { summary, router, quoteProxyUrl: opts.quoteProxyUrl } } as object),
  } as Route
}

/**
 * Encodes the swap: sender and recipient are the SwapAdapter, minOut enforced through slippageTolerance + adapter check.
 * The answer must name the known router and stay above the slippage floor of the quoted amount; the calldata itself
 * (desc.dstReceiver = the adapter, tokens, no fee receivers) is checked by assertRouteRecipient (routeCheck.ts).
 */
export async function kyberBuild(route: Route, opts: { adapter: Address; slippageBps: number; deadline: bigint; fetchImpl?: typeof fetch; quoteProxyUrl?: string }) {
  const f = opts.fetchImpl ?? fetch
  const k = (route as any)._kyber as { summary: unknown; router: Address; quoteProxyUrl?: string }
  const j = await bounded(async (signal) => (await (await f(`${kyberBase(opts.quoteProxyUrl ?? k.quoteProxyUrl)}/route/build`, {
    signal,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      routeSummary: k.summary,
      sender: opts.adapter,
      recipient: opts.adapter,
      slippageTolerance: opts.slippageBps,
      deadline: Number(opts.deadline),
    }),
  })).json()) as any, QUOTE_MS, 'kyber build: no answer in time (timeout)')
  if (j.code !== 0) throw new Error(`kyber build: ${j.message}`)
  if (BigInt(j.data.transactionValue ?? '0') !== 0n) throw new Error('kyber route expects native value; use WHYPE as tokenIn')
  if (getAddress(j.data.routerAddress) !== getAddress(KYBER.router)) throw new Error(`kyber build: unknown router ${j.data.routerAddress}`)
  const floor = (route.amountOut * BigInt(10_000 - opts.slippageBps)) / 10_000n
  if (BigInt(j.data.amountOut) < floor) throw new Error(`kyber build: amountOut ${j.data.amountOut} is below the quote's slippage floor ${floor}`)
  return {
    target: getAddress(j.data.routerAddress) as Address,
    callData: j.data.data as Hex,
    nativeIn: false,
    nativeOut: false,
    usePermit2: false,
    amountOut: BigInt(j.data.amountOut),
  }
}
