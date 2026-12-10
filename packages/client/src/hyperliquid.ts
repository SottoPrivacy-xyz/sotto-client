/**
 * Hyperliquid trading from a private (stealth) account: the layer under the terminal's /perps page.
 *
 *   const stealth = stealthAccount(keys, 0)            // the private HL account (funded by the solver / escrow)
 *   const agent = agentAccount(keys, 0)                // trade-only API wallet, also derived from the Sotto seed
 *   const hl = new HyperliquidClient()                 // mainnet; { testnet: true } for testnet
 *   await approveAgent(hl, stealth, agent.address)     // once per account: the stealth key never signs orders
 *   const t = new HyperliquidTrader(hl, stealth.address, agent)
 *   await t.setLeverage('ETH', 3); await t.marketOpen('ETH', true, 0.01); await t.positions(); await t.marketClose('ETH')
 *   subscribe(hl, { type: 'l2Book', coin: 'ETH' }, (book) => …)   // live data straight from the browser
 *
 * The user's public wallet never touches Hyperliquid: orders are signed by the agent key, money moves are signed by
 * the stealth key, both recoverable from the Sotto seed. Signing matches hyperliquid-python-sdk (cross-checked in
 * test/hyperliquid.test.ts against vectors produced by the official SDK). *
 * Variant A builds on the signing layer here: hlTrading.ts (markets incl. HIP-3 + spot, orders with
 * builder fee, notional cap, reads) and hlAccounts.ts (rotation, recovery, close-and-return). It signs with the one-time
 * account itself, no agent key.
 */
import { keccak256, concat, toHex, toBytes, type Address, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { secp256k1 } from '@noble/curves/secp256k1'
import { SottoKeys } from './keys'
import { bigIntToBytes } from './utils'
import { INTEGRATOR_ID, KEY_DOMAINS } from './domains'

export const HL_API = { mainnet: 'https://api.hyperliquid.xyz', testnet: 'https://api.hyperliquid-testnet.xyz' } as const
export const HL_WS = { mainnet: 'wss://api.hyperliquid.xyz/ws', testnet: 'wss://api.hyperliquid-testnet.xyz/ws' } as const
const ZERO = '0x0000000000000000000000000000000000000000' as const
/** chain id of the EIP-712 domain for user-signed actions (any chain works; the same as the official SDK) */
const USER_SIG_CHAIN = '0x66eee'

// ------------------------------------------------------------------ keys

/** Trade-only agent (API wallet) for stealth account #i: can place/cancel orders, cannot move funds */
export function agentAccount(keys: SottoKeys, index: number): PrivateKeyAccount {
  const n = secp256k1.CURVE.n
  const h = BigInt(keccak256(concat([toHex(KEY_DOMAINS.hlAgent), toHex(bigIntToBytes(keys.spendingKey, 32)), toHex(index, { size: 4 })])))
  return privateKeyToAccount(toHex((h % (n - 1n)) + 1n, { size: 32 }))
}

// ------------------------------------------------------------------ msgpack (exactly what python msgpack.packb emits)

export function msgpackEncode(value: unknown): Uint8Array {
  const out: number[] = []
  const u = (n: number, bytes: number) => { for (let i = bytes - 1; i >= 0; i--) out.push(Number((BigInt(n) >> BigInt(8 * i)) & 0xffn)) }
  const enc = (v: unknown): void => {
    if (v === null || v === undefined) out.push(0xc0)
    else if (v === true) out.push(0xc3)
    else if (v === false) out.push(0xc2)
    else if (typeof v === 'number' || typeof v === 'bigint') {
      if (typeof v === 'number' && !Number.isInteger(v)) throw new Error('msgpack: floats are not used in Hyperliquid actions (send strings)')
      const n = BigInt(v)
      if (n >= 0n) {
        if (n < 128n) out.push(Number(n))
        else if (n < 256n) { out.push(0xcc); u(Number(n), 1) }
        else if (n < 65536n) { out.push(0xcd); u(Number(n), 2) }
        else if (n < 4294967296n) { out.push(0xce); u(Number(n), 4) }
        else { out.push(0xcf); for (let i = 7; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn)) }
      } else {
        if (n >= -32n) out.push(Number(n & 0xffn))
        else if (n >= -128n) { out.push(0xd0); out.push(Number(n & 0xffn)) }
        else if (n >= -32768n) { out.push(0xd1); for (let i = 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn)) }
        else if (n >= -2147483648n) { out.push(0xd2); for (let i = 3; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn)) }
        else { out.push(0xd3); for (let i = 7; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn)) }
      }
    } else if (typeof v === 'string') {
      const b = new TextEncoder().encode(v)
      if (b.length < 32) out.push(0xa0 | b.length)
      else if (b.length < 256) { out.push(0xd9); u(b.length, 1) }
      else if (b.length < 65536) { out.push(0xda); u(b.length, 2) }
      else { out.push(0xdb); u(b.length, 4) }
      out.push(...b)
    } else if (v instanceof Uint8Array) {
      if (v.length < 256) { out.push(0xc4); u(v.length, 1) } else if (v.length < 65536) { out.push(0xc5); u(v.length, 2) } else { out.push(0xc6); u(v.length, 4) }
      out.push(...v)
    } else if (Array.isArray(v)) {
      if (v.length < 16) out.push(0x90 | v.length)
      else if (v.length < 65536) { out.push(0xdc); u(v.length, 2) }
      else { out.push(0xdd); u(v.length, 4) }
      v.forEach(enc)
    } else if (typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined)
      if (entries.length < 16) out.push(0x80 | entries.length)
      else if (entries.length < 65536) { out.push(0xde); u(entries.length, 2) }
      else { out.push(0xdf); u(entries.length, 4) }
      for (const [k, x] of entries) { enc(k); enc(x) }
    } else throw new Error(`msgpack: unsupported ${typeof v}`)
  }
  enc(value)
  return Uint8Array.from(out)
}

