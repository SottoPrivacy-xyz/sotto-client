/** What the Max button puts in on the public side (the private side: background/spendable.ts). */

/**
 * HYPE that stays on a public account for the network fee. Make private is up to 3 transactions (about 2.6M gas) and the
 * fee cap moves between 0.6 and 1.2 gwei: 0.005 leaves room for a rise.
 */
export const GAS_LEFT = { shield: 5_000_000_000_000_000n, send: 500_000_000_000_000n } as const

const less = (balance: bigint, fee: bigint): bigint => (balance > fee ? balance - fee : 0n)

/** public account: only HYPE itself pays the network fee */
export const maxPublic = (t: { token: string; balance: bigint }, what: keyof typeof GAS_LEFT): bigint =>
  t.token === 'native' ? less(t.balance, GAS_LEFT[what]) : t.balance
