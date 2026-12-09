/**
 * The second route source of public swaps (publicRoutes.ts): on-chain DEX routes next to KyberSwap, the selection
 * (higher minimum out, the other source when one fails, KyberSwap's no-route reasons when both fail), the built
 * transactions, and the pre-signing check refusing tampered calldata / quotes. Mocked chain (eth_call answers by
 * contract) and mocked KyberSwap proxy; nothing here touches a network.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KYBER, kyberRouterAbi, launchRouterAbi, MemoryStore, MONTRA_ROUTE_QUOTER_ADDRESS, montraRouteQuoterAbi, ramsesRouterAbi, hypePoolKey } from '@sotto/client'
import { SiteConnect } from '../src/siteConnect'
import type { NetworkConfig } from '../src/networkTypes'
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, erc20Abi, getAddress, parseAbi, type Address, type Hex } from 'viem'

import { buildPublicSwap, executePublicSwap, NATIVE_TOKEN, PublicSwapError, quotePublicSwap, type PublicSwapChain, type PublicSwapDeps, type PublicSwapQuote } from '../src/publicSwap'
import { buildDexSwap, checkDexSwap, DexCheckError, ELYSIUM_PUBLIC_VENUES as V, publicDexVenues, quoteDexRoutes, ramsesSwapAbi, swapRouter02Abi, type PublicDexRoute } from '../src/publicRoutes'

const ACCOUNT = getAddress('0x00000000000000000000000000000000000a11ce')
const OTHER = getAddress('0x000000000000000000000000000000000000bad0')
const WHYPE = getAddress('0xbA876237B0F021A6c6D852d6c26E107997cC5E81')
const USDC = getAddress('0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65')
const KNTQ = getAddress('0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0')
const MEME = getAddress('0xbb5629257e6a28fe3dbd8f9eb032129fe238d7b6')
const KROUTER = getAddress(KYBER.router)
const PROXY = 'https://keeper.test'
const GP = 500_000_000n
const E18 = 10n ** 18n
const NOW = 1_800_000_000_000
const NOW_SEC = NOW / 1000

const quoterAbi = parseAbi(['function quoteAllTiers(address tokenIn, address tokenOut, uint256 amountIn) returns (uint24[4] fees, uint256[4] amounts)'])

// ---------------------------------------------------------------- mocks

/** on-chain quote answers: Uniswap tiers per (a, b), Ramses direct pool per token, Montra per launch; undefined = revert */
interface Pools {
  uni?: (a: Address, b: Address, amt: bigint) => bigint[] | undefined
  ramses?: (token: Address, buy: boolean, amt: bigint) => { ts: number; out: bigint } | undefined
  montra?: (token: Address, buy: boolean, amt: bigint) => bigint | undefined
}

type SimMode = 'ok' | 'throws' | 'reverts' | 'short'
function chainWith(o: { pools?: Pools; native?: bigint; tokens?: Record<string, bigint>; allowance?: bigint; estimate?: (tx: any) => bigint; callThrows?: boolean; received?: bigint; simulate?: SimMode | 'none'; seq?: SimMode[] }) {
  const st = { native: o.native ?? 10n * E18, allowance: o.allowance ?? 0n }
  const log = { sent: [] as any[], calls: [] as any[], allowanceSpender: [] as Address[], simulations: [] as { from: Address; to: Address; data: Hex; value?: bigint }[][] }
  const p = o.pools ?? {}
  const c: PublicSwapChain = {
    nativeBalance: async () => st.native,
    tokenBalance: async (t) => {
      const v = o.tokens?.[getAddress(t)]
      if (v === undefined) throw new Error('execution reverted')
      return v
    },
    allowance: async (_t, _o, spender) => {
      log.allowanceSpender.push(spender)
      return st.allowance
    },
    gasPrice: async () => GP,
    estimateGas: async (tx) => (o.estimate ? o.estimate(tx) : 150_000n),
    waitSuccess: async () => true,
    call: async (req) => {
      log.calls.push(req)
      if (o.callThrows) throw new Error('RPC down')
      const to = getAddress(req.to)
      if (to === V.uniswapV3Quoter) {
        const [a, b, amt] = decodeFunctionData({ abi: quoterAbi, data: req.data }).args
        const out = p.uni?.(a, b, amt)
        if (!out) throw new Error('execution reverted')
        return encodeFunctionResult({ abi: quoterAbi, functionName: 'quoteAllTiers', result: [[100, 500, 3000, 10_000], out as [bigint, bigint, bigint, bigint]] })
      }
      if (to === getAddress(MONTRA_ROUTE_QUOTER_ADDRESS)) {
        assert.ok(req.stateOverride?.length, 'the route quoter is injected by state override')
        const [, token, buy, amt] = decodeFunctionData({ abi: montraRouteQuoterAbi, data: req.data }).args
        const r = p.ramses?.(token, buy, amt) ?? { ts: 0, out: 0n }
        const zero = '0x0000000000000000000000000000000000000000' as Address
        return encodeFunctionResult({
          abi: montraRouteQuoterAbi, functionName: 'quote',
          result: [{ key: { currency0: zero, currency1: zero, fee: 0, tickSpacing: 0, hooks: zero }, quote: zero, tickSpacing: 0, mid: 0n, out: 0n }, r.ts, r.out],
        })
      }
      if (to === V.montraLaunchRouter) {
        const d = decodeFunctionData({ abi: launchRouterAbi, data: req.data })
        assert.equal(d.functionName, 'quoteExactIn')
        const [key, buy, amt] = d.args as unknown as [{ currency1: Address; hooks: Address }, boolean, bigint]
        assert.equal(getAddress(key.hooks), V.montraHook)
        const out = p.montra?.(getAddress(key.currency1), buy, amt)
        if (out === undefined) throw new Error('execution reverted')
        return encodeFunctionResult({ abi: launchRouterAbi, functionName: 'quoteExactIn', result: out })
      }
      throw new Error(`unexpected eth_call to ${to}`)
    },
    // eth_simulateV1 [balanceOf, (approve), swap, balanceOf]: the account receives `received` (default: plenty, an
    // honest token); a taxed token is a small `received`. `seq`: the mode of the n-th simulation (default `simulate`)
    ...(o.simulate === 'none'
      ? {}
      : {
          simulate: async (calls: { from: Address; to: Address; data: Hex; value?: bigint }[]) => {
            const mode = o.seq?.[log.simulations.length] ?? o.simulate ?? 'ok'
            log.simulations.push(calls)
            if (mode === 'throws') throw new Error('the method eth_simulateV1 does not exist')
            const got = mode === 'short' ? 1n : (o.received ?? 10n ** 30n)
            const bal = (v: bigint) => encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: v })
            return calls.map((_, i) =>
              i === 0 ? { ok: true, data: bal(5n) }
                : i === calls.length - 1 ? { ok: true, data: bal(5n + got) }
                  : { ok: !(mode === 'reverts' && i === calls.length - 2), data: '0x' as Hex })
          },
        }),
  }
  const send = async (tx: any) => {
    log.sent.push(tx)
    if (tx.data.startsWith('0x095ea7b3')) st.allowance = decodeFunctionData({ abi: erc20Abi, data: tx.data }).args[1] as bigint
    return `0x${String(log.sent.length).padStart(64, '0')}` as Hex
  }
  return { c, send, log }
}

