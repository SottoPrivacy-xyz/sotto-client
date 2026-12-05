import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeAbiParameters, decodeFunctionData, getAddress, isAddressEqual, parseAbi, type Address, type Hex } from 'viem'
import {
  V4, NATIVE_HYPE, MESA, OBOL, ELYSPUMP, NECTAR, LAUNCHCRAFT, OBOL_PAD, ELYSPUMP_POOL_MANAGER, ELYSPUMP_UNIVERSAL_ROUTER,
  PATCHED_QUOTER_ADDRESS, PENDING_ALLOWLIST_LAUNCHPADS, NO_POOL_TTL_MS, poolId, slot0Slot, sortedKey, launchcraftKey,
  launchpadVenueRoutes, pendingLaunchpadRoutes, enabledPendingLaunchpads, patchedQuoterCode, recognizeLaunchToken,
  launchcraftExecution, obolSellExecution, type V4PoolKey,
} from '../src'

const WHYPE = getAddress('0xbA876237B0F021A6c6D852d6c26E107997cC5E81')
const VSA = getAddress('0x1F7BA985Ea8Cc75c99Ea44b39c96e40216B705f3')
const TSA = getAddress('0x3dF230EF0F7A5E15EBd84d20743912bac79bf834')
const TOKEN = getAddress('0x1aF58Ae1aDc60bA0C4013553C55e617de46c23bB')
const ADAPTER = getAddress('0x00000000000000000000000000000000000ADA97')
const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])
const launchcraftAbi = parseAbi([
  'function buy(address token, uint256 minTokensOut, uint16 maxFeeBps, address recipient, uint256 deadline, address referrer) payable returns (uint256 tokensOut)',
  'function sell(address token, uint256 tokensIn, uint256 minHypeOut, uint16 maxFeeBps, address recipient, uint256 deadline, address referrer) returns (uint256 hypeOut)',
])
const obolAbi = parseAbi(['function sell(address coin, uint256 amountIn, uint256 minOut, uint256 deadline)'])
const LIVE = `0x${(79228162514264337593543950336n).toString(16).padStart(64, '0')}`
const ZERO = `0x${'0'.repeat(64)}`
const FAKE_QUOTER_CODE = `0x6080aa${V4.poolManager.slice(2).toLowerCase()}bb${V4.poolManager.slice(2).toLowerCase()}cc` as Hex

interface World {
  live: { pm: Address; key: V4PoolKey }[]
  targets?: Record<string, Address[]> // adapter -> allowlisted targets
  quote?: (key: V4PoolKey, zeroForOne: boolean, amount: bigint, hookData: Hex) => bigint
  interfaceFeeBps?: number
  obol?: Record<string, 'curve' | 'graduated'>
}

/** fake PublicClient for every read the venues make */
function fakeClient(w: World) {
  const calls = { extsload: [] as Address[], quoter: [] as { address: Address; code?: Hex; hookData: Hex }[], isTarget: 0 }
  const client = {
    getCode: async ({ address }: any) => (isAddressEqual(address, V4.quoter) ? FAKE_QUOTER_CODE : '0x'),
    readContract: async ({ address, functionName, args }: any) => {
      if (functionName === 'extsload') {
        calls.extsload.push(address)
        const live = w.live.some((p) => isAddressEqual(p.pm, address) && slot0Slot(poolId(p.key)) === args[0]) // read per call: tests add pools later
        return live ? LIVE : ZERO
      }
      if (functionName === 'isTarget') {
        calls.isTarget++
        return (w.targets?.[getAddress(address)] ?? []).some((t) => isAddressEqual(t, args[0]))
      }
      if (functionName === 'interfaceFeeBps') return w.interfaceFeeBps ?? 0
      if (functionName === 'coins') {
        assert.ok(isAddressEqual(address, OBOL_PAD))
        const s = w.obol?.[getAddress(args[0])]
        const z = NATIVE_HYPE
        return [s ? ADAPTER : z, z, s === 'graduated' ? V4.poolManager : z, 0n, 0n, 0n, 0n, 0n, 0n]
      }
      if (functionName === 'quoteSell') return [args[1] / 1000n, 1n]
      throw new Error(`unexpected read ${functionName}`)
    },
    simulateContract: async ({ address, functionName, args, stateOverride }: any) => {
      assert.equal(functionName, 'quoteExactInputSingle')
      const p = args[0]
      calls.quoter.push({ address, code: stateOverride?.[0]?.code, hookData: p.hookData })
      const out = w.quote ? w.quote(p.poolKey, p.zeroForOne, p.exactAmount, p.hookData) : p.exactAmount * 3n
      if (out === 0n) throw new Error('execution reverted')
      return { result: [out, 1n] }
    },
  }
  return { client: client as any, calls }
}

