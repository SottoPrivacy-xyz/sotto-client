import {
  encodeAbiParameters, keccak256, concat, toHex, getContractAddress, decodeFunctionData, parseAbi, isAddressEqual,
  hashTypedData, pad, getAddress, sha256, type Address, type Hex,
} from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { secp256k1 } from '@noble/curves/secp256k1'
import { SottoKeys } from './keys'
import { Note } from './note'
import { bigIntToBytes } from './utils'
import { MAIN_KEY_INDEX } from './constants'
import { PRODUCT_NAME, PRODUCT_TAG } from './domains'

/**
 * Private bridge between the vault on Elysium and the shared trading pool on HyperEVM, through Relay.
 * Pure helpers: derive one-time transfer parameters from the Sotto seed, predict the one-time
 * forwarder addresses, build and check the Relay quote, sign the forward authorisation.
 *
 * DOMAIN SEPARATION: every string that goes into an address, a key or a signature derives from `BRIDGE_PRODUCT`
 * (= PRODUCT_NAME, domains.ts). Changing it after launch changes every one-time address and key, so rename BEFORE mainnet.
 * The Solidity side mirrors the on-chain strings in `contracts/src/ProductNames.sol` (used by BridgeConstants.sol;
 * checked by test/names.test.ts).
 */
export const BRIDGE_PRODUCT = PRODUCT_NAME
const SLUG = PRODUCT_TAG
export const BRIDGE_DOMAIN = {
  /** EIP-712 domain name of forward authorisations (BridgeConstants.EIP712_NAME) */
  eip712Name: `${BRIDGE_PRODUCT} Bridge`,
  /** EIP-712 domain version (BridgeConstants.EIP712_VERSION) */
  eip712Version: '1',
  /** CREATE2 salt tag of outgoing forwarders (BridgeConstants.OUT_TAG) */
  outTag: `${SLUG}.bridge.out.v1`,
  /** CREATE2 salt tag of incoming forwarders (BridgeConstants.IN_TAG) */
  inTag: `${SLUG}.bridge.in.v1`,
  /** off-chain only: derivation of one-time keys from the spending key */
  keyTag: `${SLUG}/bridge-key/v1`,
} as const

export const BRIDGE_CHAINS = { elysium: 99901, hyperevm: 999 } as const
/** Relay contracts and tokens observed via GET https://api.relay.link/chains (2026-11-29). Verify before use. */
export const RELAY = {
  api: 'https://api.relay.link',
  depository: '0x4cd00e387622c35bddb9b4c962c136462338bc31' as Address, // same address on 99901 and 999
  usdc: {
    99901: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65' as Address,
    999: '0xb88339cb7199b77e23db6e890353e22632ba630f' as Address,
  } as Record<number, Address>,
} as const

/** Fixed amounts so a transfer's size does not point at its owner (USDC, 6 decimals) */
export const BRIDGE_NOMINALS_USDC = [100n, 500n, 1000n, 5000n].map((x) => x * 10n ** 6n)

// ------------------------------------------------------------------ structs (BridgeBase.Out / BridgeBase.In)

export interface BridgeOut {
  chainId: bigint
  token: Address
  amount: bigint
  keeperFee: bigint
  signer: Address
  deadline: bigint
  fallbackRecipient: Address
  sinkHash: Hex
}

export interface BridgeIn {
  chainId: bigint
  token: Address
  minAmount: bigint
  keeperFee: bigint
  openUntil: bigint
  fallbackRecipient: Address
  sinkHash: Hex
}

const OUT_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'chainId', type: 'uint256' }, { name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' },
    { name: 'keeperFee', type: 'uint256' }, { name: 'signer', type: 'address' }, { name: 'deadline', type: 'uint64' },
    { name: 'fallbackRecipient', type: 'address' }, { name: 'sinkHash', type: 'bytes32' },
  ],
} as const
const IN_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'chainId', type: 'uint256' }, { name: 'token', type: 'address' }, { name: 'minAmount', type: 'uint256' },
    { name: 'keeperFee', type: 'uint256' }, { name: 'openUntil', type: 'uint64' },
    { name: 'fallbackRecipient', type: 'address' }, { name: 'sinkHash', type: 'bytes32' },
  ],
} as const
export const BRIDGE_OUT_ABI = OUT_TUPLE
export const BRIDGE_IN_ABI = IN_TUPLE

