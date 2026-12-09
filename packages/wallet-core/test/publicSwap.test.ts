/**
 * Public swaps (publicSwap.ts): quote, checks and the transactions sent from the public account, against a mocked
 * KyberSwap API (the quote proxy's /v1/swap/kyber/*) and a mocked chain. Nothing here touches a network.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KYBER, kyberRouterAbi } from '@sotto/client'
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, type Address, type Hex } from 'viem'

import { buildPublicSwap, executePublicSwap, NATIVE_TOKEN, PublicSwapError, quotePublicSwap, type PublicSwapChain, type PublicSwapDeps } from '../src/publicSwap'

const ACCOUNT = getAddress('0x00000000000000000000000000000000000a11ce')
const OTHER = getAddress('0x000000000000000000000000000000000000bad0')
const WHYPE = getAddress('0xbA876237B0F021A6c6D852d6c26E107997cC5E81')
const USDC = getAddress('0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65')
const ROUTER = getAddress(KYBER.router)
const PROXY = 'https://keeper.test'
const GP = 500_000_000n // eth_gasPrice; the transactions carry 2x
const E18 = 10n ** 18n

/** KyberSwap MetaAggregationRouterV2.swap calldata as its API would build it */
function kyberCalldata(o: { src: Address; dst: Address; receiver: Address; amount: bigint; minReturn: bigint; fee?: boolean }): Hex {
  return encodeFunctionData({
    abi: kyberRouterAbi,
    functionName: 'swap',
    args: [{
      callTarget: OTHER, approveTarget: OTHER, targetData: '0x', clientData: '0x',
      desc: {
        srcToken: o.src, dstToken: o.dst, srcReceivers: [OTHER], srcAmounts: [o.amount], feeReceivers: o.fee ? [OTHER] : [], feeAmounts: o.fee ? [1n] : [],
        dstReceiver: o.receiver, amount: o.amount, minReturnAmount: o.minReturn, flags: 0n, permit: '0x',
      },
    }],
  })
}

interface KyberMock {
  /** /routes answer for an amount (null = network failure) */
  routes?: (tokenIn: string, tokenOut: string, amountIn: bigint) => unknown
  /** /route/build answer override; default: honest build from the request */
  build?: (body: any) => unknown
}