/** KyberSwap proxy: `out(amountIn)` as its route (null = no answer, a number = that error code) */
function kyber(out: (amt: bigint) => bigint | null | number = (a) => a * 2n) {
  const calls: string[] = []
  const f = (async (input: string, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    if (url.startsWith(`${PROXY}/v1/swap/kyber/routes?`)) {
      const q = new URL(url).searchParams
      const r = out(BigInt(q.get('amountIn')!))
      if (r === null) throw new TypeError('fetch failed')
      if (typeof r === 'number') return new Response(JSON.stringify({ code: r, message: 'route not found' }), { status: 400 })
      return new Response(JSON.stringify({
        code: 0, data: { routerAddress: KROUTER, routeSummary: { tokenIn: q.get('tokenIn'), tokenOut: q.get('tokenOut'), amountIn: q.get('amountIn'), amountOut: r.toString(), gas: '200000', route: [[{ exchange: 'ramses-v3' }]] } },
      }))
    }
    if (url === `${PROXY}/v1/swap/kyber/route/build`) {
      const b = JSON.parse(String(init?.body))
      const s = b.routeSummary
      const min = (BigInt(s.amountOut) * BigInt(10_000 - b.slippageTolerance)) / 10_000n
      return new Response(JSON.stringify({
        code: 0,
        data: {
          amountOut: s.amountOut, routerAddress: KROUTER, transactionValue: getAddress(s.tokenIn) === NATIVE_TOKEN ? s.amountIn : '0',
          data: encodeFunctionData({
            abi: kyberRouterAbi, functionName: 'swap',
            args: [{ callTarget: OTHER, approveTarget: OTHER, targetData: '0x', clientData: '0x', desc: { srcToken: getAddress(s.tokenIn), dstToken: getAddress(s.tokenOut), srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: getAddress(b.recipient), amount: BigInt(s.amountIn), minReturnAmount: min, flags: 0n, permit: '0x' } }],
          }),
        },
      }))
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as unknown as typeof fetch
  return { f, calls }
}

const deps = (c: PublicSwapChain, f: typeof fetch, venues = true): PublicSwapDeps => ({ chain: c, whype: WHYPE, quoteProxyUrl: PROXY, fetch: f, now: () => NOW, ...(venues ? { venues: V } : {}) })

const rejectsWith = (reason: string, re?: RegExp) => (e: unknown) => {
  assert.ok(e instanceof PublicSwapError, `not a PublicSwapError: ${String(e)}`)
  assert.equal(e.data.reason, reason, e.message)
  if (re) assert.match(e.message, re)
  return true
}

/** Uniswap v3: only the 0.05% pool of USDC <-> WHYPE, `rate` x the amount */
const uniUsdc = (rate: bigint) => (a: Address, b: Address, amt: bigint) =>
  (a === USDC && b === WHYPE) || (a === WHYPE && b === USDC) ? [0n, amt * rate, 0n, 0n] : undefined

// ---------------------------------------------------------------- selection

test('venues: only Elysium mainnet has the on-chain source; addresses are the checked ones', () => {
  assert.equal(publicDexVenues(99901), V)
  assert.equal(publicDexVenues(998), undefined)
  assert.equal(publicDexVenues(undefined), undefined)
  assert.equal(V.uniswapV3Router, getAddress('0x2d01411773c8C24805306E89A41F7855C3c4Fe65'))
  assert.equal(V.ramsesRouter, getAddress('0x0B4478e810D48B5882D4019D435A2f864Bab4F39'))
  assert.equal(V.montraLaunchRouter, getAddress('0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157'))
})

test('ERC-20 out, KyberSwap without a route: the on-chain route is chosen once a simulation from the account shows the receipt, exact approval to its router only', async () => {
  const k = kyber(() => 4008)
  const ch = chainWith({ pools: { uni: uniUsdc(3n) }, tokens: { [USDC]: 5_000_000n }, allowance: 0n })
  const q = await quotePublicSwap(deps(ch.c, k.f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(q.kind, 'dex')
  assert.equal(q.route, 'Uniswap v3 (0.05% pool, on-chain route)')
  assert.equal(q.target, V.uniswapV3Router)
  assert.equal(q.amountOut, 3_000_000n)
  assert.equal(q.minOut, 2_910_000n)
  assert.equal(q.needsApproval, true)
  assert.deepEqual(ch.log.allowanceSpender, [V.uniswapV3Router])
  // the on-chain quotes never carry the account
  for (const c of ch.log.calls) assert.ok(!c.data.toLowerCase().includes(ACCOUNT.slice(2).toLowerCase()))
  // the receipt simulation: from the account, [WHYPE.balanceOf, USDC.approve(router, exact), the swap, WHYPE.balanceOf]
  assert.equal(ch.log.simulations.length, 1)
  const sim = ch.log.simulations[0]
  assert.deepEqual(sim.map((c) => [c.from, getAddress(c.to)]), [[ACCOUNT, WHYPE], [ACCOUNT, USDC], [ACCOUNT, V.uniswapV3Router], [ACCOUNT, WHYPE]])
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: sim[1].data }).args, [V.uniswapV3Router, 1_000_000n])

  const r = await executePublicSwap({ ...deps(ch.c, k.f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n, minOut: q.minOut })
  const [approve, swap] = ch.log.sent
  assert.equal(approve.to, USDC)
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: approve.data }).args, [V.uniswapV3Router, 1_000_000n])
  assert.equal(swap.to, V.uniswapV3Router)
  assert.equal(swap.value, 0n)
  const m = decodeFunctionData({ abi: swapRouter02Abi, data: swap.data })
  assert.equal(m.functionName, 'multicall')
  const [deadline, inner] = m.args as readonly [bigint, readonly Hex[]]
  assert.equal(deadline, BigInt(NOW_SEC + 600))
  assert.equal(inner.length, 1)
  const s = decodeFunctionData({ abi: swapRouter02Abi, data: inner[0] })
  assert.equal(s.functionName, 'exactInput')
  const p = s.args[0] as { path: Hex; recipient: Address; amountIn: bigint; amountOutMinimum: bigint }
  assert.equal(p.recipient, ACCOUNT)
  assert.equal(p.amountIn, 1_000_000n)
  assert.equal(p.amountOutMinimum, 2_910_000n)
  assert.equal(p.path.toLowerCase(), `0x${USDC.slice(2)}0001f4${WHYPE.slice(2)}`.toLowerCase())
  assert.equal(r.minOut, 2_910_000n)
})

