/**
 * The extension's side of the Sotto Connect dApp tier (wallet-core connectDappTier.ts): what the wallet itself knows about
 * a site and a token. Pure over its deps, unit-tested without Chrome.
 *
 * A token is "verified" only by ADDRESS, against the list built into this wallet. Its symbol is whatever the contract
 * says, so for any other token the window shows the full address and a warning.
 *
 * The record of a third-party spend (DappBook) is an entry of the Activity list in the encrypted state, written before
 * the proof is handed to the relayer and bound to the account that pays.
 */
import type { Address } from 'viem'
import type { ConnectDapps, DappBook, DappSpend } from '@sotto/wallet-core/connect'
import { catalogFor } from '@sotto/wallet-core/tokenCatalog'
import { assessOrigin, type PhishingLists } from './security'
import type { NetworkConfig } from '../shared/networks'

export interface DappsDeps {
  lists(): Promise<PhishingLists>
  /** built-in networks only */
  network(chainId: number): NetworkConfig | undefined
  /** symbol and decimals from the contract; must fail when the decimals cannot be read */
  erc20(chainId: number, token: Address): Promise<{ symbol: string; decimals: number }>
  address(): { address: string; link: string }
  seesAccount(origin: string): boolean
  book(): DappBook
}

// ------------------------------------------------------------------ Activity (this device only, in the encrypted state)

export interface ActivityItem {
  at: number
  kind: string
  title: string
  detail?: string
  amount?: string
  status: 'pending' | 'confirmed' | 'failed'
  private?: boolean
  hash?: string
  account: number
  /** a third-party site's payment or swap: what the chain look-up and the repeat warning need (never sent to a page) */
  dapp?: Pick<DappSpend, 'id' | 'origin' | 'what' | 'chainId' | 'amount' | 'key' | 'unclear' | 'txs'>
}

const ACTIVITY_MAX = 200
/** newest first; an open third-party spend is never dropped: it is the only trace of money that may have moved */
const capped = (list: ActivityItem[]) => list.filter((x, i) => i < ACTIVITY_MAX || (x.dapp && x.status === 'pending'))
export const addActivity = (list: unknown[] | undefined, x: ActivityItem) => capped([x, ...((list ?? []) as ActivityItem[])])

/** what the popup shows: the selected account's entries */
export const activityView = (s: { activity?: unknown[]; selected: number }): Omit<ActivityItem, 'dapp'>[] =>
  ((s.activity ?? []) as ActivityItem[]).filter((x) => x.account === s.selected).slice(0, 100).map(({ dapp: _, ...x }) => x)

interface Ring { state: { activity?: unknown[]; selected: number }; update(fn: (s: { activity?: unknown[] }) => void): Promise<void> }

/** the book of one wallet (`ring`: that wallet itself, not "the selected one") and of its account that is selected now */
export function dappBook(ring: Ring): DappBook {
  const account = ring.state.selected
  return {
    list: () => structuredClone((ring.state.activity ?? []) as ActivityItem[]).flatMap((x) =>
      (x.dapp ? [{ ...x.dapp, at: x.at, status: x.status, ...(x.hash ? { hash: x.hash } : {}), mine: x.account === account }] : [])),
    async save(x) {
      const { at, status, hash, ...dapp } = structuredClone(x)
      const host = new URL(x.origin).host
      const item: ActivityItem = {
        at, kind: x.what === 'payment' ? 'send' : 'swap', title: x.what === 'payment' ? `Payment on ${host}` : `Swap on ${host}`,
        ...(status === 'pending' ? { detail: 'Outcome not known yet: it may still go through. Check your private balance' } : {}),
        amount: `-${x.amount}`, status, private: true, ...(hash ? { hash } : {}), account, dapp,
      }
      await ring.update((s) => {
        const list = (s.activity ?? []) as ActivityItem[]
        s.activity = list.some((y) => y.dapp?.id === x.id) ? list.map((y) => (y.dapp?.id === x.id ? item : y)) : addActivity(list, item)
      })
    },
  }
}

export function dappsBackend(d: DappsDeps): ConnectDapps {
  const read = new Map<string, { symbol: string; decimals: number }>()
  const known = (chainId: number) => {
    const n = d.network(chainId)
    if (!n) return []
    return [...n.tokens, ...catalogFor(chainId, n.private?.deployment)].filter((t) => t.address !== 'native')
  }
  return {
    blocked: async (origin) => assessOrigin(origin, await d.lists()).findings.some((f) => f.code === 'BLOCKLIST'),
    async token(chainId, token) {
      const k = known(chainId).find((t) => t.address.toLowerCase() === token.toLowerCase())
      if (k) return { symbol: k.symbol, decimals: k.decimals, verified: true }
      const key = `${chainId}:${token.toLowerCase()}`
      let x = read.get(key)
      if (!x) {
        x = await d.erc20(chainId, token) // a failure is not remembered
        if (read.size >= 500) read.clear()
        read.set(key, x)
      }
      return { ...x, verified: false }
    },
    knownSymbols: (chainId) => [...new Set(['USDC', 'HYPE', 'WHYPE', 'USDT', 'USDT0', 'USDH', 'USD', ...known(chainId).map((t) => t.symbol)])],
    address: d.address,
    seesAccount: d.seesAccount,
    book: d.book,
  }
}
