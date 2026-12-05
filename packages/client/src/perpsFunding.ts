/**
 * Perps "variant A": the money path between the vault (Elysium) and the user's own one-time Hyperliquid account
 * (HyperCore). This module is pure client code (no new contract).
 *
 *   FUND    vault note --(vault tx: recipient = ElysiumBridge, adapterData = Out)--> Out forwarder (Elysium)
 *           --forward (keeper / anyone, one-time signer's signature)--> Relay depository on Elysium
 *           --Relay solver--> USDC on HyperCore, credited straight to the one-time account (chain 1337)
 *           Relay refund / never forwarded --> `refund(Out)` shields it back into a one-time note
 *   RETURN  one-time account signs Relay's NonceMapping + a HyperCore `sendAsset` to Relay's HyperCore depository
 *           (user-signed HyperCore action: no gas, no HYPE) --Relay solver--> In forwarder (Elysium)
 *           --complete (keeper / anyone / the user's own seed-derived helper)--> shielded one-time note
 *           Relay refund --> back to the one-time account on HyperCore (retry)
 *
 * Nothing here can redirect money: the Out / In forwarders only pay their CREATE2-bound sinks (BridgeBase), and the
 * wallet checks every Relay quote before signing it, including recomputing Relay's orderId from the order data, so a
 * quote proxy cannot swap the order behind an honest-looking body.
 *
 * DOMAIN SEPARATION: the one-time Hyperliquid account and every one-time key of this flow derive from the Sotto
 * spending key with tags built from PRODUCT_TAG (domains.ts). Rename BEFORE launch only.
 */
import {
  encodeFunctionData, hashStruct, isAddressEqual, keccak256, concat, toHex, decodeFunctionData, parseAbi, parseSignature,
  type Address, type Hex, type TypedDataDomain,
} from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { secp256k1 } from '@noble/curves/secp256k1'
import { SottoKeys } from './keys'
import { Note } from './note'
import { bigIntToBytes } from './utils'
import { MAIN_KEY_INDEX } from './constants'
import { PRODUCT_TAG } from './domains'
import {
  BRIDGE_CHAINS, RELAY, bridgeAbi, fundAdapterData, fundingTotal, inAddress, noteSinkData, outAddress, sinkHash,
  signForward, type BridgeIn, type BridgeOut, type BridgeTransferKeys, type RelayQuoteOptions,
} from './bridge'

// ------------------------------------------------------------------ constants

/** Domain-separation tags of this flow (all from PRODUCT_TAG). Changing them after launch changes every account. */
export const PERPS_DOMAINS = {
  /** secp256k1 key of one-time Hyperliquid account i */
  account: `${PRODUCT_TAG}/perps/account/v1`,
  /** one-time keys of transfer j of account i (roles signer, fallback, helper, note-index, note-blinding) */
  transfer: `${PRODUCT_TAG}/perps/transfer/v1`,
} as const

/**
 * HyperCore as Relay sees it (GET https://api.relay.link/chains, 2026-11-30): chain 1337 "hyperliquid", vmType hypevm.
 * Currencies are 16-byte ids; USDC (Perps) has 8 decimals in Relay amounts. Verify before launch.
 */
export const HYPERCORE = {
  relayChainId: 1337,
  relaySlug: 'hyperliquid',
  /** "USDC (Perps)": lands in / leaves from the perps balance */
  perpsUsdc: '0x00000000000000000000000000000000' as Hex,
  /** "USDC (Spot)" (HyperCore token index 0) */
  spotUsdc: '0x6d1e7cde53ba9467b783cb7c530ce054' as Hex,
  /** `token` of a USDC sendAsset ("name:tokenId") */
  sendAssetToken: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
  /** decimals of Relay amounts on chain 1337 */
  decimals: 8,
  /** Relay's HyperCore depository (`protocol.v2.depository` of chain 1337): the sendAsset destination */
  relayDepository: '0x66cf0aace1b4e562593bec10ec7868fba9932224' as Address,
  api: 'https://api.hyperliquid.xyz',
} as const

/** Relay protocol slugs used in order data */
const SLUG: Record<number, string> = { 99901: 'elysium', 999: 'hyperevm', 1337: 'hyperliquid' }

const U = 10n ** 6n
const MIN = 60_000
const HOUR = 3_600_000

export interface PerpsFundingConfig {
  /** standard funding amounts (USDC, 6 decimals) */
  nominals: bigint[]
  /** most a single one-time account may be funded with through this path, in total (USDC, 6 decimals) */
  accountCap: bigint
  /** random delay before each funding part's vault transaction (ms) */
  fundDelay: { minMs: number; maxMs: number }
  /** random delay before a return is sent (ms) */
  returnDelay: { minMs: number; maxMs: number }
  /** ElysiumBridge.feeBps (0.2%, BRIDGE.md 9.1); read it from the contract when possible */
  bridgeFeeBps: bigint
  /** keeper fee of the Elysium Out forwarder (funding) and In forwarder (return), USDC 6 decimals */
  keeperFeeOut: bigint
  keeperFeeIn: bigint
  /** seconds the Out forwarder may be forwarded (then it refunds into the note) */
  forwardWindow: number
  /** seconds the return In forwarder shields (then late arrivals go to its fallback) */
  returnOpenWindow: number
  /** least arrival accepted, as bps of the amount sent, minus `minArrivalSlack` (Relay's default slippage is 2%) */
  minArrivalBps: bigint
  minArrivalSlack: bigint
  /**
   * Hyperliquid's new-account fee that Relay takes up front (in its relayer fee) when the recipient HyperCore account
   * does not exist yet: live quotes 2026-11-30 for 100 USDC were 0.17 USDC to an existing account and 1.37 USDC to a
   * fresh one (PERPS-A.md 12.3). Only the plan of a NEW account's funding allows for it (`planPerpsFunding`
   * `newAccount`); a top-up of an account that already exists on HyperCore keeps the full floor.
   */
  newAccountFee: bigint
}

export const PERPS_FUNDING_DEFAULTS: PerpsFundingConfig = {
  nominals: [100n, 500n, 1000n, 5000n].map((x) => x * U),
  accountCap: 5000n * U,
  fundDelay: { minMs: 15 * MIN, maxMs: 2 * HOUR },
  returnDelay: { minMs: 5 * MIN, maxMs: 1 * HOUR },
  bridgeFeeBps: 5n, // the perps bridge's feeBps (owner decision 2026-11-30: 0.05%); read it from chain when it can change
  keeperFeeOut: 200_000n,
  keeperFeeIn: 200_000n,
  forwardWindow: 20 * 60,
  returnOpenWindow: 2 * 3600,
  minArrivalBps: 9_700n,
  minArrivalSlack: 100_000n,
  newAccountFee: 1_300_000n,
}

const cfgOf = (c?: Partial<PerpsFundingConfig>): PerpsFundingConfig => ({ ...PERPS_FUNDING_DEFAULTS, ...(c ?? {}) })

// ------------------------------------------------------------------ keys (deterministic from the Sotto seed)

function derive(keys: SottoKeys, tag: string, parts: number[], role = ''): bigint {
  return BigInt(keccak256(concat([
    toHex(tag), toHex(bigIntToBytes(keys.spendingKey, 32)), ...parts.map((p) => toHex(p, { size: 4 })), toHex(role),
  ])))
}

const toAccount = (x: bigint) => privateKeyToAccount(toHex((x % (secp256k1.CURVE.n - 1n)) + 1n, { size: 32 }))

/**
 * One-time Hyperliquid account #i: a plain secp256k1 key (an EOA address on HyperCore). Recoverable from the seed,
 * never linked to the public wallet. Use one per position or per session (rotation).
 */
export function perpsAccount(keys: SottoKeys, accountIndex: number): PrivateKeyAccount {
  return toAccount(derive(keys, PERPS_DOMAINS.account, [accountIndex]))
}