// ------------------------------------------------------------------ signing

export interface HlSignature { r: Hex; s: Hex; v: number }

/** keccak(msgpack(action) ‖ nonce ‖ vault flag [‖ expiresAfter]) as in the official SDK */
export function actionHash(action: unknown, nonce: number, vault: Address | null = null, expiresAfter?: number): Hex {
  const parts: Uint8Array[] = [msgpackEncode(action), toBytes(BigInt(nonce), { size: 8 })]
  if (vault) parts.push(new Uint8Array([1]), toBytes(vault))
  else parts.push(new Uint8Array([0]))
  if (expiresAfter !== undefined) parts.push(new Uint8Array([0]), toBytes(BigInt(expiresAfter), { size: 8 }))
  return keccak256(concat(parts))
}

const split = (sig: Hex): HlSignature => ({ r: `0x${sig.slice(2, 66)}` as Hex, s: `0x${sig.slice(66, 130)}` as Hex, v: parseInt(sig.slice(130, 132), 16) })

/** Sign an exchange (L1) action: orders, cancels, leverage. Signed by the agent (or the account itself). */
export async function signL1Action(signer: PrivateKeyAccount, action: unknown, nonce: number, mainnet: boolean, vault: Address | null = null, expiresAfter?: number) {
  const sig = await signer.signTypedData({
    domain: { chainId: 1337, name: 'Exchange', verifyingContract: ZERO, version: '1' },
    types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
    primaryType: 'Agent',
    message: { source: mainnet ? 'a' : 'b', connectionId: actionHash(action, nonce, vault, expiresAfter) },
  })
  return split(sig)
}