test('KyberSwap gives more (or the same): KyberSwap is chosen, as before', async () => {
  const ch = chainWith({ pools: { uni: uniUsdc(2n) }, tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n })
  const tie = await quotePublicSwap(deps(ch.c, kyber((a) => a * 2n).f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(tie.kind, 'kyber')
  const more = await quotePublicSwap(deps(ch.c, kyber((a) => a * 5n).f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(more.kind, 'kyber')
  assert.equal(more.target, KROUTER)
  assert.equal(more.route, 'KyberSwap (ramses-v3)')
})

test('KyberSwap has no route / no answer / an unknown router: the on-chain route is used', async () => {
  const ch = chainWith({ pools: { uni: uniUsdc(2n) }, tokens: { [USDC]: 5_000_000n } })
  const p = { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n } as const
  assert.equal((await quotePublicSwap(deps(ch.c, kyber(() => 4008).f), p)).kind, 'dex')
  assert.equal((await quotePublicSwap(deps(ch.c, kyber(() => 4011).f), p)).kind, 'dex')
  assert.equal((await quotePublicSwap(deps(ch.c, kyber(() => null).f), p)).kind, 'dex')
  const odd = (async (url: string) => new Response(JSON.stringify({ code: 0, data: { routerAddress: OTHER, routeSummary: { amountOut: '99999999', route: [] } } }))) as unknown as typeof fetch
  const q = await quotePublicSwap(deps(ch.c, odd), p)
  assert.equal(q.kind, 'dex', 'a route through an unknown router never wins, however high')
  assert.equal(q.target, V.uniswapV3Router)
})

test('the on-chain source fails (RPC error / no pools / no venues): KyberSwap as before', async () => {
  const p = { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n } as const
  const down = chainWith({ callThrows: true, tokens: { [USDC]: 5_000_000n } })
  assert.equal((await quotePublicSwap(deps(down.c, kyber().f), p)).kind, 'kyber')
  const empty = chainWith({ pools: {}, tokens: { [USDC]: 5_000_000n } })
  assert.equal((await quotePublicSwap(deps(empty.c, kyber().f), p)).kind, 'kyber')
  const none = chainWith({ pools: { uni: uniUsdc(9n) }, tokens: { [USDC]: 5_000_000n } })
  assert.equal((await quotePublicSwap(deps(none.c, kyber().f, false), p)).kind, 'kyber')
  assert.equal(none.log.calls.length, 0, 'no venues: no on-chain quote at all')
})

test('both sources have no route: KyberSwap\'s clear reasons stay', async () => {
  const ch = chainWith({ pools: {}, tokens: { [USDC]: 10n ** 30n } })
  const p = { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1n } as const
  await assert.rejects(quotePublicSwap(deps(ch.c, kyber(() => 4008).f), p), rejectsWith('NO_LIQUIDITY', /no liquidity/))
  await assert.rejects(quotePublicSwap(deps(ch.c, kyber((a) => (a < 10_000n ? 4008 : a)).f), p), rejectsWith('AMOUNT_TOO_SMALL', /too small/))
  await assert.rejects(quotePublicSwap(deps(ch.c, kyber(() => 4011).f), p), rejectsWith('TOKEN_NOT_SUPPORTED', /not supported/))
  await assert.rejects(quotePublicSwap(deps(ch.c, kyber(() => 4009).f), p), rejectsWith('AMOUNT_TOO_LARGE'))
  await assert.rejects(quotePublicSwap(deps(ch.c, kyber(() => null).f), p), rejectsWith('UNAVAILABLE', /did not answer/))
  const odd = (async () => new Response(JSON.stringify({ code: 0, data: { routerAddress: OTHER, routeSummary: { amountOut: '5', route: [] } } }))) as unknown as typeof fetch
  await assert.rejects(quotePublicSwap(deps(ch.c, odd), p), rejectsWith('UNAVAILABLE', /unknown router/))
})

// ---------------------------------------------------------------- venues and HYPE

test('HYPE in through Ramses v3: value = amount, the router wraps it, refundETH after the swap, no approval', async () => {
  const ch = chainWith({ native: 5n * E18, pools: { ramses: (t, buy, amt) => (t === USDC && buy ? { ts: 50, out: (amt * 63n) / 10n ** 12n } : undefined) } })
  const q = await quotePublicSwap(deps(ch.c, kyber(() => 4008).f), { account: ACCOUNT, tokenIn: 'native', tokenOut: USDC, amountIn: E18 })
  assert.equal(q.kind, 'dex')
  assert.equal(q.route, 'Ramses v3 (tick spacing 50, on-chain route)')
  assert.equal(q.needsApproval, false)
  await executePublicSwap({ ...deps(ch.c, kyber(() => 4008).f), send: ch.send }, { account: ACCOUNT, tokenIn: 'native', tokenOut: USDC, amountIn: E18 })
  assert.equal(ch.log.sent.length, 1)
  const tx = ch.log.sent[0]
  assert.equal(tx.to, V.ramsesRouter)
  assert.equal(tx.value, E18)
  const inner = decodeFunctionData({ abi: ramsesSwapAbi, data: tx.data }).args[0] as readonly Hex[]
  assert.equal(inner.length, 2)
  const s = decodeFunctionData({ abi: ramsesRouterAbi, data: inner[0] }).args[0]
  assert.equal(s.tokenIn, WHYPE)
  assert.equal(s.tokenOut, USDC)
  assert.equal(s.recipient, ACCOUNT)
  assert.equal(s.tickSpacing, 50)
  assert.equal(decodeFunctionData({ abi: ramsesSwapAbi, data: inner[1] }).functionName, 'refundETH')
})

test('HYPE out through Uniswap v3: the router receives WHYPE and unwrapWETH9 pays the account the minimum', async () => {
  const ch = chainWith({ pools: { uni: uniUsdc(10n ** 12n / 63n) }, tokens: { [USDC]: 100_000_000n }, allowance: 100_000_000n })
  const q = await quotePublicSwap(deps(ch.c, kyber(() => 4008).f), { account: ACCOUNT, tokenIn: USDC, tokenOut: 'native', amountIn: 63_000_000n })
  assert.equal(q.kind, 'dex')
  const tx = await buildPublicSwap(deps(ch.c, kyber().f), q)
  assert.equal(tx.value, 0n)
  const [, inner] = decodeFunctionData({ abi: swapRouter02Abi, data: tx.data }).args as readonly [bigint, readonly Hex[]]
  const s = decodeFunctionData({ abi: swapRouter02Abi, data: inner[0] }).args[0] as { recipient: Address; amountOutMinimum: bigint }
  assert.equal(s.recipient, V.uniswapV3Router)
  const u = decodeFunctionData({ abi: swapRouter02Abi, data: inner[1] })
  assert.equal(u.functionName, 'unwrapWETH9')
  assert.deepEqual(u.args, [q.minOut, ACCOUNT])
  assert.equal(s.amountOutMinimum, q.minOut)
})

test('Montra launch: HYPE buy with value, sell with an exact approval to the LaunchRouter; WHYPE (ERC-20) is not a Montra side', async () => {
  const pools: Pools = { montra: (t, buy, amt) => (t === MEME ? (buy ? amt * 1000n : amt / 1000n) : undefined) }
  const ch = chainWith({ native: 5n * E18, pools, tokens: { [MEME]: 10n ** 24n, [WHYPE]: 10n * E18 }, allowance: 0n })
  const k = kyber(() => 4008)
  const buy = await quotePublicSwap(deps(ch.c, k.f), { account: ACCOUNT, tokenIn: 'native', tokenOut: MEME, amountIn: E18 })
  assert.equal(buy.kind, 'dex')
  assert.equal(buy.route, 'Montra (launch pool buy, on-chain route)')
  const btx = await buildPublicSwap(deps(ch.c, k.f), buy)
  assert.equal(btx.to, V.montraLaunchRouter)
  assert.equal(btx.value, E18)
  const b = decodeFunctionData({ abi: launchRouterAbi, data: btx.data }).args[0] as any
  assert.deepEqual({ ...b.key, fee: Number(b.key.fee), tickSpacing: Number(b.key.tickSpacing) }, hypePoolKey(MEME, V.montraHook))
  assert.equal(b.zeroForOne, true)
  assert.equal(b.recipient, ACCOUNT)
  assert.equal(b.minAmountOut, buy.minOut)

  await executePublicSwap({ ...deps(ch.c, k.f), send: ch.send }, { account: ACCOUNT, tokenIn: MEME, tokenOut: 'native', amountIn: 2_000n * E18 })
  const [approve, sell] = ch.log.sent
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: approve.data }).args, [V.montraLaunchRouter, 2_000n * E18])
  assert.equal(approve.to, MEME)
  assert.equal(sell.to, V.montraLaunchRouter)
  assert.equal(sell.value, 0n)
  assert.equal((decodeFunctionData({ abi: launchRouterAbi, data: sell.data }).args[0] as any).zeroForOne, false)

  // WHYPE as an ERC-20 against a launch: no Montra quote at all (its pool is native HYPE)
  const before = ch.log.calls.length
  await assert.rejects(quotePublicSwap(deps(ch.c, k.f), { account: ACCOUNT, tokenIn: WHYPE, tokenOut: MEME, amountIn: E18 }), rejectsWith('NO_LIQUIDITY'))
  assert.ok(ch.log.calls.slice(before).every((c) => getAddress(c.to) !== V.montraLaunchRouter))
})

test('quoteDexRoutes: via WHYPE for two non-HYPE tokens, best first; no pools = []', async () => {
  const ch = chainWith({
    pools: {
      uni: (a, b, amt) => (a === USDC && b === KNTQ ? [0n, 0n, amt, 0n] : a === USDC && b === WHYPE ? [0n, amt * 10n ** 10n, 0n, 0n] : a === WHYPE && b === KNTQ ? [0n, 0n, 0n, amt * 300n] : undefined),
    },
  })
  const rs = await quoteDexRoutes(ch.c.call!, V, { tokenIn: USDC, tokenOut: KNTQ, amountIn: 1_000_000n, whype: WHYPE })
  assert.equal(rs.length, 2)
  assert.deepEqual(rs[0], { venue: 'uniswap-v3', tokens: [USDC, WHYPE, KNTQ], fees: [500, 10_000], amountOut: 1_000_000n * 10n ** 10n * 300n })
  assert.deepEqual(rs[1], { venue: 'uniswap-v3', tokens: [USDC, KNTQ], fees: [3000], amountOut: 1_000_000n })
  assert.deepEqual(await quoteDexRoutes(chainWith({}).c.call!, V, { tokenIn: USDC, tokenOut: KNTQ, amountIn: 1n, whype: WHYPE }), [])
})

// ---------------------------------------------------------------- the pre-signing check: tampered calldata

const req = { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n, minOut: 2_000_000n, whype: WHYPE }
const uniRoute: PublicDexRoute = { venue: 'uniswap-v3', tokens: [USDC, WHYPE], fees: [500], amountOut: 2_100_000n }
const ramRoute: PublicDexRoute = { venue: 'ramses-v3', tickSpacing: 50, amountOut: 2_100_000n }
const expectUni = { ...req, target: V.uniswapV3Router, nowSec: NOW_SEC }
const DL = BigInt(NOW_SEC + 600)

const uniTx = (o: Partial<{ to: Address; value: bigint; recipient: Address; amountIn: bigint; min: bigint; path: Hex; deadline: bigint; extra: Hex[] }> = {}) => {
  const swap = encodeFunctionData({
    abi: swapRouter02Abi, functionName: 'exactInput',
    args: [{ path: o.path ?? (`0x${USDC.slice(2)}0001f4${WHYPE.slice(2)}` as Hex), recipient: o.recipient ?? ACCOUNT, amountIn: o.amountIn ?? 1_000_000n, amountOutMinimum: o.min ?? 2_000_000n }],
  })
  return { to: o.to ?? V.uniswapV3Router, value: o.value ?? 0n, data: encodeFunctionData({ abi: swapRouter02Abi, functionName: 'multicall', args: [o.deadline ?? DL, [swap, ...(o.extra ?? [])]] }) }
}
const refused = (f: () => void, reason: 'UNAVAILABLE' | 'PRICE_MOVED', re: RegExp) =>
  assert.throws(f, (e: unknown) => e instanceof DexCheckError && e.reason === reason && re.test(e.message))

test('the honest builds pass the check (every venue, HYPE in and out)', () => {
  const ok = (r: PublicDexRoute, q: typeof req, target: Address) => {
    const tx = buildDexSwap(V, r, { ...q, deadline: DL })
    checkDexSwap(V, tx, { ...q, target, nowSec: NOW_SEC })
  }
  ok(uniRoute, req, V.uniswapV3Router)
  ok(ramRoute, req, V.ramsesRouter)
  ok({ venue: 'uniswap-v3', tokens: [WHYPE, USDC], fees: [500], amountOut: 9n }, { ...req, tokenIn: NATIVE_TOKEN, tokenOut: USDC, minOut: 5n }, V.uniswapV3Router)
  ok(ramRoute, { ...req, tokenOut: NATIVE_TOKEN }, V.ramsesRouter)
  ok({ venue: 'montra', token: MEME, buy: true, amountOut: 9n }, { ...req, tokenIn: NATIVE_TOKEN, tokenOut: MEME, minOut: 5n }, V.montraLaunchRouter)
  ok({ venue: 'montra', token: MEME, buy: false, amountOut: 9n }, { ...req, tokenIn: MEME, tokenOut: NATIVE_TOKEN, minOut: 5n }, V.montraLaunchRouter)
})

test('tampered on-chain calldata is refused: router, recipient, amount, minimum, fee / extra call, tokens, value, deadline', () => {
  const check = (tx: { to: Address; data: Hex; value: bigint }, e = expectUni) => () => checkDexSwap(V, tx, e)
  checkDexSwap(V, uniTx(), expectUni) // the untampered one passes
  const sweep = encodeFunctionData({ abi: parseAbi(['function sweepToken(address token, uint256 amountMinimum, address recipient)']), functionName: 'sweepToken', args: [WHYPE, 0n, OTHER] })
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [OTHER, 1n] })
  const cases: [string, () => void, 'UNAVAILABLE' | 'PRICE_MOVED', RegExp][] = [
    ['wrong router (unknown)', check(uniTx({ to: OTHER })), 'UNAVAILABLE', /unknown router/],
    ['wrong router (allowlisted, but not the quoted one)', check(uniTx({ to: V.ramsesRouter })), 'UNAVAILABLE', /another router/],
    ['wrong router (KyberSwap address)', check(uniTx({ to: KROUTER })), 'UNAVAILABLE', /unknown router/],
    ['wrong recipient', check(uniTx({ recipient: OTHER })), 'UNAVAILABLE', /pays 0x0+bad0, not this address/i],
    ['inflated amountIn', check(uniTx({ amountIn: 1_000_001n })), 'UNAVAILABLE', /another amount/],
    ['smaller amountIn', check(uniTx({ amountIn: 1n })), 'UNAVAILABLE', /another amount/],
    ['missing minOut (0)', check(uniTx({ min: 0n })), 'PRICE_MOVED', /price moved/],
    ['minOut below the shown one', check(uniTx({ min: 1_999_999n })), 'PRICE_MOVED', /price moved/],
    ['extra fee: a sweep to a third party', check(uniTx({ extra: [sweep] })), 'UNAVAILABLE', /calls in it/],
    ['extra fee: a transfer call', check(uniTx({ extra: [transfer] })), 'UNAVAILABLE', /calls in it/],
    ['other output token', check(uniTx({ path: `0x${USDC.slice(2)}0001f4${KNTQ.slice(2)}` })), 'UNAVAILABLE', /other tokens/],
    ['through a third token', check(uniTx({ path: `0x${USDC.slice(2)}0001f4${OTHER.slice(2)}0001f4${WHYPE.slice(2)}` })), 'UNAVAILABLE', /another token than WHYPE/],
    ['unknown pool fee', check(uniTx({ path: `0x${USDC.slice(2)}000001${WHYPE.slice(2)}` })), 'UNAVAILABLE', /pool fee/],
    ['garbage path', check(uniTx({ path: '0x1234' })), 'UNAVAILABLE', /could not be checked/],
    ['HYPE value on an ERC-20 swap', check(uniTx({ value: 1n })), 'UNAVAILABLE', /HYPE value/],
    ['expired deadline', check(uniTx({ deadline: BigInt(NOW_SEC - 1) })), 'UNAVAILABLE', /deadline/],
    ['far deadline', check(uniTx({ deadline: BigInt(NOW_SEC + 86_400) })), 'UNAVAILABLE', /deadline/],
    ['not a multicall', check({ to: V.uniswapV3Router, value: 0n, data: '0xdeadbeef' }), 'UNAVAILABLE', /could not be checked/],
    ['an approve instead of a swap', check({ to: V.uniswapV3Router, value: 0n, data: encodeFunctionData({ abi: swapRouter02Abi, functionName: 'multicall', args: [DL, [encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [OTHER, 1n] })]] }) }), 'UNAVAILABLE', /could not be checked/],
  ]
  for (const [name, f, reason, re] of cases) {
    assert.throws(f, (e: unknown) => e instanceof DexCheckError && e.reason === reason && re.test(e.message), name)
  }
})

