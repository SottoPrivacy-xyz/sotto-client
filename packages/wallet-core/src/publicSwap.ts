/**
 * Public swaps: a swap from the wallet's PUBLIC account (its 0x address), for tokens that were never made private.
 * Both wallets run this same code: the extension's service worker (popup Swap → From: Public) and the site wallet's
 * worker (Swap terminal → From: Public).
 *
 * Routes, two sources quoted side by side, the higher minimum out wins (if one has no route or no answer, the other):
 *  - the KyberSwap aggregator, the same one private swaps use (client kyber.ts), through the same quote proxy
 *    (services/bridge-keeper /v1/swap/kyber/*: KyberSwap sees our server's IP, not the user's);
 *  - direct on-chain DEX routes (publicRoutes.ts: Uniswap v3, Ramses v3, Montra launch pools), quoted by eth_call
 *    through the wallet's own RPC: no third-party API and no keeper endpoint. Only where `venues` is set (Elysium).
 * For an ERC-20 output the on-chain route is used only when KyberSwap has no route and a simulation from the account
 * shows it receives the minimum (a transfer-taxed token is refused: TRANSFER_FEE); the click re-checks the route the
 * user saw (`expect`: ROUTE_CHANGED when the fresh quote takes another source / router).
 * When both have no route, the refusal is KyberSwap's (no liquidity / amount too small / token not supported ...).
 * The output goes straight to the public account (sender = recipient = that account), and nothing passes through the
 * vault or the VaultSwapAdapter, so the swap, its amounts AND the address are public.
 * HYPE <-> WHYPE is not routed at all: it is WHYPE.deposit / WHYPE.withdraw, 1:1.
 *
 * Fees: the 0.3% Sotto swap fee of private swaps is taken on chain by the VaultSwapAdapter, which only the vault can
 * call. A public swap has no Sotto fee (OWNER DECISION: a KyberSwap integrator fee would need the quote proxy to pass
 * its fee fields, which it drops today). The pools' own fees are in the quoted price, as for private swaps.
 *
 * Checks before anything is signed: the router is the known MetaAggregationRouterV2 (KyberSwap) or the allowlisted
 * router of the on-chain venue, the calldata pays the account itself, swaps exactly the quoted tokens and amount,
 * takes no fee (Kyber: no fee receivers; on-chain: no call besides the swap and its unwrap / refund), and its on-chain
 * minimum is at least the minimum the user saw; the native value is exactly the amount for HYPE in and 0 otherwise.
 * ERC-20 input is approved for the exact amount to that route's router only (like the external deposit on the site),
 * only when the allowance is short, and only after the swap itself was built and passed these checks. Gas: the same
 * rule as unwrapWhype (2x eth_gasPrice, no priority fee, estimate + 25%), with a clear NO_GAS refusal before signing.
 */
import { KYBER, kyberBase, kyberRouterAbi } from '@sotto/client'
import { buildDexSwap, checkDexSwap, DexCheckError, dexGasGuess, dexLabel, dexRouters, dexTarget, quoteDexRoutes, type PublicDexRoute, type PublicDexVenues } from './publicRoutes'
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddress, isAddressEqual, type Address, type Hex } from 'viem'

/** KyberSwap's marker for the chain's native coin (HYPE on Elysium) */
export const NATIVE_TOKEN = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Address

/** the slippage the popup and the site use for swaps (3%), unless a caller passes its own */
export const PUBLIC_SWAP_SLIPPAGE_BPS = 300
/** the build asks KyberSwap for this much less slippage than is left, so its on-chain minimum stays above the shown one */
const BUILD_HEADROOM_BPS = 5
/** a quote older than this is quoted again at the click */
export const PUBLIC_QUOTE_TTL_MS = 30_000
/** gas guesses for the "needs HYPE for gas" check before a real estimate is possible (on Nitro also the L1 data) */
export const PUBLIC_SWAP_GAS = { approve: 70_000n, wrap: 60_000n, swapExtra: 60_000n, swapDefault: 400_000n } as const
const ROUTE_TIMEOUT_MS = 10_000

const whypeAbi = [
  { type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] },
  { type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] },
] as const

export type PublicSwapReason =
  | 'SAME_TOKEN'
  | 'AMOUNT'
  | 'BALANCE'
  | 'NO_GAS'
  | 'NO_LIQUIDITY'
  | 'AMOUNT_TOO_SMALL'
  | 'AMOUNT_TOO_LARGE'
  | 'TOKEN_NOT_SUPPORTED'
  | 'PRICE_MOVED'
  | 'UNAVAILABLE'
  | 'REVERTED'
  /** the token pays the account less than the pool gives (a transfer tax / rebasing): the on-chain route is not used */
  | 'TRANSFER_FEE'
  /** the fresh quote at the click takes another route (source / router) than the one shown: review it again */
  | 'ROUTE_CHANGED'