export const outTagHash = () => keccak256(toHex(BRIDGE_DOMAIN.outTag))
export const inTagHash = () => keccak256(toHex(BRIDGE_DOMAIN.inTag))

/** BridgeBase.outSalt */
export function outSalt(o: BridgeOut): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, OUT_TUPLE], [outTagHash(), o]))
}

/** BridgeBase.inSalt */
export function inSalt(i: BridgeIn): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, IN_TUPLE], [inTagHash(), i]))
}

/** CREATE2 address of a forwarder. `codeHash` = BridgeBase.forwarderCodeHash() of the deployed factory. */
export function forwarderAddress(factory: Address, codeHash: Hex, salt: Hex): Address {
  return getContractAddress({ opcode: 'CREATE2', from: factory, salt, bytecodeHash: codeHash })
}

export const outAddress = (factory: Address, codeHash: Hex, o: BridgeOut) => forwarderAddress(factory, codeHash, outSalt(o))
export const inAddress = (factory: Address, codeHash: Hex, i: BridgeIn) => forwarderAddress(factory, codeHash, inSalt(i))

// ------------------------------------------------------------------ sinks

/** Elysium sink: shield into this note. The amount inside the ciphertext is a placeholder; the real amount is the
 *  vault's Shielded event (indexer `shieldAmount`), exactly like swap outputs. */
export function noteSinkData(note: Note): Hex {
  if (note.asset === undefined) throw new Error('vault note needs an asset')
  return encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }], [note.pubkey, note.blinding, note.encrypt()])
}

/** aliasId of an EclipsePool account (the alias address, left-padded to 32 bytes; HyperBridge.aliasAccount) */
export function aliasIdOf(account: Address): Hex {
  return pad(getAddress(account), { size: 32 }).toLowerCase() as Hex
}

/** HyperEVM sink: credit this alias of the shared trading pool (EclipsePool.deposit(alias, amount)) */
export function aliasSinkData(aliasId: Hex): Hex {
  if (!/^0x0{24}[0-9a-fA-F]{40}$/.test(aliasId)) throw new Error('aliasId must be an alias address padded to 32 bytes (aliasIdOf)')
  return encodeAbiParameters([{ type: 'bytes32' }], [aliasId])
}

export const sinkHash = (sinkData: Hex): Hex => keccak256(sinkData)

/** adapterData for vault.transact(recipient = ElysiumBridge): funds the Out forwarder in the same transaction */
export function fundAdapterData(o: BridgeOut): Hex {
  return encodeAbiParameters([OUT_TUPLE], [o])
}

/** what the vault must unshield to the ElysiumBridge for `o` (amount + keeper fee + bridge fee) */
export function fundingTotal(o: BridgeOut, feeBps: bigint): bigint {
  return o.amount + o.keeperFee + (o.amount * feeBps) / 10_000n
}

// ------------------------------------------------------------------ one-time keys from the seed

function derive(keys: SottoKeys, index: number, role: string): bigint {
  return BigInt(keccak256(concat([
    toHex(BRIDGE_DOMAIN.keyTag), toHex(bigIntToBytes(keys.spendingKey, 32)), toHex(index, { size: 4 }), toHex(role),
  ])))
}

function deriveAccount(keys: SottoKeys, index: number, role: string): PrivateKeyAccount {
  const n = secp256k1.CURVE.n
  return privateKeyToAccount(toHex((derive(keys, index, role) % (n - 1n)) + 1n, { size: 32 }))
}

export interface BridgeTransferKeys {
  /** signs the forward authorisation of the Out forwarder (never holds money, never sends a transaction) */
  signer: PrivateKeyAccount
  /** fallback address for rescues (late arrivals, wrong chain). Fresh, unlinked, recoverable from the seed */
  fallback: PrivateKeyAccount
  /** one-time note key index for the shielded note (refund or return) */
  noteKeyIndex: number
  /** deterministic note blinding, so a pending note can be rebuilt from the seed */
  noteBlinding: bigint
}

/** One-time keys of bridge transfer #index (deterministic from the Sotto seed, unlinkable to each other) */
export function bridgeTransferKeys(keys: SottoKeys, index: number): BridgeTransferKeys {
  let noteKeyIndex = Number(derive(keys, index, 'note-index') & 0xffffffffn)
  if (noteKeyIndex === MAIN_KEY_INDEX) noteKeyIndex -= 1
  return {
    signer: deriveAccount(keys, index, 'signer'),
    fallback: deriveAccount(keys, index, 'fallback'),
    noteKeyIndex,
    noteBlinding: derive(keys, index, 'note-blinding') % (1n << 248n), // 31 bytes, like randomField (< FIELD_SIZE)
  }
}

