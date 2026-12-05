/**
 * Wallet-side guard against a dishonest (or compromised) relayer: the relayer quotes its own fee and names its own
 * payee address, and background upkeep (maintain, ticket provisioning, the privacy queue) signs those quotes without
 * a user looking at them. So the wallet:
 *
 *  - pins the relayer address: `deployment.relayer`, else an explicit allowlist (`relayers` wallet option). Any other
 *    address the relayer reports is refused (RELAYER_NOT_TRUSTED).
 *  - caps every fee independently of the relayer: its OWN eth_gasPrice read x the shared gas table (relayFees.ts)
 *    x `multiplier` (default 2), rounded up the fee ladder, so a legit bucketed quote (gas x price x 1.3, bucketed)
 *    always fits; plus an absolute ceiling per token. Tokens the wallet cannot price itself (USDC, main tokens) only
 *    have the absolute ceiling (`perToken`; default: a few USDC for the deployment's USDC). A token without any
 *    ceiling is never used to pay a fee (RELAYER_FEE_UNPRICEABLE): pay from a WHYPE gas note instead.
 *    Above the cap: RELAYER_FEE_TOO_HIGH.
 */
import { getAddress, isAddress, isAddressEqual, type Address, type PublicClient } from 'viem'
import { GAS_DROP_TRANSFER_GAS, GAS_DROP_UNITS, bucketUp } from './relayFees'

export type RelayGuardCode = 'RELAYER_FEE_TOO_HIGH' | 'RELAYER_FEE_UNPRICEABLE' | 'RELAYER_NOT_TRUSTED'

export class RelayGuardError extends Error {
  readonly code: RelayGuardCode
  constructor(code: RelayGuardCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'RelayGuardError'
    this.code = code
  }
}

export const isRelayGuardError = (e: unknown, code?: RelayGuardCode): e is RelayGuardError =>
  e instanceof RelayGuardError && (code === undefined || e.code === code)

export interface FeeCapOptions {
  /** cap = bucketUp(gas units x the wallet's own gas price x multiplier); default 2 (the relayer charges x1.3) */
  multiplier?: number
  /** absolute ceiling of a fee in WHYPE (wei), whatever the gas price says; default 0.05 WHYPE */
  maxWei?: bigint
  /**
   * absolute ceiling per fee token, in token units (overrides `maxWei` for WHYPE). Tokens not listed here (and not
   * WHYPE / the deployment's USDC) can not pay a relayer fee.
   */
  perToken?: Record<string, bigint>
  /** the deployment's USDC: ceiling in whole USDC when `perToken` has none; default 5 */
  usdcCeiling?: number
  /** gas-drop units the wallet accepts inside a `withdraw_gas` fee (the relayer's GAS_DROP_UNITS); default GAS_DROP_UNITS (3.9M) */
  gasDropUnits?: bigint
  /** gas price readings are remembered this long and the cap uses the highest (relayer fee tables are cached); default 10 min */
  gasPriceWindowMs?: number
}

export const FEE_CAP_DEFAULTS = {
  multiplier: 2,
  maxWei: 5n * 10n ** 16n,
  usdcCeiling: 5,
  gasDropUnits: GAS_DROP_UNITS,
  gasPriceWindowMs: 10 * 60_000,
} as const

/** the relayer address to put into extData: the pinned one, else the reported one if it is allowlisted */
export function trustedRelayer(reported: string | undefined | null, o: { pinned?: unknown; allow?: readonly string[] }): Address {
  const pinned = typeof o.pinned === 'string' && isAddress(o.pinned) ? getAddress(o.pinned) : undefined
  if (pinned) {
    if (reported && (!isAddress(reported) || !isAddressEqual(reported as Address, pinned))) {
      throw new RelayGuardError('RELAYER_NOT_TRUSTED', `the relayer reports address ${reported}, but the deployment pins ${pinned}`)
    }
    return pinned
  }
  if (!reported || !isAddress(reported)) throw new RelayGuardError('RELAYER_NOT_TRUSTED', 'the relayer did not report a valid address and the deployment pins none')
  if ((o.allow ?? []).some((a) => isAddress(a) && isAddressEqual(a as Address, reported as Address))) return getAddress(reported)
  throw new RelayGuardError(
    'RELAYER_NOT_TRUSTED',
    `relayer address ${reported} is not pinned by the deployment (deployment.relayer) and not in the wallet's \`relayers\` allowlist`,
  )
}