test('tampered HYPE-out / HYPE-in calls are refused: unwrap to someone else, no unwrap, refund replaced, Ramses price limit', () => {
  const eOut = { ...expectUni, tokenOut: NATIVE_TOKEN }
  const unwrap = (min: bigint, to: Address) => encodeFunctionData({ abi: swapRouter02Abi, functionName: 'unwrapWETH9', args: [min, to] })
  checkDexSwap(V, uniTx({ recipient: V.uniswapV3Router, extra: [unwrap(2_000_000n, ACCOUNT)] }), eOut)
  refused(() => checkDexSwap(V, uniTx({ recipient: V.uniswapV3Router, extra: [unwrap(2_000_000n, OTHER)] }), eOut), 'UNAVAILABLE', /pays 0x0+bad0, not this address/i)
  refused(() => checkDexSwap(V, uniTx({ recipient: V.uniswapV3Router, extra: [unwrap(0n, ACCOUNT)] }), eOut), 'PRICE_MOVED', /price moved/)
  refused(() => checkDexSwap(V, uniTx({ recipient: OTHER, extra: [unwrap(2_000_000n, ACCOUNT)] }), eOut), 'UNAVAILABLE', /not the router that unwraps/)
  refused(() => checkDexSwap(V, uniTx({ recipient: V.uniswapV3Router }), eOut), 'UNAVAILABLE', /calls in it/)
  refused(() => checkDexSwap(V, uniTx({ recipient: V.uniswapV3Router, extra: [encodeFunctionData({ abi: swapRouter02Abi, functionName: 'refundETH' })] }), eOut), 'UNAVAILABLE', /does not unwrap/)

  const eIn = { ...expectUni, tokenIn: NATIVE_TOKEN, tokenOut: USDC, amountIn: E18, minOut: 60n }
  const pathIn = `0x${WHYPE.slice(2)}0001f4${USDC.slice(2)}` as Hex
  const refund = encodeFunctionData({ abi: swapRouter02Abi, functionName: 'refundETH' })
  checkDexSwap(V, uniTx({ path: pathIn, amountIn: E18, min: 60n, value: E18, extra: [refund] }), eIn)
  refused(() => checkDexSwap(V, uniTx({ path: pathIn, amountIn: E18, min: 60n, value: E18, extra: [unwrap(0n, OTHER)] }), eIn), 'UNAVAILABLE', /call after the swap/)
  refused(() => checkDexSwap(V, uniTx({ path: pathIn, amountIn: E18, min: 60n, value: 2n * E18, extra: [refund] }), eIn), 'UNAVAILABLE', /HYPE value/)
  refused(() => checkDexSwap(V, uniTx({ path: pathIn, amountIn: E18, min: 60n, value: 0n, extra: [refund] }), eIn), 'UNAVAILABLE', /HYPE value/)

  // Ramses: a price limit (partial fill) and its own recipient / deadline fields
  const ram = (o: Partial<{ limit: bigint; recipient: Address; deadline: bigint }>) => ({
    to: V.ramsesRouter, value: 0n,
    data: encodeFunctionData({ abi: ramsesSwapAbi, functionName: 'multicall', args: [[encodeFunctionData({ abi: ramsesRouterAbi, functionName: 'exactInputSingle', args: [{ tokenIn: USDC, tokenOut: WHYPE, tickSpacing: 50, recipient: o.recipient ?? ACCOUNT, deadline: o.deadline ?? DL, amountIn: 1_000_000n, amountOutMinimum: 2_000_000n, sqrtPriceLimitX96: o.limit ?? 0n }] })]] }),
  })
  const eRam = { ...expectUni, target: V.ramsesRouter }
  checkDexSwap(V, ram({}), eRam)
  refused(() => checkDexSwap(V, ram({ limit: 1n }), eRam), 'UNAVAILABLE', /price limit/)
  refused(() => checkDexSwap(V, ram({ recipient: OTHER }), eRam), 'UNAVAILABLE', /not this address/)
  refused(() => checkDexSwap(V, ram({ deadline: 0n }), eRam), 'UNAVAILABLE', /deadline/)
})