/** The shielded note a refund / return lands in (placeholder amount = what is expected) */
export function bridgeNote(keys: SottoKeys, index: number, token: Address, expectedAmount: bigint): Note {
  const k = bridgeTransferKeys(keys, index)
  return new Note({ owner: keys, keyIndex: k.noteKeyIndex, blinding: k.noteBlinding, asset: token, amount: expectedAmount })
}

// ------------------------------------------------------------------ whole transfers

export interface BridgeEnds {
  elysiumBridge: Address
  elysiumCodeHash: Hex
  hyperBridge: Address
  hyperCodeHash: Hex
  elysiumChainId?: number
  hyperChainId?: number
}

export interface PlannedTransfer {
  out: BridgeOut
  outAddress: Address
  outSinkData: Hex
  in: BridgeIn
  inAddress: Address
  inSinkData: Hex
  keys: BridgeTransferKeys
}

/**
 * Elysium -> HyperEVM: fund alias `aliasId` from the vault.
 * Out on Elysium (refund -> one-time note), In on HyperEVM (credit -> alias, late -> `aliasFallback`).
 */
export function planFunding(keys: SottoKeys, index: number, ends: BridgeEnds, p: {
  amount: bigint
  aliasId: Hex
  /** the alias's own HyperEVM address for late / failed credits (defaults to a fresh seed-derived address) */
  aliasFallback?: Address
  minArrival: bigint
  now: number
  keeperFeeOut?: bigint
  keeperFeeIn?: bigint
  /** seconds the Out forwarder may be forwarded (default 20 min) */
  forwardWindow?: number
  /** seconds the In forwarder credits the alias (default 7 days) */
  creditWindow?: number
  elysiumToken?: Address
  hyperToken?: Address
}): PlannedTransfer {
  const ely = ends.elysiumChainId ?? BRIDGE_CHAINS.elysium
  const hyp = ends.hyperChainId ?? BRIDGE_CHAINS.hyperevm
  const k = bridgeTransferKeys(keys, index)
  const token = p.elysiumToken ?? RELAY.usdc[ely]
  const outSinkData = noteSinkData(bridgeNote(keys, index, token, p.amount))
  const out: BridgeOut = {
    chainId: BigInt(ely), token, amount: p.amount, keeperFee: p.keeperFeeOut ?? 200_000n, signer: k.signer.address,
    deadline: BigInt(p.now + (p.forwardWindow ?? 20 * 60)), fallbackRecipient: k.fallback.address,
    sinkHash: sinkHash(outSinkData),
  }
  const inSinkData = aliasSinkData(p.aliasId)
  const inn: BridgeIn = {
    chainId: BigInt(hyp), token: p.hyperToken ?? RELAY.usdc[hyp], minAmount: p.minArrival,
    keeperFee: p.keeperFeeIn ?? 50_000n, openUntil: BigInt(p.now + (p.creditWindow ?? 7 * 86400)),
    fallbackRecipient: p.aliasFallback ?? k.fallback.address, sinkHash: sinkHash(inSinkData),
  }
  return {
    out, outAddress: outAddress(ends.elysiumBridge, ends.elysiumCodeHash, out), outSinkData,
    in: inn, inAddress: inAddress(ends.hyperBridge, ends.hyperCodeHash, inn), inSinkData, keys: k,
  }
}

/**
 * HyperEVM -> Elysium: withdraw from alias `aliasId` back into the vault.
 * Out on HyperEVM (paid by the pool on the alias's signed request; refund -> alias), In on Elysium
 * (shield -> one-time note, open 2 h by default, late -> `aliasFallback`, the alias's own address).
 */
