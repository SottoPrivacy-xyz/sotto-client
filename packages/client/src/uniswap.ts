import { encodeAbiParameters, encodeFunctionData, encodePacked, parseAbi, getAddress, type Address, type Hex, type PublicClient } from 'viem'
import { MONTRA, hypePoolKey, swapExactInCall, launchRouterAbi } from './montra'
import { montraViaQuoteRoutes } from './montraRoutes'
import { discovered, withOut, DISCOVERY_TTL_MS, QUOTE_MS } from './quoteCache'
import { bounded } from './clients'

/** Uniswap on Elysium mainnet (developers.uniswap.org deployments + Uniswap/sdks#782) */
export const UNISWAP = {
  universalRouter: '0xA13f7611115752DEB2B13813BDDE16A5073e4b45', // UR 2.1.2 (same as Montra registry)
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  v2Factory: '0xBbBcC62853a5fA27b93d6Bab3E6F7ce841E25Df2',
  v2Router: '0xE783DE89a7F0408687f051e3E6D0BEb62719EbAd',
  v3Factory: '0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f',
  v4PoolManager: '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1',
  v4Quoter: '0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5',
} as const

export const WHYPE_MAINNET = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81' as const
export const USDC_MAINNET = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as const

// Universal Router commands
const V3_SWAP_EXACT_IN = 0x00
const V2_SWAP_EXACT_IN = 0x08

const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])
const v2RouterAbi = parseAbi(['function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)'])
const quoterAbi = parseAbi([
  'function quoteAllTiers(address tokenIn, address tokenOut, uint256 amountIn) returns (uint24[4] fees, uint256[4] amounts)',
])

export type Venue = 'montra' | 'uniswap-v2' | 'uniswap-v3' | 'kyberswap' | 'montra-2hop' | 'ramses-v3' | 'v4-2hop' | 'ramses-v4-2hop'

/** What the SwapAdapter needs to execute a leg (matches SwapAdapter.Order, minus the note fields) */
export interface RouteExecution {
  target: Address
  callData: Hex
  nativeIn: boolean
  nativeOut: boolean
  usePermit2: boolean
  /**
   * Two-leg orders (montraRoutes.ts): leg 1 = target/callData (tokenIn -> mid), leg 2 = target2/callData2
   * (mid -> tokenOut); the adapter writes leg 1's exact output into callData2 at amountOffset2. Absent = single leg.
   */
  mid?: Address
  target2?: Address
  callData2?: Hex
  amountOffset2?: bigint
  /** leg 2 pays `mid` through Permit2 (Universal Router) instead of a plain approve */
  usePermit2Leg2?: boolean
}

export interface Route {
  venue: Venue
  description: string
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  amountOut: bigint
  /** builds the call for the adapter; `recipient` must be the SwapAdapter */
  build(minOut: bigint, recipient: Address, deadline: bigint): RouteExecution
  /**
   * quote this exact route again (same venue, pool / path and amount; usually one quoter call), null when it has no
   * output now. The QuoteBook re-quotes only the best route between full venue scans. Absent: no cheap re-quote.
   */
  requote?(): Promise<Route | null>
}


function urCall(command: number, input: Hex, deadline: bigint): Hex {
  return encodeFunctionData({ abi: urAbi, functionName: 'execute', args: [encodePacked(['uint8'], [command]), [input], deadline] })
}

/*
 * V2_SWAP_EXACT_IN / V3_SWAP_EXACT_IN inputs for Universal Router 2.1.x (the one on Elysium, 0xA13f...4b45, Dispatcher.sol
 * of Uniswap/universal-router 2.1.2):
 *   abi.encode(address recipient, uint256 amountIn, uint256 amountOutMin, address[] | bytes path, bool payerIsUser,
 *              uint256[] minHopPriceX36)
 * The router reads word 5 as the offset of the per-hop price floors (`inputs.toUint256Array(5)`); the 5-field encoding
 * of UR 1.x / 2.0 has no such word and reverts with SliceOutOfBounds() (0x3b99b53d), checked on a mainnet fork
 * 2026-12-10. Empty array = no per-hop floor (amountOutMin still applies). Older routers read only words 0-4 and find
 * the path through its own offset, so they accept this layout too.
 */
function v2Input(recipient: Address, amountIn: bigint, minOut: bigint, path: Address[]): Hex {
  return encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address[]' }, { type: 'bool' }, { type: 'uint256[]' }],
    [recipient, amountIn, minOut, path, true, []], // payerIsUser: pull via Permit2 from the adapter; no per-hop floors
  )
}

function v3Path(tokens: Address[], fees: number[]): Hex {
  const types: ('address' | 'uint24')[] = []
  const vals: (Address | number)[] = []
  tokens.forEach((t, i) => {
    types.push('address')
    vals.push(t)
    if (i < fees.length) {
      types.push('uint24')
      vals.push(fees[i])
    }
  })
  return encodePacked(types, vals)
}

