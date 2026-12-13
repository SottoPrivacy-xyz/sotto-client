/**
 * The limit of a swap quote on its way worker -> popup -> worker. Chrome messages are JSON (a bigint makes the
 * popup's call fail), and the popup only hands it back, so it travels as decimal strings.
 */
import { formatUnits, getAddress } from 'viem'
import type { SwapLimit } from '@sotto/client'

export interface SwapLimitWire {
  amountIn: string
  minOut: string
  feeToken: string
  fee: string
  merges: number
}

export const limitToWire = (l: SwapLimit): SwapLimitWire => ({
  amountIn: l.amountIn.toString(), minOut: l.minOut.toString(), feeToken: l.cap.feeToken, fee: l.cap.fee.toString(), merges: l.cap.merges,
})

export const limitFromWire = (w: SwapLimitWire | undefined): SwapLimit | undefined =>
  w ? { amountIn: BigInt(w.amountIn), minOut: BigInt(w.minOut), cap: { feeToken: getAddress(w.feeToken), fee: BigInt(w.fee), merges: Number(w.merges), cached: true } } : undefined

/** an upper bound as text: at most 6 decimals, rounded up (never less than the bound itself) */
export const upTo = (v: bigint, decimals: number): string => {
  const unit = 10n ** BigInt(Math.max(0, decimals - 6))
  return formatUnits(((v + unit - 1n) / unit) * unit, decimals)
}

/** what the Swap page says about the cost, from the limit the click keeps to: what leaves, the fee, the transactions */
export function costRows(q: { spent: string | bigint; limit: SwapLimitWire }, from: { token: string; symbol: string; decimals: number }): [string, string][] {
  const { fee, feeToken, merges } = q.limit
  const own = feeToken.toLowerCase() === from.token.toLowerCase()
  return [
    ['Leaves your private balance', `up to ${upTo(BigInt(q.spent), from.decimals)} ${from.symbol}`],
    // 0: not known (the click then says why)
    ...(BigInt(fee) > 0n ? [['Network fee', own ? `up to ${upTo(BigInt(fee), from.decimals)} ${from.symbol} (included above)` : `up to ${upTo(BigInt(fee), 18)} HYPE from your private HYPE`] as [string, string]] : []),
    ...(merges > 0 ? [['Transactions', `up to ${merges + 1}: parts of your balance are joined first`] as [string, string]] : []),
  ]
}

/**
 * Nothing can pay the relayer fee of this quote (sotto_quote's `noFeeFunds`, for the popup): no fee in the input, none
 * from a WHYPE note within the limit, and the fee plan refuses with "no fee funds" (a token the relayer cannot price and
 * no private WHYPE note; a ticket-held one counts, it pays a user's action). Any other refusal: not said here.
 */
export async function quoteNoFeeFunds(q: { spent?: bigint; limit?: SwapLimit }, preview: (amountIn: bigint) => Promise<unknown>, noFee: (e: unknown) => boolean): Promise<boolean> {
  if (!q.limit || q.spent !== q.limit.amountIn || q.limit.cap.fee > 0n) return false
  return preview(q.limit.amountIn).then(() => false, noFee)
}
