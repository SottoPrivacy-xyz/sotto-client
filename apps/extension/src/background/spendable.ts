/**
 * What a private balance can really pay. One transaction spends at most two notes: a balance in more pieces is merged
 * first, and every merge costs a relayer fee as well. Trying an amount that can never be paid spent those fees and then
 * said "not enough" (real money, 2026-12-08), so it is worked out before anything is sent.
 */
/** client spendPreview: `short` = the notes cannot pay `amount` with all its fees */
export type Preview = (amount: bigint) => Promise<{ short?: boolean }>

/** the largest amount that can be paid, all fees included (0 = none) */
export async function maxSpend(balance: bigint, preview: Preview): Promise<bigint> {
  if (balance <= 0n) return 0n
  if (!(await preview(balance)).short) return balance // a private WHYPE note pays the fees
  let lo = 0n
  let hi = balance
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n
    if ((await preview(mid)).short) hi = mid
    else lo = mid
  }
  return lo
}

/**
 * Refuse an amount that can never be paid. `local`: from the notes this device knows; when those fall short, `synced`
 * reads the chain first (a deposit may have just arrived). A preview that cannot be made never blocks the action.
 */
export async function refuseShort(amount: bigint, local: Preview, synced: Preview): Promise<void> {
  const short = async () => {
    try {
      if (!(await local(amount)).short) return false
      await synced(amount)
      return !!(await local(amount)).short
    } catch {
      return false
    }
  }
  if (await short()) throw new Error('insufficient private balance')
}
