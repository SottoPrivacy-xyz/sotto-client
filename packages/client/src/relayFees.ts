/**
 * Gas table and fee buckets shared by the relayer (pricing, gas limits) and the wallet (independent fee cap).
 * One source of truth: if a contract change makes a transaction more expensive, raise the number here and both
 * sides follow.
 */

/**
 * gas units of the multi-asset vault by fee kind (optimized UltraHonk verifier, one 4-leaf update of the depth-32 tree;
 * a swap also inserts its shielded output), ~10% over the forge tx gas (21k + calldata + execution,
 * test/SottoVault.t.sol test_gasBreakdown). Depth 23 -> 32 (security review MEDIUM-3) added ~34k gas per level per
 * tree update: transfer 2.97M -> 3.28M, withdraw 3.05M -> 3.36M, swap 3.94M -> 4.50M.
 */
export const VAULT_GAS: Record<string, bigint> = {
  transfer: 3_600_000n, // forge: 3.28M
  withdraw: 3_700_000n, // forge: 3.36M
  swap: 5_500_000n, // forge: 4.50M (launchpad buy + shield back); two-leg routes add up to ~0.4M
  ticket: 5_600_000n, // a swap (incl. two-leg) + order check (~+10k)
}

/** gas units of the legacy per-token pools (2-input Groth16 proofs); measured on Elysium: transfer ~1.18M, withdraw ~1.25M */
export const LEGACY_POOL_GAS: Record<string, bigint> = {
  transfer: 1_400_000n,
  withdraw: 1_500_000n,
  swap: 2_500_000n,
  swap_new_pool: 6_500_000n,
}

/** a withdrawal with a gas drop also pays a plain 21k transfer carrying the drop */
export const GAS_DROP_TRANSFER_GAS = 21_000n

/**
 * Gas-drop size in gas units (the drop is GAS_DROP_UNITS x gas price, rounded up the fee ladder): enough for the fresh
 * address to make ONE later deposit ("make private") on its own. A deposit takes ~1.22M gas (approve + vault deposit);
 * 1.3M x 1.5 margin = 1.95M, x2 because a wallet must hold gas limit x max fee per gas (= 2 x base fee) before it can
 * send. At 0.5 gwei: 3.9M x 0.5 gwei = 0.00195 -> 0.002 HYPE. (Was 1M = 0.0007 HYPE, too little for a deposit;
 * final mainnet run 2026-12-02.) The relayer's default (GAS_DROP_UNITS env) and the wallet's fee cap
 * (FEE_CAP_DEFAULTS.gasDropUnits) both use this number, so they stay consistent.
 */
export const GAS_DROP_UNITS = 3_900_000n

/** fees are rounded UP to the next value of this ladder (times a power of ten): 1, 1.5, 2, 3, 5, 7 */
export const FEE_LADDER = [10n, 15n, 20n, 30n, 50n, 70n]

/** round `x` up to the fee ladder (so everybody pays the same fee for the same kind while gas stays in a bucket) */
export function bucketUp(x: bigint): bigint {
  if (x <= 0n) return 0n
  for (let scale = 1n; ; scale *= 10n) {
    for (const l of FEE_LADDER) if (l * scale >= x) return l * scale
  }
}