export function planReturn(keys: SottoKeys, index: number, ends: BridgeEnds, p: {
  amount: bigint
  aliasId: Hex
  aliasFallback?: Address
  minArrival: bigint
  now: number
  keeperFeeOut?: bigint
  keeperFeeIn?: bigint
  forwardWindow?: number
  /** seconds the Elysium In forwarder shields (default 2 h) */
  openWindow?: number
  elysiumToken?: Address
  hyperToken?: Address
}): PlannedTransfer {
  const ely = ends.elysiumChainId ?? BRIDGE_CHAINS.elysium
  const hyp = ends.hyperChainId ?? BRIDGE_CHAINS.hyperevm
  const k = bridgeTransferKeys(keys, index)
  const outSinkData = aliasSinkData(p.aliasId)
  const out: BridgeOut = {
    chainId: BigInt(hyp), token: p.hyperToken ?? RELAY.usdc[hyp], amount: p.amount, keeperFee: p.keeperFeeOut ?? 50_000n,
    signer: k.signer.address, deadline: BigInt(p.now + (p.forwardWindow ?? 20 * 60)),
    fallbackRecipient: p.aliasFallback ?? k.fallback.address, sinkHash: sinkHash(outSinkData),
  }
  const token = p.elysiumToken ?? RELAY.usdc[ely]
  const inSinkData = noteSinkData(bridgeNote(keys, index, token, p.minArrival))
  const inn: BridgeIn = {
    chainId: BigInt(ely), token, minAmount: p.minArrival, keeperFee: p.keeperFeeIn ?? 200_000n,
    openUntil: BigInt(p.now + (p.openWindow ?? 2 * 3600)), fallbackRecipient: p.aliasFallback ?? k.fallback.address,
    sinkHash: sinkHash(inSinkData),
  }
  return {
    out, outAddress: outAddress(ends.hyperBridge, ends.hyperCodeHash, out), outSinkData,
    in: inn, inAddress: inAddress(ends.elysiumBridge, ends.elysiumCodeHash, inn), inSinkData, keys: k,
  }
}

// ------------------------------------------------------------------ Relay

/** Body for Relay POST /quote/v3 (also valid for the legacy /quote): depositor = refundTo = the Out forwarder, recipient = In forwarder */
export function relayQuoteRequest(t: PlannedTransfer, opts: { tradeType?: 'EXACT_INPUT' | 'EXACT_OUTPUT'; referrer?: string } = {}) {
  return {
    user: t.outAddress,
    recipient: t.inAddress,
    refundTo: t.outAddress,
    originChainId: Number(t.out.chainId),
    destinationChainId: Number(t.in.chainId),
    originCurrency: t.out.token,
    destinationCurrency: t.in.token,
    amount: t.out.amount.toString(),
    tradeType: opts.tradeType ?? 'EXACT_INPUT',
    ...(opts.referrer ? { referrer: opts.referrer } : {}),
  }
}

export interface RelayQuoteOptions {
  /** Sotto quote proxy (services/bridge-keeper `POST /v1/bridge/quote`): the Relay API key stays on the server and
   *  Relay sees the proxy's IP, not the user's. The default for wallets. */
  proxyUrl?: string
  /** Direct to Relay `POST /quote/v3` (tests, servers): API base (default RELAY.api) and key */
  relayApi?: string
  apiKey?: string
  tradeType?: 'EXACT_INPUT' | 'EXACT_OUTPUT'
  referrer?: string
  fetch?: typeof fetch
}

/**
 * Get a Relay quote for a planned transfer, through the Sotto proxy (`proxyUrl`) or directly from `/quote/v3`.
 * Returns Relay's raw answer: always pass it through `checkRelayQuote` before signing (the proxy is not trusted).
 */
export async function fetchRelayQuote(t: PlannedTransfer, opts: RelayQuoteOptions = {}): Promise<any> {
  const body = JSON.stringify(relayQuoteRequest(t, { tradeType: opts.tradeType, referrer: opts.referrer }))
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  let url: string
  if (opts.proxyUrl) {
    url = `${opts.proxyUrl.replace(/\/+$/, '')}/v1/bridge/quote`
  } else {
    url = `${(opts.relayApi ?? RELAY.api).replace(/\/+$/, '')}/quote/v3`
    if (opts.apiKey) headers['x-api-key'] = opts.apiKey
  }
  const r = await (opts.fetch ?? fetch)(url, { method: 'POST', headers, body })
  const j = (await r.json().catch(() => null)) as any
  if (!r.ok || !j) throw new Error(`relay quote: ${j?.errorCode ?? j?.error ?? r.status}`)
  return j
}

const DEPOSITORY_ABI = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)'])

export interface CheckedQuote {
  target: Address
  data: Hex
  requestId: Hex
  orderId: Hex
  minOut: bigint
  expectedOut: bigint
}