export interface PerpsTransferKeys extends BridgeTransferKeys {
  /** seed-derived Elysium address that can complete / refund this transfer itself (gas from `planGasDrop`) */
  helper: PrivateKeyAccount
}

/** One-time keys of transfer #j of account #i (fund, return or gas drop: one counter per account) */
export function perpsTransferKeys(keys: SottoKeys, accountIndex: number, transferIndex: number): PerpsTransferKeys {
  const p = [accountIndex, transferIndex]
  let noteKeyIndex = Number(derive(keys, PERPS_DOMAINS.transfer, p, 'note-index') & 0xffffffffn)
  if (noteKeyIndex === MAIN_KEY_INDEX) noteKeyIndex -= 1
  return {
    signer: toAccount(derive(keys, PERPS_DOMAINS.transfer, p, 'signer')),
    fallback: toAccount(derive(keys, PERPS_DOMAINS.transfer, p, 'fallback')),
    helper: toAccount(derive(keys, PERPS_DOMAINS.transfer, p, 'helper')),
    noteKeyIndex,
    noteBlinding: derive(keys, PERPS_DOMAINS.transfer, p, 'note-blinding') % (1n << 248n),
  }
}

/** the shielded note a funding refund / a return lands in (placeholder amount; the real one is the Shielded event) */
export function perpsTransferNote(keys: SottoKeys, accountIndex: number, transferIndex: number, token: Address, expected: bigint): Note {
  const k = perpsTransferKeys(keys, accountIndex, transferIndex)
  return new Note({ owner: keys, keyIndex: k.noteKeyIndex, blinding: k.noteBlinding, asset: token, amount: expected })
}

// ------------------------------------------------------------------ amounts, cap, delays

/** USDC 6 decimals -> Relay HyperCore amount (8 decimals) */
export const toHyperCoreUnits = (usdc6: bigint) => usdc6 * 100n

/** what the account may still receive through this path (0 when the cap is reached) */
export function fundingHeadroom(fundedSoFar: bigint, cap = PERPS_FUNDING_DEFAULTS.accountCap): bigint {
  return fundedSoFar >= cap ? 0n : cap - fundedSoFar
}

/** throws unless `amount` is a standard nominal (unless allowed) and stays within the per-account cap */
export function assertFundingAllowed(amount: bigint, fundedSoFar: bigint, c?: Partial<PerpsFundingConfig> & { allowNonStandard?: boolean }) {
  const cfg = cfgOf(c)
  if (amount <= 0n) throw new Error('perps funding: amount must be positive')
  if (!c?.allowNonStandard && !cfg.nominals.includes(amount)) throw new Error('perps funding: not a standard amount')
  if (amount > fundingHeadroom(fundedSoFar, cfg.accountCap)) throw new Error('perps funding: over the per-account cap; use a new account')
}

function randomMs(w: { minMs: number; maxMs: number }): number {
  if (w.maxMs < w.minMs) throw new Error('bad delay window')
  const r = new Uint32Array(2)
  globalThis.crypto.getRandomValues(r)
  return w.minMs + Math.floor(((r[0] * 2 ** 32 + r[1]) / 2 ** 64) * (w.maxMs - w.minMs))
}

export interface FundingSchedule {
  /** standard parts, largest first, each with its own random send time (ms epoch, increasing) */
  parts: { amount: bigint; notBefore: number }[]
  /** what does not fit into standard parts (not funded) */
  remainder: bigint
  /** what the cap cut off (not funded; use another account) */
  overCap: bigint
}

/**
 * Split a wish into standard parts that fit under the account's cap, each at a random later time (CSPRNG).
 * Run each part with `planPerpsFunding` when its time comes (the Out deadline is set at planning time).
 */
export function schedulePerpsFunding(amount: bigint, o: { now?: number; fundedSoFar?: bigint; config?: Partial<PerpsFundingConfig> } = {}): FundingSchedule {
  const cfg = cfgOf(o.config)
  const room = fundingHeadroom(o.fundedSoFar ?? 0n, cfg.accountCap)
  const wanted = amount > room ? room : amount
  const sorted = [...cfg.nominals].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
  const parts: { amount: bigint; notBefore: number }[] = []
  let left = wanted
  let t = o.now ?? Date.now()
  for (const n of sorted) {
    while (left >= n) {
      t += randomMs(cfg.fundDelay)
      parts.push({ amount: n, notBefore: t })
      left -= n
    }
  }
  return { parts, remainder: left, overCap: amount - wanted }
}

/** random time to send a return (ms epoch) */
export const schedulePerpsReturn = (o: { now?: number; config?: Partial<PerpsFundingConfig> } = {}) =>
  (o.now ?? Date.now()) + randomMs(cfgOf(o.config).returnDelay)

// ------------------------------------------------------------------ plans

export interface PerpsEnds {
  /** ElysiumBridge address and its forwarderCodeHash() */
  elysiumBridge: Address
  elysiumCodeHash: Hex
  elysiumChainId?: number
  /** Elysium USDC (default: Relay's) */
  usdc?: Address
}

export interface PerpsFundingPlan {
  kind: 'perps-fund'
  accountIndex: number
  transferIndex: number
  /** the one-time Hyperliquid account that receives the USDC on HyperCore */
  account: Address
  /** USDC (6 decimals) that goes into Relay */
  amount: bigint
  /** HyperCore balance credited: perps (default) or spot */
  destination: 'perps' | 'spot'
  out: BridgeOut
  outAddress: Address
  /** refund note (shield on refund) */
  outSinkData: Hex
  keys: PerpsTransferKeys
  /** the vault transaction: withdraw `vaultAmount` of `out.token` to `ends.elysiumBridge` with `adapterData` */
  vaultAmount: bigint
  adapterData: Hex
  elysiumBridge: Address
  /** least HyperCore credit (Relay units, 8 decimals) a quote must guarantee */
  minArrival8: bigint
  /** planned as the first funding of a fresh account (the floor allows for the new-account fee) */
  newAccount: boolean
}

/**
 * FUND: plan one standard funding of one-time account #accountIndex. Refuses non-standard amounts (unless
 * `allowNonStandard`) and anything over the account's cap (`fundedSoFar` = what this account already got through
 * this path; the wallet keeps it). `newAccount`: the recipient does not exist on HyperCore yet, so Relay's quote may
 * be lower by Hyperliquid's new-account fee (`newAccountFee`); default: true unless `fundedSoFar` > 0. Pass it
 * explicitly when known (a top-up of an account that was credited before = false; a first funding whose earlier
 * attempt was refunded = true).
 */
export function planPerpsFunding(keys: SottoKeys, ends: PerpsEnds, p: {
  accountIndex: number
  transferIndex: number
  amount: bigint
  /** unix seconds */
  now: number
  fundedSoFar?: bigint
  /** the account does not exist on HyperCore yet (default: fundedSoFar is 0) */
  newAccount?: boolean
  destination?: 'perps' | 'spot'
  allowNonStandard?: boolean
  config?: Partial<PerpsFundingConfig>
}): PerpsFundingPlan {
  const cfg = cfgOf(p.config)
  assertFundingAllowed(p.amount, p.fundedSoFar ?? 0n, { ...p.config, allowNonStandard: p.allowNonStandard })
  const ely = ends.elysiumChainId ?? BRIDGE_CHAINS.elysium
  const token = ends.usdc ?? RELAY.usdc[ely]
  if (!token) throw new Error('perps funding: no USDC for this chain')
  const k = perpsTransferKeys(keys, p.accountIndex, p.transferIndex)
  const outSinkData = noteSinkData(perpsTransferNote(keys, p.accountIndex, p.transferIndex, token, p.amount))
  const out: BridgeOut = {
    chainId: BigInt(ely), token, amount: p.amount, keeperFee: cfg.keeperFeeOut, signer: k.signer.address,
    deadline: BigInt(p.now + cfg.forwardWindow), fallbackRecipient: k.fallback.address, sinkHash: sinkHash(outSinkData),
  }
  const newAccount = p.newAccount ?? (p.fundedSoFar ?? 0n) === 0n
  const min6 = (p.amount * cfg.minArrivalBps) / 10_000n - cfg.minArrivalSlack - (newAccount ? cfg.newAccountFee : 0n)
  return {
    kind: 'perps-fund', accountIndex: p.accountIndex, transferIndex: p.transferIndex,
    account: perpsAccount(keys, p.accountIndex).address, amount: p.amount, destination: p.destination ?? 'perps',
    out, outAddress: outAddress(ends.elysiumBridge, ends.elysiumCodeHash, out), outSinkData, keys: k,
    vaultAmount: fundingTotal(out, cfg.bridgeFeeBps), adapterData: fundAdapterData(out), elysiumBridge: ends.elysiumBridge,
    minArrival8: toHyperCoreUnits(min6 > 0n ? min6 : 0n), newAccount,
  }
}

