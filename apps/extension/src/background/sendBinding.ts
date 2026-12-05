/**
 * Review-3 M-4 / L-8: a HyperEVM send and a withdrawal go out only for exactly what the user was shown.
 *
 *   - a HyperEVM quote is kept with its recipient choice ('fresh' or the address), the typed amount and the token; the
 *     send must name the same three, and a 'fresh' (new account) recipient must still be the next account;
 *   - a withdrawal preview is kept with its token, decimals and (rounded) amount; the withdrawal must name them.
 *
 * Pure checks (the worker keeps the maps): an error message, or null when the request matches.
 */
export const QUOTE_KEEP_MS = 10 * 60_000

export interface BridgeQuoteRecord {
  /** 'fresh' (a new account of this wallet) or the checksummed address */
  to: string
  recipient: string
  amount: string
  token: string
  chainId: number
  at: number
}

export interface ExitPreviewRecord {
  token: string
  amount: string
  decimals: number
  chainId: number
  at: number
}

const sameTo = (a: string, b: string) => (a === 'fresh' || b === 'fresh' ? a === b : a.toLowerCase() === b.toLowerCase())

export function bridgeSendMismatch(
  q: BridgeQuoteRecord | undefined,
  req: { to: string; amount: string; token: string; chainId: number },
  o: { now: number; nextFresh: () => string },
): string | null {
  if (!q || q.chainId !== req.chainId || o.now - q.at > QUOTE_KEEP_MS) return 'This quote has expired. Get a new quote.'
  if (!sameTo(req.to, q.to) || req.amount.trim() !== q.amount || req.token.toLowerCase() !== q.token.toLowerCase())
    return 'The recipient or amount changed after the quote. Get a new quote.'
  if (q.to === 'fresh' && o.nextFresh().toLowerCase() !== q.recipient.toLowerCase()) return 'Your accounts changed after the quote. Get a new quote.'
  if (q.to !== 'fresh' && q.to.toLowerCase() !== q.recipient.toLowerCase()) return 'The quote names another recipient.'
  return null
}

export function withdrawMismatch(
  p: ExitPreviewRecord | undefined,
  req: { token: string; amount: bigint; decimals: number; chainId: number },
  now: number,
): string | null {
  if (!p || p.chainId !== req.chainId || now - p.at > QUOTE_KEEP_MS) return 'Wait for the withdrawal preview (the rounded public amount) first.'
  if (p.token.toLowerCase() !== req.token.toLowerCase() || BigInt(p.amount) !== req.amount || p.decimals !== req.decimals)
    return 'The token or amount changed after the preview. Check the amount again.'
  return null
}
