import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeAbiParameters, decodeFunctionData, encodeFunctionResult, getAddress, parseAbi, type Hex } from 'viem'
import {
  ASCEND, VOLTA, V4, NATIVE_HYPE, V4_BRIDGES, RAMSES, RAMSES_AMOUNT_IN_OFFSET, MONTRA_ROUTE_QUOTER_ADDRESS, sortedKey,
  slot0Slot, poolId, v4PathSwapCall, v4SingleSwapLeg2, v4TwoHopExecution, ramsesV4TwoHopExecution, v4TwoHopRoutes,
  ramsesRouterAbi, montraRouteQuoterAbi, SWAP_EXACT_IN, SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE, type TwoHopV4Candidate,
} from '../src'

const WHYPE = getAddress('0xbA876237B0F021A6c6D852d6c26E107997cC5E81')
const KNTQ = getAddress('0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0')
const VOLTA_T = getAddress('0x0f79931689Af199e7CF868ed1107bBA2C83c68f7')
const ASC_TOK = getAddress('0x49c08C6Bb912f512A467a2973FB93Cb2c91436dE') // most traded Ascend KNTQ pair (currency0)
const VOL_TOK = getAddress('0xA713a15b85Cab304F9e2fbc649440B5e3AB8a8D4') // most traded Volta VOLTA pair (currency1)
const ADAPTER = getAddress('0x00000000000000000000000000000000000ADA97')
const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])
const KNTQ_BRIDGE = V4_BRIDGES.find((b) => b.symbol === 'KNTQ')!
const VOLTA_BRIDGE = V4_BRIDGES.find((b) => b.symbol === 'VOLTA')!
const ascKey = sortedKey(ASC_TOK, KNTQ, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
const volKey = sortedKey(VOL_TOK, VOLTA_T, VOLTA.fee, VOLTA.tickSpacing, VOLTA.hooks[0])
const ascCand: TwoHopV4Candidate = { pool: { launchpad: ASCEND, key: ascKey, token: ASC_TOK, quote: KNTQ }, bridge: KNTQ_BRIDGE }
const volCand: TwoHopV4Candidate = { pool: { launchpad: VOLTA, key: volKey, token: VOL_TOK, quote: VOLTA_T }, bridge: VOLTA_BRIDGE }

const PATH = { type: 'tuple[]', components: [{ name: 'intermediateCurrency', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }, { name: 'hookData', type: 'bytes' }] } as const
const EXACT_IN = [{ type: 'tuple', components: [{ name: 'currencyIn', type: 'address' }, { ...PATH, name: 'path' }, { name: 'minHopPriceX36', type: 'uint256[]' }, { name: 'amountIn', type: 'uint128' }, { name: 'amountOutMinimum', type: 'uint128' }] }] as const
const EXACT_IN_SINGLE = [{ type: 'tuple', components: [{ name: 'poolKey', type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] }, { name: 'zeroForOne', type: 'bool' }, { name: 'amountIn', type: 'uint128' }, { name: 'amountOutMinimum', type: 'uint128' }, { name: 'minHopPriceX36', type: 'uint256' }, { name: 'hookData', type: 'bytes' }] }] as const

function decodeUr(callData: Hex) {
  const [commands, inputs] = decodeFunctionData({ abi: urAbi, data: callData }).args
  assert.equal(commands, '0x10')
  const [actions, params] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], inputs[0])
  return { actions, params }
}
const patch = (data: Hex, offset: bigint, v: bigint): Hex => {
  const o = 2 + Number(offset) * 2
  return (data.slice(0, o) + v.toString(16).padStart(64, '0') + data.slice(o + 64)) as Hex
}
const acts = (...a: number[]) => `0x${a.map((x) => x.toString(16).padStart(2, '0')).join('')}`

test('bridge pools are the on-chain HYPE/KNTQ (no hook, 1%) and HYPE/VOLTA (Volta) pools', () => {
  assert.equal(poolId(KNTQ_BRIDGE.key), '0xc96bfd21d36f8e7252f0d80fcb5f3bcacdf47c8b927b20711104713ebeb383ac')
  assert.equal(poolId(VOLTA_BRIDGE.key), '0x7b182abb748bae25e2c73abd8b4cf3157d8d35a47e4b36d1ee5565ade94c3c27')
  assert.equal(poolId(ascKey), '0x0bca58fdaab2b74491fd4b634a7a56a67a1d67f402a149d49a8438bce423d72e')
  assert.equal(KNTQ_BRIDGE.key.currency0, NATIVE_HYPE)
})