export interface PerpsReturnPlan {
  kind: 'perps-return'
  accountIndex: number
  transferIndex: number
  account: Address
  /** USDC (6 decimals) the account sends to Relay */
  amount: bigint
  /** HyperCore balance it leaves from: perps (default) or spot */
  source: 'perps' | 'spot'
  in: BridgeIn
  inAddress: Address
  /** the return note (shield on complete) */
  inSinkData: Hex
  keys: PerpsTransferKeys
  elysiumBridge: Address
}

/**
 * RETURN: plan sending `amount` USDC from one-time account #accountIndex back into a new shielded note.
 * The In forwarder (Elysium) shields whatever Relay delivers (>= minArrival) until `openUntil`; later arrivals go to
 * the transfer's seed-derived fallback address.
 */
export function planPerpsReturn(keys: SottoKeys, ends: PerpsEnds, p: {
  accountIndex: number
  transferIndex: number
  amount: bigint
  now: number
  source?: 'perps' | 'spot'
  minArrival?: bigint
  config?: Partial<PerpsFundingConfig>
}): PerpsReturnPlan {
  const cfg = cfgOf(p.config)
  if (p.amount <= 0n) throw new Error('perps return: amount must be positive')
  const ely = ends.elysiumChainId ?? BRIDGE_CHAINS.elysium
  const token = ends.usdc ?? RELAY.usdc[ely]
  if (!token) throw new Error('perps return: no USDC for this chain')
  const k = perpsTransferKeys(keys, p.accountIndex, p.transferIndex)
  const min = p.minArrival ?? (p.amount * cfg.minArrivalBps) / 10_000n - cfg.minArrivalSlack
  if (min <= cfg.keeperFeeIn) throw new Error('perps return: amount too small for the keeper fee')
  const inSinkData = noteSinkData(perpsTransferNote(keys, p.accountIndex, p.transferIndex, token, min))
  const inn: BridgeIn = {
    chainId: BigInt(ely), token, minAmount: min, keeperFee: cfg.keeperFeeIn, openUntil: BigInt(p.now + cfg.returnOpenWindow),
    fallbackRecipient: k.fallback.address, sinkHash: sinkHash(inSinkData),
  }
  return {
    kind: 'perps-return', accountIndex: p.accountIndex, transferIndex: p.transferIndex,
    account: perpsAccount(keys, p.accountIndex).address, amount: p.amount, source: p.source ?? 'perps',
    in: inn, inAddress: inAddress(ends.elysiumBridge, ends.elysiumCodeHash, inn), inSinkData, keys: k,
    elysiumBridge: ends.elysiumBridge,
  }
}

export interface GasDropPlan {
  kind: 'perps-gas'
  accountIndex: number
  transferIndex: number
  account: Address
  /** USDC (6 decimals) the account spends */
  amount: bigint
  /** seed-derived Elysium address that receives native HYPE (it can then call complete / refund itself) */
  helper: Address
  /** least HYPE (wei) accepted */
  minHype: bigint
}

/**
 * Optional, for when no keeper runs: buy a little native HYPE on Elysium for a seed-derived helper address, paid from
 * the one-time account on HyperCore (same Relay flow as a return; no public wallet involved). The helper then sends
 * `perpsCompleteCall` / `perpsRefundCall` itself. Default 1 USDC (~0.015 HYPE; one Elysium call costs ~0.00004 HYPE).
 */
export function planGasDrop(keys: SottoKeys, p: { accountIndex: number; transferIndex: number; amount?: bigint; minHype?: bigint }): GasDropPlan {
  const k = perpsTransferKeys(keys, p.accountIndex, p.transferIndex)
  return {
    kind: 'perps-gas', accountIndex: p.accountIndex, transferIndex: p.transferIndex,
    account: perpsAccount(keys, p.accountIndex).address, amount: p.amount ?? 1n * U, helper: k.helper.address,
    minHype: p.minHype ?? 10n ** 15n,
  }
}

// ------------------------------------------------------------------ Relay quote requests

const hyperCurrency = (side: 'perps' | 'spot') => (side === 'spot' ? HYPERCORE.spotUsdc : HYPERCORE.perpsUsdc)

/** Relay quote body for a funding: Elysium USDC -> HyperCore USDC credited to the one-time account */
export function perpsFundingQuoteRequest(plan: PerpsFundingPlan) {
  return {
    user: plan.outAddress,
    recipient: plan.account,
    refundTo: plan.outAddress,
    originChainId: Number(plan.out.chainId),
    destinationChainId: HYPERCORE.relayChainId,
    originCurrency: plan.out.token,
    destinationCurrency: hyperCurrency(plan.destination),
    amount: plan.amount.toString(),
    tradeType: 'EXACT_INPUT' as const,
  }
}

/** Relay quote body for a return: HyperCore USDC from the one-time account -> Elysium USDC to the In forwarder */
export function perpsReturnQuoteRequest(plan: PerpsReturnPlan) {
  return {
    user: plan.account,
    recipient: plan.inAddress,
    refundTo: plan.account,
    originChainId: HYPERCORE.relayChainId,
    destinationChainId: Number(plan.in.chainId),
    originCurrency: hyperCurrency(plan.source),
    destinationCurrency: plan.in.token,
    amount: toHyperCoreUnits(plan.amount).toString(),
    tradeType: 'EXACT_INPUT' as const,
  }
}

/** Relay quote body for a gas drop: HyperCore USDC -> native HYPE on Elysium for the helper */
export function gasDropQuoteRequest(plan: GasDropPlan, elysiumChainId: number = BRIDGE_CHAINS.elysium) {
  return {
    user: plan.account,
    recipient: plan.helper,
    refundTo: plan.account,
    originChainId: HYPERCORE.relayChainId,
    destinationChainId: elysiumChainId,
    originCurrency: HYPERCORE.perpsUsdc,
    destinationCurrency: '0x0000000000000000000000000000000000000000' as Address,
    amount: toHyperCoreUnits(plan.amount).toString(),
    tradeType: 'EXACT_INPUT' as const,
  }
}

/**
 * Fetch a Relay quote for any of the bodies above: through the Sotto proxy (`proxyUrl`, services/bridge-keeper
 * `POST /v1/bridge/quote`: Relay sees the proxy's IP, the API key stays on the server) or directly (`relayApi` +
 * `apiKey`, Relay `/quote/v3`). The answer is untrusted: always pass it through the matching `check…` function.
 */
export async function fetchPerpsQuote(body: object, opts: RelayQuoteOptions = {}): Promise<any> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  let url: string
  if (opts.proxyUrl) url = `${opts.proxyUrl.replace(/\/+$/, '')}/v1/bridge/quote`
  else {
    url = `${(opts.relayApi ?? RELAY.api).replace(/\/+$/, '')}/quote/v3`
    if (opts.apiKey) headers['x-api-key'] = opts.apiKey
  }
  const r = await (opts.fetch ?? fetch)(url, { method: 'POST', headers, body: JSON.stringify(body) })
  const j = (await r.json().catch(() => null)) as any
  if (!r.ok || !j) throw new Error(`relay quote: ${j?.errorCode ?? j?.error ?? r.status}`)
  return j
}

