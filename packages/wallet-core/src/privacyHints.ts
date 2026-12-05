/**
 * Privacy hints of the withdraw forms (extension Send page, site /app/account Withdraw), one rule for both:
 * which of the wallet's privacy warnings to show for a withdrawal, and when to suggest a withdrawal in waves.
 * No DOM, no chrome.*: pure functions of the preview the wallet returns (sotto_exitPreview / exitPreview).
 */

/** a withdrawal worth at least this many dollars gets the "withdraw in waves" suggestion */
export const WAVES_HINT_USD = 1000

/** warning codes that say the amount or the time pairs with a deposit: waves (parts, spread over hours) help */
const PAIRING = new Set(['AMOUNT_MATCHES_DEPOSIT', 'TIMING_NEAR_DEPOSIT', 'EXACT_PUBLIC_AMOUNT'])

export interface HintWarning {
  code: string
  level: string
  message: string
}

/**
 * The warnings to show under a withdrawal: ROUNDED_EXIT is shown as the "public amount" line instead, and
 * WITHDRAW_TO_DEPOSITOR is left out when the form already says the address is one of the wallet's own.
 * Danger first, then warn, then info.
 */
export function withdrawWarnings<W extends HintWarning>(warnings: readonly W[] | undefined, o: { ownAddressShown?: boolean } = {}): W[] {
  const rank = (l: string) => (l === 'danger' ? 0 : l === 'warn' ? 1 : 2)
  return (warnings ?? [])
    .filter((w) => w.code !== 'ROUNDED_EXIT' && !(o.ownAddressShown && w.code === 'WITHDRAW_TO_DEPOSITOR'))
    .sort((a, b) => rank(a.level) - rank(b.level))
}

/**
 * Whether to suggest a withdrawal in waves (parts over hours, each to its own new address), and why:
 * 'large' for an amount worth WAVES_HINT_USD or more, 'pairing' when the amount or the time pairs with a deposit.
 */
export function wavesHint(o: { usd?: number | null; warnings?: readonly HintWarning[] }): 'large' | 'pairing' | null {
  if ((o.warnings ?? []).some((w) => PAIRING.has(w.code))) return 'pairing'
  if (o.usd !== undefined && o.usd !== null && Number.isFinite(o.usd) && o.usd >= WAVES_HINT_USD) return 'large'
  return null
}

/** the line under the warnings that offers waves */
export function wavesHintText(why: 'large' | 'pairing'): string {
  return why === 'large'
    ? 'A large amount stands out in one withdrawal. Withdraw in waves: parts over several hours, each to its own new address.'
    : 'Waves break the match: parts over several hours, each to its own new address, with rounded amounts.'
}