test('route A buy: one UR call, SWAP_EXACT_IN over bridge + launch pool, native in (adapter unwraps WHYPE)', () => {
  const ex = v4TwoHopExecution(ascCand, true, 10n ** 18n, 16_000n * 10n ** 18n, ADAPTER, 1_900_000_000n)
  assert.deepEqual([ex.target, ex.nativeIn, ex.nativeOut, ex.usePermit2, ex.mid], [V4.universalRouter, true, false, false, undefined])
  const d = decodeUr(ex.callData)
  assert.equal(d.actions, acts(SWAP_EXACT_IN, SETTLE_ALL, TAKE))
  const [s] = decodeAbiParameters(EXACT_IN, d.params[0])
  assert.equal(s.currencyIn, NATIVE_HYPE)
  assert.deepEqual(s.path.map((p) => [p.intermediateCurrency, p.fee, p.tickSpacing, p.hooks]), [[KNTQ, 10_000, 200, NATIVE_HYPE], [ASC_TOK, ASCEND.fee, 200, ASCEND.hooks[0]]])
  assert.deepEqual(s.minHopPriceX36, []) // the field both Elysium URs require
  assert.deepEqual([s.amountIn, s.amountOutMinimum], [10n ** 18n, 16_000n * 10n ** 18n])
  assert.deepEqual(decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], d.params[1]), [NATIVE_HYPE, 10n ** 18n])
  assert.deepEqual(decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], d.params[2]), [ASC_TOK, ADAPTER, 0n])
})

test('route A sell: launch -> VOLTA -> native HYPE, Permit2 in, adapter wraps the HYPE', () => {
  const ex = v4TwoHopExecution(volCand, false, 5n * 10n ** 23n, 9n * 10n ** 17n, ADAPTER, 1n)
  assert.deepEqual([ex.nativeIn, ex.nativeOut, ex.usePermit2], [false, true, true])
  const [s] = decodeAbiParameters(EXACT_IN, decodeUr(ex.callData).params[0])
  assert.equal(s.currencyIn, VOL_TOK)
  assert.deepEqual(s.path.map((p) => [p.intermediateCurrency, p.hooks]), [[VOLTA_T, VOLTA.hooks[0]], [NATIVE_HYPE, VOLTA.hooks[0]]])
  assert.throws(() => v4PathSwapCall(VOL_TOK, [], 1n, 1n, ADAPTER, 1n))
  assert.throws(() => v4PathSwapCall(VOL_TOK, s.path as any, 1n, 0n, ADAPTER, 1n), /minOut/)
})

test('route B buy: Ramses leg 1, UR leg 2 through Permit2 with the amount written at amountOffset2', () => {
  const q = { tickSpacing: 50, mid: 281n * 10n ** 18n, out: 16_449n * 10n ** 18n }
  const minOut = 16_000n * 10n ** 18n
  const ex = ramsesV4TwoHopExecution(ascCand, q, true, 10n ** 18n, WHYPE, minOut, ADAPTER, 7n)
  assert.deepEqual([ex.target, ex.target2, ex.mid, ex.usePermit2, ex.usePermit2Leg2], [getAddress(RAMSES.router), V4.universalRouter, KNTQ, false, true])
  const l1 = decodeFunctionData({ abi: ramsesRouterAbi, data: ex.callData }).args[0]
  assert.deepEqual([l1.tokenIn, l1.tokenOut, l1.tickSpacing, l1.amountIn, l1.amountOutMinimum], [WHYPE, KNTQ, 50, 10n ** 18n, (q.mid * minOut) / q.out])
  const got = 280n * 10n ** 18n + 3n
  const d = decodeUr(patch(ex.callData2!, ex.amountOffset2!, got))
  assert.equal(d.actions, acts(SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE))
  const [s] = decodeAbiParameters(EXACT_IN_SINGLE, d.params[0])
  assert.equal(s.amountIn, got) // the offset hits amountIn and nothing else
  assert.equal(s.zeroForOne, false) // KNTQ is currency1 of the Ascend pool
  assert.equal(s.amountOutMinimum, minOut)
  assert.deepEqual(decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], d.params[1]), [KNTQ, (1n << 128n) - 1n])
  // unpatched, leg 2's amount is zero (never a usable amount by itself)
  assert.equal(decodeAbiParameters(EXACT_IN_SINGLE, decodeUr(ex.callData2!).params[0])[0].amountIn, 0n)
})