// ------------------------------------------------------------------ Relay order id (recomputed, not trusted)

/**
 * Relay's orderId is the EIP-712 struct hash of the order (`Order`, version "v1", addresses and currencies as bytes).
 * Recomputing it binds what we check (payout, refunds) to what we sign or pay (the deposit id / nonce mapping id).
 * Checked against live quotes for 99901 -> 1337 and 1337 -> 99901 (test/fixtures-relay-hypercore.json).
 */
export const RELAY_ORDER_TYPES = {
  Order: [
    { name: 'version', type: 'string' }, { name: 'solverChainId', type: 'string' }, { name: 'solver', type: 'address' },
    { name: 'salt', type: 'uint256' }, { name: 'inputs', type: 'Input[]' }, { name: 'output', type: 'Output' },
    { name: 'fees', type: 'Fee[]' },
  ],
  Input: [{ name: 'payment', type: 'InputPayment' }, { name: 'refunds', type: 'InputRefund[]' }],
  InputPayment: [
    { name: 'chainId', type: 'string' }, { name: 'currency', type: 'bytes' }, { name: 'amount', type: 'uint256' },
    { name: 'weight', type: 'uint256' },
  ],
  InputRefund: [
    { name: 'chainId', type: 'string' }, { name: 'recipient', type: 'bytes' }, { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' }, { name: 'deadline', type: 'uint32' }, { name: 'extraData', type: 'bytes' },
  ],
  Output: [
    { name: 'chainId', type: 'string' }, { name: 'payments', type: 'OutputPayment[]' }, { name: 'deadline', type: 'uint32' },
    { name: 'calls', type: 'bytes[]' }, { name: 'extraData', type: 'bytes' },
  ],
  OutputPayment: [
    { name: 'recipient', type: 'bytes' }, { name: 'currency', type: 'bytes' }, { name: 'minimumAmount', type: 'uint256' },
    { name: 'expectedAmount', type: 'uint256' },
  ],
  Fee: [
    { name: 'recipientChainId', type: 'string' }, { name: 'recipient', type: 'bytes' }, { name: 'currencyChainId', type: 'string' },
    { name: 'currency', type: 'bytes' }, { name: 'amount', type: 'uint256' },
  ],
} as const

const HEX = /^0x([0-9a-fA-F]{2})*$/
const hexb = (x: unknown): Hex => {
  if (typeof x !== 'string' || !HEX.test(x)) throw new Error('relay order: not hex bytes')
  return x.toLowerCase() as Hex
}
const uint = (x: unknown): bigint => {
  if (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0) return BigInt(x)
  if (typeof x === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(x)) return BigInt(x)
  throw new Error('relay order: not an unsigned integer')
}
const str = (x: unknown): string => {
  if (typeof x !== 'string') throw new Error('relay order: not a string')
  return x
}

/** EIP-712 struct hash of a Relay v1 order (throws on anything malformed: such a quote is refused) */
export function relayOrderId(order: any): Hex {
  if (order?.version !== 'v1') throw new Error('relay order: unknown version')
  const data = {
    version: 'v1',
    solverChainId: str(order.solverChainId),
    solver: hexb(order.solver) as Address,
    salt: uint(order.salt),
    inputs: (order.inputs as any[]).map((i) => ({
      payment: { chainId: str(i.payment.chainId), currency: hexb(i.payment.currency), amount: uint(i.payment.amount), weight: uint(i.payment.weight) },
      refunds: (i.refunds as any[]).map((r) => ({
        chainId: str(r.chainId), recipient: hexb(r.recipient), currency: hexb(r.currency), minimumAmount: uint(r.minimumAmount),
        deadline: Number(uint(r.deadline)), extraData: hexb(r.extraData ?? '0x'),
      })),
    })),
    output: {
      chainId: str(order.output.chainId),
      payments: (order.output.payments as any[]).map((p) => ({
        recipient: hexb(p.recipient), currency: hexb(p.currency), minimumAmount: uint(p.minimumAmount), expectedAmount: uint(p.expectedAmount),
      })),
      deadline: Number(uint(order.output.deadline)),
      calls: (order.output.calls as any[]).map(hexb),
      extraData: hexb(order.output.extraData ?? '0x'),
    },
    fees: ((order.fees ?? []) as any[]).map((f) => ({
      recipientChainId: str(f.recipientChainId), recipient: hexb(f.recipient), currencyChainId: str(f.currencyChainId),
      currency: hexb(f.currency), amount: uint(f.amount),
    })),
  }
  return hashStruct({ types: RELAY_ORDER_TYPES, primaryType: 'Order', data } as any)
}

// ------------------------------------------------------------------ quote checks

const sameHex = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
const sameAddr = (a: unknown, b: string) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && isAddressEqual(a as Address, b as Address)

/** the one order of a quote, with its id recomputed and matched */
function orderOf(quote: any): { order: any; orderId: Hex; v2: any } {
  const v2 = quote?.protocol?.v2
  const order = v2?.orderData
  if (!v2 || !order) throw new Error('relay quote: no protocol.v2 order')
  const orderId = relayOrderId(order)
  if (!sameHex(v2.orderId, orderId)) throw new Error('relay quote: orderId does not hash the order data')
  return { order, orderId, v2 }
}

/**
 * Limits on a Relay order beyond who gets paid (L-3): a refund must give back (nearly) everything, and the order must
 * settle soon. NOTE: live Relay quotes (test/fixtures-relay-hypercore.json, 2026-11-30) carry refund minimumAmount 0
 * and deadlines about 7 days out, so with these defaults such quotes are refused; relax them only deliberately.
 */
export interface RelayOrderPolicy {
  /** a refund must be at least (100% - this) of what it refunds: input amount (origin) / minimum payout (destination). Default 10,000 (not checked: Relay quotes carry 0) */
  refundMarginBps?: number
  /** order and refund deadlines at most this far in the future (seconds). Default 8 days (Relay uses ~7) */
  maxDeadlineSec?: number
  /** unix ms (default Date.now()) */
  now?: number
}

/**
 * Defaults match what Relay actually signs (live quotes 2026-11-30): order deadlines about 7 days out and refund
 * minimumAmount 0, so a 1 h / 1% policy refused every real quote. What stays enforced: one input of the exact amount,
 * one payout to our recipient in the right currency with at least our minimum, no destination calls, refunds only to
 * the sender (origin) or our recipient (destination) in the expected currencies, deadlines in the future and at most
 * 8 days away. The refund AMOUNT is Relay's to decide (margin 10,000 bps = not checked); tighten per call if wanted.
 */
export const RELAY_ORDER_DEFAULTS = { refundMarginBps: 10_000, maxDeadlineSec: 8 * 24 * 3600 } as const

/** single input paid by `payer` side, single payout; refunds only to `originRefund` (origin) or the payee (destination) */
function checkOrder(order: any, e: {
  originSlug: string; originCurrency: string; amount: bigint; originRefund: string
  destSlug: string; recipient: string; destCurrency: string; minOut: bigint
  /** another currency a destination refund may pay, with its own minimum (e.g. the input's USDC value on Elysium) */
  destRefundAlt?: { currency: string; amount: bigint }
}, p: RelayOrderPolicy = {}) {
  const margin = p.refundMarginBps ?? RELAY_ORDER_DEFAULTS.refundMarginBps
  const maxAhead = p.maxDeadlineSec ?? RELAY_ORDER_DEFAULTS.maxDeadlineSec
  if (!Number.isInteger(margin) || margin < 0 || margin > 10_000) throw new Error('relay quote: bad refundMarginBps')
  if (!(maxAhead > 0)) throw new Error('relay quote: bad maxDeadlineSec')
  const nowSec = Math.floor((p.now ?? Date.now()) / 1000)
  const atLeast = (x: bigint) => (x * BigInt(10_000 - margin)) / 10_000n
  const deadline = (d: unknown, what: string) => {
    const t = Number(uint(d))
    if (t <= nowSec) throw new Error(`relay quote: ${what} deadline has passed`)
    if (t > nowSec + maxAhead) throw new Error(`relay quote: ${what} deadline is more than ${maxAhead} s away`)
  }
  if ((order.inputs ?? []).length !== 1) throw new Error('relay quote: expected exactly one input')
  const input = order.inputs[0]
  if (input.payment?.chainId !== e.originSlug) throw new Error('relay quote: wrong origin chain')
  if (!sameHex(input.payment?.currency, e.originCurrency)) throw new Error('relay quote: wrong origin currency')
  if (uint(input.payment?.amount) !== e.amount) throw new Error('relay quote: wrong input amount')
  const out = order.output
  if (out?.chainId !== e.destSlug) throw new Error('relay quote: wrong destination chain')
  const pays = out.payments ?? []
  if (pays.length !== 1) throw new Error('relay quote: expected exactly one payout')
  if (!sameHex(pays[0].recipient, e.recipient)) throw new Error('relay quote: payout goes elsewhere')
  if (!sameHex(pays[0].currency, e.destCurrency)) throw new Error('relay quote: payout currency')
  const minOut = uint(pays[0].minimumAmount)
  if (minOut < e.minOut) throw new Error('relay quote: minimum output too low')
  if ((out.calls ?? []).length !== 0) throw new Error('relay quote: unexpected destination calls')
  deadline(out.deadline, 'order')
  for (const r of input.refunds ?? []) {
    if (r.chainId === e.originSlug) {
      if (!sameHex(r.recipient, e.originRefund)) throw new Error('relay quote: an origin refund does not go back to the sender')
      if (!sameHex(r.currency, e.originCurrency)) throw new Error('relay quote: an origin refund pays another currency')
      if (uint(r.minimumAmount) < atLeast(e.amount)) throw new Error('relay quote: refund minimum is below the input (minus the margin)')
    } else if (r.chainId === e.destSlug) {
      if (!sameHex(r.recipient, e.recipient)) throw new Error('relay quote: a destination refund does not go to the recipient')
      const alt = e.destRefundAlt && sameHex(r.currency, e.destRefundAlt.currency) ? e.destRefundAlt.amount : undefined
      if (!sameHex(r.currency, e.destCurrency) && alt === undefined) throw new Error('relay quote: a destination refund pays another currency')
      if (uint(r.minimumAmount) < atLeast(sameHex(r.currency, e.destCurrency) ? e.minOut : alt!)) {
        throw new Error('relay quote: refund minimum is below the minimum payout (minus the margin)')
      }
    } else throw new Error('relay quote: refund on an unexpected chain')
    deadline(r.deadline, 'refund')
  }
  return { minOut, expectedOut: uint(pays[0].expectedAmount ?? pays[0].minimumAmount) }
}

/** /quote/v3 has flat steps (`step.data`), the legacy /quote `step.items[0].data` */
function stepData(quote: any, id: string): { step: any; data: any; check?: any } {
  const steps = (quote?.steps ?? []).filter((s: any) => s?.id === id)
  if (steps.length !== 1) throw new Error(`relay quote: expected exactly one ${id} step`)
  const step = steps[0]
  if (Array.isArray(step.items)) {
    if (step.items.length !== 1) throw new Error(`relay quote: ${id} step must have one item`)
    return { step, data: step.items[0]?.data, check: step.items[0]?.check }
  }
  return { step, data: step.data, check: step.check }
}

const DEPOSIT_ABI = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)'])