function decodeUr(callData: Hex) {
  const { args } = decodeFunctionData({ abi: urAbi, data: callData })
  const [actions, params] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], args[1][0])
  const take = decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], params[2])
  return { actions, take }
}

test('Mesa and Obol (graduated) are integrated: native-HYPE pools on the official PoolManager via UR 2.1.2', async () => {
  assert.deepEqual([MESA.fee, MESA.tickSpacing, MESA.hooks[0]], [0, 200, '0xE928F2336051cBD5B9D4531C25EaDd13f9A82aeC'])
  assert.deepEqual([OBOL.fee, OBOL.tickSpacing, OBOL.hooks[0]], [0, 1, OBOL_PAD])
  const mesaKey = sortedKey(NATIVE_HYPE, TOKEN, MESA.fee, MESA.tickSpacing, MESA.hooks[0])
  // the on-chain pool id of the graduated Obol coin 0x52c8...5229 (Initialize at block 1,961,047)
  const obolKey = sortedKey(NATIVE_HYPE, '0x52c8d23EB61513d8d812bbCe1BD1f85941655229', 0, 1, OBOL_PAD)
  assert.equal(poolId(obolKey), '0xadd5db53fc146f667ac4a7539d1f95d75349d0d5a3a6e9df33367c7c21f6d176')
  const { client, calls } = fakeClient({ live: [{ pm: V4.poolManager, key: mesaKey }] })
  const [buy] = await launchpadVenueRoutes({ client, tokenIn: WHYPE, tokenOut: TOKEN, amountIn: 1000n, whype: WHYPE })
  assert.equal(buy.venue as string, 'mesa')
  assert.equal(buy.amountOut, 3000n)
  const ex = buy.build(1n, ADAPTER, 1n)
  assert.deepEqual([ex.target, ex.nativeIn, ex.nativeOut, ex.usePermit2], [V4.universalRouter, true, false, false])
  assert.deepEqual(decodeUr(ex.callData).take, [TOKEN, ADAPTER, 0n])
  assert.ok(calls.quoter.every((q) => q.address === V4.quoter && q.code === undefined)) // official quoter, no override
  assert.ok(calls.extsload.every((a) => a === V4.poolManager))
})

test('pending launchpads stay off without adapters, or until isTarget is true on EVERY adapter', async () => {
  const key = sortedKey(NATIVE_HYPE, TOKEN, ELYSPUMP.fee, ELYSPUMP.tickSpacing, ELYSPUMP.hooks[0])
  const world: World = { live: [{ pm: ELYSPUMP_POOL_MANAGER, key }] }
  const r0 = await launchpadVenueRoutes({ client: fakeClient(world).client, tokenIn: WHYPE, tokenOut: TOKEN, amountIn: 1000n, whype: WHYPE })
  assert.equal(r0.length, 0) // no adapters given: pending venues not even checked
  const r1 = await launchpadVenueRoutes({ client: fakeClient(world).client, tokenIn: WHYPE, tokenOut: TOKEN, amountIn: 1000n, whype: WHYPE, adapters: [VSA, TSA] })
  assert.equal(r1.length, 0) // not allowlisted
  const half = fakeClient({ ...world, targets: { [VSA]: [ELYSPUMP_UNIVERSAL_ROUTER] } })
  assert.equal((await enabledPendingLaunchpads(half.client, [VSA, TSA])).length, 0) // vault adapter only: still off
  const both = fakeClient({ ...world, targets: { [VSA]: [ELYSPUMP_UNIVERSAL_ROUTER], [TSA]: [ELYSPUMP_UNIVERSAL_ROUTER] } })
  assert.deepEqual((await enabledPendingLaunchpads(both.client, [VSA, TSA])).map((p) => p.id), ['elyspump', 'nectar'])
  const r2 = await launchpadVenueRoutes({ client: both.client, tokenIn: WHYPE, tokenOut: TOKEN, amountIn: 1000n, whype: WHYPE, adapters: [VSA, TSA] })
  assert.equal(r2.length, 1)
  assert.equal(r2[0].venue as string, 'elyspump')
  const ex = r2[0].build(5n, ADAPTER, 1n)
  assert.deepEqual([ex.target, ex.nativeIn, ex.usePermit2], [ELYSPUMP_UNIVERSAL_ROUTER, true, false])
  // recognition reads the ElysPump PoolManager, the quote runs the patched quoter injected by state override
  assert.ok(both.calls.extsload.some((a) => a === ELYSPUMP_POOL_MANAGER))
  const q = both.calls.quoter.find((c) => c.address === PATCHED_QUOTER_ADDRESS)!
  assert.ok(q.code!.includes(ELYSPUMP_POOL_MANAGER.slice(2).toLowerCase()))
  assert.ok(!q.code!.includes(V4.poolManager.slice(2).toLowerCase()))
  // the sell leg: token in through Permit2, native HYPE out wrapped by the adapter
  const [sell] = await pendingLaunchpadRoutes({ client: both.client, tokenIn: TOKEN, tokenOut: WHYPE, amountIn: 999n, whype: WHYPE, adapters: [VSA, TSA] })
  const es = sell.build(1n, ADAPTER, 1n)
  assert.deepEqual([es.nativeIn, es.nativeOut, es.usePermit2], [false, true, true])
  assert.deepEqual(decodeUr(es.callData).take, [NATIVE_HYPE, ADAPTER, 0n])
})

