/**
 * The node answers a gas estimate the account cannot pay for with a bare "execution reverted": nothing was sent, but it
 * reads like a failed deposit. Tells the two apart after the fact.
 */
/** one deposit into the vault: 1.24M gas (two notes: about twice that) */
export const SHIELD_GAS = { one: 1_300_000n, two: 2_600_000n } as const

/** the error to show for a failed deposit: about the missing HYPE when that explains it, the original one otherwise */
export async function depositError(e: unknown, o: { hype: boolean; balance: () => Promise<bigint>; maxFeePerGas: () => Promise<bigint> }): Promise<unknown> {
  const m = String((e as Error)?.message ?? e)
  // "deposit reverted: 0x…" was sent and failed on chain: a different thing
  if (!/reverted/i.test(m) || /deposit reverted: 0x/i.test(m)) return e
  try {
    const [have, price] = await Promise.all([o.balance(), o.maxFeePerGas()])
    // twice the fee now: it may have been higher at the moment of the attempt
    const need = 2n * price * (o.hype ? SHIELD_GAS.two : SHIELD_GAS.one)
    if (have < need) return new Error('not enough HYPE for the network fee of this deposit', { cause: e })
  } catch {}
  return e
}