export interface CheckedFundingQuote {
  target: Address
  data: Hex
  requestId: Hex
  orderId: Hex
  /** HyperCore credit, Relay units (8 decimals) */
  minOut8: bigint
  expectedOut8: bigint
  /** Relay's fee in Elysium USDC (6 decimals), when the quote states it */
  relayFee?: bigint
}

/**
 * Check a funding quote before the one-time signer authorises the forward. Throws unless: the deposit pays exactly
 * `amount` of Elysium USDC from the Out forwarder into an allowed Relay contract with id = the recomputed orderId;
 * the only payout is USDC (perps or spot as planned) to the one-time account on HyperCore, at least `minArrival8`;
 * no destination calls; refunds go to the Out forwarder (Elysium) or the one-time account (HyperCore).
 */
export function checkPerpsFundingQuote(quote: any, plan: PerpsFundingPlan, allowedTargets: Address[] = [RELAY.depository], policy: RelayOrderPolicy = {}): CheckedFundingQuote {
  return checkForwarderQuote(quote, {
    out: plan.out, outAddress: plan.outAddress, destSlug: HYPERCORE.relaySlug, recipient: plan.account,
    destCurrency: hyperCurrency(plan.destination), minOut: plan.minArrival8,
  }, allowedTargets, policy)
}

/** what a Relay quote for an Out forwarder deposit must pay: whom, where, in which currency, at least how much */
export interface ForwarderQuoteExpect {
  out: BridgeOut
  outAddress: Address
  /** Relay chain slug of the destination ('hyperliquid', 'hyperevm', 'elysium') */
  destSlug: string
  recipient: Address
  destCurrency: Hex | Address
  /** least payout, in Relay units of the destination currency */
  minOut: bigint
}

/**
 * Check any quote that an Out forwarder on Elysium pays (perps funding to HyperCore, a private send to HyperEVM):
 * the deposit pays exactly `out.amount` of `out.token` from the Out forwarder into an allowed Relay contract with
 * id = the recomputed orderId; the only payout goes to `recipient` in `destCurrency`, at least `minOut`; no
 * destination calls; refunds go to the Out forwarder (origin) or the recipient (destination).
 */
export function checkForwarderQuote(quote: any, plan: ForwarderQuoteExpect, allowedTargets: Address[] = [RELAY.depository], policy: RelayOrderPolicy = {}): CheckedFundingQuote {
  const { step, data: tx } = stepData(quote, 'deposit')
  if (!tx) throw new Error('relay quote: no deposit step')
  if (step.kind !== 'transaction') throw new Error('relay quote: deposit step is not a transaction')
  if (Number(tx.chainId) !== Number(plan.out.chainId)) throw new Error('relay quote: wrong origin chain')
  if (BigInt(tx.value ?? 0) !== 0n) throw new Error('relay quote: deposit carries native value')
  const target = tx.to as Address
  if (!allowedTargets.some((a) => sameAddr(target, a))) throw new Error('relay quote: deposit target not allowed')
  const { functionName, args } = decodeFunctionData({ abi: DEPOSIT_ABI, data: tx.data })
  if (functionName !== 'depositErc20') throw new Error('relay quote: not depositErc20')
  const [depositor, token, amount, id] = args
  if (!sameAddr(depositor, plan.outAddress)) throw new Error('relay quote: depositor is not the Out forwarder')
  if (!sameAddr(token, plan.out.token) || amount !== plan.out.amount) throw new Error('relay quote: wrong token or amount')
  const { order, orderId, v2 } = orderOf(quote)
  if (!sameHex(id, orderId)) throw new Error('relay quote: deposit id is not the order')
  if (v2.paymentDetails?.depository && !sameAddr(v2.paymentDetails.depository, target)) throw new Error('relay quote: depository mismatch')
  const originSlug = SLUG[Number(plan.out.chainId)]
  if (!originSlug) throw new Error('relay quote: unknown origin chain')
  const { minOut, expectedOut } = checkOrder(order, {
    originSlug, originCurrency: plan.out.token, amount: plan.out.amount, originRefund: plan.outAddress,
    destSlug: plan.destSlug, recipient: plan.recipient, destCurrency: plan.destCurrency, minOut: plan.minOut,
  }, policy)
  const fee = quote?.fees?.relayer
  return {
    target, data: tx.data as Hex, requestId: (quote.requestId ?? step.requestId) as Hex, orderId, minOut8: minOut, expectedOut8: expectedOut,
    relayFee: fee?.currency?.chainId === Number(plan.out.chainId) && fee?.amount ? BigInt(fee.amount) : undefined,
  }
}