test('tampered Montra calldata is refused: other hook / pool, direction, recipient, amount, minimum, value', () => {
  const e = { ...expectUni, tokenIn: NATIVE_TOKEN, tokenOut: MEME, amountIn: E18, minOut: 1000n, target: V.montraLaunchRouter }
  const key = hypePoolKey(MEME, V.montraHook)
  const tx = (o: Partial<{ key: typeof key; zeroForOne: boolean; amountIn: bigint; min: bigint; recipient: Address; value: bigint; deadline: bigint }> = {}) => ({
    to: V.montraLaunchRouter, value: o.value ?? E18,
    data: encodeFunctionData({ abi: launchRouterAbi, functionName: 'swapExactIn', args: [{ key: o.key ?? key, zeroForOne: o.zeroForOne ?? true, amountIn: o.amountIn ?? E18, minAmountOut: o.min ?? 1000n, recipient: o.recipient ?? ACCOUNT, deadline: o.deadline ?? DL }] }),
  })
  checkDexSwap(V, tx(), e)
  refused(() => checkDexSwap(V, tx({ key: { ...key, hooks: OTHER } }), e), 'UNAVAILABLE', /another pool/)
  refused(() => checkDexSwap(V, tx({ key: { ...key, currency1: KNTQ } }), e), 'UNAVAILABLE', /another pool/)
  refused(() => checkDexSwap(V, tx({ key: { ...key, fee: 3000 } }), e), 'UNAVAILABLE', /another pool/)
  refused(() => checkDexSwap(V, tx({ zeroForOne: false }), e), 'UNAVAILABLE', /other direction/)
  refused(() => checkDexSwap(V, tx({ recipient: OTHER }), e), 'UNAVAILABLE', /not this address/)
  refused(() => checkDexSwap(V, tx({ amountIn: 2n * E18 }), e), 'UNAVAILABLE', /another amount/)
  refused(() => checkDexSwap(V, tx({ min: 0n }), e), 'PRICE_MOVED', /price moved/)
  refused(() => checkDexSwap(V, tx({ min: 999n }), e), 'PRICE_MOVED', /price moved/)
  refused(() => checkDexSwap(V, tx({ value: 0n }), e), 'UNAVAILABLE', /HYPE value/)
  refused(() => checkDexSwap(V, tx({ deadline: BigInt(NOW_SEC + 7200) }), e), 'UNAVAILABLE', /deadline/)
  refused(() => checkDexSwap(V, { ...tx(), data: encodeFunctionData({ abi: launchRouterAbi, functionName: 'quoteExactIn', args: [key, true, E18] }) }, e), 'UNAVAILABLE', /not a swap/)
})