function kyber(m: KyberMock = {}) {
  const calls: { url: string; body?: any }[] = []
  const honestRoutes = (tokenIn: string, tokenOut: string, amountIn: bigint) => ({
    code: 0, message: 'successfully',
    data: {
      routeSummary: { tokenIn, tokenOut, amountIn: amountIn.toString(), amountOut: (amountIn * 2n).toString(), gas: '200000', route: [[{ exchange: 'uniswap-v3' }], [{ exchange: 'metric-propamm' }]] },
      routerAddress: ROUTER,
    },
  })
  const honestBuild = (body: any) => {
    const s = body.routeSummary
    const out = BigInt(s.amountOut)
    const min = (out * BigInt(10_000 - body.slippageTolerance)) / 10_000n
    return {
      code: 0, message: 'successfully',
      data: {
        amountIn: s.amountIn, amountOut: s.amountOut, gas: '200000', routerAddress: ROUTER,
        transactionValue: getAddress(s.tokenIn) === NATIVE_TOKEN ? s.amountIn : '0',
        data: kyberCalldata({ src: getAddress(s.tokenIn), dst: getAddress(s.tokenOut), receiver: getAddress(body.recipient), amount: BigInt(s.amountIn), minReturn: min }),
      },
    }
  }
  const f = (async (input: string, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith(`${PROXY}/v1/swap/kyber/routes?`)) {
      calls.push({ url })
      const q = new URL(url).searchParams
      const a = (m.routes ?? honestRoutes)(q.get('tokenIn')!, q.get('tokenOut')!, BigInt(q.get('amountIn')!))
      if (a === null) throw new TypeError('fetch failed')
      return new Response(JSON.stringify(a), { status: (a as { code: number }).code === 0 ? 200 : 400 })
    }
    if (url === `${PROXY}/v1/swap/kyber/route/build`) {
      const body = JSON.parse(String(init?.body))
      calls.push({ url, body })
      return new Response(JSON.stringify((m.build ?? honestBuild)(body)))
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as unknown as typeof fetch
  return { f, calls }
}

function chain(o: { native?: bigint; tokens?: Record<string, bigint>; allowance?: bigint; estimate?: (tx: any) => bigint; revert?: boolean }) {
  const st = { native: o.native ?? 10n * E18, allowance: o.allowance ?? 0n }
  const log = { sent: [] as any[], estimates: [] as any[] }
  const c: PublicSwapChain = {
    nativeBalance: async () => st.native,
    tokenBalance: async (t) => {
      const v = o.tokens?.[getAddress(t)]
      if (v === undefined) throw new Error('execution reverted')
      return v
    },
    allowance: async () => st.allowance,
    gasPrice: async () => GP,
    estimateGas: async (tx) => {
      log.estimates.push(tx)
      if (st.native === 0n) throw Object.assign(new Error('insufficient funds for gas * price + value'), { details: 'insufficient funds for gas * price + value: balance 0' })
      return o.estimate ? o.estimate(tx) : 100_000n
    },
    waitSuccess: async () => !o.revert,
  }
  const send = async (tx: any) => {
    log.sent.push(tx)
    // an approval mined: the allowance is there for the swap
    if (tx.data.startsWith('0x095ea7b3')) st.allowance = decodeFunctionData({ abi: erc20Abi, data: tx.data }).args[1] as bigint
    return `0x${String(log.sent.length).padStart(64, '0')}` as Hex
  }
  return { c, send, log }
}

const deps = (c: PublicSwapChain, f: typeof fetch): PublicSwapDeps => ({ chain: c, whype: WHYPE, quoteProxyUrl: PROXY, fetch: f, now: () => 1_800_000_000_000 })

const rejectsWith = (reason: string, re?: RegExp) => (e: unknown) => {
  assert.ok(e instanceof PublicSwapError, `not a PublicSwapError: ${String(e)}`)
  assert.equal(e.data.reason, reason, e.message)
  if (re) assert.match(e.message, re)
  return true
}

test('ERC-20 in, allowance short: the quote says so, then an exact-amount approval to the router goes first, then the checked swap', async () => {
  const { f, calls } = kyber()
  const ch = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 0n })
  const q = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(q.kind, 'kyber')
  assert.equal(q.needsApproval, true)
  assert.equal(q.amountOut, 2_000_000n)
  assert.equal(q.minOut, 1_940_000n) // 3% default slippage
  assert.equal(q.route, 'KyberSwap (uniswap-v3, metric-propamm)')
  assert.equal(q.problem, null)
  // the quote went through the proxy, without the account
  assert.ok(calls[0].url.startsWith(`${PROXY}/v1/swap/kyber/routes?`))
  assert.ok(!calls[0].url.toLowerCase().includes(ACCOUNT.slice(2).toLowerCase()))

  const r = await executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n, minOut: q.minOut })
  assert.equal(ch.log.sent.length, 2)
  const [approve, swap] = ch.log.sent
  assert.equal(approve.to, USDC)
  const a = decodeFunctionData({ abi: erc20Abi, data: approve.data })
  assert.equal(a.functionName, 'approve')
  assert.deepEqual(a.args, [ROUTER, 1_000_000n]) // exact amount, never unlimited
  assert.equal(swap.to, ROUTER)
  assert.equal(swap.value, 0n)
  assert.equal(swap.maxFeePerGas, GP * 2n)
  assert.equal(swap.maxPriorityFeePerGas, 0n)
  assert.equal(swap.gas, 125_000n) // estimate + 25%
  const build = calls.find((c) => c.body)!.body
  assert.equal(build.sender, ACCOUNT)
  assert.equal(build.recipient, ACCOUNT)
  assert.ok(build.slippageTolerance <= 300)
  assert.ok(r.minOut >= q.minOut, 'on-chain minimum at least the shown one')
  assert.ok(r.approveHash)
})