/** a refusal the UI shows as it is (`message`), with `data.reason` for the UI to react (e.g. NO_GAS) */
export class PublicSwapError extends Error {
  readonly code = -32602
  constructor(message: string, readonly data: { reason: PublicSwapReason; needWei?: string }) {
    super(message)
    this.name = 'PublicSwapError'
  }
}

/** what the swap reads from the chain (a viem PublicClient through `publicSwapChain`, or a mock in tests) */
export interface PublicSwapChain {
  nativeBalance(holder: Address): Promise<bigint>
  tokenBalance(token: Address, holder: Address): Promise<bigint>
  allowance(token: Address, owner: Address, spender: Address): Promise<bigint>
  gasPrice(): Promise<bigint>
  estimateGas(tx: { from: Address; to: Address; data: Hex; value: bigint; maxFeePerGas: bigint }): Promise<bigint>
  /** eth_call (the on-chain route quotes of publicRoutes.ts); absent = KyberSwap only */
  call?(req: { to: Address; data: Hex; stateOverride?: { address: Address; code: Hex }[] }): Promise<Hex>
  /**
   * eth_simulateV1 of calls in order, in one block on top of the latest (the receipt check of an on-chain route with
   * an ERC-20 output); per call: success and return data. Absent or throwing = no simulation available.
   */
  simulate?(calls: { from: Address; to: Address; data: Hex; value?: bigint }[]): Promise<{ ok: boolean; data: Hex }[]>
  /** waits for the receipt; true = success */
  waitSuccess(hash: Hex): Promise<boolean>
}

/** signs and sends one transaction from the public account (the wallet's own key, in the wallet's worker) */
export type PublicSwapSend = (tx: { to: Address; data: Hex; value: bigint; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => Promise<Hex>

export interface PublicSwapDeps {
  chain: PublicSwapChain
  /** the network's WHYPE (the deployment's) */
  whype: Address
  /** services/bridge-keeper base URL: quotes and builds through its /v1/swap/kyber proxy; unset = KyberSwap directly */
  quoteProxyUrl?: string
  /** the on-chain route source of this network (publicRoutes.ts publicDexVenues(chainId)); unset = KyberSwap only */
  venues?: PublicDexVenues
  fetch?: typeof fetch
  now?: () => number
}

export interface PublicSwapParams {
  account: Address
  /** NATIVE_TOKEN (or 'native') for native HYPE */
  tokenIn: Address | 'native'
  tokenOut: Address | 'native'
  amountIn: bigint
  slippageBps?: number
}

export interface PublicSwapQuote {
  /** kyber: the aggregator's route; dex: a direct on-chain DEX route (publicRoutes.ts); wrap / unwrap: WHYPE.deposit / WHYPE.withdraw (1:1, no route) */
  kind: 'kyber' | 'dex' | 'wrap' | 'unwrap'
  account: Address
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  amountOut: bigint
  /** the swap reverts instead of paying less than this */
  minOut: bigint
  slippageBps: number
  /** e.g. "KyberSwap (uniswap-v3, metric-propamm)" or "Ramses v3 (tick spacing 50, on-chain route)" */
  route: string
  /** the contract the transaction goes to (router, or WHYPE) */
  target: Address
  /** ERC-20 in through the router: its allowance is short, an approval (exact amount) goes first */
  needsApproval: boolean
  balance: bigint
  nativeBalance: bigint
  /** the gas this swap needs at most (approval included), in native wei, at the fee the transactions will carry */
  gasCostWei: bigint
  /** what keeps the swap from going out now (the numbers are still shown): too little balance, or no HYPE for gas */
  problem: { reason: 'BALANCE' | 'NO_GAS'; message: string; needWei?: string } | null
  quotedAt: number
  /** KyberSwap's routeSummary, carried to the build (opaque) */
  summary?: unknown
  /** the on-chain route, carried to the build (kind 'dex') */
  dex?: PublicDexRoute
}

/** the route a UI showed (its quote's `kind` and `target`): `executePublicSwap` refuses a fresh quote that differs */
export interface PublicRouteExpect {
  kind: PublicSwapQuote['kind']
  target: Address
}

/** a UI's expected route from its wire fields; null when they are missing or malformed (the swap is then refused) */
export function publicRouteExpect(kind: unknown, target: unknown): PublicRouteExpect | null {
  const kinds: PublicSwapQuote['kind'][] = ['kyber', 'dex', 'wrap', 'unwrap']
  if (!kinds.includes(kind as PublicSwapQuote['kind']) || typeof target !== 'string' || !isAddress(target)) return null
  return { kind: kind as PublicSwapQuote['kind'], target: getAddress(target) }
}

export interface PublicSwapResult {
  hash: Hex
  /** the approval sent first, if one was needed */
  approveHash?: Hex
  amountIn: bigint
  /** the expected output (the build's amount) */
  amountOut: bigint
  /** the on-chain minimum of the transaction that went out */
  minOut: bigint
}

/** a viem PublicClient as the chain a public swap reads (and waits on) */
export function publicSwapChain(client: {
  getBalance(a: { address: Address }): Promise<bigint>
  readContract(a: any): Promise<unknown>
  getGasPrice(): Promise<bigint>
  estimateGas(a: any): Promise<bigint>
  waitForTransactionReceipt(a: { hash: Hex; pollingInterval?: number }): Promise<{ status: string }>
  call?(a: any): Promise<{ data?: Hex }>
  request?(a: any): Promise<unknown>
}): PublicSwapChain {
  return {
    nativeBalance: (holder) => client.getBalance({ address: holder }),
    tokenBalance: async (token, holder) => BigInt((await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] })) as bigint),
    allowance: async (token, owner, spender) => BigInt((await client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] })) as bigint),
    gasPrice: () => client.getGasPrice(),
    estimateGas: (tx) => client.estimateGas({ account: tx.from, to: tx.to, data: tx.data, value: tx.value, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: 0n }),
    waitSuccess: async (hash) => (await client.waitForTransactionReceipt({ hash, pollingInterval: 500 })).status === 'success',
    ...(client.call
      ? {
          call: async (req: { to: Address; data: Hex; stateOverride?: { address: Address; code: Hex }[] }) => {
            const r = await client.call!({ to: req.to, data: req.data, gas: 30_000_000n, ...(req.stateOverride ? { stateOverride: req.stateOverride } : {}) })
            if (!r?.data) throw new Error('eth_call returned no data')
            return r.data
          },
        }
      : {}),
    ...(client.request
      ? {
          simulate: async (calls: { from: Address; to: Address; data: Hex; value?: bigint }[]) => {
            const r = (await client.request!({
              method: 'eth_simulateV1',
              params: [{ blockStateCalls: [{ calls: calls.map((c) => ({ from: c.from, to: c.to, data: c.data, value: `0x${(c.value ?? 0n).toString(16)}` })) }], validation: false }, 'latest'],
            })) as { calls?: { status?: string; returnData?: Hex }[] }[]
            const out = r?.[0]?.calls
            if (!Array.isArray(out) || out.length !== calls.length) throw new Error('eth_simulateV1: unexpected answer')
            return out.map((c) => ({ ok: c.status === '0x1', data: (c.returnData ?? '0x') as Hex }))
          },
        }
      : {}),
  }
}

