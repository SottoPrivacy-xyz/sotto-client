/**
 * Private send to HyperEVM (chain 999): USDC leaves the vault on Elysium and Relay delivers it to any address on
 * HyperEVM. The same money path as perps funding, only the Relay order's destination differs:
 *
 *   vault tx (spendToAdapter: amount + keeper fee + bridge fee -> the ElysiumBridge, which funds a one-time Out
 *   forwarder) -> the keeper forwards the forwarder's USDC into Relay with the deposit the one-time signer authorised
 *   -> Relay pays `recipient` on HyperEVM. Refund (Relay never filled, or the window passed): back into a one-time
 *   note of this wallet.
 *
 * On chain nothing changes: BridgeBase.forward checks the target is an allowed Relay contract, the exact amount and the
 * one-time signer's signature; WHERE the money goes is inside the Relay order, which `checkHyperEvmSendQuote` verifies
 * before the signer signs (recipient, currency, minimum, no destination calls, refunds only back to us).
 *
 * Privacy: the payout is public on HyperEVM (recipient, amount). Nothing on chain links it to the wallet: the money
 * comes out of the shared vault through a one-time forwarder. The amount should be rounded (vault exitPreview) so it
 * does not repeat an exact private amount.
 */
import type { Address, Hex } from 'viem'
import type { SottoKeys } from './keys'
import {
  BRIDGE_CHAINS, RELAY, bridgeNote, bridgeTransferKeys, fundAdapterData, fundingTotal, noteSinkData, outAddress, sinkHash,
  signForward, type BridgeOut, type BridgeTransferKeys,
} from './bridge'
import {
  PERPS_FUNDING_DEFAULTS, checkForwarderQuote, type CheckedFundingQuote, type PerpsEnds, type RelayOrderPolicy,
} from './perpsFunding'

export const HYPEREVM = {
  chainId: BRIDGE_CHAINS.hyperevm,
  relaySlug: 'hyperevm',
  /** USDC on HyperEVM (Relay's currency there, 6 decimals) */
  usdc: RELAY.usdc[BRIDGE_CHAINS.hyperevm],
  /** native HYPE on HyperEVM (Relay's currency id for it, 18 decimals) */
  hype: '0x0000000000000000000000000000000000000000' as Address,
} as const

/**
 * What the recipient gets on HyperEVM. The private balance always pays USDC (the deployed bridge forwards USDC into
 * Relay's depository); for HYPE Relay's solver pays native HYPE instead (checked live 2026-12-04: Elysium USDC ->
 * HyperEVM HYPE is a plain `depositErc20` order with one native payout, like the USDC route).
 */
export type HyperEvmAsset = 'USDC' | 'HYPE'
export const HYPEREVM_ASSETS: Record<HyperEvmAsset, { currency: Address; decimals: number }> = {
  USDC: { currency: HYPEREVM.usdc, decimals: 6 },
  HYPE: { currency: HYPEREVM.hype, decimals: 18 },
}

/**
 * least HYPE (wei) for `usdc` (6 decimals) at `priceUsd` per HYPE, after `bps`: the wallet's own floor, from a price it
 * fetched itself (Hyperliquid), so a bad quote (or a lying quote proxy) cannot pay out much less than the money is worth
 */
export function minHypeFor(usdc: bigint, priceUsd: number, bps: bigint): bigint {
  if (!(Number.isFinite(priceUsd) && priceUsd > 0)) throw new Error('hyperevm send: no HYPE price')
  const price8 = BigInt(Math.round(priceUsd * 1e8))
  if (price8 <= 0n) throw new Error('hyperevm send: no HYPE price')
  return (usdc * 10n ** 12n * 10n ** 8n * bps) / price8 / 10_000n
}