function v3Input(recipient: Address, amountIn: bigint, minOut: bigint, path: Hex): Hex {
  return encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'bool' }, { type: 'uint256[]' }],
    [recipient, amountIn, minOut, path, true, []], // UR 2.1.x layout (see v2Input), no per-hop floors
  )
}

/**
 * EIP-1167 clone of Montra's token master and quoted in HYPE? The Montra API lookup goes through our quote proxy
 * when `o.quoteProxyUrl` is set (services/bridge-keeper `/v1/swap/montra/tokens/:address`, privacy audit #4), with
 * the client library's transport hook `o.fetchImpl`; else to Montra directly.
 */
export async function isMontraHypeLaunch(client: PublicClient, token: Address, o: { quoteProxyUrl?: string; fetchImpl?: typeof fetch; api?: boolean } = {}): Promise<boolean> {
  // a launch's code and quote token do not change: remembered per quote client (quoteCache.ts); only definite answers
  // are kept (the API being down is "unknown": asked again next time)
  const r = await discovered(client, `montra-hype:${o.api === false ? 'noapi:' : ''}${token.toLowerCase()}`, DISCOVERY_TTL_MS, () => montraHypeLaunch(client, token, o), {
    keep: (v) => v !== null,
  })
  return r === true
}

async function montraHypeLaunch(client: PublicClient, token: Address, o: { quoteProxyUrl?: string; fetchImpl?: typeof fetch; api?: boolean }): Promise<boolean | null> {
  const code = (await client.getCode({ address: token })) ?? '0x'
  const master = MONTRA.tokenMaster.slice(2).toLowerCase()
  if (code.toLowerCase() !== `0x363d3d373d3d3d363d73${master}5af43d82803e903d91602b57fd5bf3`) return false
  // api false (the price guard's independent reads): no HTTP lookup; the on-chain quote of the HYPE pool decides
  if (o.api === false) return true
  try {
    const f = o.fetchImpl ?? fetch
    const url = o.quoteProxyUrl ? `${o.quoteProxyUrl.replace(/\/+$/, '')}/v1/swap/montra/tokens/${token.toLowerCase()}` : `${MONTRA.api}/api/tokens/${token.toLowerCase()}`
    const t = await bounded(async (signal) => {
      const r = await f(url, { signal })
      return r.ok === false ? null : ((await r.json()) as any)
    }, QUOTE_MS, 'montra: no answer in time (timeout)')
    if (!t) return null
    return String(t?.quote?.address ?? '').toLowerCase() === '0x0000000000000000000000000000000000000000'
  } catch {
    return null
  }
}


/**
 * Best exact-input route between two ERC-20s for the SwapAdapter. Venues:
 *  - Montra LaunchRouter for HYPE-quoted Montra launches (WHYPE side becomes native HYPE)
 *  - Uniswap v2 (direct, or via WHYPE) and v3 (all fee tiers, direct or via WHYPE) through the Universal Router
 * `v3Quoter`: deployed SottoV3Quoter (Elysium's official QuoterV2 address is not published).
 */
