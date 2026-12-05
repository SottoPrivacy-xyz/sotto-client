/**
 * Public phishing lists, downloaded whole and checked locally. Downloading the full list (instead of asking a server
 * "is this site bad?") means no one learns which sites you visit. Sources: MetaMask eth-phishing-detect and
 * ScamSniffer domains (via the client library's `loadPhishingLists`), plus ScamSniffer's drainer address list.
 * Refreshed every 6 hours; cached in chrome.storage.local (public data, no user information).
 */
import { loadPhishingLists } from '@sotto/client'
import type { KV } from './storage'
import { emptyLists, type PhishingLists } from './security'
import { STORE } from '../shared/constants'

export const SCAM_ADDRESSES_URL = 'https://raw.githubusercontent.com/scamsniffer/scam-database/main/blacklist/address.json'
export const REFRESH_MS = 6 * 3600_000

interface Cached {
  blocked: string // newline-joined: much faster to store and parse than a 400k-element JSON array
  allowed: string
  addresses: string
  loadedAt: number
}

const split = (s: string) => new Set(s ? s.split('\n') : [])

export class PhishingService {
  private lists: PhishingLists | null = null
  private loading: Promise<PhishingLists> | null = null
  private refreshing: Promise<void> | null = null

  constructor(private readonly kv: KV, private readonly fetchImpl: typeof fetch = (...a) => fetch(...a)) {}

  /** lists in memory, else from the cache; never waits for the network (a refresh starts in the background) */
  async get(): Promise<PhishingLists> {
    if (this.lists) return this.lists
    this.loading ??= (async () => {
      const c = await this.kv.get<Cached>(STORE.phishing)
      const l: PhishingLists = c
        ? { blocked: split(c.blocked), allowed: split(c.allowed), addresses: split(c.addresses), loadedAt: c.loadedAt }
        : emptyLists()
      this.lists = l
      if (!c || Date.now() - c.loadedAt > REFRESH_MS) void this.refresh()
      return l
    })()
    return this.loading
  }

  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const [domains, addresses] = await Promise.all([
          loadPhishingLists(this.fetchImpl),
          this.fetchImpl(SCAM_ADDRESSES_URL).then((r) => (r.ok ? (r.json() as Promise<string[]>) : [])).catch(() => [] as string[]),
        ])
        if (!domains.blocked.size && !addresses.length) return // offline: keep whatever we had
        const loadedAt = Date.now()
        const l: PhishingLists = {
          blocked: domains.blocked, allowed: domains.allowed,
          addresses: new Set(addresses.map((a) => String(a).toLowerCase())), loadedAt,
        }
        this.lists = l
        await this.kv.set(STORE.phishing, {
          blocked: [...l.blocked].join('\n'), allowed: [...l.allowed].join('\n'), addresses: [...l.addresses].join('\n'), loadedAt,
        } satisfies Cached)
      } finally {
        this.refreshing = null
      }
    })()
    return this.refreshing
  }
}
