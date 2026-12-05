import { getAddress, type Address, type PublicClient } from 'viem'
import type { Route } from '../uniswap'
import { NATIVE_HYPE, findLaunchPools, launchpadRoutes, type LaunchPool, type V4Launchpad } from './v4'
import { pendingLaunchpadRoutes, type PendingLaunchpad } from './pendingLaunchpads'

/**
 * Launchpads on Elysium mainnet (99901) other than Montra whose launches trade privately through the SwapAdapter.
 * All run their launch pools on the official Uniswap v4 PoolManager
 * with the launchpad as the hook, so the adapter's target is the Universal Router (already whitelisted), never the
 * launchpad itself.
 */

const WHYPE: Address = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81'
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'
const KNTQ: Address = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0'

/**
 * Ascend (AscendLaunchpadV5): every coin trades in its own v4 pool whose hook is the launchpad, dynamic fee
 * (0x800000) charged by the hook in the pair asset, tick spacing 200. Pairs: WHYPE (most launches), KNTQ, USDC.
 * Launches come through the escrow factory 0x63f6a8A8d0257c0363251a50cdE8A8b1046e4d19.
 */
export const ASCEND: V4Launchpad = {
  id: 'ascend',
  name: 'Ascend',
  url: '', // no official site confirmed
  hooks: ['0xe0dEF4221b9840a610D4e7d55812a79A6431a8eC'],
  fee: 0x800000,
  tickSpacing: 200,
  quotes: [WHYPE, KNTQ, USDC],
}

/**
 * Volta (volta.family): Flaunch-derived PositionManager (verified source) as the hook, LP fee 0 in the key (the hook
 * charges the creator's 1-5% swap fee), tick spacing 60. Pairs: native HYPE (most launches), VOLTA, KNTQ, USDC.
 */
export const VOLTA: V4Launchpad = {
  id: 'volta',
  name: 'Volta',
  url: 'https://www.volta.family',
  hooks: ['0x3aB88DDc3CF2A012af88B60828edb4553697E5dC'],
  fee: 0,
  tickSpacing: 60,
  quotes: [NATIVE_HYPE, KNTQ, USDC, '0x0f79931689af199e7cf868ed1107bba2c83c68f7' /* VOLTA */],
}

/**
 * Clanker v5 on Elysium (TaxLaunchHook, verified source): single-sided v4 pool against native HYPE, LP fee 0 in the
 * key, tick spacing 200; the hook charges the launch's buy / sell tax (plus a 20 s anti-snipe surcharge, exact-output
 * swaps disabled during it) in the swap itself. Tokens (TaxLaunchToken) have no transfer tax.
 */
export const CLANKER: V4Launchpad = {
  id: 'clanker',
  name: 'Clanker',
  url: 'https://www.clanker.world',
  hooks: ['0x3eA9581a32a396F69b177B65b91149Cf887BEACC'],
  fee: 0,
  tickSpacing: 200,
  quotes: [NATIVE_HYPE],
}

/**
 * Mesa (mesa.cx, open source at github.com/tcatm/mesa, not verified on the explorer): MesaHook as the hook of every
 * launch, whole supply in one v4 pool against native HYPE, LP fee 0 in the key, tick spacing 200; the hook takes the
 * launch's 1-10% fee (plus an optional fading sniper surcharge and builder fee) on the HYPE side through return deltas.
 * Swaps from any router, empty hookData; round trip through UR 2.1.2 checked by eth_call on 2026-12-02.
 * 2,833 launches, but quiet (no swap in the 24 h before 2026-12-02).
 */
export const MESA: V4Launchpad = {
  id: 'mesa',
  name: 'Mesa',
  url: 'https://mesa.cx',
  hooks: ['0xE928F2336051cBD5B9D4531C25EaDd13f9A82aeC'],
  fee: 0,
  tickSpacing: 200,
  quotes: [NATIVE_HYPE],
}

/**
 * Obol (tryobol.world), graduated coins only: the current Obol pad 0x4De0...aACC is a bonding curve AND the v4 hook of
 * the pool a coin graduates into (native HYPE / coin, LP fee 0, tick spacing 1, official PoolManager). The graduated
 * pool trades through the Universal Router (a UR 2.2.0 swap seen on chain; UR 2.1.2 round trip checked by eth_call).
 * The curve phase before graduation is NOT reachable for buys (pendingLaunchpads.ts, OBOL_CURVE).
 */
export const OBOL: V4Launchpad = {
  id: 'obol',
  name: 'Obol',
  url: 'https://tryobol.world',
  hooks: ['0x4De07902f28D00736E29AA5739deA2D4ce98aACC'],
  fee: 0,
  tickSpacing: 1,
  quotes: [NATIVE_HYPE],
}

/** integrated launchpads (no allowlist change), by 24h activity */
export const LAUNCHPADS: readonly V4Launchpad[] = [ASCEND, VOLTA, CLANKER, OBOL, MESA]

/** Which integrated launchpad launched `token`, and its pools (pair with WHYPE / native HYPE first). On-chain only. */
export async function recognizeLaunchToken(client: PublicClient, token: Address, launchpads: readonly V4Launchpad[] = LAUNCHPADS): Promise<LaunchPool[]> {
  const all = await Promise.all(launchpads.map((lp) => findLaunchPools(client, lp, getAddress(token)).catch(() => [] as LaunchPool[])))
  return all.flat()
}

/**
 * exact-input routes through every integrated launchpad, best first. With `adapters` (the swap adapters that will
 * execute: VaultSwapAdapter and TicketSwapAdapter), also through the PENDING_ALLOWLIST_LAUNCHPADS whose target the
 * owner has allowlisted on ALL of them (`isTarget`, read on chain); without `adapters` those stay off.
 */
export async function launchpadVenueRoutes(opts: {
  client: PublicClient
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  whype?: Address
  launchpads?: readonly V4Launchpad[]
  adapters?: readonly Address[]
  pending?: readonly PendingLaunchpad[]
}): Promise<Route[]> {
  const lps = opts.launchpads ?? LAUNCHPADS
  const whype = opts.whype ?? WHYPE
  const res = await Promise.all([
    ...lps.map((launchpad) =>
      launchpadRoutes({ client: opts.client, launchpad, tokenIn: opts.tokenIn, tokenOut: opts.tokenOut, amountIn: opts.amountIn, whype })
        .catch(() => [] as Route[]),
    ),
    opts.adapters?.length
      ? pendingLaunchpadRoutes({ client: opts.client, tokenIn: opts.tokenIn, tokenOut: opts.tokenOut, amountIn: opts.amountIn, whype, adapters: opts.adapters, launchpads: opts.pending })
        .catch(() => [] as Route[])
      : Promise.resolve([] as Route[]),
  ])
  return res.flat().sort((a, b) => (a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0))
}

export * from './v4'
export * from './pendingLaunchpads'
