import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodePacked, parseAbi, parseAbiParameters, parseEther, type Address, type Hex } from 'viem'
import {
  assertRouteRecipient, RouteCheckError, kyberRouterAbi, kyberBuild, kyberRoute, KYBER, UNISWAP, MONTRA, WHYPE_MAINNET, USDC_MAINNET,
  UR_MSG_SENDER, UR_ADDRESS_THIS, findBestRoute, hypePoolKey, swapExactInCall, type Route,
  isRelayerCooldown,
} from '../src'
import { mockVault, WHYPE, MEME, ADAPTER, TICKET_ADAPTER, LAUNCHPAD, EVIL, E18 } from './mockVault'

const KY = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures-kyber-build.json'), 'utf8'))
const isRoute = (e: unknown) => e instanceof RouteCheckError
const pair = { tokenIn: WHYPE_MAINNET as Address, tokenOut: USDC_MAINNET as Address }

// ------------------------------------------------------------------ KyberSwap (live calldata)

test('KyberSwap: the live build pays the adapter; a foreign dstReceiver, other tokens or a fee are refused', () => {
  const callData = KY.build.data.data as Hex
  assertRouteRecipient({ target: KYBER.router, callData }, { adapter: ADAPTER, ...pair })
  assert.throws(() => assertRouteRecipient({ target: KYBER.router, callData }, { adapter: EVIL, ...pair }), isRoute)
  assert.throws(() => assertRouteRecipient({ target: KYBER.router, callData }, { adapter: ADAPTER, tokenIn: WHYPE_MAINNET, tokenOut: MEME }), isRoute)
  const d = decodeFunctionData({ abi: kyberRouterAbi, data: callData })
  assert.equal(d.functionName, 'swap')
  const x = d.args[0] as any
  const re = (desc: object) => encodeFunctionData({ abi: kyberRouterAbi, functionName: 'swap', args: [{ ...x, desc: { ...x.desc, ...desc } }] })
  assert.throws(() => assertRouteRecipient({ target: KYBER.router, callData: re({ dstReceiver: EVIL }) }, { adapter: ADAPTER, ...pair }), /pays 0x000000000000000000000000000000000000dEaD/)
  assert.throws(() => assertRouteRecipient({ target: KYBER.router, callData: re({ feeReceivers: [EVIL], feeAmounts: [1n] }) }, { adapter: ADAPTER, ...pair }), /takes a fee/)
  // swapSimpleMode carries the same description
  const simple = encodeFunctionData({ abi: kyberRouterAbi, functionName: 'swapSimpleMode', args: [x.callTarget, { ...x.desc, dstReceiver: EVIL }, '0x', '0x'] })
  assert.throws(() => assertRouteRecipient({ target: KYBER.router, callData: simple }, { adapter: ADAPTER, ...pair }), isRoute)
  // garbage for the router
  assert.throws(() => assertRouteRecipient({ target: KYBER.router, callData: '0x12345678' }, { adapter: ADAPTER, ...pair }), /cannot decode/)
})

test('KyberSwap: route and build answers must name the known router and keep the quoted amount', async () => {
  const fake = (routes: any, build: any) => (async (url: string) => new Response(JSON.stringify(String(url).endsWith('/route/build') ? build : routes))) as unknown as typeof fetch
  const opts = { tokenIn: WHYPE_MAINNET as Address, tokenOut: USDC_MAINNET as Address, amountIn: E18, adapter: ADAPTER }
  const r = await kyberRoute({ ...opts, fetchImpl: fake(KY.routes, KY.build) })
  assert.ok(r)
  const b = await kyberBuild(r!, { adapter: ADAPTER, slippageBps: 300, deadline: 1_900_000_000n, fetchImpl: fake(KY.routes, KY.build) })
  assertRouteRecipient(b, { adapter: ADAPTER, ...pair })
  const other = { ...KY.routes, data: { ...KY.routes.data, routerAddress: EVIL } }
  assert.equal(await kyberRoute({ ...opts, fetchImpl: fake(other, KY.build) }), null)
  const badBuild = { ...KY.build, data: { ...KY.build.data, routerAddress: EVIL } }
  await assert.rejects(kyberBuild(r!, { adapter: ADAPTER, slippageBps: 300, deadline: 1n, fetchImpl: fake(KY.routes, badBuild) }), /unknown router/)
  const low = { ...KY.build, data: { ...KY.build.data, amountOut: '1' } }
  await assert.rejects(kyberBuild(r!, { adapter: ADAPTER, slippageBps: 300, deadline: 1n, fetchImpl: fake(KY.routes, low) }), /slippage floor/)
})