test('patchedQuoterCode swaps every PoolManager reference, refuses code without one', async () => {
  const { client } = fakeClient({ live: [] })
  const code = await patchedQuoterCode(client, ELYSPUMP_POOL_MANAGER)
  assert.equal(code.split(ELYSPUMP_POOL_MANAGER.slice(2).toLowerCase()).length - 1, 2)
  const bad = { ...client, getCode: async () => '0x6080' }
  await assert.rejects(patchedQuoterCode(bad as any, ELYSPUMP_POOL_MANAGER), /no PoolManager/)
})

test('Nectar graduated pools: WHYPE pair on the ElysPump PoolManager, same target', async () => {
  assert.equal(NECTAR.router, ELYSPUMP_UNIVERSAL_ROUTER)
  const key = sortedKey(WHYPE, TOKEN, NECTAR.fee, NECTAR.tickSpacing, NECTAR.hooks[0])
  const { client } = fakeClient({ live: [{ pm: ELYSPUMP_POOL_MANAGER, key }], targets: { [VSA]: [ELYSPUMP_UNIVERSAL_ROUTER] } })
  const [r] = await pendingLaunchpadRoutes({ client, tokenIn: WHYPE, tokenOut: TOKEN, amountIn: 10n, whype: WHYPE, adapters: [VSA] })
  assert.equal(r.venue as string, 'nectar')
  const ex = r.build(1n, ADAPTER, 1n)
  assert.deepEqual([ex.nativeIn, ex.usePermit2], [false, true]) // WHYPE pool: ERC-20 in through Permit2
})

