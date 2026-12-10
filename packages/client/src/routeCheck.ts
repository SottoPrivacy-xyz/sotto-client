/**
 * Check a swap's router calldata before it is proved (vault swap) or signed (ticket order): the output must go to
 * the adapter that executes the order (VaultSwapAdapter / TicketSwapAdapter / the legacy SwapAdapter), never to a
 * third address a route API or a bug slipped in. The adapter's on-chain minOut check would make such a swap revert,
 * this refuses it before a proof or a signature exists.
 *
 * Known targets: Uniswap Universal Router (every command's recipient: the adapter, MSG_SENDER or ADDRESS_THIS),
 * Montra LaunchRouter.swapExactIn (recipient), KyberSwap MetaAggregationRouterV2 swap / swapSimpleMode
 * (desc.dstReceiver, tokens, no fee receivers) and the local test launchpad (`deployment.launchpad`). Any other target
 * is refused.
 *
 * KyberSwap amountOut: Kyber routes span many DEXs (incl. hooked v4 pools) and there is no single on-chain quoter to
 * re-quote them, so it is not re-checked on chain. It is ranked against the wallet's own on-chain quotes (Uniswap
 * v2/v3, Montra), the build's amountOut must stay above the slippage floor of the quoted amount (kyber.ts), and the
 * adapter enforces the wallet's minOut on chain: an inflated quote can only make the swap revert.
 */
import { decodeAbiParameters, decodeFunctionData, getAddress, isAddressEqual, parseAbi, parseAbiParameters, type Address, type Hex } from 'viem'
import { UNISWAP } from './uniswap'
import { MONTRA, launchRouterAbi } from './montra'
import { KYBER } from './kyber'
import { RAMSES, ramsesRouterAbi } from './montraRoutes'
import type { RouteExecution } from './uniswap'

export class RouteCheckError extends Error {
  readonly code = 'ROUTE_RECIPIENT'
  constructor(message: string) {
    super(`ROUTE_RECIPIENT: ${message}`)
    this.name = 'RouteCheckError'
  }
}

/** Universal Router recipient constants (Constants.MSG_SENDER / ADDRESS_THIS) */
export const UR_MSG_SENDER = '0x0000000000000000000000000000000000000001' as Address
export const UR_ADDRESS_THIS = '0x0000000000000000000000000000000000000002' as Address

const urAbi = parseAbi([
  'function execute(bytes commands, bytes[] inputs, uint256 deadline) payable',
  'function execute(bytes commands, bytes[] inputs) payable',
])

const KYBER_DESC =
  '(address srcToken, address dstToken, address[] srcReceivers, uint256[] srcAmounts, address[] feeReceivers, uint256[] feeAmounts, address dstReceiver, uint256 amount, uint256 minReturnAmount, uint256 flags, bytes permit)'
export const kyberRouterAbi = parseAbi([
  `function swap((address callTarget, address approveTarget, bytes targetData, ${KYBER_DESC} desc, bytes clientData) execution) payable returns (uint256 returnAmount, uint256 gasUsed)`,
  `function swapSimpleMode(address caller, ${KYBER_DESC} desc, bytes executorData, bytes clientData) returns (uint256 returnAmount, uint256 gasUsed)`,
])

const testLaunchpadAbi = parseAbi([
  'function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)',
])

/** Universal Router commands whose first-level recipient is checked; every other command is refused */
const UR = {
  V3_SWAP_EXACT_IN: 0x00,
  V3_SWAP_EXACT_OUT: 0x01,
  SWEEP: 0x04,
  TRANSFER: 0x05,
  PAY_PORTION: 0x06,
  V2_SWAP_EXACT_IN: 0x08,
  V2_SWAP_EXACT_OUT: 0x09,
  WRAP_ETH: 0x0b,
  UNWRAP_WETH: 0x0c,
  V4_SWAP: 0x10,
} as const

/** v4-periphery actions allowed inside V4_SWAP (Actions.sol); every other action is refused */
const V4A = {
  SWAP_EXACT_IN_SINGLE: 0x06,
  SWAP_EXACT_IN: 0x07,
  SETTLE: 0x0b,
  SETTLE_ALL: 0x0c,
  TAKE: 0x0e,
  TAKE_ALL: 0x0f,
} as const
const COMMAND_TYPE_MASK = 0x3f

export interface RouteCheckContext {
  /** the contract that must receive the output (the adapter executing the order) */
  adapter: Address
  tokenIn: Address
  tokenOut: Address
  /** extra router addresses of this deployment (e.g. deployment.universalRouter / montraRouter) */
  universalRouters?: Address[]
  launchRouters?: Address[]
  kyberRouters?: Address[]
  /** local / test deployments: the TestLaunchpad (deployment.launchpad) */
  launchpad?: Address
}