const isNative = (t: Address) => isAddressEqual(t, NATIVE_TOKEN)
const tokenOf = (t: Address | 'native' | string): Address => {
  if (t === 'native') return NATIVE_TOKEN
  if (typeof t !== 'string' || !isAddress(t)) throw new PublicSwapError('Pick the tokens to swap.', { reason: 'AMOUNT' })
  return getAddress(t)
}
const hype = (wei: bigint) => {
  const s = formatUnits(wei, 18)
  const [i, f = ''] = s.split('.')
  const d = f.replace(/0+$/, '').slice(0, 6)
  return d ? `${i}.${d}` : i
}

/** the "needs HYPE for gas" refusal (same wording as unwrapWhype) */
export function noGasError(needWei: bigint, haveWei: bigint, o: { plusAmount?: bigint } = {}): PublicSwapError {
  const msg = o.plusAmount
    ? `Not enough HYPE on this public address for the swap and its gas: it needs about ${hype(o.plusAmount + needWei)} HYPE (${hype(needWei)} of it for gas), it has ${hype(haveWei)}. Swap a little less HYPE.`
    : `This swap needs a little HYPE for gas on this public address (about ${hype(needWei)} HYPE, it has ${hype(haveWei)}). Send some HYPE to it first.`
  return new PublicSwapError(msg, { reason: 'NO_GAS', needWei: needWei.toString() })
}

/** the fee the transactions carry: the same headroom over the base fee as the relayer (2x eth_gasPrice), no priority fee */
async function feeOf(chain: PublicSwapChain) {
  return (await chain.gasPrice()) * 2n
}

// ---------------------------------------------------------------- KyberSwap

interface KyberAnswer {
  code?: number
  message?: string
  data?: any
}

async function kyberGet(d: PublicSwapDeps, tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<KyberAnswer | null> {
  const f = d.fetch ?? fetch
  const q = new URLSearchParams({ tokenIn, tokenOut, amountIn: amountIn.toString(), excludeRFQSources: 'true' })
  try {
    const r = await f(`${kyberBase(d.quoteProxyUrl)}/routes?${q}`, { signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS) })
    return (await r.json()) as KyberAnswer
  } catch {
    return null
  }
}

const routeOk = (j: KyberAnswer | null) => j?.code === 0 && !!j.data?.routeSummary && BigInt(j.data.routeSummary.amountOut ?? 0) > 0n

/**
 * Why there is no route, in words: KyberSwap answers "route not found" both for a pair without liquidity and for an
 * amount too small to route, so a route for 10,000x the amount tells the two apart (one more request, only on failure).
 */