/** Sign a user action (approveAgent, usdSend, withdraw…). Mutates `action` with signatureChainId + hyperliquidChain. */
export async function signUserAction(signer: PrivateKeyAccount, action: Record<string, unknown>, types: { name: string; type: string }[], primaryType: string, mainnet: boolean) {
  action.signatureChainId = USER_SIG_CHAIN
  action.hyperliquidChain = mainnet ? 'Mainnet' : 'Testnet'
  const message: Record<string, unknown> = {}
  for (const t of types) message[t.name] = action[t.name]
  const sig = await signer.signTypedData({
    domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: parseInt(USER_SIG_CHAIN, 16), verifyingContract: ZERO },
    types: { [primaryType]: types } as any,
    primaryType,
    message,
  } as any)
  return split(sig)
}

/**
 * EIP-712 field lists of the user-signed actions ("HyperliquidTransaction:<Name>"), exactly as in
 * hyperliquid-python-sdk utils/signing.py. Checked against vectors from that SDK (test/hlTrading.test.ts).
 */
export const HL_USER_SIGNED = {
  usdSend: { primaryType: 'HyperliquidTransaction:UsdSend', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' }] },
  spotSend: { primaryType: 'HyperliquidTransaction:SpotSend', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'token', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' }] },
  withdraw3: { primaryType: 'HyperliquidTransaction:Withdraw', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' }] },
  usdClassTransfer: { primaryType: 'HyperliquidTransaction:UsdClassTransfer', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'toPerp', type: 'bool' }, { name: 'nonce', type: 'uint64' }] },
  sendAsset: { primaryType: 'HyperliquidTransaction:SendAsset', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'sourceDex', type: 'string' }, { name: 'destinationDex', type: 'string' }, { name: 'token', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'fromSubAccount', type: 'string' }, { name: 'nonce', type: 'uint64' }] },
  approveAgent: { primaryType: 'HyperliquidTransaction:ApproveAgent', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'agentAddress', type: 'address' }, { name: 'agentName', type: 'string' }, { name: 'nonce', type: 'uint64' }] },
  approveBuilderFee: { primaryType: 'HyperliquidTransaction:ApproveBuilderFee', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'maxFeeRate', type: 'string' }, { name: 'builder', type: 'address' }, { name: 'nonce', type: 'uint64' }] },
  userSetAbstraction: { primaryType: 'HyperliquidTransaction:UserSetAbstraction', types: [{ name: 'hyperliquidChain', type: 'string' }, { name: 'user', type: 'address' }, { name: 'abstraction', type: 'string' }, { name: 'nonce', type: 'uint64' }] },
} as const satisfies Record<string, { primaryType: string; types: readonly { name: string; type: string }[] }>
export type HlUserSignedType = keyof typeof HL_USER_SIGNED

/** Sign a user-signed action by its `type` (adds signatureChainId + hyperliquidChain to `action`, like the official SDK) */
export function signUserSignedAction(signer: PrivateKeyAccount, action: Record<string, unknown> & { type: HlUserSignedType }, mainnet: boolean) {
  const t = HL_USER_SIGNED[action.type]
  if (!t) throw new Error(`not a user-signed action: ${String(action.type)}`)
  return signUserAction(signer, action, t.types as unknown as { name: string; type: string }[], t.primaryType, mainnet)
}

// ------------------------------------------------------------------ number formatting (as the official SDK)

/** float -> wire string: 8 decimals max, trailing zeros removed ("1.50000000" -> "1.5") */
export function floatToWire(x: number | string): string {
  const n = typeof x === 'string' ? Number(x) : x
  const fixed = n.toFixed(8)
  if (Math.abs(Number(fixed) - n) >= 1e-12) throw new Error(`floatToWire would round ${x}`)
  let s = fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed
  if (s === '-0' || s === '') s = '0'
  return s
}