export interface HyperEvmSendConfig {
  /** keeper fee of the Out forwarder (USDC, 6 decimals) */
  keeperFee: bigint
  /** the bridge's feeBps (read it from the ElysiumBridge) */
  bridgeFeeBps: bigint
  /** seconds the Out forwarder may be forwarded (then it refunds into the note) */
  forwardWindow: number
  /** least payout accepted: bps of the amount minus a slack (Relay's fee on a USDC -> USDC route is small) */
  minArrivalBps: bigint
  minArrivalSlack: bigint
  /** HYPE payouts: least HYPE = the USDC's worth at the wallet's own price, times this (Relay's fee + its slippage + price moves) */
  minArrivalBpsHype: bigint
  /** smallest send (USDC, 6 decimals): below it the fixed fees eat too much */
  minAmount: bigint
}

export const HYPEREVM_SEND_DEFAULTS: HyperEvmSendConfig = {
  keeperFee: PERPS_FUNDING_DEFAULTS.keeperFeeOut,
  bridgeFeeBps: PERPS_FUNDING_DEFAULTS.bridgeFeeBps,
  forwardWindow: PERPS_FUNDING_DEFAULTS.forwardWindow,
  minArrivalBps: 9_800n,
  minArrivalSlack: 100_000n,
  minArrivalBpsHype: 9_500n,
  minAmount: 5_000_000n,
}

export interface HyperEvmSendPlan {
  kind: 'hyperevm-send'
  /** random 32-bit transfer index (one-time keys of this send: signer, fallback, refund note) */
  transferIndex: number
  recipient: Address
  /** what the recipient gets on HyperEVM (the private balance pays USDC either way) */
  asset: HyperEvmAsset
  /** USDC (6 decimals) that goes into Relay */
  amount: bigint
  out: BridgeOut
  outAddress: Address
  outSinkData: Hex
  keys: BridgeTransferKeys
  /** what leaves the private balance: amount + keeper fee + bridge fee */
  vaultAmount: bigint
  adapterData: Hex
  elysiumBridge: Address
  /** least the recipient must receive on HyperEVM, in `asset` base units (USDC 6 decimals, HYPE wei) */
  minArrival: bigint
}

const cfgOf = (c?: Partial<HyperEvmSendConfig>): HyperEvmSendConfig => ({ ...HYPEREVM_SEND_DEFAULTS, ...(c ?? {}) })

/** plan one private send of `amount` USDC to `recipient` on HyperEVM, paid out as USDC or native HYPE */
export function planHyperEvmSend(keys: SottoKeys, ends: PerpsEnds, p: {
  transferIndex: number
  amount: bigint
  recipient: Address
  /** default USDC */
  asset?: HyperEvmAsset
  /** USD per HYPE from a source the wallet trusts (needed for HYPE: it sets the least HYPE accepted) */
  hypePriceUsd?: number
  /** unix seconds */
  now: number
  config?: Partial<HyperEvmSendConfig>
}): HyperEvmSendPlan {
  const cfg = cfgOf(p.config)
  const asset = p.asset ?? 'USDC'
  if (asset !== 'USDC' && asset !== 'HYPE') throw new Error('hyperevm send: asset must be USDC or HYPE')
  if (!/^0x[0-9a-fA-F]{40}$/.test(p.recipient) || /^0x0{40}$/i.test(p.recipient)) throw new Error('hyperevm send: bad recipient')
  if (p.amount < cfg.minAmount) throw new Error(`hyperevm send: at least ${Number(cfg.minAmount) / 1e6} USDC`)
  if (!Number.isInteger(p.transferIndex) || p.transferIndex < 0 || p.transferIndex >= 2 ** 32) throw new Error('hyperevm send: bad transfer index')
  const ely = ends.elysiumChainId ?? BRIDGE_CHAINS.elysium
  const token = ends.usdc ?? RELAY.usdc[ely]
  if (!token) throw new Error('hyperevm send: no USDC for this chain')
  const k = bridgeTransferKeys(keys, p.transferIndex)
  const outSinkData = noteSinkData(bridgeNote(keys, p.transferIndex, token, p.amount))
  const out: BridgeOut = {
    chainId: BigInt(ely), token, amount: p.amount, keeperFee: cfg.keeperFee, signer: k.signer.address,
    deadline: BigInt(p.now + cfg.forwardWindow), fallbackRecipient: k.fallback.address, sinkHash: sinkHash(outSinkData),
  }
  const min = asset === 'HYPE'
    ? minHypeFor(p.amount, Number(p.hypePriceUsd), cfg.minArrivalBpsHype)
    : (p.amount * cfg.minArrivalBps) / 10_000n - cfg.minArrivalSlack
  return {
    kind: 'hyperevm-send', transferIndex: p.transferIndex, recipient: p.recipient, asset, amount: p.amount, out,
    outAddress: outAddress(ends.elysiumBridge, ends.elysiumCodeHash, out), outSinkData, keys: k,
    vaultAmount: fundingTotal(out, cfg.bridgeFeeBps), adapterData: fundAdapterData(out), elysiumBridge: ends.elysiumBridge,
    minArrival: min > 0n ? min : 0n,
  }
}