async function noRoute(d: PublicSwapDeps, j: KyberAnswer | null, tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<PublicSwapError> {
  if (!j || typeof j.code !== 'number') {
    return new PublicSwapError('The swap aggregator (KyberSwap) did not answer. Try again in a moment.', { reason: 'UNAVAILABLE' })
  }
  if (j.code === 4011) {
    return new PublicSwapError('This token is not supported by the swap aggregator (KyberSwap does not list it on Elysium), so there is no route for it.', { reason: 'TOKEN_NOT_SUPPORTED' })
  }
  if (j.code === 4009) {
    return new PublicSwapError('The amount is more than the aggregator can route in one swap. Try a smaller amount.', { reason: 'AMOUNT_TOO_LARGE' })
  }
  if (j.code === 4008 || j.code === 0) {
    const probe = await kyberGet(d, tokenIn, tokenOut, amountIn * 10_000n)
    if (routeOk(probe)) {
      return new PublicSwapError('The amount is too small to route: the swap would give nothing back. Try a larger amount.', { reason: 'AMOUNT_TOO_SMALL' })
    }
    return new PublicSwapError('No route for this pair right now: there is no liquidity for it on the DEXs the aggregator (KyberSwap) uses.', { reason: 'NO_LIQUIDITY' })
  }
  return new PublicSwapError(`The swap aggregator refused the quote (${String(j.message ?? j.code).slice(0, 80)}).`, { reason: 'UNAVAILABLE' })
}

// ---------------------------------------------------------------- on-chain routes (publicRoutes.ts)

/** the best on-chain route, null when the network has none, the RPC cannot eth_call, or nothing answers in time */
async function bestDexRoute(d: PublicSwapDeps, tokenIn: Address, tokenOut: Address, amountIn: bigint, whype: Address): Promise<PublicDexRoute | null> {
  const call = d.chain.call?.bind(d.chain)
  if (!d.venues || !call) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const routes = await Promise.race([
      quoteDexRoutes(call, d.venues, { tokenIn, tokenOut, amountIn, whype }),
      new Promise<PublicDexRoute[]>((resolve) => {
        timer = setTimeout(() => resolve([]), ROUTE_TIMEOUT_MS)
      }),
    ])
    return routes[0] ?? null
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** the routers a public swap may approve and send a routed swap to: KyberSwap's and the network's on-chain venues' */
function knownSpender(d: PublicSwapDeps, a: Address): boolean {
  return [getAddress(KYBER.router), ...(d.venues ? dexRouters(d.venues) : [])].some((r) => isAddressEqual(r, a))
}

type Receipt = { kind: 'ok' | 'short'; received: bigint } | { kind: 'reverted' | 'unavailable' }

/**
 * What the account really receives of an ERC-20 output: the swap simulated from the account (eth_simulateV1, the
 * exact approval first when `approve` names the spender), the account's balance of `tokenOut` read before and after.
 * The routers of the on-chain source check their minimum on the POOL's output, not on what the account receives (a
 * transfer-taxed or rebasing token pays less), so this is what decides whether such a route may be signed.
 */
async function simulateReceipt(
  d: PublicSwapDeps,
  o: { account: Address; tokenIn: Address; tokenOut: Address; amountIn: bigint; approve: Address | null; tx: { to: Address; data: Hex; value: bigint }; minOut: bigint },
): Promise<Receipt> {
  if (!d.chain.simulate) return { kind: 'unavailable' }
  const bal = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [o.account] })
  const calls = [
    { from: o.account, to: o.tokenOut, data: bal },
    ...(o.approve ? [{ from: o.account, to: o.tokenIn, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [o.approve, o.amountIn] }) }] : []),
    { from: o.account, to: o.tx.to, data: o.tx.data, value: o.tx.value },
    { from: o.account, to: o.tokenOut, data: bal },
  ]
  let timer: ReturnType<typeof setTimeout> | undefined
  let r: { ok: boolean; data: Hex }[] | null
  try {
    r = await Promise.race([
      d.chain.simulate(calls),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ROUTE_TIMEOUT_MS)
      }),
    ])
  } catch {
    r = null
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (!r || r.length !== calls.length) return { kind: 'unavailable' }
  if (!r[0].ok || !r[r.length - 1].ok) return { kind: 'unavailable' }
  if (!r.every((c) => c.ok)) return { kind: 'reverted' }
  try {
    const before = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: r[0].data })
    const after = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: r[r.length - 1].data })
    const received = after > before ? after - before : 0n
    return { kind: received >= o.minOut ? 'ok' : 'short', received }
  } catch {
    return { kind: 'unavailable' }
  }
}

const transferFeeError = () =>
  new PublicSwapError(
    'This token pays your address less than the pool gives (a fee on transfer, or a rebasing token): the on-chain route would deliver less than its minimum, so it is not used.',
    { reason: 'TRANSFER_FEE' },
  )

// ---------------------------------------------------------------- quote

/**
 * The quote a public swap shows (and that `executePublicSwap` keeps to): route, output, minimum, approval needed,
 * balances and the gas it needs. Route problems throw a PublicSwapError (no liquidity / amount too small / token not
 * supported / too large); a short balance or no HYPE for gas comes back as `problem` with the numbers.
 */