export interface SendAssetAction {
  type: 'sendAsset'
  hyperliquidChain: 'Mainnet' | 'Testnet'
  destination: string
  sourceDex: string
  destinationDex: string
  token: string
  amount: string
  fromSubAccount: string
  nonce: number
}

export interface CheckedHyperCoreQuote {
  requestId: Hex
  orderId: Hex
  /** the HyperCore nonce shared by the nonce mapping and the sendAsset */
  nonce: number
  /** Relay NonceMapping (authorize step): EIP-712 domain chain id and the /authorize body */
  authorize: { domainChainId: number; body: Record<string, unknown> }
  /** the exact sendAsset to sign (without signatureChainId) */
  sendAsset: SendAssetAction
  /** destination units (Elysium USDC 6 decimals, or HYPE wei) */
  minOut: bigint
  expectedOut: bigint
}

/** least nonce distance from Hyperliquid's window (T - 2 days, T + 1 day), with a margin */
const NONCE_PAST_MS = 2 * 86_400_000 - 10 * MIN
const NONCE_FUTURE_MS = 86_400_000 - 10 * MIN

/**
 * The `sendAsset` dexes a HyperCore-origin quote must use for a plan's source balance: from the perps balance
 * (sourceDex "") into Relay's perps balance (destinationDex ""), as in every live quote (PERPS-A.md 2); from spot
 * ("spot") into Relay's spot balance ("spot"; UNVERIFIED live, no spot-origin quote observed).
 */
export const hyperCoreSendDexes = (source: 'perps' | 'spot') => (source === 'spot' ? { sourceDex: 'spot', destinationDex: 'spot' } : { sourceDex: '', destinationDex: '' })

/**
 * Check a quote whose origin is HyperCore (return or gas drop). Throws unless: the authorize step maps
 * (account, nonce) to the recomputed orderId; the deposit is a sendAsset of exactly `amount8` USDC from the account's
 * own balance (no sub-account) to Relay's HyperCore depository with the same nonce, between exactly the dexes the plan
 * expects (`sourceDex` / `destinationDex`, default `hyperCoreSendDexes(source)`); the only payout is
 * `destCurrency` to `recipient` on the destination chain, at least `minOut`; no destination calls; refunds go back
 * to the account (HyperCore) or to the recipient (destination).
 */
export function checkHyperCoreQuote(quote: any, e: {
  account: Address
  amount8: bigint
  source: 'perps' | 'spot'
  recipient: Address
  destinationChainId: number
  destCurrency: Address
  minOut: bigint
  now?: number
  depositories?: Address[]
  mainnet?: boolean
  /** the sendAsset dexes the plan expects (default: hyperCoreSendDexes(source)) */
  sourceDex?: string
  destinationDex?: string
} & Omit<RelayOrderPolicy, 'now'>): CheckedHyperCoreQuote {
  const { orderId, order, v2 } = orderOf(quote)
  const destSlug = SLUG[e.destinationChainId]
  if (!destSlug) throw new Error('relay quote: unknown destination chain')
  const { minOut, expectedOut } = checkOrder(order, {
    originSlug: HYPERCORE.relaySlug, originCurrency: hyperCurrency(e.source), amount: e.amount8, originRefund: e.account,
    destSlug, recipient: e.recipient, destCurrency: e.destCurrency, minOut: e.minOut,
    // Relay refunds a HyperCore USDC input on the destination chain in that chain's USDC (8 -> 6 decimals)
    destRefundAlt: RELAY.usdc[e.destinationChainId] ? { currency: RELAY.usdc[e.destinationChainId], amount: e.amount8 / 100n } : undefined,
  }, { refundMarginBps: e.refundMarginBps, maxDeadlineSec: e.maxDeadlineSec, now: e.now })
  const depositories = e.depositories ?? [HYPERCORE.relayDepository]

  // step 1: nonce mapping (authorize)
  const { step: aStep, data: aData } = stepData(quote, 'authorize')
  if (aStep.kind !== 'signature') throw new Error('relay quote: authorize is not a signature step')
  const sign = aData?.sign, post = aData?.post
  if (sign?.signatureKind !== 'eip712' || sign.primaryType !== 'NonceMapping') throw new Error('relay quote: unexpected authorize signature')
  const d = sign.domain ?? {}
  if (d.name !== 'RelayNonceMapping' || d.version !== '2' || !sameAddr(d.verifyingContract, '0x0000000000000000000000000000000000000000')) {
    throw new Error('relay quote: unexpected nonce-mapping domain')
  }
  const domainChainId = Number(d.chainId)
  if (!Number.isSafeInteger(domainChainId) || domainChainId <= 0) throw new Error('relay quote: bad nonce-mapping chain id')
  const v = sign.value ?? {}
  const nonce = Number(v.nonce)
  if (!Number.isSafeInteger(nonce) || nonce <= 0) throw new Error('relay quote: bad nonce')
  if (v.chainId !== HYPERCORE.relaySlug || !sameAddr(v.wallet, e.account) || !sameAddr(v.depositor, e.account) || !sameHex(v.id, orderId)) {
    throw new Error('relay quote: nonce mapping does not map this account to this order')
  }
  const b = post?.body ?? {}
  if (post?.endpoint !== '/authorize' || String(post?.method ?? 'POST').toUpperCase() !== 'POST') throw new Error('relay quote: unexpected authorize endpoint')
  if (b.type !== 'nonce-mapping' || Number(b.walletChainId) !== HYPERCORE.relayChainId || !sameAddr(b.wallet, e.account)
    || !sameAddr(b.depositor, e.account) || !sameHex(b.id, orderId) || Number(b.nonce) !== nonce || Number(b.signatureChainId) !== domainChainId) {
    throw new Error('relay quote: authorize body does not match the signed mapping')
  }
  if (e.now !== undefined && (nonce < e.now - NONCE_PAST_MS || nonce > e.now + NONCE_FUTURE_MS)) throw new Error('relay quote: nonce outside Hyperliquid\'s window')

  // step 2: the sendAsset deposit
  const { data: dData } = stepData(quote, 'deposit')
  const action = dData?.action, prm = action?.parameters ?? {}
  if (action?.type !== 'sendAsset') throw new Error('relay quote: deposit is not a sendAsset')
  const chain = e.mainnet === false ? 'Testnet' : 'Mainnet'
  if (prm.hyperliquidChain !== chain) throw new Error('relay quote: wrong Hyperliquid chain')
  if (!depositories.some((x) => sameAddr(prm.destination, x))) throw new Error('relay quote: sendAsset destination is not Relay\'s depository')
  if (v2.paymentDetails?.depository && !sameAddr(v2.paymentDetails.depository, prm.destination)) throw new Error('relay quote: depository mismatch')
  if (prm.token !== HYPERCORE.sendAssetToken) throw new Error('relay quote: sendAsset token is not USDC')
  // bound to the plan (L-d): a quote may not move the USDC out of another balance or into another Relay balance
  const want = hyperCoreSendDexes(e.source)
  if (prm.sourceDex !== (e.sourceDex ?? want.sourceDex)) throw new Error('relay quote: sendAsset sourceDex is not the planned dex')
  if (prm.destinationDex !== (e.destinationDex ?? want.destinationDex)) throw new Error('relay quote: sendAsset destinationDex is not the planned dex')
  if (prm.fromSubAccount !== '') throw new Error('relay quote: sendAsset from a sub-account')
  if (parseDecimal(prm.amount, HYPERCORE.decimals) !== e.amount8) throw new Error('relay quote: sendAsset amount')
  if (Number(prm.nonce) !== nonce || Number(dData.nonce ?? nonce) !== nonce) throw new Error('relay quote: sendAsset nonce differs from the mapping')
  return {
    requestId: (quote.requestId ?? aStep.requestId) as Hex, orderId, nonce,
    authorize: { domainChainId, body: { type: 'nonce-mapping', walletChainId: HYPERCORE.relayChainId, wallet: b.wallet, nonce, id: b.id, depositor: b.depositor, signatureChainId: domainChainId } },
    sendAsset: {
      type: 'sendAsset', hyperliquidChain: chain, destination: String(prm.destination), sourceDex: prm.sourceDex,
      destinationDex: prm.destinationDex, token: prm.token, amount: String(prm.amount), fromSubAccount: '', nonce,
    },
    minOut, expectedOut,
  }
}