/** Relay quote body: Elysium USDC from the Out forwarder -> HyperEVM USDC or native HYPE to the recipient */
export function hyperEvmSendQuoteRequest(plan: HyperEvmSendPlan) {
  return {
    user: plan.outAddress,
    recipient: plan.recipient,
    refundTo: plan.outAddress,
    originChainId: Number(plan.out.chainId),
    destinationChainId: HYPEREVM.chainId,
    originCurrency: plan.out.token,
    destinationCurrency: HYPEREVM_ASSETS[plan.asset ?? 'USDC'].currency,
    amount: plan.amount.toString(),
    tradeType: 'EXACT_INPUT' as const,
  }
}

/** check Relay's (untrusted) answer before the one-time signer authorises it; minOut / expectedOut are in the plan's asset units */
export function checkHyperEvmSendQuote(quote: any, plan: HyperEvmSendPlan, allowedTargets: Address[] = [RELAY.depository], policy: RelayOrderPolicy = {}): CheckedFundingQuote {
  return checkForwarderQuote(quote, {
    out: plan.out, outAddress: plan.outAddress, destSlug: HYPEREVM.relaySlug, recipient: plan.recipient,
    destCurrency: HYPEREVM_ASSETS[plan.asset ?? 'USDC'].currency, minOut: plan.minArrival,
  }, allowedTargets, policy)
}

/** the one-time signer authorises exactly the checked Relay deposit */
export const signHyperEvmSend = (plan: HyperEvmSendPlan, q: CheckedFundingQuote): Promise<Hex> =>
  signForward(plan.keys.signer, plan.elysiumBridge, plan.out.chainId, plan.outAddress, q.target, q.data)

const jsonOut = (o: BridgeOut) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]))

/** keeper job (services/bridge-keeper POST /v1/jobs): the same Out job as a perps funding */
export function hyperEvmSendKeeperJob(plan: HyperEvmSendPlan, q: CheckedFundingQuote, signature: Hex, notBefore = 0) {
  return { kind: 'out' as const, out: jsonOut(plan.out), sinkData: plan.outSinkData, target: q.target, data: q.data, signature, relayRequestId: q.requestId, notBefore }
}

/**
 * cost breakdown shown before the user confirms: fees in USDC (6 decimals); expectedArrival / minArrival in the plan's
 * asset units (`decimals`). Relay's fee for a HYPE payout is the one the quote states (USDC on Elysium), else 0.
 */
export function hyperEvmSendCosts(plan: HyperEvmSendPlan, q: CheckedFundingQuote) {
  const asset = plan.asset ?? 'USDC'
  const bridgeFee = plan.vaultAmount - plan.amount - plan.out.keeperFee
  const diff = asset === 'USDC' && plan.amount > q.expectedOut8 ? plan.amount - q.expectedOut8 : 0n
  return {
    asset, decimals: HYPEREVM_ASSETS[asset].decimals,
    vaultOutflow: plan.vaultAmount, bridgeFee, keeperFee: plan.out.keeperFee,
    relayFee: q.relayFee ?? diff,
    expectedArrival: q.expectedOut8, minArrival: q.minOut8,
  }
}