const same = (a: string | undefined, b: string) => !!a && isAddressEqual(a as Address, b as Address)

/**
 * Check a Relay quote before the one-time signer authorises it. Throws unless the deposit pays exactly
 * `out.amount` of `out.token` from the Out forwarder into an allowed Relay contract, the only payout goes to the In
 * forwarder in `in.token` with at least `in.minAmount`, there are no destination calls, and every refund option goes
 * back to the Out forwarder address.
 */
export function checkRelayQuote(quote: any, t: PlannedTransfer, allowedTargets: Address[] = [RELAY.depository]): CheckedQuote {
  const deposits = (quote?.steps ?? []).filter((s: any) => s?.id === 'deposit')
  if (deposits.length !== 1) throw new Error('relay quote: expected exactly one deposit step')
  const step = deposits[0]
  // /quote/v3: flat steps (`step.data`); legacy /quote: `step.items[0].data`
  const tx = Array.isArray(step.items) ? (step.items.length === 1 ? step.items[0]?.data : undefined) : step.data
  if (!tx) throw new Error('relay quote: no deposit step')
  if (step.kind !== 'transaction') throw new Error('relay quote: deposit step is not a transaction')
  if (Number(tx.chainId) !== Number(t.out.chainId)) throw new Error('relay quote: wrong origin chain')
  if (BigInt(tx.value ?? 0) !== 0n) throw new Error('relay quote: deposit carries native value')
  const target = tx.to as Address
  if (!allowedTargets.some((a) => same(target, a))) throw new Error('relay quote: deposit target not allowed')
  const { functionName, args } = decodeFunctionData({ abi: DEPOSITORY_ABI, data: tx.data })
  if (functionName !== 'depositErc20') throw new Error('relay quote: not depositErc20')
  const [depositor, token, amount, id] = args
  if (!same(depositor, t.outAddress)) throw new Error('relay quote: depositor is not the Out forwarder')
  if (!same(token, t.out.token) || amount !== t.out.amount) throw new Error('relay quote: wrong token or amount')

  const v2 = quote?.protocol?.v2
  const order = v2?.orderData
  if (!v2 || !order) throw new Error('relay quote: no protocol.v2 order')
  if (v2.orderId?.toLowerCase() !== id.toLowerCase()) throw new Error('relay quote: orderId mismatch')
  if (v2.paymentDetails?.depository && !same(v2.paymentDetails.depository, target)) throw new Error('relay quote: depository mismatch')
  const pays = order.output?.payments ?? []
  if (pays.length !== 1) throw new Error('relay quote: expected exactly one payout')
  if (!same(pays[0].recipient, t.inAddress)) throw new Error('relay quote: payout is not the In forwarder')
  if (!same(pays[0].currency, t.in.token)) throw new Error('relay quote: payout token')
  const minOut = BigInt(pays[0].minimumAmount)
  if (minOut < t.in.minAmount) throw new Error('relay quote: minimum output below the In forwarder minAmount')
  if ((order.output?.calls ?? []).length !== 0) throw new Error('relay quote: unexpected destination calls')
  for (const input of order.inputs ?? []) {
    for (const r of input.refunds ?? []) {
      if (!same(r.recipient, t.outAddress)) throw new Error('relay quote: a refund option does not go to the Out forwarder')
    }
  }
  return {
    target, data: tx.data as Hex, requestId: (quote.requestId ?? step.requestId) as Hex, orderId: id,
    minOut, expectedOut: BigInt(pays[0].expectedAmount ?? pays[0].minimumAmount),
  }
}

// ------------------------------------------------------------------ forward authorisation (EIP-712)

export const FORWARD_TYPES = {
  Forward: [
    { name: 'forwarder', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'dataHash', type: 'bytes32' },
  ],
} as const

export function forwardTypedData(bridge: Address, chainId: number | bigint, forwarder: Address, target: Address, data: Hex) {
  return {
    domain: { name: BRIDGE_DOMAIN.eip712Name, version: BRIDGE_DOMAIN.eip712Version, chainId: Number(chainId), verifyingContract: bridge },
    types: FORWARD_TYPES,
    primaryType: 'Forward' as const,
    message: { forwarder, target, dataHash: keccak256(data) },
  }
}

/** BridgeBase.forwardDigest */
export const forwardDigest = (bridge: Address, chainId: number | bigint, forwarder: Address, target: Address, data: Hex) =>
  hashTypedData(forwardTypedData(bridge, chainId, forwarder, target, data))

