import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, isAddressEqual, keccak256, toHex, type Address, type Hex } from 'viem'
import {
  V4, NATIVE_HYPE, MONTRA, ASCEND, OBOL, MESA, ELYSPUMP, LAUNCHCRAFT, ELYSPUMP_POOL_MANAGER, ELYSPUMP_UNIVERSAL_ROUTER,
  LAUNCH_SOURCES, PENDING_LAUNCH_SOURCES, INITIALIZE_EVENT, findNewLaunches, isLaunchTradable, sortedKey, poolId,
  type V4PoolKey, type Launch,
} from '../src'

const WHYPE = getAddress('0xbA876237B0F021A6c6D852d6c26E107997cC5E81')
const KNTQ = getAddress('0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0')
const STOCK = getAddress('0x11265018bF2d5a99fb71EFaE73aD670203C1dF44') // a Montra quote asset we do not route
const VSA = getAddress('0x1F7BA985Ea8Cc75c99Ea44b39c96e40216B705f3')
const TSA = getAddress('0x3dF230EF0F7A5E15EBd84d20743912bac79bf834')
const tok = (n: number) => getAddress(`0x${n.toString(16).padStart(4, '0')}${'ab'.repeat(18)}`)

interface Init { pm: Address; key: V4PoolKey; block: bigint }

function fakeClient(o: { inits: Init[]; head: bigint; quote?: (address: Address, args: any) => bigint; targets?: Address[]; failRangesAbove?: bigint }) {
  const calls = { getLogs: [] as { address: Address; fromBlock: bigint; toBlock: bigint }[], sim: [] as Address[] }
  const client = {
    getBlockNumber: async () => o.head,
    getCode: async () => `0x60${V4.poolManager.slice(2).toLowerCase()}` as Hex,
    getLogs: async ({ address, event, fromBlock, toBlock }: any) => {
      assert.equal(event, INITIALIZE_EVENT)
      if (o.failRangesAbove !== undefined && toBlock - fromBlock > o.failRangesAbove) throw new Error('query exceeds max results')
      calls.getLogs.push({ address, fromBlock, toBlock })
      return o.inits
        .filter((i) => isAddressEqual(i.pm, address) && i.block >= fromBlock && i.block <= toBlock)
        .map((i, n) => ({
          args: { id: poolId(i.key), currency0: i.key.currency0, currency1: i.key.currency1, fee: i.key.fee, tickSpacing: i.key.tickSpacing, hooks: i.key.hooks, sqrtPriceX96: 1n, tick: 0 },
          blockNumber: i.block, transactionHash: keccak256(toHex(`tx${i.block}:${n}`)), logIndex: n,
        }))
    },
    readContract: async ({ functionName, args }: any) => {
      if (functionName === 'isTarget') return (o.targets ?? []).some((t) => isAddressEqual(t, args[0]))
      if (functionName === 'interfaceFeeBps') return 0
      throw new Error(`unexpected read ${functionName}`)
    },
    simulateContract: async ({ address, args }: any) => {
      calls.sim.push(address)
      const out = o.quote ? o.quote(address, args) : 1n
      if (out === 0n) throw new Error('execution reverted')
      return { result: functionNameResult(address, out) }
    },
  }
  return { client: client as any, calls }
}
// Montra's LaunchRouter.quoteExactIn returns one uint256, the V4Quoter (amountOut, gasEstimate)
const functionNameResult = (address: Address, out: bigint) => (isAddressEqual(address, MONTRA.launchRouter) ? out : [out, 1n])

const montraKey = (t: Address, q: Address = NATIVE_HYPE) => sortedKey(q, t, 0x800000, 200, MONTRA.hook)

