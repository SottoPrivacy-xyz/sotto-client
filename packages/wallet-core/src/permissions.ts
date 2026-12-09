/**
 * Per-origin connection permissions. Pure logic (no Chrome APIs): the data lives inside the keyring's encrypted state,
 * so the list of sites you connected to is not readable while the wallet is locked.
 */
import { getAddress } from 'viem'

export interface OriginPermission {
  /** permitted accounts, checksummed; the first one is the "active" account for that site */
  accounts: string[]
  grantedAt: number
  lastUsed: number
}

export type PermissionsData = Record<string, OriginPermission>

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Canonical origin string, or null if a dapp on it must not get a provider at all.
 * Allowed: https://*, and http:// only on loopback, `*.localhost` too (local development). Opaque origins ("null", file:, data:,
 * blob:, about:), other extensions and non-web schemes are refused.
 */
export function normalizeOrigin(origin: string | undefined | null): string | null {
  if (!origin || origin === 'null') return null
  let u: URL
  try {
    u = new URL(origin)
  } catch {
    return null
  }
  if (u.protocol === 'https:') return u.origin
  if (u.protocol === 'http:' && (LOOPBACK.has(u.hostname) || u.hostname.endsWith('.localhost'))) return u.origin
  return null
}

export class Permissions {
  constructor(
    private readonly data: PermissionsData,
    private readonly save: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  isConnected(origin: string) {
    return (this.data[origin]?.accounts.length ?? 0) > 0
  }

  /** accounts exposed to `origin` (empty when not connected) */
  accounts(origin: string): string[] {
    return [...(this.data[origin]?.accounts ?? [])]
  }

  isPermitted(origin: string, address: string) {
    let a: string
    try {
      a = getAddress(address)
    } catch {
      return false
    }
    return this.accounts(origin).includes(a)
  }

  async grant(origin: string, accounts: string[]) {
    const list = [...new Set(accounts.map((a) => getAddress(a)))]
    if (!list.length) throw new Error('select at least one account')
    const t = this.now()
    this.data[origin] = { accounts: list, grantedAt: this.data[origin]?.grantedAt ?? t, lastUsed: t }
    await this.save()
  }

  /** moves `address` to the front for every site that may see it (the "active account" switch) */
  async promote(address: string) {
    const a = getAddress(address)
    const changed: string[] = []
    for (const [origin, p] of Object.entries(this.data)) {
      if (p.accounts.includes(a) && p.accounts[0] !== a) {
        p.accounts = [a, ...p.accounts.filter((x) => x !== a)]
        changed.push(origin)
      }
    }
    if (changed.length) await this.save()
    return changed
  }

  async touch(origin: string) {
    const p = this.data[origin]
    if (p) p.lastUsed = this.now()
  }

  async revoke(origin: string) {
    if (!this.data[origin]) return false
    delete this.data[origin]
    await this.save()
    return true
  }

  /** removes an account from every site (account removed or hidden) */
  async forgetAccount(address: string) {
    const a = getAddress(address)
    for (const [origin, p] of Object.entries(this.data)) {
      p.accounts = p.accounts.filter((x) => x !== a)
      if (!p.accounts.length) delete this.data[origin]
    }
    await this.save()
  }

  list() {
    return Object.entries(this.data)
      .map(([origin, p]) => ({ origin, ...p }))
      .sort((a, b) => b.lastUsed - a.lastUsed)
  }
}