test('route B sell: UR leg 1 (Permit2, exact amount), Ramses leg 2 patched at its amountIn', () => {
  const q = { tickSpacing: 50, mid: 270n * 10n ** 18n, out: 95n * 10n ** 16n }
  const ex = ramsesV4TwoHopExecution(volCand, q, false, 123_456n, WHYPE, 9n * 10n ** 17n, ADAPTER, 7n)
  assert.deepEqual([ex.target, ex.usePermit2, ex.target2, ex.usePermit2Leg2 ?? false, ex.amountOffset2], [V4.universalRouter, true, getAddress(RAMSES.router), false, RAMSES_AMOUNT_IN_OFFSET])
  const [s] = decodeAbiParameters(EXACT_IN_SINGLE, decodeUr(ex.callData).params[0])
  assert.equal(s.amountIn, 123_456n)
  assert.equal(s.zeroForOne, false) // VOL_TOK is currency1 -> VOLTA (currency0)
  const l2 = decodeFunctionData({ abi: ramsesRouterAbi, data: patch(ex.callData2!, ex.amountOffset2!, 77n) }).args[0]
  assert.deepEqual([l2.tokenIn, l2.tokenOut, l2.amountIn, l2.amountOutMinimum], [VOLTA_T, WHYPE, 77n, 9n * 10n ** 17n])
})

test('v4SingleSwapLeg2: offset found once, refuses minOut 0', () => {
  const r = v4SingleSwapLeg2(ascKey, false, 5n, ADAPTER, 1n)
  assert.ok(r.amountOffset > 4n && (r.amountOffset - 4n) % 32n === 0n)
  assert.throws(() => v4SingleSwapLeg2(ascKey, false, 0n, ADAPTER, 1n), /minOut/)
})

/** fake chain: Ascend KNTQ pool of ASC_TOK exists; v4 quoter and Ramses quoter answer with fixed rates */
function fakeClient() {
  const calls = { extsload: 0, path: 0, single: 0, ramses: 0 }
  const live = new Set([slot0Slot(poolId(ascKey))])
  return {
    calls,
    client: {
      readContract: async ({ functionName, args }: any) => {
        assert.equal(functionName, 'extsload')
        calls.extsload++
        return live.has(args[0]) ? `0x${(1n << 96n).toString(16).padStart(64, '0')}` : `0x${'0'.repeat(64)}`
      },
      simulateContract: async ({ functionName, args }: any) => {
        if (functionName === 'quoteExactInput') {
          calls.path++
          return { result: [args[0].exactAmount * 16_000n, 1n] } // A: 1 HYPE -> 16,000
        }
        assert.equal(functionName, 'quoteExactInputSingle')
        calls.single++
        const p = args[0]
        return { result: [p.zeroForOne ? p.exactAmount / 60n : p.exactAmount * 58n, 1n] } // KNTQ <-> token
      },
      call: async (req: any) => {
        assert.equal(req.to, MONTRA_ROUTE_QUOTER_ADDRESS)
        calls.ramses++
        const [, token, buy, amountIn] = decodeFunctionData({ abi: montraRouteQuoterAbi, data: req.data }).args
        const directOut = buy ? amountIn * 281n : amountIn / 285n // WHYPE <-> KNTQ on Ramses
        const zero = '0x0000000000000000000000000000000000000000'
        return { data: encodeFunctionResult({ abi: montraRouteQuoterAbi, functionName: 'quote', result: [{ key: { currency0: zero, currency1: zero, fee: 0, tickSpacing: 0, hooks: zero }, quote: zero, tickSpacing: 0, mid: 0n, out: 0n }, 50, token ? directOut : 0n] as any }) }
      },
    } as any,
  }
}

test('v4TwoHopRoutes: buy and sell of an Ascend KNTQ launch from WHYPE, both route kinds, best first', async () => {
  const { client, calls } = fakeClient()
  const buys = await v4TwoHopRoutes({ client, tokenIn: WHYPE, tokenOut: ASC_TOK, amountIn: 10n ** 18n, whype: WHYPE })
  assert.deepEqual(buys.map((r) => r.venue), ['ramses-v4-2hop', 'v4-2hop']) // 281 * 58 = 16,298 > 16,000
  assert.equal(buys[0].amountOut, 281n * 58n * 10n ** 18n)
  assert.equal(buys[1].amountOut, 16_000n * 10n ** 18n)
  assert.match(buys[0].description, /Ascend buy via KNTQ/)
  assert.equal(buys[0].build(1n, ADAPTER, 1n).usePermit2Leg2, true)
  assert.equal(calls.ramses, 2) // both bridge assets quoted on Ramses in round 1 (parallel with recognition)
  const sells = await v4TwoHopRoutes({ client, tokenIn: ASC_TOK, tokenOut: WHYPE, amountIn: 60n * 10n ** 18n, whype: WHYPE })
  assert.deepEqual(sells.map((r) => r.venue).sort(), ['ramses-v4-2hop', 'v4-2hop'])
  // without Ramses (adapter without the Ramses target): only route A
  const noR = await v4TwoHopRoutes({ client, tokenIn: WHYPE, tokenOut: ASC_TOK, amountIn: 10n, whype: WHYPE, ramses: false })
  assert.deepEqual(noR.map((r) => r.venue), ['v4-2hop'])
})

