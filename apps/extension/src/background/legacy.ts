/**
 * Review-3 L-11: accounts > 0 and their private identity.
 *
 * Before 2026-12-01 (f73c41c, extension 0.x) the keyring derived the private (shielded) keys of EVERY account with
 * accountIndex 0: "Account 2" showed the same private balance as "Account 1". Since release 1.0 account i has its own
 * private identity. Nothing is lost — the old identity of any account IS account 0's (Account 1's) current identity —
 * but a user who used Account 2 before the update now sees an empty private balance there, and private jobs started
 * from it (perps fundings / returns, HL spot buys) are namespaced under account 0's viewing key, so they used to run
 * only while Account 1 was selected.
 *
 * Recovery: (1) the background ticks account 0's queues whatever account is selected (and the account of every
 * pending HL spot buy); (2) on the first unlock after the update a wallet that has accounts > 0 shows a one-time
 * notice saying where those funds are.
 */

/** the account index whose private keys an account used before release 1.0 (f73c41c: always 0) */
export const legacyIdentityIndex = (_accountIndex: number): number => 0

/** state flag: the wallet has seen (or never needed) the account-identity notice */
export const IDENTITY_NOTICE_FLAG = 'identityNoticeV1'

export interface NoticeState {
  accounts: { index: number; name: string }[]
  [IDENTITY_NOTICE_FLAG]?: number
}

/** the one-time notice for a wallet that had accounts > 0 before the update (null = nothing to show) */
export function identityNotice(s: NoticeState): string | null {
  if (s[IDENTITY_NOTICE_FLAG]) return null
  const others = s.accounts.filter((a) => a.index > 0)
  if (!others.length) return null
  const first = s.accounts.find((a) => a.index === legacyIdentityIndex(0))?.name ?? 'Account 1'
  const names = others.map((a) => a.name).join(', ')
  return `Since version 1.0 every account has its own private balance. Private funds you used under ${names} before the update are in ${first}'s private balance; open ${first} to see or move them. Pending private transfers keep running in the background.`
}

/**
 * accounts whose private background work (perps fundings / returns, pending HL spot buys) runs besides the selected
 * one: account 0 (the pre-1.0 identity of every account) and each account that has a pending spot buy
 */
export function backgroundAccounts(selected: number, pendingSpotAccounts: readonly (number | undefined)[]): number[] {
  const out = new Set<number>([legacyIdentityIndex(selected)])
  for (const a of pendingSpotAccounts) if (a !== undefined) out.add(a)
  out.delete(selected)
  return [...out].sort((a, b) => a - b)
}