// ------------------------------------------------------------------ Uniswap Universal Router

const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])
const ur = (cmds: number[], inputs: Hex[]) =>
  encodeFunctionData({ abi: urAbi, functionName: 'execute', args: [encodePacked(cmds.map(() => 'uint8' as const), cmds), inputs, 1n] })
const v3 = (to: Address) => encodeAbiParameters(parseAbiParameters('address, uint256, uint256, bytes, bool'), [to, 1n, 1n, '0x', true])
const v2 = (to: Address) => encodeAbiParameters(parseAbiParameters('address, uint256, uint256, address[], bool'), [to, 1n, 1n, [WHYPE, MEME], true])
const sweep = (to: Address) => encodeAbiParameters(parseAbiParameters('address, address, uint256'), [MEME, to, 1n])
const unwrap = (to: Address) => encodeAbiParameters(parseAbiParameters('address, uint256'), [to, 1n])

test('Universal Router: every recipient must be the adapter (or MSG_SENDER / ADDRESS_THIS where the router keeps it)', () => {
  const c = { adapter: ADAPTER, tokenIn: WHYPE, tokenOut: MEME }
  const ok = (data: Hex) => assertRouteRecipient({ target: UNISWAP.universalRouter, callData: data }, c)
  const bad = (data: Hex, re: RegExp = /ROUTE_RECIPIENT/) => assert.throws(() => ok(data), re)
  ok(ur([0x00], [v3(ADAPTER)]))
  ok(ur([0x08], [v2(UR_MSG_SENDER)]))
  ok(ur([0x00, 0x04], [v3(UR_ADDRESS_THIS), sweep(ADAPTER)]))
  ok(ur([0x80 | 0x00], [v3(ADAPTER)])) // allow-revert flag
  bad(ur([0x00], [v3(EVIL)]), /pays 0x000000000000000000000000000000000000dEaD/)
  bad(ur([0x09], [v2(EVIL)]))
  bad(ur([0x00, 0x04], [v3(UR_ADDRESS_THIS), sweep(EVIL)]))
  bad(ur([0x00, 0x0c], [v3(UR_ADDRESS_THIS), unwrap(UR_ADDRESS_THIS)])) // unwrapped output left in the router
  bad(ur([0x00, 0x05], [v3(UR_ADDRESS_THIS), sweep(EVIL)]))
  bad(ur([0x11], ['0x']), /not allowed/) // anything unknown (V4_SWAP is decoded and checked, twoHopV4.test.ts)
  bad(ur([0x10], ['0x']), /cannot decode the V4_SWAP/)
  bad(ur([0x00, 0x00], [v3(ADAPTER)]), /do not match/)
})

test('Uniswap routes built by findBestRoute pass for the adapter only', async () => {
  const client = {
    getCode: async () => '0x',
    readContract: async ({ args }: any) => [args[0], 5n * E18],
  }
  const routes = await findBestRoute({ client: client as any, tokenIn: WHYPE, tokenOut: MEME, amountIn: E18, whype: WHYPE })
  assert.ok(routes.length >= 1)
  for (const r of routes) {
    const c = { adapter: ADAPTER, tokenIn: WHYPE, tokenOut: MEME }
    assertRouteRecipient(r.build(1n, ADAPTER, 1n), c)
    assert.throws(() => assertRouteRecipient(r.build(1n, EVIL, 1n), c), isRoute)
  }
})