/** price: 5 significant figures (integers always allowed), at most (6 - szDecimals) decimals for perps (8 for spot) */
export function roundPrice(px: number, szDecimals: number, spot = false): number {
  // integer prices are always valid (docs: tick and lot size), and finer than 5 significant figures above 99999
  if (Math.abs(px) >= 100_000) return Math.round(px)
  const sig = Number(px.toPrecision(5))
  const decimals = Math.max(0, (spot ? 8 : 6) - szDecimals)
  return Number(sig.toFixed(decimals))
}

export const roundSize = (sz: number, szDecimals: number) => Number(sz.toFixed(szDecimals))

// ------------------------------------------------------------------ client (read + raw exchange)

export interface PerpAsset { name: string; szDecimals: number; maxLeverage: number; index: number; onlyIsolated?: boolean }

/**
 * Waits between retries of an /info read the hl-proxy refused as busy (about 25 s in total). They are also the client's
 * cool-down after consecutive busy answers (see `HyperliquidClient.info`).
 */
export let INFO_BUSY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 10_000]
export const setInfoBusyBackoff = (ms: number[]) => { INFO_BUSY_BACKOFF_MS = ms }
/** a Retry-After longer than this is not waited for in one go */
const MAX_RETRY_AFTER_MS = 30_000

/**
 * The hl-proxy refused a request without forwarding it: 503 "proxy busy" (the weight budget all users share) or 429
 * "slow down" (this client's own limit). Nothing reached Hyperliquid. The message keeps the old form
 * ("hyperliquid info 503: …") for callers that match on it.
 */
export class HlBusyError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message)
    this.name = 'HlBusyError'
  }
}

/** a refusal of our hl-proxy that forwarded nothing (its own texts only: Hyperliquid's own 429 is not one) */
const PROXY_BUSY = /proxy busy|slow down/i
const isProxyBusy = (status: number, text: string) => (status === 503 || status === 429) && PROXY_BUSY.test(text)

/** Retry-After (seconds or an HTTP date) in ms; undefined when absent or unreadable */
export function retryAfterMs(h: string | null | undefined, now = Date.now()): number | undefined {
  if (!h) return undefined
  const s = Number(h.trim())
  if (Number.isFinite(s) && s >= 0) return Math.min(s * 1000, MAX_RETRY_AFTER_MS)
  const at = Date.parse(h)
  return Number.isFinite(at) ? Math.min(Math.max(0, at - now), MAX_RETRY_AFTER_MS) : undefined
}