/** The one-time signer authorises exactly this Relay call for exactly this forwarder */
export function signForward(signer: PrivateKeyAccount, bridge: Address, chainId: number | bigint, forwarder: Address, target: Address, data: Hex) {
  return signer.signTypedData(forwardTypedData(bridge, chainId, forwarder, target, data))
}

// ------------------------------------------------------------------ Relay stuck-deposit withdrawal (ERC-1271)

/** Relay protocol chain slugs (`protocol.v2.chainId` in GET /chains); BridgeBase.relayChainSlug mirrors them */
export const RELAY_CHAIN_SLUGS: Record<number, string> = { 99901: 'elysium', 999: 'hyperevm' }

/** json-stable-stringify (sorted keys, no whitespace): the encoding Relay hashes for withdrawal authorisations */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : stableStringify(x))).join(',') + ']'
  const o = v as Record<string, unknown>
  return '{' + Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableStringify(o[k])).join(',') + '}'
}

/** What Relay's POST /withdrawals/request (prepare) needs and returns; `amount`, `nonce`, `additionalData` as returned */
export interface RelayWithdrawalFields {
  chainId: string
  currency: string
  amount: string
  ownerChainId: string | number
  owner: string
  recipient: string
  nonce: string
  additionalData?: unknown
}

/** The exact message Relay hashes: stable JSON of the fields plus operation "withdrawal" */
export function relayWithdrawalMessage(f: RelayWithdrawalFields): string {
  return stableStringify({
    operation: 'withdrawal', chainId: f.chainId, currency: f.currency, amount: f.amount, ownerChainId: f.ownerChainId,
    owner: f.owner, recipient: f.recipient, nonce: f.nonce, additionalData: f.additionalData,
  })
}

/** sha256 of the message (32 bytes); an EOA depositor would personal_sign these raw bytes */
export const relayWithdrawalDigest = (message: string): Hex => sha256(toHex(message))

/**
 * Signature the Out forwarder (a contract, the depositor Relay recorded) gives Relay's withdrawal API for a stuck
 * deposit. The one-time signer signs the digest like an EOA would; the blob also carries the Out struct and the
 * message, so BridgeBase.forwarderSignature can check them. The contract only accepts owner = recipient = the Out
 * forwarder on its own chain: the withdrawal lands back on the forwarder and `refund` puts it into the bound note /
 * alias. This function refuses anything else before signing.
 */
export async function signRelayWithdrawal(t: { out: BridgeOut; outAddress: Address; keys: { signer: PrivateKeyAccount } }, f: RelayWithdrawalFields): Promise<{ message: string; digest: Hex; signature: Hex }> {
  const slug = RELAY_CHAIN_SLUGS[Number(t.out.chainId)]
  if (!slug || f.chainId !== slug) throw new Error("relay withdrawal: must be on the Out forwarder's own chain")
  if (!same(f.owner, t.outAddress)) throw new Error('relay withdrawal: owner is not the Out forwarder')
  if (!same(f.recipient, t.outAddress)) throw new Error('relay withdrawal: recipient must be the Out forwarder')
  if (!same(t.keys.signer.address, t.out.signer)) throw new Error('relay withdrawal: wrong one-time signer')
  const message = relayWithdrawalMessage(f)
  const digest = relayWithdrawalDigest(message)
  const sig = await t.keys.signer.signMessage({ message: { raw: digest } })
  const signature = encodeAbiParameters([OUT_TUPLE, { type: 'bytes' }, { type: 'bytes' }], [t.out, toHex(message), sig])
  return { message, digest, signature }
}

// ------------------------------------------------------------------ amount / timing privacy (client side)

/** Split `amount` into standard nominals (largest first); returns the parts and the remainder that stays private */
export function splitIntoNominals(amount: bigint, nominals: bigint[] = BRIDGE_NOMINALS_USDC): { parts: bigint[]; rest: bigint } {
  const sorted = [...nominals].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
  const parts: bigint[] = []
  let rest = amount
  for (const n of sorted) while (rest >= n) { parts.push(n); rest -= n }
  return { parts, rest }
}