const eq = (a: string, b: string) => isAddressEqual(a as Address, b as Address)
const inList = (a: Address, l: (Address | undefined)[]) => l.some((x) => !!x && eq(a, x))

function decodeOrThrow<T>(f: () => T, what: string): T {
  try {
    return f()
  } catch {
    throw new RouteCheckError(`cannot decode the ${what} calldata`)
  }
}

function checkUniversalRouter(data: Hex, c: RouteCheckContext) {
  const { args } = decodeOrThrow(() => decodeFunctionData({ abi: urAbi, data }), 'Universal Router')
  const commands = args[0] as Hex
  const inputs = args[1] as readonly Hex[]
  const n = (commands.length - 2) / 2
  if (n === 0 || n !== inputs.length) throw new RouteCheckError('Universal Router: commands and inputs do not match')
  const okSwap = (r: Address) => eq(r, c.adapter) || eq(r, UR_MSG_SENDER) || eq(r, UR_ADDRESS_THIS)
  const okFinal = (r: Address) => eq(r, c.adapter) || eq(r, UR_MSG_SENDER)
  for (let i = 0; i < n; i++) {
    const cmd = parseInt(commands.slice(2 + 2 * i, 4 + 2 * i), 16) & COMMAND_TYPE_MASK
    const input = inputs[i]
    let recipient: Address
    let final = false
    switch (cmd) {
      // V2 / V3 swaps: UR 2.1.x appends `uint256[] minHopPriceX36` (6 fields, uniswap.ts v2Input); the 5-field head
      // decoded here is a prefix of both layouts and the recipient is word 0 in both
      case UR.V3_SWAP_EXACT_IN:
      case UR.V3_SWAP_EXACT_OUT:
        recipient = decodeOrThrow(() => decodeAbiParameters(parseAbiParameters('address, uint256, uint256, bytes, bool'), input), 'V3 swap')[0]
        break
      case UR.V2_SWAP_EXACT_IN:
      case UR.V2_SWAP_EXACT_OUT:
        recipient = decodeOrThrow(() => decodeAbiParameters(parseAbiParameters('address, uint256, uint256, address[], bool'), input), 'V2 swap')[0]
        break
      case UR.WRAP_ETH:
        recipient = decodeOrThrow(() => decodeAbiParameters(parseAbiParameters('address, uint256'), input), 'WRAP_ETH')[0]
        break
      case UR.UNWRAP_WETH:
        recipient = decodeOrThrow(() => decodeAbiParameters(parseAbiParameters('address, uint256'), input), 'UNWRAP_WETH')[0]
        final = true
        break
      case UR.V4_SWAP:
        checkV4Swap(input, c)
        continue
      case UR.SWEEP:
      case UR.TRANSFER:
      case UR.PAY_PORTION:
        recipient = decodeOrThrow(() => decodeAbiParameters(parseAbiParameters('address, address, uint256'), input), 'SWEEP / TRANSFER / PAY_PORTION')[1]
        final = true
        break
      default:
        throw new RouteCheckError(`Universal Router command 0x${cmd.toString(16).padStart(2, '0')} is not allowed in a Sotto swap`)
    }
    if (!(final ? okFinal(recipient) : okSwap(recipient))) {
      throw new RouteCheckError(`Universal Router command ${i} pays ${recipient}, not the adapter ${getAddress(c.adapter)}`)
    }
  }
}

/**
 * V4_SWAP input = abi.encode(bytes actions, bytes[] params). Swaps and settles move no tokens out of the PoolManager;
 * only TAKE (recipient in the params) and TAKE_ALL (always msg.sender = the adapter) do. TAKE must pay the adapter or
 * ActionConstants.MSG_SENDER (address(1)).
 */
function checkV4Swap(input: Hex, c: RouteCheckContext) {
  const [actions, params] = decodeOrThrow(() => decodeAbiParameters(parseAbiParameters('bytes, bytes[]'), input), 'V4_SWAP')
  const n = (actions.length - 2) / 2
  if (n === 0 || n !== params.length) throw new RouteCheckError('V4_SWAP: actions and params do not match')
  let takes = 0
  for (let i = 0; i < n; i++) {
    const a = parseInt(actions.slice(2 + 2 * i, 4 + 2 * i), 16)
    switch (a) {
      case V4A.SWAP_EXACT_IN_SINGLE:
      case V4A.SWAP_EXACT_IN:
      case V4A.SETTLE:
      case V4A.SETTLE_ALL:
        break
      case V4A.TAKE: {
        const r = decodeOrThrow(() => decodeAbiParameters(parseAbiParameters('address, address, uint256'), params[i]), 'V4 TAKE')[1]
        if (!(eq(r, c.adapter) || eq(r, UR_MSG_SENDER))) throw new RouteCheckError(`V4 TAKE pays ${r}, not the adapter ${getAddress(c.adapter)}`)
        takes++
        break
      }
      case V4A.TAKE_ALL:
        takes++
        break
      default:
        throw new RouteCheckError(`V4 action 0x${a.toString(16).padStart(2, '0')} is not allowed in a Sotto swap`)
    }
  }
  if (!takes) throw new RouteCheckError('V4_SWAP takes nothing out')
}