/** true when `e` is a refusal of the hl-proxy that forwarded nothing (busy or rate limited), from a read or an action */
export function isHlBusy(e: unknown): boolean {
  if ((e as { name?: unknown })?.name === 'HlBusyError') return true
  const m = String((e as Error)?.message ?? e)
  return /^hyperliquid info (429|503)\b/.test(m) || /^hyperliquid: \{"error":"(proxy busy|slow down)/i.test(m)
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

export class HyperliquidClient {
  readonly api: string
  readonly ws: string
  readonly mainnet: boolean
  private metaCache?: PerpAsset[]
  /**
   * Cool-down shared by every read of this client: after a busy answer no read is sent before `busyUntil`, so callers
   * that run side by side (a page's refresh, an order) wait together instead of each hammering the proxy, which only
   * kept its per-client limit tripped (live 2026-12-10: the perps page never recovered while it stayed open).
   */
  private busyUntil = 0
  /** consecutive busy answers (any read); picks the cool-down from INFO_BUSY_BACKOFF_MS */
  private busyStreak = 0

  constructor(o: { testnet?: boolean; api?: string; ws?: string; fetch?: typeof fetch } = {}) {
    this.mainnet = !o.testnet
    this.api = o.api ?? (o.testnet ? HL_API.testnet : HL_API.mainnet)
    this.ws = o.ws ?? (o.testnet ? HL_WS.testnet : HL_WS.mainnet)
    if (o.fetch) this.fetchImpl = o.fetch
  }
  private fetchImpl: typeof fetch = (...a) => fetch(...a)

  /** ms until reads are sent again (0: not cooling down) */
  coolingDownMs(now = Date.now()): number {
    return Math.max(0, this.busyUntil - now)
  }

  private noteBusy(r: Response): number {
    const list = INFO_BUSY_BACKOFF_MS
    const backoff = list.length ? list[Math.min(this.busyStreak, list.length - 1)] : 0
    this.busyStreak++
    const wait = Math.max(backoff, retryAfterMs(r.headers.get('retry-after')) ?? 0)
    this.busyUntil = Math.max(this.busyUntil, Date.now() + wait)
    return wait
  }

  async info<T = any>(body: unknown): Promise<T> {
    const req = () => this.fetchImpl(`${this.api}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    // our hl-proxy shares one Hyperliquid weight budget between all users and answers 503 "proxy busy, retry shortly"
    // (or 429 "slow down" past this client's own limit) without forwarding anything: a read is retried with backoff
    // instead of failing the user's action (an end-session failed on it, live 2026-12-01), honouring Retry-After, and
    // every read of this client waits out the same cool-down (`busyUntil`)
    for (let retries = 0; ; retries++) {
      const wait = this.busyUntil - Date.now()
      if (wait > 0) await sleep(wait)
      const r = await req()
      if (r.status !== 503 && r.status !== 429) {
        this.busyStreak = 0
        if (!r.ok) throw new Error(`hyperliquid info ${r.status}: ${await r.text()}`)
        return r.json() as Promise<T>
      }
      const text = await r.text().catch(() => '')
      if (!isProxyBusy(r.status, text)) throw new Error(`hyperliquid info ${r.status}: ${text}`)
      const cool = this.noteBusy(r)
      if (retries >= INFO_BUSY_BACKOFF_MS.length) throw new HlBusyError(`hyperliquid info ${r.status}: ${text}`, r.status, cool)
    }
  }

  /**
   * POST /exchange and return Hyperliquid's JSON as is ({ status: 'ok' | 'err', response }). Throws only on transport
   * errors or a non-JSON answer. `expiresAfter` (ms) makes Hyperliquid reject the action after that time.
   * A refusal of our hl-proxy that forwarded nothing (503 "proxy busy", 429 "slow down") is sent again a few times with
   * backoff: the same signed body, so it can never be executed twice (Hyperliquid takes a nonce once).
   */
  async exchangeRaw(action: unknown, signature: HlSignature, nonce: number, vaultAddress: Address | null = null, expiresAfter?: number): Promise<any> {
    const body: Record<string, unknown> = { action, nonce, signature, vaultAddress }
    if (expiresAfter !== undefined) body.expiresAfter = expiresAfter
    const send = JSON.stringify(body)
    const waits = INFO_BUSY_BACKOFF_MS.slice(0, 3)
    for (let i = 0; ; i++) {
      const r = await this.fetchImpl(`${this.api}/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: send })
      const text = await r.text()
      if (i < waits.length && isProxyBusy(r.status, text)) {
        await sleep(Math.max(waits[i], retryAfterMs(r.headers.get('retry-after')) ?? 0))
        continue
      }
      try { return JSON.parse(text) } catch { throw new Error(`hyperliquid exchange ${r.status}: ${text.slice(0, 300)}`) }
    }
  }

  /** POST /exchange; throws on any error, including per-order errors */
  async exchange(action: unknown, signature: HlSignature, nonce: number, vaultAddress: Address | null = null): Promise<any> {
    const j = await this.exchangeRaw(action, signature, nonce, vaultAddress)
    if (j.status !== 'ok') throw new Error(`hyperliquid: ${typeof j.response === 'string' ? j.response : JSON.stringify(j.response ?? j)}`)
    const statuses = j.response?.data?.statuses
    if (Array.isArray(statuses)) {
      const errs = statuses.filter((s: any) => s && typeof s === 'object' && 'error' in s).map((s: any) => s.error)
      if (errs.length) throw new Error(`hyperliquid order rejected: ${errs.join('; ')}`)
    }
    return j.response
  }

  async meta(): Promise<PerpAsset[]> {
    if (!this.metaCache) {
      const m = await this.info<{ universe: Omit<PerpAsset, 'index'>[] }>({ type: 'meta' })
      this.metaCache = m.universe.map((a, index) => ({ ...a, index }))
    }
    return this.metaCache
  }
  async asset(coin: string): Promise<PerpAsset> {
    const a = (await this.meta()).find((x) => x.name === coin)
    if (!a) throw new Error(`unknown Hyperliquid perp ${coin}`)
    return a
  }
  allMids = () => this.info<Record<string, string>>({ type: 'allMids' })
  l2Book = (coin: string) => this.info<{ coin: string; levels: [{ px: string; sz: string; n: number }[], { px: string; sz: string; n: number }[]] }>({ type: 'l2Book', coin })
  userState = (user: Address) => this.info<any>({ type: 'clearinghouseState', user })
  openOrders = (user: Address) => this.info<any[]>({ type: 'openOrders', user })
  userFills = (user: Address) => this.info<any[]>({ type: 'userFills', user })
  userFunding = (user: Address, startTime: number, endTime?: number) => this.info<any[]>({ type: 'userFunding', user, startTime, endTime })
  /** spot balances (USDC sent to a new account can land here) */
  spotState = (user: Address) => this.info<{ balances: { coin: string; total: string; hold: string }[] }>({ type: 'spotClearinghouseState', user })
  /** registered agents (API wallets) of an account */
  extraAgents = (user: Address) => this.info<{ name: string; address: Address; validUntil: number }[]>({ type: 'extraAgents', user })
}