test('Montra LaunchRouter and unknown targets', () => {
  const c = { adapter: ADAPTER, tokenIn: WHYPE, tokenOut: MEME }
  assertRouteRecipient({ target: MONTRA.launchRouter, callData: swapExactInCall(hypePoolKey(MEME), true, E18, 1n, ADAPTER, 1n) }, c)
  assert.throws(() => assertRouteRecipient({ target: MONTRA.launchRouter, callData: swapExactInCall(hypePoolKey(MEME), true, E18, 1n, EVIL, 1n) }, c), isRoute)
  assert.throws(() => assertRouteRecipient({ target: EVIL, callData: swapExactInCall(hypePoolKey(MEME), true, E18, 1n, ADAPTER, 1n) }, c), /unknown swap target/)
  // the test launchpad only where the deployment names it
  const lp = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
  const data = encodeFunctionData({ abi: lp, functionName: 'swapExactIn', args: [MEME, true, E18, 1n, ADAPTER, 1n] })
  assert.throws(() => assertRouteRecipient({ target: LAUNCHPAD, callData: data }, c), /unknown swap target/)
  assertRouteRecipient({ target: LAUNCHPAD, callData: data }, { ...c, launchpad: LAUNCHPAD })
})

// ------------------------------------------------------------------ the wallet refuses before proving

const lpAbi = parseAbi(['function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)'])
function launchRoute(o: { payTo?: Address } = {}): Route {
  return {
    venue: 'montra', description: 'test launchpad buy', tokenIn: WHYPE, tokenOut: MEME, amountIn: E18 / 2n, amountOut: 10n * E18,
    build: (minOut, recipient, deadline) => ({
      target: LAUNCHPAD,
      callData: encodeFunctionData({ abi: lpAbi, functionName: 'swapExactIn', args: [MEME, true, E18 / 2n, minOut, o.payTo ?? recipient, deadline] }),
      nativeIn: true, nativeOut: false, usePermit2: false,
    }),
  }
}

test('wallet: a swap whose notes the relayer refuses (NOTES_COOLDOWN) surfaces retry-after once, no retry loop', async () => {
  const fees = { swap: { [WHYPE]: 10n ** 16n }, transfer: { [WHYPE]: 10n ** 16n } }
  const retryAfter = Math.floor(Date.now() / 1000) + 900
  const m = mockVault({
    notes: [{ amount: E18, token: WHYPE }], deployment: { launchpad: LAUNCHPAD },
    env: { fees, submitError: { status: 409, body: { error: 'temporarily refused after a failed attempt', code: 'NOTES_COOLDOWN', retryAfter } } },
  })
  const e = await m.w.swap(WHYPE, MEME, parseEther('0.5'), { routes: [launchRoute()] }).then(() => null, (x) => x)
  assert.ok(isRelayerCooldown(e.cause), String(e))
  assert.deepEqual([e.code, e.refused, e.retryAfter], ['OUTCOME_UNKNOWN', true, retryAfter])
  assert.match(e.message, /takes its notes again after/)
  assert.equal(m.env.submitted.length, 1, 'submitted once, not retried')
  assert.equal(m.env.proofs, 1)
})

test('wallet: a route paying a foreign recipient is rejected before proving; the honest one goes through', async () => {
  const fees = { swap: { [WHYPE]: 10n ** 16n }, transfer: { [WHYPE]: 10n ** 16n } }
  const bad = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { launchpad: LAUNCHPAD }, env: { fees } })
  await assert.rejects(bad.w.swap(WHYPE, MEME, E18 / 2n, { routes: [launchRoute({ payTo: EVIL })] }), isRoute)
  assert.equal(bad.env.proofs, 0)
  assert.equal(bad.env.submitted.length, 0)
  const ok = mockVault({ notes: [{ amount: E18, token: WHYPE }], deployment: { launchpad: LAUNCHPAD }, env: { fees } })
  await ok.w.swap(WHYPE, MEME, parseEther('0.5'), { routes: [launchRoute()] })
  assert.equal(ok.env.proofs, 1)
  assert.equal(ok.env.submitted.length, 1)
  // ticket orders go through the same check, against the TICKET adapter: a route paying the vault adapter is refused
  const t = mockVault({ deployment: { launchpad: LAUNCHPAD, ticketSwapAdapter: TICKET_ADAPTER } })
  await assert.rejects((t.w as any).routeExecution(launchRoute({ payTo: ADAPTER }), 1n, TICKET_ADAPTER, 1n, 300), isRoute)
  await (t.w as any).routeExecution(launchRoute(), 1n, TICKET_ADAPTER, 1n, 300)
})