test('LaunchCraft: router fee off the HYPE side, maxFeeBps in hookData and calldata, exact-input buy / sell', async () => {
  const key = launchcraftKey(TOKEN)
  assert.deepEqual([key.currency0, key.fee, key.tickSpacing, key.hooks], [NATIVE_HYPE, 0, 200, LAUNCHCRAFT.hook])
  const lc = PENDING_ALLOWLIST_LAUNCHPADS.find((p) => p.id === 'launchcraft')!
  const { client, calls } = fakeClient({
    live: [{ pm: LAUNCHCRAFT.poolManager, key }], targets: { [VSA]: [LAUNCHCRAFT.router] }, interfaceFeeBps: 100,
    quote: (_k, z, a) => (z ? a * 10n : a / 10n),
  })
  const [buy] = await pendingLaunchpadRoutes({ client, tokenIn: WHYPE, tokenOut: TOKEN, amountIn: 10_000n, whype: WHYPE, adapters: [VSA], launchpads: [lc] })
  assert.equal(buy.amountOut, 99_000n) // (10,000 - 1%) * 10
  const hd = calls.quoter[0].hookData
  assert.deepEqual(decodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], hd), [1000n, NATIVE_HYPE])
  assert.equal(calls.quoter[0].address, PATCHED_QUOTER_ADDRESS)
  const eb = buy.build(98_000n, ADAPTER, 7n)
  assert.deepEqual([eb.target, eb.nativeIn, eb.nativeOut, eb.usePermit2], [LAUNCHCRAFT.router, true, false, false])
  const db = decodeFunctionData({ abi: launchcraftAbi, data: eb.callData })
  assert.equal(db.functionName, 'buy')
  assert.deepEqual(db.args, [TOKEN, 98_000n, 1000, ADAPTER, 7n, NATIVE_HYPE])

  const [sell] = await pendingLaunchpadRoutes({ client, tokenIn: TOKEN, tokenOut: WHYPE, amountIn: 50_000n, whype: WHYPE, adapters: [VSA], launchpads: [lc] })
  assert.equal(sell.amountOut, 4950n) // 50,000 / 10 - 1%
  const es = sell.build(4900n, ADAPTER, 7n)
  assert.deepEqual([es.nativeIn, es.nativeOut, es.usePermit2], [false, true, false]) // plain approve of exactly amountIn
  assert.deepEqual(decodeFunctionData({ abi: launchcraftAbi, data: es.callData }).args, [TOKEN, 50_000n, 4900n, 1000, ADAPTER, 7n, NATIVE_HYPE])
  assert.throws(() => launchcraftExecution(TOKEN, true, 1n, 0n, ADAPTER, 1n), /minOut/)
  assert.throws(() => launchcraftExecution(TOKEN, true, 1n, 1n, NATIVE_HYPE, 1n), /recipient/)
})

test('Obol curve: sells of coins still on the curve only (curve buys refund 1 wei: not adapter-compatible)', async () => {
  const oc = PENDING_ALLOWLIST_LAUNCHPADS.find((p) => p.id === 'obol-curve')!
  assert.equal(oc.verified, false)
  const GRAD = getAddress('0x52c8d23EB61513d8d812bbCe1BD1f85941655229')
  const { client } = fakeClient({ live: [], targets: { [VSA]: [OBOL_PAD] }, obol: { [TOKEN]: 'curve', [GRAD]: 'graduated' } })
  const args = { client, whype: WHYPE, adapters: [VSA], launchpads: [oc] }
  const [sell] = await pendingLaunchpadRoutes({ ...args, tokenIn: TOKEN, tokenOut: WHYPE, amountIn: 5_000_000n })
  assert.equal(sell.amountOut, 5000n)
  const ex = sell.build(4000n, ADAPTER, 9n)
  assert.deepEqual([ex.target, ex.nativeIn, ex.nativeOut, ex.usePermit2], [OBOL_PAD, false, true, false])
  assert.deepEqual(decodeFunctionData({ abi: obolAbi, data: ex.callData }).args, [TOKEN, 5_000_000n, 4000n, 9n])
  assert.equal((await pendingLaunchpadRoutes({ ...args, tokenIn: WHYPE, tokenOut: TOKEN, amountIn: 10n })).length, 0) // no buys
  assert.equal((await pendingLaunchpadRoutes({ ...args, tokenIn: GRAD, tokenOut: WHYPE, amountIn: 10n })).length, 0) // graduated: v4 pool
  assert.throws(() => obolSellExecution(TOKEN, 1n, 0n, 1n), /minOut/)
})

test('a launch pool that appears after a failed lookup is found within NO_POOL_TTL_MS (sniping)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const key = sortedKey(NATIVE_HYPE, TOKEN, MESA.fee, MESA.tickSpacing, MESA.hooks[0])
  const world: World = { live: [] }
  const { client } = fakeClient(world)
  assert.equal((await recognizeLaunchToken(client, TOKEN, [MESA])).length, 0)
  world.live.push({ pm: V4.poolManager, key }) // the launch transaction lands
  assert.equal((await recognizeLaunchToken(client, TOKEN, [MESA])).length, 0) // still the remembered miss
  t.mock.timers.tick(NO_POOL_TTL_MS + 1)
  assert.equal((await recognizeLaunchToken(client, TOKEN, [MESA])).length, 1)
  // a found pool is kept (DISCOVERY_TTL_MS), even across the short miss window
  t.mock.timers.tick(NO_POOL_TTL_MS + 1)
  ;(client as any).readContract = async () => { throw new Error('no RPC needed') }
  assert.equal((await recognizeLaunchToken(client, TOKEN, [MESA])).length, 1)
})