export async function quotePublicSwap(d: PublicSwapDeps, p: PublicSwapParams): Promise<PublicSwapQuote> {
  const account = getAddress(p.account)
  const tokenIn = tokenOf(p.tokenIn)
  const tokenOut = tokenOf(p.tokenOut)
  const whype = getAddress(d.whype)
  const slippageBps = p.slippageBps ?? PUBLIC_SWAP_SLIPPAGE_BPS
  if (!(slippageBps >= 0 && slippageBps <= 5_000)) throw new PublicSwapError('Bad slippage.', { reason: 'AMOUNT' })
  if (isAddressEqual(tokenIn, tokenOut)) throw new PublicSwapError('Pick two different tokens.', { reason: 'SAME_TOKEN' })
  if (p.amountIn <= 0n) throw new PublicSwapError('Enter an amount above 0.', { reason: 'AMOUNT' })
  const now = (d.now ?? Date.now)()

  const wrap = isNative(tokenIn) && isAddressEqual(tokenOut, whype)
  const unwrap = isAddressEqual(tokenIn, whype) && isNative(tokenOut)
  const [balance, nativeBalance, fee, routed, dexRoute] = await Promise.all([
    isNative(tokenIn)
      ? d.chain.nativeBalance(account)
      : d.chain.tokenBalance(tokenIn, account).catch(() => {
          throw new PublicSwapError('Could not read this token\'s balance: is it an ERC-20 token on Elysium? Try again if it is.', { reason: 'TOKEN_NOT_SUPPORTED' })
        }),
    d.chain.nativeBalance(account),
    feeOf(d.chain),
    wrap || unwrap ? Promise.resolve(null) : kyberGet(d, tokenIn, tokenOut, p.amountIn),
    wrap || unwrap ? Promise.resolve(null) : bestDexRoute(d, tokenIn, tokenOut, p.amountIn, whype),
  ])

  let kind: PublicSwapQuote['kind']
  let amountOut: bigint
  let minOut: bigint
  let route: string
  let target: Address
  let summary: unknown
  let dex: PublicDexRoute | undefined
  let swapGas: bigint
  const minOf = (out: bigint) => (out * BigInt(10_000 - slippageBps)) / 10_000n
  if (wrap || unwrap) {
    kind = wrap ? 'wrap' : 'unwrap'
    amountOut = minOut = p.amountIn
    route = wrap ? 'Wrap HYPE → WHYPE (1:1)' : 'Unwrap WHYPE → HYPE (1:1)'
    target = whype
    swapGas = PUBLIC_SWAP_GAS.wrap
  } else {
    // KyberSwap's route counts only through the known MetaAggregationRouterV2 (its calldata is decoded and checked
    // before signing); another router named is a refusal of that source, not of the swap
    const kyberData = routeOk(routed) ? routed!.data : null
    const kyberRouterOk = !!kyberData && isAddress(String(kyberData.routerAddress)) && isAddressEqual(getAddress(kyberData.routerAddress), KYBER.router as Address)
    const kyberOut = kyberData && kyberRouterOk ? BigInt(kyberData.routeSummary.amountOut) : 0n
    // HYPE out: the higher minimum out wins (the same slippage on both: the higher output), a tie stays with KyberSwap;
    // unwrapWETH9(min, account) checks what the account gets. An ERC-20 out: the on-chain routers check the POOL's
    // output, not the account's receipt (KyberSwap's router checks the receiver's balance), so the on-chain route is
    // used only when KyberSwap has no route, and only once a simulation from the account shows it receives the minimum.
    const nativeOut = isNative(tokenOut)
    let dexUsable = !!dexRoute && !!d.venues && (nativeOut ? minOf(dexRoute.amountOut) > minOf(kyberOut) : kyberOut === 0n)
    let dexShort = false
    if (dexUsable && !nativeOut && balance >= p.amountIn) {
      // (a balance too short to simulate: the quote shows BALANCE; the click simulates again before signing)
      const min = minOf(dexRoute!.amountOut)
      const t = dexTarget(d.venues!, dexRoute!)
      const tx = buildDexSwap(d.venues!, dexRoute!, { account, tokenIn, tokenOut, amountIn: p.amountIn, minOut: min, deadline: BigInt(Math.floor(now / 1000) + 600), whype })
      const r = await simulateReceipt(d, { account, tokenIn, tokenOut, amountIn: p.amountIn, approve: isNative(tokenIn) ? null : t, tx, minOut: min })
      if (r.kind !== 'ok') {
        dexUsable = false
        dexShort = r.kind === 'short'
      }
    }
    if (dexUsable && dexRoute && d.venues) {
      kind = 'dex'
      dex = dexRoute
      amountOut = dexRoute.amountOut
      route = dexLabel(dexRoute)
      target = dexTarget(d.venues, dexRoute)
      const g = dexGasGuess(dexRoute, isNative(tokenOut))
      swapGas = g + g / 4n + PUBLIC_SWAP_GAS.swapExtra
    } else if (kyberOut > 0n) {
      const data = kyberData!
      kind = 'kyber'
      summary = data.routeSummary
      amountOut = kyberOut
      const sources = new Set<string>()
      for (const path of data.routeSummary.route ?? []) for (const hop of path ?? []) if (hop?.exchange) sources.add(String(hop.exchange))
      route = `KyberSwap (${[...sources].join(', ') || 'aggregated'})`
      target = getAddress(KYBER.router)
      const g = BigInt(Math.max(0, Math.floor(Number(data.routeSummary.gas ?? 0)))) || PUBLIC_SWAP_GAS.swapDefault
      swapGas = g + g / 4n + PUBLIC_SWAP_GAS.swapExtra
    } else {
      // no source has a route: KyberSwap's reasons, as before
      if (dexShort) throw transferFeeError()
      if (kyberData && !kyberRouterOk) throw new PublicSwapError('The aggregator named an unknown router: refused.', { reason: 'UNAVAILABLE' })
      throw await noRoute(d, routed, tokenIn, tokenOut, p.amountIn)
    }
    minOut = minOf(amountOut)
  }

  const needsApproval = (kind === 'kyber' || kind === 'dex') && !isNative(tokenIn) ? (await d.chain.allowance(tokenIn, account, target)) < p.amountIn : false
  const gasCostWei = ((needsApproval ? PUBLIC_SWAP_GAS.approve : 0n) + swapGas) * fee
  let problem: PublicSwapQuote['problem'] = null
  if (balance < p.amountIn) {
    problem = { reason: 'BALANCE', message: 'More than this public address holds.' }
  } else {
    const need = gasCostWei + (isNative(tokenIn) ? p.amountIn : 0n)
    if (nativeBalance < need) {
      const e = noGasError(gasCostWei, nativeBalance, isNative(tokenIn) ? { plusAmount: p.amountIn } : {})
      problem = { reason: 'NO_GAS', message: e.message, needWei: gasCostWei.toString() }
    }
  }
  return {
    kind, account, tokenIn, tokenOut, amountIn: p.amountIn, amountOut, minOut, slippageBps, route, target, needsApproval, balance, nativeBalance,
    gasCostWei, problem, quotedAt: now, ...(summary !== undefined ? { summary } : {}), ...(dex ? { dex } : {}),
  }
}