function checkRamses(data: Hex, c: RouteCheckContext) {
  const { args } = decodeOrThrow(() => decodeFunctionData({ abi: ramsesRouterAbi, data }), 'Ramses v3 router')
  if (!eq(args[0].recipient, c.adapter)) throw new RouteCheckError(`Ramses pays ${args[0].recipient}, not the adapter ${getAddress(c.adapter)}`)
}

function checkKyber(data: Hex, c: RouteCheckContext) {
  const d = decodeOrThrow(() => decodeFunctionData({ abi: kyberRouterAbi, data }), 'KyberSwap router')
  const desc = d.functionName === 'swap' ? d.args[0].desc : d.args[1]
  if (!eq(desc.dstReceiver, c.adapter)) throw new RouteCheckError(`KyberSwap pays ${desc.dstReceiver}, not the adapter ${getAddress(c.adapter)}`)
  if (!eq(desc.srcToken, c.tokenIn) || !eq(desc.dstToken, c.tokenOut)) throw new RouteCheckError('KyberSwap calldata swaps other tokens than the order')
  if (desc.feeReceivers.length || desc.feeAmounts.length) throw new RouteCheckError('KyberSwap calldata takes a fee')
}

function checkLaunchRouter(data: Hex, c: RouteCheckContext) {
  const { args } = decodeOrThrow(() => decodeFunctionData({ abi: launchRouterAbi, data }), 'Montra LaunchRouter')
  const s = args[0] as { recipient?: Address }
  if (!s || typeof s !== 'object' || !('recipient' in s)) throw new RouteCheckError('Montra LaunchRouter: not swapExactIn')
  if (!eq(s.recipient!, c.adapter)) throw new RouteCheckError(`Montra pays ${s.recipient}, not the adapter ${getAddress(c.adapter)}`)
}

function checkTestLaunchpad(data: Hex, c: RouteCheckContext) {
  const { args } = decodeOrThrow(() => decodeFunctionData({ abi: testLaunchpadAbi, data }), 'test launchpad')
  if (!eq(args[4], c.adapter)) throw new RouteCheckError(`the launchpad pays ${args[4]}, not the adapter ${getAddress(c.adapter)}`)
}

/**
 * Throws RouteCheckError unless `exec` pays its output to `ctx.adapter` (see the file comment). A two-leg order
 * (`mid` set) is checked leg by leg: both legs must pay the adapter.
 */
export function assertRouteRecipient(exec: Pick<RouteExecution, 'target' | 'callData' | 'mid' | 'target2' | 'callData2'>, ctx: RouteCheckContext): void {
  if (exec.mid && !isAddressEqual(exec.mid, '0x0000000000000000000000000000000000000000')) {
    if (!exec.target2 || !exec.callData2) throw new RouteCheckError('two-leg order without a second leg')
    assertLeg({ target: exec.target, callData: exec.callData }, { ...ctx, tokenOut: exec.mid })
    assertLeg({ target: exec.target2, callData: exec.callData2 }, { ...ctx, tokenIn: exec.mid })
    return
  }
  assertLeg(exec, ctx)
}

function assertLeg(exec: Pick<RouteExecution, 'target' | 'callData'>, ctx: RouteCheckContext): void {
  const t = getAddress(exec.target)
  const data = exec.callData
  if (inList(t, [UNISWAP.universalRouter, MONTRA.universalRouter, ...(ctx.universalRouters ?? [])])) return checkUniversalRouter(data, ctx)
  if (inList(t, [KYBER.router, ...(ctx.kyberRouters ?? [])])) return checkKyber(data, ctx)
  if (inList(t, [MONTRA.launchRouter, ...(ctx.launchRouters ?? [])])) return checkLaunchRouter(data, ctx)
  if (inList(t, [RAMSES.router])) return checkRamses(data, ctx)
  if (ctx.launchpad && eq(t, ctx.launchpad)) return checkTestLaunchpad(data, ctx)
  throw new RouteCheckError(`unknown swap target ${t}`)
}

/** extra router addresses a deployment file may name (canary: universalRouter, montraRouter) */
export function deploymentRouters(dep: Record<string, unknown>): Pick<RouteCheckContext, 'universalRouters' | 'launchRouters' | 'launchpad'> {
  const a = (k: string) => (typeof dep[k] === 'string' && /^0x[0-9a-fA-F]{40}$/.test(dep[k] as string) ? [getAddress(dep[k] as string)] : [])
  return { universalRouters: a('universalRouter'), launchRouters: a('montraRouter'), launchpad: a('launchpad')[0] }
}