test('ERC-20 in, allowance enough: no approval, one swap transaction', async () => {
  const { f } = kyber()
  const ch = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 1_000_000n })
  const q = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(q.needsApproval, false)
  const r = await executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(ch.log.sent.length, 1)
  assert.equal(ch.log.sent[0].to, ROUTER)
  assert.equal(r.approveHash, undefined)
})

test('native HYPE in: value = amount, no approval, KyberSwap native marker as srcToken', async () => {
  const { f, calls } = kyber()
  const ch = chain({ native: 2n * E18 })
  const q = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: 'native', tokenOut: USDC, amountIn: E18 })
  assert.equal(q.tokenIn, NATIVE_TOKEN)
  assert.equal(q.needsApproval, false)
  assert.equal(q.balance, 2n * E18)
  await executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: 'native', tokenOut: USDC, amountIn: E18 })
  assert.equal(ch.log.sent.length, 1)
  assert.equal(ch.log.sent[0].value, E18)
  assert.ok(calls[0].url.includes(`tokenIn=${NATIVE_TOKEN}`))
})

test('native HYPE out: dstToken is the native marker, paid to the account', async () => {
  const { f } = kyber()
  const ch = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n })
  const q = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: USDC, tokenOut: 'native', amountIn: 1_000_000n })
  const tx = await buildPublicSwap(deps(ch.c, f), q)
  const d = decodeFunctionData({ abi: kyberRouterAbi, data: tx.data })
  const desc = d.functionName === 'swap' ? d.args[0].desc : d.args[1]
  assert.equal(getAddress(desc.dstToken), NATIVE_TOKEN)
  assert.equal(getAddress(desc.dstReceiver), ACCOUNT)
  assert.equal(tx.value, 0n)
})

test('HYPE -> WHYPE and WHYPE -> HYPE: WHYPE.deposit / withdraw 1:1, no aggregator call', async () => {
  const { f, calls } = kyber()
  const ch = chain({ native: 3n * E18, tokens: { [WHYPE]: 2n * E18 } })
  const w = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: 'native', tokenOut: WHYPE, amountIn: E18 })
  assert.equal(w.kind, 'wrap')
  assert.equal(w.amountOut, E18)
  assert.equal(w.minOut, E18)
  const u = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: WHYPE, tokenOut: 'native', amountIn: E18 })
  assert.equal(u.kind, 'unwrap')
  assert.equal(u.needsApproval, false)
  await executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: 'native', tokenOut: WHYPE, amountIn: E18 })
  await executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: WHYPE, tokenOut: 'native', amountIn: E18 })
  assert.equal(calls.length, 0)
  assert.equal(ch.log.sent[0].to, WHYPE)
  assert.equal(ch.log.sent[0].value, E18)
  assert.equal(ch.log.sent[1].to, WHYPE)
  assert.equal(ch.log.sent[1].value, 0n)
  assert.deepEqual(decodeFunctionData({ abi: [{ type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] }], data: ch.log.sent[1].data }).args, [E18])
})