test('findNewLaunches: every integrated launchpad from Initialize logs, token / pair asset / key, oldest first', async () => {
  const inits: Init[] = [
    { pm: V4.poolManager, key: sortedKey(WHYPE, tok(1), ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0]), block: 120n },
    { pm: V4.poolManager, key: montraKey(tok(2)), block: 110n },
    { pm: V4.poolManager, key: montraKey(tok(3), KNTQ), block: 130n },
    { pm: V4.poolManager, key: sortedKey(NATIVE_HYPE, tok(4), OBOL.fee, OBOL.tickSpacing, OBOL.hooks[0]), block: 140n }, // Obol graduation
    { pm: V4.poolManager, key: sortedKey(NATIVE_HYPE, tok(5), MESA.fee, MESA.tickSpacing, MESA.hooks[0]), block: 150n },
    { pm: V4.poolManager, key: sortedKey(NATIVE_HYPE, tok(6), 3000, 60, NATIVE_HYPE), block: 115n }, // plain pool: not a launch
    { pm: V4.poolManager, key: sortedKey(NATIVE_HYPE, tok(7), ASCEND.fee, 60, ASCEND.hooks[0]), block: 116n }, // wrong shape
    { pm: V4.poolManager, key: montraKey(tok(8), STOCK), block: 117n }, // Montra launch in a pair asset we do not route
    { pm: ELYSPUMP_POOL_MANAGER, key: sortedKey(NATIVE_HYPE, tok(9), ELYSPUMP.fee, ELYSPUMP.tickSpacing, ELYSPUMP.hooks[0]), block: 125n },
    { pm: V4.poolManager, key: montraKey(tok(10)), block: 99n }, // before the range
  ]
  const { client, calls } = fakeClient({ inits, head: 200n })
  // L8: Mesa / Obol hooks are not shown to gate pool initialisation (spoofable launches): only on request
  const gated = await findNewLaunches(client, { fromBlock: 100n })
  assert.deepEqual(gated.map((x) => x.launchpad), ['montra', 'ascend', 'montra'])
  const l = await findNewLaunches(client, { fromBlock: 100n, includeUngated: true })
  assert.deepEqual(l.map((x) => [x.launchpad, x.token, x.quote, x.blockNumber]), [
    ['montra', tok(2), NATIVE_HYPE, 110n],
    ['ascend', tok(1), WHYPE, 120n],
    ['montra', tok(3), KNTQ, 130n],
    ['obol', tok(4), NATIVE_HYPE, 140n],
    ['mesa', tok(5), NATIVE_HYPE, 150n],
  ])
  assert.ok(l.every((x) => x.integrated && isAddressEqual(x.poolManager, V4.poolManager)))
  assert.equal(l[0].target, MONTRA.launchRouter)
  assert.equal(l[1].target, V4.universalRouter)
  assert.equal(l[1].poolId, poolId(l[1].poolKey))
  // only the official PoolManager is read when pending launchpads are not asked for
  assert.ok(calls.getLogs.every((c) => c.address === V4.poolManager))
  assert.equal(LAUNCH_SOURCES[0].id, 'montra')
})

test('findNewLaunches: pending launchpads on their own PoolManagers with includePending, marked not integrated', async () => {
  const lcKey = sortedKey(NATIVE_HYPE, tok(11), LAUNCHCRAFT.fee, LAUNCHCRAFT.tickSpacing, LAUNCHCRAFT.hook)
  const inits: Init[] = [
    { pm: ELYSPUMP_POOL_MANAGER, key: sortedKey(NATIVE_HYPE, tok(9), ELYSPUMP.fee, ELYSPUMP.tickSpacing, ELYSPUMP.hooks[0]), block: 125n },
    { pm: LAUNCHCRAFT.poolManager, key: lcKey, block: 126n },
    { pm: V4.poolManager, key: lcKey, block: 127n }, // same key on another PoolManager: not LaunchCraft's
  ]
  const { client } = fakeClient({ inits, head: 200n })
  const l = await findNewLaunches(client, { fromBlock: 0n, includePending: true })
  assert.deepEqual(l.map((x) => [x.launchpad, x.integrated, x.target]), [
    ['elyspump', false, ELYSPUMP_UNIVERSAL_ROUTER],
    ['launchcraft', false, LAUNCHCRAFT.router],
  ])
  assert.deepEqual(PENDING_LAUNCH_SOURCES.map((s) => s.id), ['elyspump', 'nectar', 'launchcraft'])
})

