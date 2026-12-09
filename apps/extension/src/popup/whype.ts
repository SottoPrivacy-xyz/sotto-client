import { formatUnits } from 'viem'
import { parseUnwrapAmount } from '@sotto/wallet-core/unwrapWhype'

/** the vault pays HYPE out as WHYPE: wallets such as MetaMask show only native HYPE, so the Send page says it before a withdrawal */
export const WHYPE_ARRIVES = 'Arrives as WHYPE (wrapped HYPE, 1:1). At your own public address, use Unwrap to HYPE on Home. In another wallet, add the WHYPE token.'

/** the private balance's HYPE (the pool holds WHYPE; the list may name it either way) */
export const isPrivateHype = (t: { symbol?: string } | null | undefined): boolean => !!t && /^W?HYPE$/i.test(String(t.symbol ?? ''))

// ------------------------------------------------------------------ Unwrap to HYPE (unwrap.ts; the worker: background/unwrap.ts)

/** the public account has no HYPE at all: the unwrap cannot pay its network fee */
export const UNWRAP_NO_GAS = 'Unwrapping needs a little HYPE on this public address for the network fee. Send some HYPE to it first.'

/** public WHYPE and native HYPE of the selected account, from Home's portfolio rows (wei) */
export function publicWhype(rows: readonly { token: string; symbol: string; public: string | bigint }[] | null | undefined): { held: bigint; native: bigint } {
  const r = rows ?? []
  const pub = (x: { public: string | bigint } | undefined) => (x ? BigInt(x.public) : 0n)
  return {
    held: pub(r.find((x) => x.token !== 'native' && /^WHYPE$/i.test(x.symbol))),
    native: pub(r.find((x) => x.token === 'native')),
  }
}

/** Max: all of it (the network fee is paid in HYPE, never in WHYPE), as the amount field shows it */
export const maxUnwrap = (held: bigint): string => formatUnits(held, 18)

export type UnwrapCheck =
  | { ok: true; wei: bigint }
  /** `error` null: nothing typed yet (no message); `noGas`: no HYPE for the fee at all */
  | { ok: false; error: string | null; noGas?: true }

/** what the form allows before it asks the worker: an amount above 0, not above the WHYPE held, and some HYPE for gas */
export function checkUnwrap(text: string, held: bigint, native: bigint): UnwrapCheck {
  if (native === 0n) return { ok: false, error: UNWRAP_NO_GAS, noGas: true }
  if (!String(text ?? '').trim()) return { ok: false, error: null }
  let wei: bigint
  try {
    wei = parseUnwrapAmount(text)
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
  if (wei > held) return { ok: false, error: `More than the ${formatUnits(held, 18)} WHYPE this public address holds.` }
  return { ok: true, wei }
}