// ------------------------------------------------------------------ account setup + money moves (signed by the stealth key)

let lastNonce = 0
/** strictly increasing ms timestamps (Hyperliquid rejects reused nonces) */
export const nextNonce = () => (lastNonce = Math.max(Date.now(), lastNonce + 1))

/** Let `agent` trade for `account` (cannot withdraw). Signed once by the stealth account. */
export async function approveAgent(hl: HyperliquidClient, account: PrivateKeyAccount, agent: Address, name: string = INTEGRATOR_ID) {
  const nonce = nextNonce()
  const action: Record<string, unknown> = { type: 'approveAgent', agentAddress: agent, agentName: name, nonce }
  const sig = await signUserAction(account, action, [
    { name: 'hyperliquidChain', type: 'string' }, { name: 'agentAddress', type: 'address' },
    { name: 'agentName', type: 'string' }, { name: 'nonce', type: 'uint64' },
  ], 'HyperliquidTransaction:ApproveAgent', hl.mainnet)
  return hl.exchange(action, sig, nonce)
}

/** USDC transfer on HyperCore from the stealth account (e.g. back to the solver for a Sotto return) */
export async function usdSend(hl: HyperliquidClient, account: PrivateKeyAccount, destination: Address, amount: string) {
  const time = nextNonce()
  const action: Record<string, unknown> = { type: 'usdSend', destination: destination.toLowerCase(), amount, time }
  const sig = await signUserAction(account, action, [
    { name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' },
    { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' },
  ], 'HyperliquidTransaction:UsdSend', hl.mainnet)
  return hl.exchange(action, sig, time)
}

/** Move USDC between the spot and perps balances of the stealth account */
export async function usdClassTransfer(hl: HyperliquidClient, account: PrivateKeyAccount, amount: string, toPerp: boolean) {
  const nonce = nextNonce()
  const action: Record<string, unknown> = { type: 'usdClassTransfer', amount, toPerp, nonce }
  const sig = await signUserAction(account, action, [
    { name: 'hyperliquidChain', type: 'string' }, { name: 'amount', type: 'string' },
    { name: 'toPerp', type: 'bool' }, { name: 'nonce', type: 'uint64' },
  ], 'HyperliquidTransaction:UsdClassTransfer', hl.mainnet)
  return hl.exchange(action, sig, nonce)
}

// ------------------------------------------------------------------ trading (signed by the agent)

export type Tif = 'Gtc' | 'Ioc' | 'Alo'
export interface OrderResult { oid: number; status: 'resting' | 'filled'; filledSize?: string; avgPx?: string }
export interface Position {
  coin: string; size: number; side: 'long' | 'short'; entryPx: number; positionValue: number; unrealizedPnl: number
  returnOnEquity: number; liquidationPx: number | null; leverage: number; leverageType: 'cross' | 'isolated'
  marginUsed: number; fundingSinceOpen: number
}

export class HyperliquidTrader {
  constructor(readonly hl: HyperliquidClient, readonly user: Address, readonly agent: PrivateKeyAccount) {}

  private async send(action: unknown) {
    const nonce = nextNonce()
    return this.hl.exchange(action, await signL1Action(this.agent, action, nonce, this.hl.mainnet), nonce)
  }

  /** Limit order (tif Gtc / Ioc / Alo = post-only). Sizes in coin units, prices in USD; rounded to the market's rules. */
  async order(o: { coin: string; isBuy: boolean; size: number; price: number; tif?: Tif; reduceOnly?: boolean; cloid?: Hex }): Promise<OrderResult> {
    const a = await this.hl.asset(o.coin)
    const wire: Record<string, unknown> = {
      a: a.index, b: o.isBuy, p: floatToWire(roundPrice(o.price, a.szDecimals)), s: floatToWire(roundSize(o.size, a.szDecimals)),
      r: o.reduceOnly ?? false, t: { limit: { tif: o.tif ?? 'Gtc' } },
    }
    if (o.cloid) wire.c = o.cloid
    const res = await this.send({ type: 'order', orders: [wire], grouping: 'na' })
    const st = res.data.statuses[0]
    if (st.resting) return { oid: st.resting.oid, status: 'resting' }
    if (st.filled) return { oid: st.filled.oid, status: 'filled', filledSize: st.filled.totalSz, avgPx: st.filled.avgPx }
    throw new Error(`unexpected order status ${JSON.stringify(st)}`)
  }

  /** Market order = aggressive IOC limit at mid ± slippage (default 5%, like the official SDK) */
  async marketOpen(coin: string, isBuy: boolean, size: number, slippage = 0.05): Promise<OrderResult> {
    const mid = Number((await this.hl.allMids())[coin])
    if (!mid) throw new Error(`no mid price for ${coin}`)
    return this.order({ coin, isBuy, size, price: mid * (isBuy ? 1 + slippage : 1 - slippage), tif: 'Ioc' })
  }

  /** Close the whole position (or `size` of it) with a reduce-only market order */
  async marketClose(coin: string, size?: number, slippage = 0.05): Promise<OrderResult> {
    const p = (await this.positions()).find((x) => x.coin === coin)
    if (!p) throw new Error(`no open ${coin} position`)
    const isBuy = p.side === 'short'
    const mid = Number((await this.hl.allMids())[coin])
    return this.order({ coin, isBuy, size: size ?? p.size, price: mid * (isBuy ? 1 + slippage : 1 - slippage), tif: 'Ioc', reduceOnly: true })
  }

  async cancel(coin: string, oid: number) {
    const a = await this.hl.asset(coin)
    return this.send({ type: 'cancel', cancels: [{ a: a.index, o: oid }] })
  }

  /** cancel every open order (optionally only one coin) */
  async cancelAll(coin?: string) {
    const open = (await this.hl.openOrders(this.user)).filter((o) => !coin || o.coin === coin)
    if (!open.length) return null
    const meta = await this.hl.meta()
    return this.send({ type: 'cancel', cancels: open.map((o) => ({ a: meta.find((m) => m.name === o.coin)!.index, o: o.oid })) })
  }

  async setLeverage(coin: string, leverage: number, isCross = true) {
    const a = await this.hl.asset(coin)
    if (leverage < 1 || leverage > a.maxLeverage) throw new Error(`${coin} leverage must be 1-${a.maxLeverage}`)
    return this.send({ type: 'updateLeverage', asset: a.index, isCross, leverage })
  }

  /** account equity, free margin, used margin (USD) */
  async account() {
    const s = await this.hl.userState(this.user)
    return {
      equity: Number(s.marginSummary.accountValue), withdrawable: Number(s.withdrawable),
      marginUsed: Number(s.marginSummary.totalMarginUsed), positionValue: Number(s.marginSummary.totalNtlPos),
    }
  }

  async positions(): Promise<Position[]> {
    const s = await this.hl.userState(this.user)
    return (s.assetPositions as any[]).map(({ position: p }) => {
      const size = Number(p.szi)
      return {
        coin: p.coin, size: Math.abs(size), side: size >= 0 ? 'long' : 'short', entryPx: Number(p.entryPx),
        positionValue: Number(p.positionValue), unrealizedPnl: Number(p.unrealizedPnl), returnOnEquity: Number(p.returnOnEquity),
        liquidationPx: p.liquidationPx === null ? null : Number(p.liquidationPx), leverage: Number(p.leverage.value),
        leverageType: p.leverage.type, marginUsed: Number(p.marginUsed), fundingSinceOpen: -Number(p.cumFunding?.sinceOpen ?? 0),
      } satisfies Position
    })
  }

  /** distance from the mark (mid) to the liquidation price, per position; `warn` when closer than `warnPct` */
  async liquidationRisk(warnPct = 10) {
    const [ps, mids] = await Promise.all([this.positions(), this.hl.allMids()])
    return ps.map((p) => {
      const mark = Number(mids[p.coin])
      const distancePct = p.liquidationPx === null ? null : (Math.abs(mark - p.liquidationPx) / mark) * 100
      return { coin: p.coin, side: p.side, mark, liquidationPx: p.liquidationPx, distancePct, warn: distancePct !== null && distancePct < warnPct }
    })
  }

  openOrders = () => this.hl.openOrders(this.user)
  fills = () => this.hl.userFills(this.user)
  funding = (sinceMs: number) => this.hl.userFunding(this.user, sinceMs)
}

// ------------------------------------------------------------------ live data (browser or node 22+, no server in between)

export type HlSubscription =
  | { type: 'allMids' } | { type: 'l2Book'; coin: string } | { type: 'trades'; coin: string }
  | { type: 'userFills'; user: Address } | { type: 'orderUpdates'; user: Address } | { type: 'webData2'; user: Address }
  | { type: 'userFundings'; user: Address } | { type: 'candle'; coin: string; interval: string }

/** Subscribe to a Hyperliquid WebSocket feed; returns `close()`. Reconnects automatically. */
export function subscribe(hl: HyperliquidClient, subscription: HlSubscription, onData: (data: any) => void, onError?: (e: unknown) => void) {
  let ws: WebSocket | null = null
  let closed = false
  let ping: ReturnType<typeof setInterval> | undefined
  const open = () => {
    ws = new WebSocket(hl.ws)
    ws.onopen = () => {
      ws!.send(JSON.stringify({ method: 'subscribe', subscription }))
      ping = setInterval(() => ws?.readyState === 1 && ws.send(JSON.stringify({ method: 'ping' })), 50_000)
    }
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(String(ev.data))
        if (m.channel && m.channel !== 'subscriptionResponse' && m.channel !== 'pong') onData(m.data)
      } catch (e) { onError?.(e) }
    }
    ws.onerror = (e) => onError?.(e)
    ws.onclose = () => { clearInterval(ping); if (!closed) setTimeout(open, 2000) }
  }
  open()
  return () => { closed = true; clearInterval(ping); ws?.close() }
}