test('v4TwoHopRoutes: nothing for unknown tokens, the bridge assets themselves, or non-WHYPE pairs', async () => {
  const { client, calls } = fakeClient()
  assert.deepEqual(await v4TwoHopRoutes({ client, tokenIn: WHYPE, tokenOut: VOL_TOK, amountIn: 1n, whype: WHYPE, ramses: false }), [])
  const before = calls.extsload
  assert.deepEqual(await v4TwoHopRoutes({ client, tokenIn: WHYPE, tokenOut: KNTQ, amountIn: 1n, whype: WHYPE }), [])
  assert.deepEqual(await v4TwoHopRoutes({ client, tokenIn: KNTQ, tokenOut: ASC_TOK, amountIn: 1n, whype: WHYPE }), [])
  assert.equal(calls.extsload, before)
})

test('route recipient check (routeCheck.ts): v4 TAKE, Ramses and both legs of a two-leg order must pay the adapter', async () => {
  const { assertRouteRecipient, RouteCheckError, montraTwoHopExecution, MONTRA } = await import('../src')
  const EVIL = getAddress('0x000000000000000000000000000000000000dEaD')
  const ctx = { adapter: ADAPTER, tokenIn: WHYPE, tokenOut: ASC_TOK }
  const isRoute = (e: unknown) => e instanceof RouteCheckError
  const q = { tickSpacing: 50, mid: 281n, out: 16_449n }
  const execs = [
    v4TwoHopExecution(ascCand, true, 10n ** 18n, 1n, ADAPTER, 1n), // A buy
    v4TwoHopExecution(volCand, false, 10n ** 18n, 1n, ADAPTER, 1n), // A sell
    ramsesV4TwoHopExecution(ascCand, q, true, 10n ** 18n, WHYPE, 1n, ADAPTER, 1n), // B buy: Ramses + UR
    ramsesV4TwoHopExecution(volCand, q, false, 10n ** 18n, WHYPE, 1n, ADAPTER, 1n), // B sell: UR + Ramses
  ]
  for (const ex of execs) {
    assertRouteRecipient(ex, ctx)
    assert.throws(() => assertRouteRecipient(ex, { ...ctx, adapter: EVIL }), isRoute)
  }
  // Montra two-hop (Ramses + LaunchRouter)
  const key = { currency0: ASC_TOK, currency1: KNTQ, fee: 0x800000, tickSpacing: 200, hooks: getAddress(MONTRA.hook) }
  const m = montraTwoHopExecution({ key, quote: KNTQ, tickSpacing: 50, mid: 1n, out: 1n, directTickSpacing: 0, directOut: 0n }, { token: ASC_TOK, buy: true, amountIn: 1n, whype: WHYPE }, 1n, ADAPTER, 1n)
  assertRouteRecipient(m, ctx)
  assert.throws(() => assertRouteRecipient(m, { ...ctx, adapter: EVIL }), isRoute)
  // a second leg that pays someone else is refused even when leg 1 is fine
  const evilLeg2 = ramsesV4TwoHopExecution(ascCand, q, true, 10n ** 18n, WHYPE, 1n, EVIL, 1n)
  assert.throws(() => assertRouteRecipient({ ...execs[2], callData2: evilLeg2.callData2 }, ctx), /V4 TAKE pays/)
  assert.throws(() => assertRouteRecipient({ ...execs[2], callData2: undefined }, ctx), /without a second leg/)
  // a V4 action outside the allowed set (e.g. SWEEP 0x14) is refused
  const urAbi2 = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])
  const { encodeAbiParameters: enc, encodeFunctionData: efd } = await import('viem')
  const sweep = efd({ abi: urAbi2, functionName: 'execute', args: ['0x10', [enc([{ type: 'bytes' }, { type: 'bytes[]' }], ['0x14', [enc([{ type: 'address' }, { type: 'address' }], [KNTQ, EVIL])]])], 1n] })
  assert.throws(() => assertRouteRecipient({ target: V4.universalRouter, callData: sweep }, ctx), /0x14 is not allowed/)
})