test('findNewLaunches: block ranges are chunked, refused ranges split, empty range is free', async () => {
  const inits: Init[] = [{ pm: V4.poolManager, key: montraKey(tok(1)), block: 7_777n }]
  const { client, calls } = fakeClient({ inits, head: 20_000n, failRangesAbove: 1_000n })
  const l = await findNewLaunches(client, { fromBlock: 1n, toBlock: 10_000n, maxBlockRange: 4_000n })
  assert.equal(l.length, 1)
  assert.ok(calls.getLogs.every((c) => c.toBlock - c.fromBlock <= 1_000n))
  assert.equal(calls.getLogs[0].fromBlock, 1n)
  assert.equal(calls.getLogs[calls.getLogs.length - 1].toBlock, 10_000n)
  const n = calls.getLogs.length
  assert.deepEqual(await findNewLaunches(client, { fromBlock: 10n, toBlock: 9n }), [])
  assert.equal(calls.getLogs.length, n)
})

test('isLaunchTradable: buy quote > 0 through the right quoter, pending ones need isTarget on every adapter', async () => {
  const inits: Init[] = [
    { pm: V4.poolManager, key: montraKey(tok(2)), block: 1n },
    { pm: V4.poolManager, key: sortedKey(WHYPE, tok(1), ASCEND.fee, ASCEND.tickSpacing, ASCEND.hooks[0]), block: 2n },
    { pm: ELYSPUMP_POOL_MANAGER, key: sortedKey(NATIVE_HYPE, tok(9), ELYSPUMP.fee, ELYSPUMP.tickSpacing, ELYSPUMP.hooks[0]), block: 3n },
  ]
  let open = false
  const { client, calls } = fakeClient({
    inits, head: 10n, targets: [ELYSPUMP_UNIVERSAL_ROUTER],
    quote: (address, args) => {
      if (isAddressEqual(address, MONTRA.launchRouter)) {
        assert.equal(args[1], true) // HYPE is currency0: a buy is zeroForOne
        return open ? args[2] * 5n : 0n
      }
      const p = args[0]
      assert.equal(p.zeroForOne, isAddressEqual(p.poolKey.currency0, WHYPE) || isAddressEqual(p.poolKey.currency0, NATIVE_HYPE))
      return p.exactAmount * 2n
    },
  })
  const [montra, ascend, elys] = await findNewLaunches(client, { fromBlock: 0n, includePending: true })
  const t0 = await isLaunchTradable(client, montra)
  assert.deepEqual([t0.tradable, t0.amountOut, t0.allowlisted], [false, 0n, true])
  assert.match(t0.reason!, /no buy quote/)
  open = true
  const t1 = await isLaunchTradable(client, montra, { amountIn: 10n })
  assert.deepEqual([t1.tradable, t1.amountOut, t1.reason], [true, 50n, undefined])
  assert.equal((await isLaunchTradable(client, ascend)).amountOut, 2n * 10n ** 16n) // default 0.01 of the pair asset
  // pending: quoted through the patched quoter, but tradable only once allowlisted on every adapter given
  const e0 = await isLaunchTradable(client, elys)
  assert.deepEqual([e0.tradable, e0.allowlisted], [false, false])
  assert.match(e0.reason!, /not allowlisted/)
  assert.ok(calls.sim.includes('0x0000000000000000000000000000000000c0dE45'))
  const e1 = await isLaunchTradable(client, elys, { adapters: [VSA, TSA] }) // fake: isTarget true on both
  assert.deepEqual([e1.tradable, e1.allowlisted], [true, true])
  const odd: Launch = { ...ascend, launchpad: 'mesa' }
  assert.equal((await isLaunchTradable(client, odd)).tradable, true)
})
