import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeAbiParameters, decodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem'
import {
  ASCEND, VOLTA, V4, NATIVE_HYPE, LAUNCHPADS, poolId, slot0Slot, sortedKey, v4SwapCall, v4Execution, launchpadRoutes,
  launchpadVenueRoutes, recognizeLaunchToken, SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE, V4_SWAP, type V4PoolKey,
} from '../src'

const WHYPE = getAddress('0xbA876237B0F021A6c6D852d6c26E107997cC5E81')
const USDC = getAddress('0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65')
const ELYS10 = getAddress('0xE37395cA8F5c2B0ca315e9DdF86a1Bbf714B528b') // an Ascend launch (WHYPE pair)
const PAYIUM = getAddress('0x448275bD3c9032765BB692c80398d428B7f53023') // a Volta launch (native HYPE pair)
const ADAPTER = getAddress('0x00000000000000000000000000000000000ADA97')
const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])

const SWAP_PARAMS = [{
  type: 'tuple',
  components: [
    { name: 'poolKey', type: 'tuple', components: [
      { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' },
      { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' },
    ] },
    { name: 'zeroForOne', type: 'bool' },
    { name: 'amountIn', type: 'uint128' },
    { name: 'amountOutMinimum', type: 'uint128' },
    { name: 'minHopPriceX36', type: 'uint256' },
    { name: 'hookData', type: 'bytes' },
  ],
}] as const

function decodeUr(callData: Hex) {
  const { functionName, args } = decodeFunctionData({ abi: urAbi, data: callData })
  assert.equal(functionName, 'execute')
  const [commands, inputs, deadline] = args
  assert.equal(commands, '0x10') // V4_SWAP
  assert.equal(inputs.length, 1)
  const [actions, params] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], inputs[0])
  const [swap] = decodeAbiParameters(SWAP_PARAMS, params[0])
  const settle = decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], params[1])
  const take = decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], params[2])
  return { actions, swap, settle, take, deadline, n: params.length }
}