/** checkHyperCoreQuote for a return: payout = Elysium USDC to the In forwarder, at least In.minAmount */
export function checkPerpsReturnQuote(quote: any, plan: PerpsReturnPlan, o: { now?: number; depositories?: Address[] } & RelayOrderPolicy = {}): CheckedHyperCoreQuote {
  return checkHyperCoreQuote(quote, {
    account: plan.account, amount8: toHyperCoreUnits(plan.amount), source: plan.source, recipient: plan.inAddress,
    destinationChainId: Number(plan.in.chainId), destCurrency: plan.in.token, minOut: plan.in.minAmount, ...o,
  })
}

/** checkHyperCoreQuote for a gas drop: payout = native HYPE to the helper */
export function checkGasDropQuote(quote: any, plan: GasDropPlan, o: { now?: number; elysiumChainId?: number } & RelayOrderPolicy = {}): CheckedHyperCoreQuote {
  return checkHyperCoreQuote(quote, {
    account: plan.account, amount8: toHyperCoreUnits(plan.amount), source: 'perps', recipient: plan.helper,
    destinationChainId: o.elysiumChainId ?? BRIDGE_CHAINS.elysium, destCurrency: '0x0000000000000000000000000000000000000000',
    minOut: plan.minHype, now: o.now, refundMarginBps: o.refundMarginBps, maxDeadlineSec: o.maxDeadlineSec,
  })
}

/** exact decimal string -> integer units; throws on more decimals than `d` or anything not a plain number */
export function parseDecimal(s: unknown, d: number): bigint {
  if (typeof s !== 'string' || !/^[0-9]+(\.[0-9]+)?$/.test(s)) throw new Error('not a decimal amount')
  const [i, f = ''] = s.split('.')
  const frac = f.replace(/0+$/, '')
  if (frac.length > d) throw new Error('too many decimals')
  return BigInt(i) * 10n ** BigInt(d) + BigInt((frac + '0'.repeat(d)).slice(0, d) || '0')
}

/** like parseDecimal but drops extra decimals (balances: never round up what can be sent) */
export function parseDecimalFloor(s: string, d: number): bigint {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(s)
  if (!m) throw new Error('not a decimal amount')
  return BigInt(m[1]) * 10n ** BigInt(d) + BigInt(((m[2] ?? '') + '0'.repeat(d)).slice(0, d) || '0')
}

// ------------------------------------------------------------------ signing (HyperCore user-signed actions, own code)

/** EIP-712 chain id for HyperCore user-signed actions: any works; this is the official SDK's (0x66eee) */
export const HYPERCORE_SIGNATURE_CHAIN_ID = '0x66eee'
const ZERO = '0x0000000000000000000000000000000000000000' as const

export const SEND_ASSET_TYPES = [
  { name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'sourceDex', type: 'string' },
  { name: 'destinationDex', type: 'string' }, { name: 'token', type: 'string' }, { name: 'amount', type: 'string' },
  { name: 'fromSubAccount', type: 'string' }, { name: 'nonce', type: 'uint64' },
] as const
export const USD_CLASS_TRANSFER_TYPES = [
  { name: 'hyperliquidChain', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'toPerp', type: 'bool' },
  { name: 'nonce', type: 'uint64' },
] as const
export const USD_SEND_TYPES = [
  { name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'amount', type: 'string' },
  { name: 'time', type: 'uint64' },
] as const

export interface HyperCoreSignature { r: Hex; s: Hex; v: number }
export interface HyperCoreExchangeBody { action: Record<string, unknown>; nonce: number; signature: HyperCoreSignature }

/**
 * Sign a HyperCore user-signed action (domain HyperliquidSignTransaction v1, the official SDK's
 * `sign_user_signed_action`). Returns the /exchange body. Mirrors packages/client/src/hyperliquid.ts on purpose (that
 * file belongs to the trading client); the vectors in test/fixtures-hyperliquid.json cover both.
 */
export async function signHyperCoreUserAction(
  signer: PrivateKeyAccount, action: Record<string, unknown>, types: readonly { name: string; type: string }[],
  primaryType: string, nonce: number, signatureChainId: string = HYPERCORE_SIGNATURE_CHAIN_ID,
): Promise<HyperCoreExchangeBody> {
  const a: Record<string, unknown> = { ...action, signatureChainId }
  const message: Record<string, unknown> = {}
  for (const t of types) message[t.name] = t.type === 'uint64' ? BigInt(a[t.name] as number) : a[t.name]
  const sig = await signer.signTypedData({
    domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: parseInt(signatureChainId, 16), verifyingContract: ZERO },
    types: { [primaryType]: types } as any,
    primaryType,
    message,
  } as any)
  const { r, s, v } = parseSignature(sig)
  return { action: a, nonce, signature: { r, s, v: Number(v) } }
}

export const NONCE_MAPPING_TYPES = {
  NonceMapping: [
    { name: 'chainId', type: 'string' }, { name: 'wallet', type: 'address' }, { name: 'depositor', type: 'address' },
    { name: 'id', type: 'bytes32' }, { name: 'nonce', type: 'uint256' },
  ],
} as const

export function nonceMappingTypedData(q: CheckedHyperCoreQuote, account: Address) {
  return {
    domain: { name: 'RelayNonceMapping', version: '2', chainId: q.authorize.domainChainId, verifyingContract: ZERO } as TypedDataDomain,
    types: NONCE_MAPPING_TYPES,
    primaryType: 'NonceMapping' as const,
    message: { chainId: HYPERCORE.relaySlug, wallet: account, depositor: account, id: q.orderId, nonce: BigInt(q.nonce) },
  }
}

export interface SignedHyperCoreDeposit {
  requestId: Hex
  /** POST to Relay /authorize?signature=… (or the keeper's /v1/bridge/authorize) FIRST */
  authorize: { signature: Hex; body: Record<string, unknown> }
  /** then POST to Hyperliquid /exchange (anyone may submit it; valid for ~1 day around the nonce) */
  exchange: HyperCoreExchangeBody
}

/** The one-time account signs both halves of a checked HyperCore-origin quote. No gas, no HYPE needed. */
export async function signHyperCoreDeposit(account: PrivateKeyAccount, q: CheckedHyperCoreQuote): Promise<SignedHyperCoreDeposit> {
  if (!sameAddr(q.authorize.body.wallet, account.address)) throw new Error('signHyperCoreDeposit: quote is for another account')
  const signature = await account.signTypedData(nonceMappingTypedData(q, account.address) as any)
  const exchange = await signHyperCoreUserAction(account, { ...q.sendAsset }, SEND_ASSET_TYPES, 'HyperliquidTransaction:SendAsset', q.nonce)
  return { requestId: q.requestId, authorize: { signature, body: q.authorize.body }, exchange }
}

/** Move USDC between the account's spot and perps balances (e.g. before a return from perps). Signed, not sent. */
export function signUsdClassTransfer(account: PrivateKeyAccount, amount6: bigint, toPerp: boolean, nonce: number, mainnet = true) {
  const action = { type: 'usdClassTransfer', hyperliquidChain: mainnet ? 'Mainnet' : 'Testnet', amount: formatUsdc(amount6), toPerp, nonce }
  return signHyperCoreUserAction(account, action, USD_CLASS_TRANSFER_TYPES, 'HyperliquidTransaction:UsdClassTransfer', nonce)
}

/** 6-decimal USDC -> Hyperliquid amount string ("12.5") */
export function formatUsdc(amount6: bigint): string {
  const i = amount6 / U, f = (amount6 % U).toString().padStart(6, '0').replace(/0+$/, '')
  return f ? `${i}.${f}` : `${i}`
}