// ---------------------------------------------------------------- build

export interface PublicSwapTx {
  to: Address
  data: Hex
  value: bigint
  /** the on-chain minimum this transaction enforces */
  minOut: bigint
  amountOut: bigint
}

/**
 * The swap transaction for `q`, keeping to `minOut` (the minimum the user saw; default q.minOut). KyberSwap builds the
 * calldata of its routes, the wallet builds an on-chain route's; either is checked here before it is returned (router,
 * recipient, tokens, amount, no fee, minimum, native value).
 */
export async function buildPublicSwap(d: PublicSwapDeps, q: PublicSwapQuote, o: { minOut?: bigint; deadlineSec?: number } = {}): Promise<PublicSwapTx> {
  const minOut = o.minOut ?? q.minOut
  if (q.kind === 'wrap') return { to: q.target, data: encodeFunctionData({ abi: whypeAbi, functionName: 'deposit' }), value: q.amountIn, minOut: q.amountIn, amountOut: q.amountIn }
  if (q.kind === 'unwrap') return { to: q.target, data: encodeFunctionData({ abi: whypeAbi, functionName: 'withdraw', args: [q.amountIn] }), value: 0n, minOut: q.amountIn, amountOut: q.amountIn }
  if (q.amountOut < minOut) throw priceMoved()
  if (q.kind === 'dex') return buildDex(d, q, minOut, o.deadlineSec)
  if (q.kind !== 'kyber') throw new PublicSwapError('Unknown swap kind: refused.', { reason: 'UNAVAILABLE' })
  if (!isAddressEqual(getAddress(q.target), KYBER.router as Address)) throw new PublicSwapError('The quote names an unknown router: refused.', { reason: 'UNAVAILABLE' })
  // the slippage left between the quote's output and the minimum shown, less a little headroom for the build's own
  // amount: KyberSwap's on-chain minimum then lands at or above the shown minimum
  const room = Number(((q.amountOut - minOut) * 10_000n) / q.amountOut) - BUILD_HEADROOM_BPS
  if (room < 1) throw priceMoved()
  const tolerance = Math.min(room, q.slippageBps)
  const f = d.fetch ?? fetch
  const deadline = Math.floor((d.now ?? Date.now)() / 1000) + (o.deadlineSec ?? 600)
  let j: KyberAnswer
  try {
    const r = await f(`${kyberBase(d.quoteProxyUrl)}/route/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ routeSummary: q.summary, sender: q.account, recipient: q.account, slippageTolerance: tolerance, deadline }),
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    })
    j = (await r.json()) as KyberAnswer
  } catch {
    throw new PublicSwapError('The swap aggregator (KyberSwap) did not answer. Try again in a moment.', { reason: 'UNAVAILABLE' })
  }
  if (j.code !== 0 || !j.data?.data) {
    // a stale route (pools moved) is refused by the build: a new quote fixes it
    throw new PublicSwapError(`The aggregator could not build this swap (${String(j.message ?? j.code).slice(0, 80)}). Get a new quote and try again.`, { reason: 'PRICE_MOVED' })
  }
  const b = j.data
  if (!isAddress(String(b.routerAddress)) || !isAddressEqual(getAddress(b.routerAddress), q.target)) {
    throw new PublicSwapError('The aggregator built the swap for an unknown router: refused.', { reason: 'UNAVAILABLE' })
  }
  const value = BigInt(b.transactionValue ?? '0')
  const wantValue = isNative(q.tokenIn) ? q.amountIn : 0n
  if (value !== wantValue) throw new PublicSwapError('The aggregator built the swap with a different HYPE value: refused.', { reason: 'UNAVAILABLE' })
  const data = b.data as Hex
  let desc: { srcToken: Address; dstToken: Address; dstReceiver: Address; amount: bigint; minReturnAmount: bigint; feeReceivers: readonly Address[]; feeAmounts: readonly bigint[] }
  try {
    const dec = decodeFunctionData({ abi: kyberRouterAbi, data })
    desc = (dec.functionName === 'swap' ? dec.args[0].desc : dec.args[1]) as typeof desc
  } catch {
    throw new PublicSwapError('The aggregator returned calldata that could not be checked: refused.', { reason: 'UNAVAILABLE' })
  }
  if (!isAddressEqual(desc.dstReceiver, q.account)) throw new PublicSwapError(`The built swap pays ${desc.dstReceiver}, not this address: refused.`, { reason: 'UNAVAILABLE' })
  if (!isAddressEqual(desc.srcToken, q.tokenIn) || !isAddressEqual(desc.dstToken, q.tokenOut)) {
    throw new PublicSwapError('The built swap trades other tokens than the quote: refused.', { reason: 'UNAVAILABLE' })
  }
  if (desc.feeReceivers.length || desc.feeAmounts.length) throw new PublicSwapError('The built swap takes a fee nobody agreed to: refused.', { reason: 'UNAVAILABLE' })
  if (desc.amount !== q.amountIn) throw new PublicSwapError('The built swap spends another amount than the quote: refused.', { reason: 'UNAVAILABLE' })
  if (desc.minReturnAmount < minOut) throw priceMoved()
  return { to: q.target, data, value, minOut: desc.minReturnAmount, amountOut: BigInt(b.amountOut ?? q.amountOut) }
}

const priceMoved = () => new PublicSwapError('The price moved since the quote: check the new numbers and swap again.', { reason: 'PRICE_MOVED' })

/**
 * An on-chain route's transaction: built here from the route (publicRoutes.ts), then checked from its calldata alone
 * (checkDexSwap) before it is returned to be signed. Its on-chain minimum: the minimum the user saw, or the fresh
 * quote's own minimum when that is higher (as KyberSwap's build does).
 */
function buildDex(d: PublicSwapDeps, q: PublicSwapQuote, shownMin: bigint, deadlineSec = 600): PublicSwapTx {
  if (!d.venues || !q.dex) throw new PublicSwapError('This network has no on-chain route: refused.', { reason: 'UNAVAILABLE' })
  const target = getAddress(q.target)
  if (!knownSpender(d, target) || !isAddressEqual(target, dexTarget(d.venues, q.dex))) {
    throw new PublicSwapError('The on-chain route names an unknown router: refused.', { reason: 'UNAVAILABLE' })
  }
  const minOut = shownMin > q.minOut ? shownMin : q.minOut
  const nowMs = (d.now ?? Date.now)()
  const nowSec = Math.floor(nowMs / 1000)
  const req = { account: getAddress(q.account), tokenIn: getAddress(q.tokenIn), tokenOut: getAddress(q.tokenOut), amountIn: q.amountIn, minOut, whype: getAddress(d.whype) }
  const tx = buildDexSwap(d.venues, q.dex, { ...req, deadline: BigInt(nowSec + deadlineSec) })
  try {
    checkDexSwap(d.venues, tx, { ...req, target, nowSec })
  } catch (e) {
    if (e instanceof DexCheckError) throw new PublicSwapError(e.message, { reason: e.reason })
    throw e
  }
  return { ...tx, minOut, amountOut: q.amountOut }
}

// ---------------------------------------------------------------- execute

/**
 * Run a public swap from the account: a fresh quote of the same swap (the shown one may be old), refused when it no
 * longer reaches the minimum the user saw (`minOut`); the swap transaction built and checked; the exact-amount
 * approval to its router when the allowance is short (mined first); then the swap. Nothing is signed while the
 * balance or the gas is short, or when the build is refused.
 */
export async function executePublicSwap(
  d: PublicSwapDeps & { send: PublicSwapSend },
  p: PublicSwapParams & { minOut?: bigint; expect?: PublicRouteExpect },
): Promise<PublicSwapResult> {
  const q = await quotePublicSwap(d, p)
  if (q.problem) throw new PublicSwapError(q.problem.message, { reason: q.problem.reason, ...(q.problem.needWei ? { needWei: q.problem.needWei } : {}) })
  // the route the user saw (source and router = the approval's spender): a fresh quote that switched is not signed
  if (p.expect && (p.expect.kind !== q.kind || !isAddress(String(p.expect.target)) || !isAddressEqual(getAddress(p.expect.target), q.target))) {
    throw new PublicSwapError(`The route changed since the quote (now ${q.route}): review the swap again.`, { reason: 'ROUTE_CHANGED' })
  }
  const minOut = p.minOut ?? q.minOut
  if (q.amountOut < minOut) throw priceMoved()
  const fee = await feeOf(d.chain)

  const sendChecked = async (to: Address, data: Hex, value: bigint, guess: bigint) => {
    let est: bigint
    try {
      est = await d.chain.estimateGas({ from: q.account, to, data, value, maxFeePerGas: fee })
    } catch (e) {
      const m = String((e as { details?: string })?.details ?? (e as Error)?.message ?? e)
      if (/insufficient funds/i.test(m)) throw noGasError(guess * fee, await d.chain.nativeBalance(q.account), value ? { plusAmount: value } : {})
      throw new PublicSwapError('The swap would fail right now (the price moved or the route changed). Get a new quote and try again.', { reason: 'PRICE_MOVED' })
    }
    const gas = est + est / 4n
    const native = await d.chain.nativeBalance(q.account)
    if (native < gas * fee + value) throw noGasError(gas * fee, native, value ? { plusAmount: value } : {})
    const hash = await d.send({ to, data, value, gas, maxFeePerGas: fee, maxPriorityFeePerGas: 0n })
    return hash
  }

  // the swap is built and checked BEFORE anything is signed: a refused build leaves no approval behind
  const tx = await buildPublicSwap(d, q, { minOut })
  if (q.kind === 'dex' && !isNative(q.tokenOut)) {
    // an ERC-20 out of an on-chain route: what the account receives must reach the minimum shown (see simulateReceipt)
    const r = await simulateReceipt(d, { account: q.account, tokenIn: q.tokenIn, tokenOut: q.tokenOut, amountIn: q.amountIn, approve: q.needsApproval ? q.target : null, tx, minOut })
    if (r.kind === 'short') throw transferFeeError()
    if (r.kind === 'reverted') throw new PublicSwapError('The swap would fail right now (the price moved or the route changed). Get a new quote and try again.', { reason: 'PRICE_MOVED' })
    if (r.kind === 'unavailable') {
      throw new PublicSwapError('Could not check on the chain what this swap pays your address (no simulation available): an on-chain route with a token output is not used without that check. Try again in a moment.', { reason: 'UNAVAILABLE' })
    }
  }
  let approveHash: Hex | undefined
  if (q.needsApproval) {
    // the exact amount, never unlimited, and only to the (allowlisted) router the checked swap goes to
    if (!knownSpender(d, q.target) || !isAddressEqual(tx.to, q.target)) {
      throw new PublicSwapError('The quote names an unknown router to approve: refused.', { reason: 'UNAVAILABLE' })
    }
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [q.target, q.amountIn] })
    approveHash = await sendChecked(q.tokenIn, data, 0n, PUBLIC_SWAP_GAS.approve)
    if (!(await d.chain.waitSuccess(approveHash))) throw new PublicSwapError('The approval reverted: nothing was swapped.', { reason: 'REVERTED' })
  }
  const hash = await sendChecked(tx.to, tx.data, tx.value, PUBLIC_SWAP_GAS.swapDefault)
  if (!(await d.chain.waitSuccess(hash))) {
    throw new PublicSwapError(`The swap reverted (price moved below the minimum?): nothing was swapped${approveHash ? ', the approval stays' : ''}.`, { reason: 'REVERTED' })
  }
  return { hash, ...(approveHash ? { approveHash } : {}), amountIn: q.amountIn, amountOut: tx.amountOut, minOut: tx.minOut }
}

/** the wire form of a quote (bigints as decimal strings; the route summary stays in the wallet) */
export function publicQuoteToWire(q: PublicSwapQuote) {
  return {
    kind: q.kind, target: q.target, account: q.account, tokenIn: q.tokenIn, tokenOut: q.tokenOut, amountIn: q.amountIn.toString(), amountOut: q.amountOut.toString(),
    minOut: q.minOut.toString(), slippageBps: q.slippageBps, route: q.route, needsApproval: q.needsApproval, balance: q.balance.toString(),
    nativeBalance: q.nativeBalance.toString(), gasCostWei: q.gasCostWei.toString(), problem: q.problem, quotedAt: q.quotedAt,
  }
}
export type PublicSwapQuoteWire = ReturnType<typeof publicQuoteToWire>