export interface FeeGuardHost {
  /** the wallet's own RPC (never the relayer's) */
  client?: Pick<PublicClient, 'getGasPrice'>
  whype: Address
  usdc?: Address
  /** decimals of the deployment's USDC (for its default ceiling) */
  usdcDecimals?: () => Promise<number>
  /** gas units per fee kind (VAULT_GAS or LEGACY_POOL_GAS) */
  gas: Record<string, bigint>
  cap?: FeeCapOptions
}

const lookup = (m: Record<string, bigint> | undefined, token: Address) => {
  if (!m) return undefined
  for (const [k, v] of Object.entries(m)) if (isAddress(k) && isAddressEqual(k as Address, token)) return v
  return undefined
}

/** independent fee cap of one wallet (see the file comment) */
export class FeeGuard {
  private readings: { at: number; v: bigint }[] = []

  constructor(private readonly h: FeeGuardHost) {}

  private get o() {
    return { ...FEE_CAP_DEFAULTS, ...(this.h.cap ?? {}) }
  }

  /** highest gas price read from the wallet's own RPC within the window (null when the RPC cannot tell) */
  async gasPrice(): Promise<bigint | null> {
    const now = Date.now()
    this.readings = this.readings.filter((r) => now - r.at <= this.o.gasPriceWindowMs)
    const last = this.readings[this.readings.length - 1]
    if (!last || now - last.at > 5_000) {
      try {
        const v = await this.h.client?.getGasPrice()
        if (typeof v === 'bigint' && v > 0n) this.readings.push({ at: now, v })
      } catch {}
    }
    return this.readings.reduce<bigint | null>((m, r) => (m === null || r.v > m ? r.v : m), null)
  }

  private mul(x: bigint) {
    const m = this.o.multiplier
    if (!(m > 0) || !Number.isFinite(m)) throw new Error('feeCap.multiplier must be a positive number')
    return (x * BigInt(Math.round(m * 10_000))) / 10_000n
  }

  /** cap in WHYPE wei for `kind` */
  async capWei(kind: string): Promise<bigint> {
    const abs = lookup(this.h.cap?.perToken, this.h.whype) ?? this.o.maxWei
    const units = kind === 'withdraw_gas' ? this.h.gas.withdraw : this.h.gas[kind]
    if (units === undefined) throw new RelayGuardError('RELAYER_FEE_UNPRICEABLE', `unknown fee kind ${kind}`)
    const gp = await this.gasPrice()
    if (gp === null) return abs // own RPC down: only the absolute ceiling
    let c: bigint
    if (kind === 'withdraw_gas') {
      c = bucketUp(this.mul((units + GAS_DROP_TRANSFER_GAS) * gp) + bucketUp(this.mul(this.o.gasDropUnits * gp)))
    } else c = bucketUp(this.mul(units * gp))
    return c < abs ? c : abs
  }

  /** highest fee the wallet pays in `token` for `kind` (token units), or null when it cannot bound it */
  async cap(token: Address, kind: string): Promise<bigint | null> {
    if (isAddressEqual(token, this.h.whype)) return this.capWei(kind)
    const listed = lookup(this.h.cap?.perToken, token)
    if (listed !== undefined) return listed
    if (this.h.usdc && isAddressEqual(token, this.h.usdc)) {
      const d = this.h.usdcDecimals ? await this.h.usdcDecimals().catch(() => 6) : 6
      return BigInt(Math.round(this.o.usdcCeiling * 1e6)) * 10n ** BigInt(d) / 10n ** 6n
    }
    return null
  }

  /** throws unless the wallet may pay a fee in `token` at all */
  async requirePriceable(token: Address, kind: string): Promise<bigint> {
    const c = await this.cap(token, kind)
    if (c === null) {
      throw new RelayGuardError(
        'RELAYER_FEE_UNPRICEABLE',
        `the wallet cannot bound a relayer fee in ${token} (no feeCap.perToken ceiling): pay it from a private WHYPE gas note`,
      )
    }
    return c
  }

  /** throws RELAYER_FEE_TOO_HIGH when `fee` is above the cap */
  async check(token: Address, kind: string, fee: bigint): Promise<bigint> {
    const c = await this.requirePriceable(token, kind)
    if (fee < 0n || fee > c) {
      throw new RelayGuardError('RELAYER_FEE_TOO_HIGH', `the relayer asks ${fee} (${kind}) in ${token}, the wallet's cap is ${c}`)
    }
    return fee
  }
}