export interface SubmitOptions {
  /** Sotto keeper (`POST /v1/bridge/authorize`): Relay sees the keeper's IP and its API key */
  proxyUrl?: string
  /** direct Relay (`POST /authorize`), e.g. when the keeper is down */
  relayApi?: string
  apiKey?: string
  /** Hyperliquid API base for /exchange; point it at the trading client's HL proxy to hide the IP (default api.hyperliquid.xyz) */
  hyperliquidApi?: string
  fetch?: typeof fetch
}

/** Post the nonce mapping to Relay, then the sendAsset to Hyperliquid. Throws if either is refused. */
export async function submitHyperCoreDeposit(s: SignedHyperCoreDeposit, o: SubmitOptions = {}): Promise<{ requestId: Hex }> {
  const f = o.fetch ?? fetch
  let r: Response
  if (o.proxyUrl) {
    r = await f(`${o.proxyUrl.replace(/\/+$/, '')}/v1/bridge/authorize`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ signature: s.authorize.signature, body: s.authorize.body }),
    })
  } else {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (o.apiKey) headers['x-api-key'] = o.apiKey
    r = await f(`${(o.relayApi ?? RELAY.api).replace(/\/+$/, '')}/authorize?signature=${s.authorize.signature}`, {
      method: 'POST', headers, body: JSON.stringify(s.authorize.body),
    })
  }
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as any
    throw new Error(`relay authorize: ${j?.errorCode ?? j?.error ?? j?.message ?? r.status}`)
  }
  const h = await f(`${(o.hyperliquidApi ?? HYPERCORE.api).replace(/\/+$/, '')}/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s.exchange),
  })
  const j = (await h.json().catch(() => null)) as any
  if (!h.ok || j?.status !== 'ok') throw new Error(`hyperliquid sendAsset: ${typeof j?.response === 'string' ? j.response : h.status}`)
  return { requestId: s.requestId }
}

// ------------------------------------------------------------------ keeper jobs and self-service calls

const jsonStruct = (s: object): Record<string, string> =>
  Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : String(v)]))

/** keeper job for a funding (same shape as bridge.ts keeperOutJob: one-time data only) */
export function perpsFundingKeeperJob(plan: PerpsFundingPlan, q: CheckedFundingQuote, signature: Hex, notBefore = 0) {
  return {
    kind: 'out' as const, out: jsonStruct(plan.out), sinkData: plan.outSinkData, target: q.target, data: q.data, signature,
    relayRequestId: q.requestId, notBefore,
  }
}

/** keeper job for a return (In forwarder on Elysium; same shape as bridge.ts keeperInJob) */
export function perpsReturnKeeperJob(plan: PerpsReturnPlan) {
  return { kind: 'in' as const, in: jsonStruct(plan.in), sinkData: plan.inSinkData }
}

/** The one-time signer authorises exactly the checked Relay deposit for this Out forwarder */
export function signPerpsFunding(plan: PerpsFundingPlan, q: CheckedFundingQuote): Promise<Hex> {
  return signForward(plan.keys.signer, plan.elysiumBridge, plan.out.chainId, plan.outAddress, q.target, q.data)
}

/** calldata anyone (keeper, a third party, the helper) can send to the ElysiumBridge */
export const perpsForwardCall = (plan: PerpsFundingPlan, q: CheckedFundingQuote, signature: Hex) =>
  ({ to: plan.elysiumBridge, data: encodeFunctionData({ abi: bridgeAbi, functionName: 'forward', args: [plan.out, q.target, q.data, signature] }) })
export const perpsRefundCall = (plan: PerpsFundingPlan) =>
  ({ to: plan.elysiumBridge, data: encodeFunctionData({ abi: bridgeAbi, functionName: 'refund', args: [plan.out, plan.outSinkData] }) })
export const perpsCompleteCall = (plan: PerpsReturnPlan) =>
  ({ to: plan.elysiumBridge, data: encodeFunctionData({ abi: bridgeAbi, functionName: 'complete', args: [plan.in, plan.inSinkData] }) })
export const perpsRescueInCall = (plan: PerpsReturnPlan) =>
  ({ to: plan.elysiumBridge, data: encodeFunctionData({ abi: bridgeAbi, functionName: 'rescueIn', args: [plan.in, plan.in.token] }) })

// ------------------------------------------------------------------ reading HyperCore (through any /info endpoint)

export type HyperCoreInfo = (body: unknown) => Promise<any>

/** default /info reader (pass the trading client's proxy instead to keep the IP away from Hyperliquid) */
export const hyperCoreInfo = (api: string = HYPERCORE.api, f: typeof fetch = fetch): HyperCoreInfo => async (body) => {
  const r = await f(`${api.replace(/\/+$/, '')}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!r.ok) throw new Error(`hyperliquid info ${r.status}`)
  return r.json()
}

/** USDC the account can send back now (6 decimals): perps `withdrawable` and free spot USDC */
export async function perpsAccountBalance(info: HyperCoreInfo, account: Address): Promise<{ perps: bigint; spot: bigint }> {
  const [ch, sp] = await Promise.all([
    info({ type: 'clearinghouseState', user: account.toLowerCase() }),
    info({ type: 'spotClearinghouseState', user: account.toLowerCase() }),
  ])
  const toU = (x: unknown) => parseDecimalFloor(String(x ?? '0'), 6)
  const usdc = (sp?.balances ?? []).find((b: any) => b?.coin === 'USDC')
  const spot = usdc ? toU(usdc.total) - toU(usdc.hold) : 0n
  return { perps: toU(ch?.withdrawable), spot: spot > 0n ? spot : 0n }
}

/**
 * Recovery: find the one-time accounts this seed has used (any ledger entry), scanning indexes until `gap`
 * consecutive unused ones. Each query reveals the address to whoever serves `info`: use the trading client's proxy.
 */
export async function scanPerpsAccounts(keys: SottoKeys, info: HyperCoreInfo, o: { gap?: number; start?: number; max?: number } = {}) {
  const gap = o.gap ?? 20, max = o.max ?? 1000
  const found: { index: number; address: Address }[] = []
  let misses = 0
  for (let i = o.start ?? 0; i < max && misses < gap; i++) {
    const address = perpsAccount(keys, i).address
    const updates = await info({ type: 'userNonFundingLedgerUpdates', user: address.toLowerCase(), startTime: 0 })
    if (Array.isArray(updates) && updates.length) {
      found.push({ index: i, address })
      misses = 0
    } else misses++
  }
  return found
}

// ------------------------------------------------------------------ what the user pays (for the UI)

export interface PerpsCostBreakdown {
  /** what leaves the vault note (USDC 6 decimals): amount + keeper fee + bridge fee */
  vaultOutflow: bigint
  bridgeFee: bigint
  keeperFee: bigint
  /** Relay's fee (from the quote) */
  relayFee: bigint
  /** expected HyperCore credit (USDC 6 decimals, from the quote) */
  expectedCredit: bigint
}

/** funding costs from a plan and its checked quote (the vault relayer's own gas fee comes on top) */
export function perpsFundingCosts(plan: PerpsFundingPlan, q: CheckedFundingQuote, bridgeFeeBps = PERPS_FUNDING_DEFAULTS.bridgeFeeBps): PerpsCostBreakdown {
  return {
    vaultOutflow: plan.vaultAmount, bridgeFee: (plan.amount * bridgeFeeBps) / 10_000n, keeperFee: plan.out.keeperFee,
    relayFee: q.relayFee ?? plan.amount - q.expectedOut8 / 100n, expectedCredit: q.expectedOut8 / 100n,
  }
}

/** the note a return produces: (arrival - keeper fee) minus the bridge fee */
export function perpsReturnNoteAmount(arrival: bigint, plan: PerpsReturnPlan, bridgeFeeBps = PERPS_FUNDING_DEFAULTS.bridgeFeeBps): bigint {
  const net = arrival - plan.in.keeperFee
  return net - (net * bridgeFeeBps) / 10_000n
}
