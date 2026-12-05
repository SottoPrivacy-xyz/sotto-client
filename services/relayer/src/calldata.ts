/**
 * Deadlines inside swap calldata (security review M-4): a swap whose router deadline passes between the relayer's
 * simulation (at `latest`) and inclusion reverts at the relayer's cost. The routers our wallets build calls for
 * (packages/client: uniswap.ts / venues/v4.ts / venues/twoHopV4.ts, montraRoutes.ts, montra.ts, vaultWallet.ts) all put a
 * deadline in the call; it is decoded here so the relayer can demand headroom. A selector not listed here is not
 * checked (the signed order deadline / proof covers it, and an aggregator's own encoding is opaque).
 */
import { decodeFunctionData, parseAbi, toFunctionSelector, type Hex } from 'viem'

const SWAP_DEADLINE_ABI = parseAbi([
  // Uniswap Universal Router (v2 / v3 / v4 swaps): execute(commands, inputs, deadline)
  'function execute(bytes commands, bytes[] inputs, uint256 deadline) payable',
  // Ramses CL SwapRouter (Solidly / V3 style, tickSpacing instead of fee)
  'function exactInputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p) payable returns (uint256 amountOut)',
  // Montra LaunchRouter (v4 launches)
  'function swapExactIn(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, bool zeroForOne, uint128 amountIn, uint128 minAmountOut, address recipient, uint256 deadline) s) payable returns (uint256 amountOut)',
  // launchpad bonding curve
  'function swapExactIn(address token, bool buy, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) payable returns (uint256)',
])

const SELECTORS = new Set(SWAP_DEADLINE_ABI.map((f) => toFunctionSelector(f)))

/** max bytes of order.callData / callData2 (a real route is a few KB; Kyber's are the largest) */
export const MAX_CALLDATA_BYTES = 16_384

/**
 * The router deadline (unix seconds) in `callData`, or null for a call without a known deadline.
 * @throws for a known router selector whose arguments do not decode
 */
export function swapDeadlineOf(callData: Hex): bigint | null {
  if (typeof callData !== 'string' || callData.length < 10) return null
  if (!SELECTORS.has(callData.slice(0, 10).toLowerCase() as Hex)) return null
  let d: ReturnType<typeof decodeFunctionData<typeof SWAP_DEADLINE_ABI>>
  try {
    d = decodeFunctionData({ abi: SWAP_DEADLINE_ABI, data: callData })
  } catch {
    throw new Error('malformed swap calldata')
  }
  const a = d.args as readonly any[]
  switch (d.functionName) {
    case 'execute': return a[2] as bigint
    case 'exactInputSingle': return a[0].deadline as bigint
    case 'swapExactIn': return (typeof a[0] === 'object' ? a[0].deadline : a[5]) as bigint
  }
  return null
}

export const calldataBytes = (h: Hex) => (h.length - 2) / 2