/** Uniform random delay in [minSec, maxSec] from a CSPRNG (between the vault withdrawal and the forward, etc.) */
export function randomDelaySec(minSec: number, maxSec: number): number {
  if (maxSec < minSec) throw new Error('bad delay range')
  const r = new Uint32Array(1)
  globalThis.crypto.getRandomValues(r)
  return minSec + Math.floor((r[0] / 2 ** 32) * (maxSec - minSec + 1))
}

// ------------------------------------------------------------------ keeper jobs

/** JSON-safe job for services/bridge-keeper. Contains no user identity: one-time addresses and parameters only. */
export function keeperOutJob(t: PlannedTransfer, q: CheckedQuote, signature: Hex, notBefore = 0) {
  return {
    kind: 'out' as const,
    out: jsonStruct(t.out), sinkData: t.outSinkData, target: q.target, data: q.data, signature,
    relayRequestId: q.requestId, notBefore,
  }
}

export function keeperInJob(t: PlannedTransfer) {
  return { kind: 'in' as const, in: jsonStruct(t.in), sinkData: t.inSinkData }
}

function jsonStruct<T extends object>(s: T): Record<string, string> {
  return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : String(v)]))
}

export function parseOut(j: Record<string, string>): BridgeOut {
  return {
    chainId: BigInt(j.chainId), token: j.token as Address, amount: BigInt(j.amount), keeperFee: BigInt(j.keeperFee),
    signer: j.signer as Address, deadline: BigInt(j.deadline), fallbackRecipient: j.fallbackRecipient as Address,
    sinkHash: j.sinkHash as Hex,
  }
}

export function parseIn(j: Record<string, string>): BridgeIn {
  return {
    chainId: BigInt(j.chainId), token: j.token as Address, minAmount: BigInt(j.minAmount), keeperFee: BigInt(j.keeperFee),
    openUntil: BigInt(j.openUntil), fallbackRecipient: j.fallbackRecipient as Address, sinkHash: j.sinkHash as Hex,
  }
}

/** ABI of ElysiumBridge / HyperBridge (the parts wallets and the keeper use) */
export const bridgeAbi = [
  { type: 'function', name: 'forward', stateMutability: 'nonpayable', inputs: [{ name: 'o', ...OUT_TUPLE }, { name: 'target', type: 'address' }, { name: 'data', type: 'bytes' }, { name: 'sig', type: 'bytes' }], outputs: [] },
  { type: 'function', name: 'refund', stateMutability: 'nonpayable', inputs: [{ name: 'o', ...OUT_TUPLE }, { name: 'sinkData', type: 'bytes' }], outputs: [] },
  { type: 'function', name: 'complete', stateMutability: 'nonpayable', inputs: [{ name: 'i', ...IN_TUPLE }, { name: 'sinkData', type: 'bytes' }], outputs: [] },
  { type: 'function', name: 'rescueOut', stateMutability: 'nonpayable', inputs: [{ name: 'o', ...OUT_TUPLE }, { name: 'token', type: 'address' }], outputs: [] },
  { type: 'function', name: 'rescueIn', stateMutability: 'nonpayable', inputs: [{ name: 'i', ...IN_TUPLE }, { name: 'token', type: 'address' }], outputs: [] },
  { type: 'function', name: 'forwarded', stateMutability: 'view', inputs: [{ name: 'fwd', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'isTarget', stateMutability: 'view', inputs: [{ name: 't', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'paused', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'forwarderCodeHash', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'feeBps', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint16' }] },
  { type: 'function', name: 'outAddress', stateMutability: 'view', inputs: [{ name: 'o', ...OUT_TUPLE }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'inAddress', stateMutability: 'view', inputs: [{ name: 'i', ...IN_TUPLE }], outputs: [{ type: 'address' }] },
] as const

/** Tiny client for services/bridge-keeper */
export class BridgeKeeperClient {
  constructor(readonly url: string) {}
  private async post(path: string, body: unknown) {
    const r = await fetch(`${this.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = (await r.json()) as any
    if (!r.ok) throw new Error(`bridge keeper: ${j?.error ?? r.status}`)
    return j as { id: Address; state: string }
  }
  submitOut(job: ReturnType<typeof keeperOutJob>) { return this.post('/v1/jobs', job) }
  submitIn(job: ReturnType<typeof keeperInJob>) { return this.post('/v1/jobs', job) }
  async status(id: Address): Promise<{ id: Address; state: string } | null> {
    const r = await fetch(`${this.url}/v1/jobs/${id}`)
    return r.ok ? ((await r.json()) as any) : null
  }
}