test('no route: amount too small vs no liquidity vs token not supported vs too large vs no answer', async () => {
  const ch = chain({ tokens: { [USDC]: 10n ** 30n } })
  const p = { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1n }
  // 4008 for the amount, a route for 10,000x: too small
  const small = kyber({ routes: (_i, _o, a) => (a < 10_000n ? { code: 4008, message: 'route not found' } : { code: 0, data: { routeSummary: { amountOut: '5', route: [] }, routerAddress: ROUTER } }) })
  await assert.rejects(quotePublicSwap(deps(ch.c, small.f), p), rejectsWith('AMOUNT_TOO_SMALL', /too small/))
  // 4008 for both: no liquidity
  const none = kyber({ routes: () => ({ code: 4008, message: 'route not found' }) })
  await assert.rejects(quotePublicSwap(deps(ch.c, none.f), p), rejectsWith('NO_LIQUIDITY', /no liquidity/))
  // 4011: the aggregator does not list the token
  const unknown = kyber({ routes: () => ({ code: 4011, message: 'token not found' }) })
  await assert.rejects(quotePublicSwap(deps(ch.c, unknown.f), p), rejectsWith('TOKEN_NOT_SUPPORTED', /not supported/))
  const big = kyber({ routes: () => ({ code: 4009, message: 'amountIn is greater than max allowed' }) })
  await assert.rejects(quotePublicSwap(deps(ch.c, big.f), p), rejectsWith('AMOUNT_TOO_LARGE'))
  const down = kyber({ routes: () => null })
  await assert.rejects(quotePublicSwap(deps(ch.c, down.f), p), rejectsWith('UNAVAILABLE', /did not answer/))
  // a route through another router is refused
  const odd = kyber({ routes: () => ({ code: 0, data: { routeSummary: { amountOut: '5', route: [] }, routerAddress: OTHER } }) })
  await assert.rejects(quotePublicSwap(deps(ch.c, odd.f), p), rejectsWith('UNAVAILABLE', /unknown router/))
})

test('no HYPE for gas: the quote shows the numbers with NO_GAS, and execute refuses before signing anything', async () => {
  const { f } = kyber()
  const ch = chain({ native: 0n, tokens: { [USDC]: 5_000_000n } })
  const q = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(q.amountOut, 2_000_000n)
  assert.equal(q.problem?.reason, 'NO_GAS')
  assert.match(q.problem!.message, /needs a little HYPE for gas/)
  assert.equal(BigInt(q.problem!.needWei!), q.gasCostWei)
  assert.ok(q.gasCostWei > 0n)
  await assert.rejects(
    executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }),
    rejectsWith('NO_GAS'),
  )
  assert.equal(ch.log.sent.length, 0)
})

test('all of the native HYPE in: NO_GAS says to swap a little less (the gas is paid in HYPE too)', async () => {
  const { f } = kyber()
  const ch = chain({ native: E18 })
  const q = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: 'native', tokenOut: USDC, amountIn: E18 })
  assert.equal(q.problem?.reason, 'NO_GAS')
  assert.match(q.problem!.message, /Swap a little less HYPE/)
})

test('more than the public balance: BALANCE problem, nothing sent', async () => {
  const { f } = kyber()
  const ch = chain({ tokens: { [USDC]: 10n } })
  const q = await quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n })
  assert.equal(q.problem?.reason, 'BALANCE')
  await assert.rejects(executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith('BALANCE'))
  assert.equal(ch.log.sent.length, 0)
})

