import { encodeAbiParameters, type Address, type Hex } from 'viem'
import { ORDER_ABI, type SwapOrder } from './montra'

/**
 * VaultSwapAdapter.Order (adapterData of a private vault swap). Same as the pool SwapAdapter's ORDER_ABI plus the
 * leg-2 fields of two-leg orders (montraRoutes.ts); a single-leg order leaves them zero / empty.
 */
export const VAULT_ORDER_ABI = [
  {
    type: 'tuple',
    components: [
      ...ORDER_ABI[0].components,
      { name: 'mid', type: 'address' },
      { name: 'target2', type: 'address' },
      { name: 'callData2', type: 'bytes' },
      { name: 'amountOffset2', type: 'uint256' },
      { name: 'usePermit2Leg2', type: 'bool' },
    ],
  },
] as const

export interface VaultSwapOrder extends SwapOrder {
  mid?: Address
  target2?: Address
  callData2?: Hex
  amountOffset2?: bigint
  usePermit2Leg2?: boolean
}

const ZERO = '0x0000000000000000000000000000000000000000' as const

export const encodeVaultOrder = (o: VaultSwapOrder): Hex =>
  encodeAbiParameters(VAULT_ORDER_ABI, [
    {
      target: o.target, callData: o.callData, nativeIn: o.nativeIn, nativeOut: o.nativeOut, usePermit2: o.usePermit2,
      tokenOut: o.tokenOut, minOut: o.minOut, notePubkey: o.notePubkey, blinding: o.blinding, encryptedOutput: o.encryptedOutput,
      mid: o.mid ?? ZERO, target2: o.target2 ?? ZERO, callData2: o.callData2 ?? '0x', amountOffset2: o.amountOffset2 ?? 0n, usePermit2Leg2: o.usePermit2Leg2 ?? false,
    },
  ])