export async function findBestRoute(opts: {
  client: PublicClient
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  v3Quoter?: Address
  whype?: Address
  /** quote the Montra-via-quote-token and Ramses v3 routes (default: on Elysium mainnet, chain 99901) */
  montraTwoHop?: boolean
  /** Montra API lookups through our quote proxy (see isMontraHypeLaunch) */
  quoteProxyUrl?: string
  fetchImpl?: typeof fetch
  /** false: no Montra API lookup (a clone of the token master is quoted on its HYPE pool; a revert = no route) */
  montraApi?: boolean
}): Promise<Route[]> {
  const { client, amountIn } = opts
  const tokenIn = getAddress(opts.tokenIn)
  const tokenOut = getAddress(opts.tokenOut)
  const whype = getAddress(opts.whype ?? WHYPE_MAINNET)
  const routes: Route[] = []
  // Montra launches quoted in KNTQ / MONTRA (two-hop via Ramses v3) and direct Ramses v3: one eth_call, no HTTP,
  // run in parallel with the venues below. Mainnet only unless asked for (fork tests).
  const viaQuote = (opts.montraTwoHop ?? client.chain?.id === 99901)
    ? montraViaQuoteRoutes({ client, tokenIn, tokenOut, amountIn, whype }).catch(() => [] as Route[])
    : Promise.resolve([] as Route[])

  // every venue below is quoted at the same time (one round trip deep each, two for v3 via WHYPE, instead of one
  // after the other); the routes are collected in the same order as before, so the result is the same
  // --- Montra (HYPE <-> launch)
  const memeSide = tokenIn === whype ? tokenOut : tokenOut === whype ? tokenIn : undefined
  const montra = (async (): Promise<Route | null> => {
    if (!memeSide || !(await isMontraHypeLaunch(client, memeSide, { quoteProxyUrl: opts.quoteProxyUrl, fetchImpl: opts.fetchImpl, api: opts.montraApi }))) return null
    const buy = tokenIn === whype
    const key = hypePoolKey(memeSide)
    const quote = async () => (await client.simulateContract({
      address: MONTRA.launchRouter, abi: launchRouterAbi, functionName: 'quoteExactIn', args: [key, buy, amountIn],
    })).result as bigint
    try {
      const r: Route = {
        venue: 'montra', description: `Montra ${buy ? 'buy' : 'sell'}`, tokenIn, tokenOut, amountIn, amountOut: await quote(),
        build: (minOut, recipient, deadline) => ({
          target: MONTRA.launchRouter,
          callData: swapExactInCall(key, buy, amountIn, minOut, recipient, deadline),
          nativeIn: buy, nativeOut: !buy, usePermit2: false,
        }),
        requote: async () => withOut(r, await quote()),
      }
      return r
    } catch {
      return null
    }
  })() // a failed launch check fails the whole lookup, as before (the callers catch it)

  // --- Uniswap v2
  const v2Paths: Address[][] = [[tokenIn, tokenOut]]
  if (tokenIn !== whype && tokenOut !== whype) v2Paths.push([tokenIn, whype, tokenOut])
  const v2 = v2Paths.map(async (path): Promise<Route | null> => {
    const quote = async () => {
      const amounts = await client.readContract({ address: UNISWAP.v2Router, abi: v2RouterAbi, functionName: 'getAmountsOut', args: [amountIn, path] })
      return amounts[amounts.length - 1]
    }
    try {
      const out = await quote()
      if (out > 0n) {
        const r: Route = {
          venue: 'uniswap-v2', description: `Uniswap v2 ${path.length === 2 ? 'direct' : 'via WHYPE'}`, tokenIn, tokenOut, amountIn, amountOut: out,
          build: (minOut, recipient, deadline) => ({
            target: UNISWAP.universalRouter, callData: urCall(V2_SWAP_EXACT_IN, v2Input(recipient, amountIn, minOut, path), deadline),
            nativeIn: false, nativeOut: false, usePermit2: true,
          }),
          requote: async () => withOut(r, await quote()),
        }
        return r
      }
    } catch {}
    return null
  })

  // --- Uniswap v3
  let v3: Promise<Route | null>[] = []
  if (opts.v3Quoter) {
    const tiers = async (a: Address, b: Address, amt: bigint) => {
      try {
        const { result } = await client.simulateContract({ address: opts.v3Quoter!, abi: quoterAbi, functionName: 'quoteAllTiers', args: [a, b, amt] })
        const [fees, amounts] = result as unknown as [readonly number[], readonly bigint[]]
        let best = { fee: 0, out: 0n }
        fees.forEach((f, i) => { if (amounts[i] > best.out) best = { fee: f, out: amounts[i] } })
        return best
      } catch {
        return { fee: 0, out: 0n }
      }
    }
    const v3Route = (description: string, path: Hex, out: bigint, requote: () => Promise<Route | null>): Route => ({
      venue: 'uniswap-v3', description, tokenIn, tokenOut, amountIn, amountOut: out,
      build: (minOut, recipient, deadline) => ({
        target: UNISWAP.universalRouter, callData: urCall(V3_SWAP_EXACT_IN, v3Input(recipient, amountIn, minOut, path), deadline),
        nativeIn: false, nativeOut: false, usePermit2: true,
      }),
      requote,
    })
    // re-quote: the same quoter call(s) again; the best fee tier may change, so the route is made again
    const directRoute = async (): Promise<Route | null> => {
      const d = await tiers(tokenIn, tokenOut, amountIn)
      return d.out > 0n ? v3Route(`Uniswap v3 ${d.fee / 10000}%`, v3Path([tokenIn, tokenOut], [d.fee]), d.out, directRoute) : null
    }
    const viaRoute = async (): Promise<Route | null> => {
      const leg1 = await tiers(tokenIn, whype, amountIn)
      const leg2 = leg1.out > 0n ? await tiers(whype, tokenOut, leg1.out) : { fee: 0, out: 0n }
      return leg2.out > 0n ? v3Route(`Uniswap v3 via WHYPE`, v3Path([tokenIn, whype, tokenOut], [leg1.fee, leg2.fee]), leg2.out, viaRoute) : null
    }
    v3 = [directRoute(), ...(tokenIn !== whype && tokenOut !== whype ? [viaRoute()] : [])]
  }

  for (const r of await Promise.all([montra, ...v2, ...v3])) if (r) routes.push(r)
  routes.push(...(await viaQuote))
  return routes.sort((a, b) => (a.amountOut > b.amountOut ? -1 : 1))
}
