import { encodeAbiParameters, encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'

/** Montra (montramarkets.xyz) on Elysium mainnet, read from its registry 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7 */
export const MONTRA = {
  registry: '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7',
  factory: '0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15',
  launchRouter: '0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157',
  universalRouter: '0xA13f7611115752DEB2B13813BDDE16A5073e4b45',
  lens: '0xb4c202910C40C3A83F6C55683460790AaEc487d4',
  // module set 0
  hook: '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC',
  tokenMaster: '0x10B0292Fb853966d3039D80BbEF98B1A9507F55F',
  api: 'https://api.montramarkets.xyz',
} as const

export const NATIVE = '0x0000000000000000000000000000000000000000' as const
export const DYNAMIC_FEE = 0x800000
export const TICK_SPACING = 200

export interface PoolKey {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}

export const launchRouterAbi = parseAbi([
  'function quoteExactIn((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, bool zeroForOne, uint128 amountIn) returns (uint256)',
  'function swapExactIn(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, bool zeroForOne, uint128 amountIn, uint128 minAmountOut, address recipient, uint256 deadline) s) payable returns (uint256 amountOut)',
])

/** Pool key of a HYPE-quoted Montra launch (native HYPE is currency0) */
export function hypePoolKey(token: Address, hook: Address = MONTRA.hook): PoolKey {
  return { currency0: NATIVE, currency1: token, fee: DYNAMIC_FEE, tickSpacing: TICK_SPACING, hooks: hook }
}

export function swapExactInCall(key: PoolKey, buy: boolean, amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint): Hex {
  // HYPE is currency0, so a buy (HYPE -> token) is zeroForOne
  return encodeFunctionData({
    abi: launchRouterAbi,
    functionName: 'swapExactIn',
    args: [{ key, zeroForOne: buy, amountIn, minAmountOut: minOut, recipient, deadline }],
  })
}

export const ORDER_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'target', type: 'address' },
      { name: 'callData', type: 'bytes' },
      { name: 'nativeIn', type: 'bool' },
      { name: 'nativeOut', type: 'bool' },
      { name: 'usePermit2', type: 'bool' },
      { name: 'tokenOut', type: 'address' },
      { name: 'minOut', type: 'uint256' },
      { name: 'notePubkey', type: 'uint256' },
      { name: 'blinding', type: 'uint256' },
      { name: 'encryptedOutput', type: 'bytes' },
    ],
  },
] as const

export interface SwapOrder {
  target: Address
  callData: Hex
  nativeIn: boolean
  nativeOut: boolean
  usePermit2: boolean
  tokenOut: Address
  minOut: bigint
  notePubkey: bigint
  blinding: bigint
  encryptedOutput: Hex
}

export const encodeOrder = (o: SwapOrder): Hex => encodeAbiParameters(ORDER_ABI, [o])

/** SwapAdapter fee (0.3%): amountIn that reaches the router for a given unshielded amount */
export const afterAdapterFee = (amount: bigint, feeBps = 30n) => amount - (amount * feeBps) / 10_000n