test('pool id matches the on-chain Ascend pool of ELYS10 (also Kyber pool id)', () => {
  const key = sortedKey(ELYS10, WHYPE, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  assert.equal(key.currency0, WHYPE) // WHYPE < ELYS10
  assert.equal(poolId(key), '0x1b4eb8b79bd6bf934b5e9ad85d5fe4ba5fddefe52979a9a87e88272bdb528088')
  // StateLibrary: slot0 = keccak256(poolId . 6)
  assert.equal(slot0Slot(poolId(key)).length, 66)
  // native HYPE is always currency0
  assert.equal(sortedKey(PAYIUM, NATIVE_HYPE, 0, 60, VOLTA.hooks[0]).currency0, NATIVE_HYPE)
})

test('v4SwapCall: V4_SWAP with SWAP_EXACT_IN_SINGLE -> SETTLE_ALL(max = amountIn) -> TAKE(recipient, all)', () => {
  const key = sortedKey(ELYS10, WHYPE, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  const cd = v4SwapCall(key, true, 10n ** 17n, 123n, ADAPTER, 1_800_000_000n)
  const d = decodeUr(cd)
  assert.equal(V4_SWAP, 0x10)
  assert.equal(d.actions, `0x${[SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE].map((x) => x.toString(16).padStart(2, '0')).join('')}`)
  assert.equal(d.n, 3)
  assert.deepEqual(d.swap.poolKey, key)
  assert.equal(d.swap.zeroForOne, true)
  assert.equal(d.swap.amountIn, 10n ** 17n)
  assert.equal(d.swap.amountOutMinimum, 123n)
  assert.equal(d.swap.minHopPriceX36, 0n)
  assert.equal(d.swap.hookData, '0x')
  assert.deepEqual(d.settle, [WHYPE, 10n ** 17n]) // pays exactly amountIn
  assert.deepEqual(d.take, [ELYS10, ADAPTER, 0n]) // 0 = OPEN_DELTA: the whole output, to the adapter
  assert.equal(d.deadline, 1_800_000_000n)
})

test('v4SwapCall refuses unsafe parameters', () => {
  const key = sortedKey(ELYS10, WHYPE, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  assert.throws(() => v4SwapCall(key, true, 1n, 0n, ADAPTER, 1n), /minOut/)
  assert.throws(() => v4SwapCall(key, true, 0n, 1n, ADAPTER, 1n), /amountIn/)
  assert.throws(() => v4SwapCall(key, true, 1n << 128n, 1n, ADAPTER, 1n), /amountIn/)
  assert.throws(() => v4SwapCall(key, true, 1n, 1n, NATIVE_HYPE, 1n), /recipient/)
})

test('v4Execution flags: ERC-20 in via Permit2, native in via value, native out wrapped by the adapter', () => {
  const ascend = sortedKey(ELYS10, WHYPE, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  const volta = sortedKey(PAYIUM, NATIVE_HYPE, VOLTA.fee, VOLTA.tickSpacing, VOLTA.hooks[0])
  const e1 = v4Execution(ascend, true, 1000n, 1n, ADAPTER, 1n)
  assert.deepEqual([e1.target, e1.nativeIn, e1.nativeOut, e1.usePermit2], [V4.universalRouter, false, false, true])
  const e2 = v4Execution(volta, true, 1000n, 1n, ADAPTER, 1n) // HYPE -> PAYIUM
  assert.deepEqual([e2.nativeIn, e2.nativeOut, e2.usePermit2], [true, false, false])
  const e3 = v4Execution(volta, false, 1000n, 1n, ADAPTER, 1n) // PAYIUM -> HYPE
  assert.deepEqual([e3.nativeIn, e3.nativeOut, e3.usePermit2], [false, true, true])
  assert.deepEqual(decodeUr(e3.callData).settle, [PAYIUM, 1000n])
  assert.deepEqual(decodeUr(e3.callData).take, [NATIVE_HYPE, ADAPTER, 0n])
  // the Universal Router is already a whitelisted adapter target (UNIVERSAL_ROUTER_212 in DeployFresh)
  assert.equal(V4.universalRouter, '0xA13f7611115752DEB2B13813BDDE16A5073e4b45')
})

/** fake PublicClient: `live` pools are initialized, the quoter returns `quote(key, zeroForOne, amount)` */
function fakeClient(live: V4PoolKey[], quote: (key: V4PoolKey, zeroForOne: boolean, amount: bigint) => bigint) {
  const slots = new Map(live.map((k) => [slot0Slot(poolId(k)), k]))
  const calls = { extsload: 0, quote: 0 }
  const client = {
    readContract: async ({ address, functionName, args }: any) => {
      assert.equal(functionName, 'extsload')
      assert.equal(address, V4.poolManager)
      calls.extsload++
      return slots.has(args[0]) ? `0x${(79228162514264337593543950336n).toString(16).padStart(64, '0')}` : `0x${'0'.repeat(64)}`
    },
    simulateContract: async ({ address, functionName, args }: any) => {
      assert.equal(functionName, 'quoteExactInputSingle')
      assert.equal(address, V4.quoter)
      calls.quote++
      const p = args[0]
      const out = quote(p.poolKey, p.zeroForOne, p.exactAmount)
      if (out === 0n) throw new Error('execution reverted: NotEnoughLiquidity')
      return { result: [out, 100_000n] }
    },
  }
  return { client: client as any, calls }
}

test('launchpadRoutes: Ascend buy and sell in the WHYPE pool (ERC-20 in, Permit2)', async () => {
  const key = sortedKey(ELYS10, WHYPE, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  const { client } = fakeClient([key], (_k, z, a) => (z ? a * 1_000_000n : a / 2_000_000n))
  const buys = await launchpadRoutes({ client, launchpad: ASCEND, tokenIn: WHYPE, tokenOut: ELYS10, amountIn: 10n ** 17n, whype: WHYPE })
  assert.equal(buys.length, 1)
  assert.equal(buys[0].venue as string, 'ascend')
  assert.equal(buys[0].amountOut, 10n ** 23n)
  const ex = buys[0].build(9n * 10n ** 22n, ADAPTER, 1n)
  assert.deepEqual([ex.target, ex.nativeIn, ex.usePermit2], [V4.universalRouter, false, true])
  const d = decodeUr(ex.callData)
  assert.equal(d.swap.zeroForOne, true)
  assert.equal(d.swap.amountIn, 10n ** 17n)
  assert.equal(d.swap.amountOutMinimum, 9n * 10n ** 22n)

  const sells = await launchpadRoutes({ client, launchpad: ASCEND, tokenIn: ELYS10, tokenOut: WHYPE, amountIn: 10n ** 23n, whype: WHYPE })
  assert.equal(sells.length, 1)
  assert.equal(decodeUr(sells[0].build(1n, ADAPTER, 1n).callData).swap.zeroForOne, false)
})

test('launchpadRoutes: Volta native-HYPE pool is reached with WHYPE (adapter unwraps / wraps)', async () => {
  const key = sortedKey(PAYIUM, NATIVE_HYPE, VOLTA.fee, VOLTA.tickSpacing, VOLTA.hooks[0])
  const { client } = fakeClient([key], (_k, z, a) => (z ? a * 24n : a / 25n))
  const [buy] = await launchpadRoutes({ client, launchpad: VOLTA, tokenIn: WHYPE, tokenOut: PAYIUM, amountIn: 1000n, whype: WHYPE })
  const eb = buy.build(1n, ADAPTER, 1n)
  assert.deepEqual([eb.nativeIn, eb.nativeOut, eb.usePermit2], [true, false, false])
  const [sell] = await launchpadRoutes({ client, launchpad: VOLTA, tokenIn: PAYIUM, tokenOut: WHYPE, amountIn: 1000n, whype: WHYPE })
  const es = sell.build(1n, ADAPTER, 1n)
  assert.deepEqual([es.nativeIn, es.nativeOut, es.usePermit2], [false, true, true])
  assert.equal(sell.amountOut, 40n)
})

test('launchpadRoutes: no route for unknown tokens, unsupported pairs, or reverting quotes', async () => {
  const key = sortedKey(PAYIUM, NATIVE_HYPE, VOLTA.fee, VOLTA.tickSpacing, VOLTA.hooks[0])
  const { client, calls } = fakeClient([key], () => 0n) // e.g. one-sided pool: nothing to sell into yet
  assert.equal((await launchpadRoutes({ client, launchpad: VOLTA, tokenIn: PAYIUM, tokenOut: WHYPE, amountIn: 1000n, whype: WHYPE })).length, 0)
  assert.equal(calls.quote, 1)
  // not a Volta launch: no quote call at all
  calls.quote = 0
  assert.equal((await launchpadRoutes({ client, launchpad: VOLTA, tokenIn: WHYPE, tokenOut: ELYS10, amountIn: 1000n, whype: WHYPE })).length, 0)
  assert.equal(calls.quote, 0)
  // neither side is a pair asset of the launchpad
  const before = calls.extsload
  assert.equal((await launchpadRoutes({ client, launchpad: VOLTA, tokenIn: ELYS10, tokenOut: PAYIUM, amountIn: 1000n, whype: WHYPE })).length, 0)
  assert.equal(calls.extsload, before)
})

test('launchpadVenueRoutes / recognizeLaunchToken across all integrated launchpads', async () => {
  const a = sortedKey(ELYS10, WHYPE, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  const u = sortedKey(ELYS10, USDC, ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0])
  const { client } = fakeClient([a, u], (k, _z, amt) => (k.currency0 === USDC || k.currency1 === USDC ? amt * 5n : amt * 7n))
  const pools = await recognizeLaunchToken(client, ELYS10)
  assert.deepEqual(pools.map((p) => [p.launchpad.id, p.quote]), [['ascend', WHYPE], ['ascend', USDC]])
  const r = await launchpadVenueRoutes({ client, tokenIn: WHYPE, tokenOut: ELYS10, amountIn: 10n, whype: WHYPE })
  assert.equal(r.length, 1) // the USDC pool is not a WHYPE route
  assert.equal(r[0].amountOut, 70n)
  const ru = await launchpadVenueRoutes({ client, tokenIn: USDC, tokenOut: ELYS10, amountIn: 10n, whype: WHYPE })
  assert.equal(ru[0].amountOut, 50n)
  assert.deepEqual(LAUNCHPADS.map((l) => l.id), ['ascend', 'volta', 'clanker', 'obol', 'mesa'])
})