test('a dishonest build is refused before signing: other recipient, a fee, other tokens, wrong value, unknown router', async () => {
  const ch = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n })
  const p = { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n } as const
  const good = (body: any, o: Partial<{ receiver: Address; fee: boolean; dst: Address; value: string; router: Address; minReturn: bigint; amount: bigint }> = {}) => ({
    code: 0,
    data: {
      amountOut: body.routeSummary.amountOut, routerAddress: o.router ?? ROUTER, transactionValue: o.value ?? '0',
      data: kyberCalldata({ src: USDC, dst: o.dst ?? WHYPE, receiver: o.receiver ?? ACCOUNT, amount: o.amount ?? 1_000_000n, minReturn: o.minReturn ?? 1_990_000n, fee: o.fee }),
    },
  })
  const cases: [string, (b: any) => unknown, string, RegExp][] = [
    ['recipient', (b) => good(b, { receiver: OTHER }), 'UNAVAILABLE', /pays .* not this address/],
    ['fee', (b) => good(b, { fee: true }), 'UNAVAILABLE', /fee/],
    ['tokens', (b) => good(b, { dst: OTHER }), 'UNAVAILABLE', /other tokens/],
    ['value', (b) => good(b, { value: '1' }), 'UNAVAILABLE', /HYPE value/],
    ['router', (b) => good(b, { router: OTHER }), 'UNAVAILABLE', /unknown router/],
    ['inflated amountIn', (b) => good(b, { amount: 1_000_001n }), 'UNAVAILABLE', /another amount/],
    ['missing minimum (0)', (b) => good(b, { minReturn: 0n }), 'PRICE_MOVED', /price moved/],
    ['minimum below the shown one', (b) => good(b, { minReturn: 1_000n }), 'PRICE_MOVED', /price moved/],
    ['build refused', () => ({ code: 4227, message: 'estimate gas failed' }), 'PRICE_MOVED', /new quote/],
  ]
  for (const [name, build, reason, re] of cases) {
    const k = kyber({ build })
    ch.log.sent.length = 0
    await assert.rejects(executePublicSwap({ ...deps(ch.c, k.f), send: ch.send }, p), rejectsWith(reason, re), name)
    assert.equal(ch.log.sent.length, 0, `${name}: nothing sent`)
  }
})

test('the fresh quote no longer reaches the shown minimum: PRICE_MOVED, nothing signed', async () => {
  const { f } = kyber() // the fresh quote gives 2,000,000
  const ch = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n })
  await assert.rejects(
    executePublicSwap({ ...deps(ch.c, f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n, minOut: 2_500_000n }),
    rejectsWith('PRICE_MOVED'),
  )
  assert.equal(ch.log.sent.length, 0)
})

test('the swap would revert at the estimate: a clear PRICE_MOVED, nothing sent; a mined revert says nothing was swapped', async () => {
  const { f } = kyber()
  const failing = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n, estimate: () => { throw new Error('execution reverted: Return amount is not enough') } })
  await assert.rejects(executePublicSwap({ ...deps(failing.c, f), send: failing.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith('PRICE_MOVED'))
  assert.equal(failing.log.sent.length, 0)
  const reverted = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 5_000_000n, revert: true })
  await assert.rejects(executePublicSwap({ ...deps(reverted.c, f), send: reverted.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith('REVERTED', /nothing was swapped/))
})

test('same token, zero amount, a non-token address', async () => {
  const { f } = kyber()
  const ch = chain({ tokens: { [USDC]: 5n } })
  await assert.rejects(quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: USDC, tokenOut: USDC, amountIn: 1n }), rejectsWith('SAME_TOKEN'))
  await assert.rejects(quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 0n }), rejectsWith('AMOUNT'))
  await assert.rejects(quotePublicSwap(deps(ch.c, f), { account: ACCOUNT, tokenIn: OTHER, tokenOut: WHYPE, amountIn: 1n }), rejectsWith('TOKEN_NOT_SUPPORTED'))
})

test('a dishonest build with the allowance short: refused before the approval, nothing at all is signed', async () => {
  const ch = chain({ tokens: { [USDC]: 5_000_000n }, allowance: 0n })
  const k = kyber({
    build: (body: any) => ({
      code: 0,
      data: { amountOut: body.routeSummary.amountOut, routerAddress: ROUTER, transactionValue: '0', data: kyberCalldata({ src: USDC, dst: WHYPE, receiver: OTHER, amount: 1_000_000n, minReturn: 1_990_000n }) },
    }),
  })
  await assert.rejects(executePublicSwap({ ...deps(ch.c, k.f), send: ch.send }, { account: ACCOUNT, tokenIn: USDC, tokenOut: WHYPE, amountIn: 1_000_000n }), rejectsWith('UNAVAILABLE', /not this address/))
  assert.equal(ch.log.sent.length, 0, 'no approval left behind')
})