// ---------------------------------------------------------------- tampered quotes and a lying RPC

test('a tampered quote is refused before anything is signed: unknown router target, a target that is not the route\'s, Kyber kind with another router', async () => {
  const ch = chainWith({ pools: { uni: uniUsdc(3n) }, tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n })
  const d = deps(ch.c, kyber(() => 4008).f)
  const q = await quotePublicSwap(d, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(q.kind, 'dex')
  const bad: [string, PublicSwapQuote, RegExp][] = [
    ['dex quote, unknown target', { ...q, target: OTHER }, /unknown router/],
    ['dex quote, another allowlisted router than its route', { ...q, target: V.ramsesRouter }, /unknown router/],
    ['dex quote, route through a third token', { ...q, dex: { venue: 'uniswap-v3', tokens: [USDC, OTHER, WHYPE], fees: [500, 500], amountOut: q.amountOut } }, /another token than WHYPE/],
    ['dex quote, route for other tokens', { ...q, dex: { venue: 'uniswap-v3', tokens: [USDC, KNTQ], fees: [500], amountOut: q.amountOut } }, /other tokens/],
    ['dex quote without venues', q, /no on-chain route/],
    ['kyber quote, another router', { ...q, kind: 'kyber', target: OTHER }, /unknown router/],
  ]
  for (const [name, tq, re] of bad) {
    const dd = name.includes('without venues') ? { ...d, venues: undefined } : d
    await assert.rejects(buildPublicSwap(dd, tq), rejectsWith('UNAVAILABLE', re), name)
  }
})

test('a lying RPC (an inflated on-chain quote) cannot get a bad swap signed: the estimate fails, PRICE_MOVED, nothing sent', async () => {
  const ch = chainWith({
    pools: { uni: uniUsdc(1000n) }, // 1000x the real rate: it wins the selection
    tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n,
    estimate: () => { throw new Error('execution reverted: Too little received') }, // the chain's real answer to that minimum
  })
  await assert.rejects(
    executePublicSwap({ ...deps(ch.c, kyber().f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }),
    rejectsWith('PRICE_MOVED'),
  )
  assert.equal(ch.log.sent.length, 0)
})

test('the fresh quote at the click must still reach the shown minimum (whichever source it picks)', async () => {
  const ch = chainWith({ pools: { uni: uniUsdc(2n) }, tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n })
  await assert.rejects(
    executePublicSwap({ ...deps(ch.c, kyber(() => 4008).f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n, minOut: 2_500_000n }),
    rejectsWith('PRICE_MOVED'),
  )
  assert.equal(ch.log.sent.length, 0)
  // a higher shown minimum than the fresh quote's own: the transaction carries the shown one
  const r = await executePublicSwap({ ...deps(ch.c, kyber(() => 4008).f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n, minOut: 1_990_000n })
  assert.equal(r.minOut, 1_990_000n)
})

// ---------------------------------------------------------------- review fixes: receipts, routes, tick spacing, strict calldata

test('a transfer-taxed ERC-20 output: the on-chain route is refused at the quote (TRANSFER_FEE), and never wins over KyberSwap', async () => {
  // KyberSwap has no route: the dex quote is simulated, the account receives less than its minimum -> refused
  const taxed = chainWith({ pools: { uni: uniUsdc(3n) }, tokens: { [USDC]: 5_000_000n }, simulate: 'short' })
  await assert.rejects(quotePublicSwap(deps(taxed.c, kyber(() => 4008).f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith('TRANSFER_FEE', /less than the pool gives/))
  await assert.rejects(executePublicSwap({ ...deps(taxed.c, kyber(() => 4008).f), send: taxed.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith('TRANSFER_FEE'))
  assert.equal(taxed.log.sent.length, 0)
  // KyberSwap has a (lower) route: an ERC-20 out never goes to the on-chain route, however high its pool quote
  const k = chainWith({ pools: { uni: uniUsdc(1000n) }, tokens: { [USDC]: 5_000_000n }, simulate: 'short' })
  const q = await quotePublicSwap(deps(k.c, kyber((a) => a * 2n).f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(q.kind, 'kyber')
  assert.equal(k.log.simulations.length, 0)
})

test('no simulation available: an ERC-20 output never takes the on-chain route (KyberSwap\'s reasons when it has none)', async () => {
  for (const simulate of ['none', 'throws', 'reverts'] as const) {
    const ch = chainWith({ pools: { uni: uniUsdc(3n) }, tokens: { [USDC]: 5_000_000n }, simulate })
    await assert.rejects(quotePublicSwap(deps(ch.c, kyber(() => 4008).f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith('NO_LIQUIDITY'), simulate)
  }
})

test('the receipt is checked again before signing: unavailable / short / reverting at the click -> refused, nothing sent', async () => {
  const cases: [SimMode, string][] = [['throws', 'UNAVAILABLE'], ['short', 'TRANSFER_FEE'], ['reverts', 'PRICE_MOVED']]
  for (const [mode, reason] of cases) {
    // the click's own quote simulates fine (n = 0), the pre-signing simulation (n = 1) does not
    const ch = chainWith({ pools: { uni: uniUsdc(3n) }, tokens: { [USDC]: 5_000_000n }, allowance: 0n, seq: ['ok', mode] })
    await assert.rejects(executePublicSwap({ ...deps(ch.c, kyber(() => 4008).f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith(reason), mode)
    assert.equal(ch.log.sent.length, 0, `${mode}: no approval, no swap`)
    assert.equal(ch.log.simulations.length, 2)
  }
})

test('HYPE out is unaffected: higher minimum wins over a KyberSwap route, no receipt simulation (unwrapWETH9 checks the account)', async () => {
  const ch = chainWith({ pools: { uni: uniUsdc(10n ** 12n / 60n) }, tokens: { [USDC]: 100_000_000n }, allowance: 100_000_000n, simulate: 'short' })
  const k = kyber((a) => a * (10n ** 12n / 63n))
  const q = await quotePublicSwap(deps(ch.c, k.f), { account: ACCOUNT, tokenIn: USDC, tokenOut: 'native', amountIn: 63_000_000n })
  assert.equal(q.kind, 'dex')
  await executePublicSwap({ ...deps(ch.c, k.f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: 'native', amountIn: 63_000_000n })
  assert.equal(ch.log.sent.length, 1)
  assert.equal(ch.log.simulations.length, 0)
})

test('the route changed between the shown quote and the click: ROUTE_CHANGED, nothing signed; the same route goes out', async () => {
  const ch = chainWith({ pools: { uni: uniUsdc(3n) }, tokens: { [USDC]: 5_000_000n }, allowance: 0n })
  const p = { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n } as const
  // shown: KyberSwap; at the click KyberSwap has no route and the on-chain route would be taken (another spender)
  await assert.rejects(
    executePublicSwap({ ...deps(ch.c, kyber(() => 4008).f), send: ch.send }, { ...p, expect: { kind: 'kyber', target: KROUTER } }),
    rejectsWith('ROUTE_CHANGED', /route changed .* review the swap again/),
  )
  // same kind, another router
  await assert.rejects(
    executePublicSwap({ ...deps(ch.c, kyber(() => 4008).f), send: ch.send }, { ...p, expect: { kind: 'dex', target: V.ramsesRouter } }),
    rejectsWith('ROUTE_CHANGED'),
  )
  assert.equal(ch.log.sent.length, 0)
  await executePublicSwap({ ...deps(ch.c, kyber(() => 4008).f), send: ch.send }, { ...p, expect: { kind: 'dex', target: V.uniswapV3Router } })
  assert.equal(ch.log.sent.length, 2)
})

test('site wallet publicSwap: the minimum and the shown route are required (refused before anything else)', async () => {
  const NET: NetworkConfig = {
    chainId: 99901, name: 'Elysium', rpcUrl: 'http://127.0.0.1:1', currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    tokens: [], builtin: true, private: { deployment: { WHYPE } },
  }
  let unlocked = 0
  const sc = new SiteConnect({
    origin: 'http://localhost:3300', ring: () => { unlocked++; throw new Error('locked') }, network: NET, prover: { prove: async () => { throw new Error('no prover') } } as never,
    store: new MemoryStore(), approve: async () => true as never, emit: () => {}, ordersIntervalMs: 0,
  })
  const base = { tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n } as const
  const bad: Record<string, unknown>[] = [
    { ...base, kind: 'dex', target: V.uniswapV3Router },
    { ...base, minOut: 1n, target: V.uniswapV3Router },
    { ...base, minOut: 1n, kind: 'dex' },
    { ...base, minOut: 1n, kind: 'other', target: V.uniswapV3Router },
    { ...base, minOut: '1', kind: 'dex', target: V.uniswapV3Router },
  ]
  for (const p of bad) await assert.rejects(sc.publicSwap(p as never), rejectsWith('AMOUNT', /Get a price/))
  assert.equal(unlocked, 0, 'refused before the keyring is even asked')
})

test('Ramses tick spacing: only the factory\'s (1, 5, 10, 50, 100, 200); 8388607 from the RPC is no route and refused by the check', async () => {
  const odd = chainWith({ pools: { ramses: () => ({ ts: 8388607, out: 10n ** 30n }) } })
  assert.deepEqual(await quoteDexRoutes(odd.c.call!, V, { tokenIn: NATIVE_TOKEN, tokenOut: USDC, amountIn: E18, whype: WHYPE }), [])
  const q = { ...req, tokenIn: NATIVE_TOKEN, tokenOut: USDC, amountIn: E18, minOut: 5n }
  const tx = buildDexSwap(V, { venue: 'ramses-v3', tickSpacing: 8388607, amountOut: 9n }, { ...q, deadline: DL })
  refused(() => checkDexSwap(V, tx, { ...q, target: V.ramsesRouter, nowSec: NOW_SEC }), 'UNAVAILABLE', /tick spacing \(8388607\)/)
  for (const ts of [1, 5, 10, 50, 100, 200]) checkDexSwap(V, buildDexSwap(V, { venue: 'ramses-v3', tickSpacing: ts, amountOut: 9n }, { ...q, deadline: DL }), { ...q, target: V.ramsesRouter, nowSec: NOW_SEC })
})

test('non-canonical calldata is refused: dirty address bits, trailing bytes (outer and inner), a path through one of its own tokens', () => {
  const good = uniTx()
  checkDexSwap(V, good, expectUni)
  const [, inner] = decodeFunctionData({ abi: swapRouter02Abi, data: good.data }).args as readonly [bigint, readonly Hex[]]
  const call = inner[0]
  // exactInput((bytes path, address recipient, ...)): after the selector, word 0 = tuple offset, word 1 = path offset,
  // word 2 = recipient; dirty the first (zero) byte of the recipient word
  const at = 10 + 64 * 2
  const dirty = (call.slice(0, at) + 'ff' + call.slice(at + 2)) as Hex
  const wrap = (calls: Hex[]) => ({ ...good, data: encodeFunctionData({ abi: swapRouter02Abi, functionName: 'multicall', args: [DL, calls] }) })
  // viem decodes it as the same recipient: the strict re-encoding check catches the difference
  assert.equal(getAddress((decodeFunctionData({ abi: swapRouter02Abi, data: dirty }).args[0] as { recipient: Address }).recipient), ACCOUNT)
  refused(() => checkDexSwap(V, wrap([dirty]), expectUni), 'UNAVAILABLE', /non-canonical/)
  refused(() => checkDexSwap(V, wrap([`${call}00` as Hex]), expectUni), 'UNAVAILABLE', /non-canonical/)
  refused(() => checkDexSwap(V, { ...good, data: `${good.data}deadbeef` as Hex }, expectUni), 'UNAVAILABLE', /non-canonical/)
  // Montra and Ramses too
  const mq = { ...req, tokenIn: NATIVE_TOKEN, tokenOut: MEME, amountIn: E18, minOut: 5n }
  const mtx = buildDexSwap(V, { venue: 'montra', token: MEME, buy: true, amountOut: 9n }, { ...mq, deadline: DL })
  refused(() => checkDexSwap(V, { ...mtx, data: `${mtx.data}00` as Hex }, { ...mq, target: V.montraLaunchRouter, nowSec: NOW_SEC }), 'UNAVAILABLE', /non-canonical/)
  const rtx = buildDexSwap(V, ramRoute, { ...req, deadline: DL })
  refused(() => checkDexSwap(V, { ...rtx, data: `${rtx.data}00` as Hex }, { ...req, target: V.ramsesRouter, nowSec: NOW_SEC }), 'UNAVAILABLE', /non-canonical/)
  // [USDC, WHYPE, WHYPE]: WHYPE in the middle, but also an end token
  refused(() => checkDexSwap(V, uniTx({ path: `0x${USDC.slice(2)}0001f4${WHYPE.slice(2)}0001f4${WHYPE.slice(2)}` }), expectUni), 'UNAVAILABLE', /one of its own tokens/)
})
