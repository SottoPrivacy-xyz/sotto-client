/**
 * Meme terminal data (/meme page): New / Trending / Graduated lists, holder distribution (bubble-map input) and
 * early-buyer ("bundle") analysis for any token.
 *
 * Sources: Montra's public API for lists and token stats, the Elysium explorer's Etherscan-compatible API for
 * holders and first transfers. The indexer serves all of it with caching (`/v1/memes…`); these functions are the
 * same logic and also work in the browser if the sources allow it.
 */
import { getAddress, type Address } from 'viem'
import { MONTRA } from './montra'
import { MONTRA_QUOTE_TOKENS } from './montraRoutes'

export const EXPLORER_API = 'https://elysium.kinetiq.xyz/api'
/** Uniswap v4 PoolManager on Elysium: holds the liquidity of every Montra launch */
export const POOL_MANAGER = '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1' as const
const DEAD = ['0x000000000000000000000000000000000000dead', '0x0000000000000000000000000000000000000000']

/** quote tokens with a two-hop route (WHYPE -Ramses v3-> quote -Montra-> launch), see montraRoutes.ts */
const TWO_HOP_QUOTES = Object.values(MONTRA_QUOTE_TOKENS).map((a) => a.toLowerCase())

export type MemeList = 'new' | 'trending' | 'graduated'

export interface MemeToken {
  address: Address
  name: string
  symbol: string
  imageUrl: string | null
  creator: Address | null
  quoteSymbol: string
  /** HYPE-, KNTQ- and MONTRA-quoted launches can be traded privately (the latter two through montraRoutes.ts) */
  privateBuy: boolean
  priceUsd: number | null
  marketCapUsd: number | null
  volume24hUsd: number | null
  volume1hUsd: number | null
  change24hPct: number | null
  holders: number
  traders1h: number
  swaps: number
  launchedAt: number // ms
  lastTradeAt: number | null // ms
  /** Montra pool fee in % (anti-snipe can be higher right after launch) */
  feePct: number
  stage: 'new' | 'graduated' | string
  /** progress to graduation, 0-100 */
  progressPct: number
  liquiditySealed: boolean
  trend: number | null
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v))

export function normalizeMontraToken(t: any): MemeToken {
  return {
    address: getAddress(t.address),
    name: String(t.name ?? ''),
    symbol: String(t.symbol ?? ''),
    imageUrl: t.imageUrl ?? null,
    creator: t.creator ? getAddress(t.creator) : null,
    quoteSymbol: t.quote?.symbol ?? '?',
    privateBuy: t.quote?.native === true || TWO_HOP_QUOTES.includes(String(t.quote?.address ?? '').toLowerCase()),
    priceUsd: num(t.priceUsd),
    marketCapUsd: num(t.marketCapUsd),
    volume24hUsd: num(t.volume24hUsd),
    volume1hUsd: num(t.volume1hUsd),
    change24hPct: num(t.change24hPct),
    holders: Number(t.holders ?? 0),
    traders1h: Number(t.traders1h ?? 0),
    swaps: Number(t.swaps ?? 0),
    launchedAt: Number(t.launchedAt ?? 0),
    lastTradeAt: num(t.lastTradeAt),
    feePct: Number(t.totalFeePips ?? 0) / 10_000,
    stage: String(t.graduation?.stage ?? 'new'),
    progressPct: Number(t.graduation?.progressBps ?? 0) / 100,
    liquiditySealed: t.liquiditySealed === true,
    trend: num(t.trend),
  }
}

/** One page of a Montra list (24 per page) */
export async function memeList(list: MemeList, page = 1, o: { api?: string; fetch?: typeof fetch } = {}) {
  const f = o.fetch ?? fetch
  const r = await f(`${o.api ?? MONTRA.api}/api/tokens?sort=${list}&page=${page}`)
  if (!r.ok) throw new Error(`montra ${r.status}`)
  const j = (await r.json()) as { tokens: any[]; total: number; page: number; pages: number }
  return { tokens: j.tokens.map(normalizeMontraToken), total: j.total, page: j.page, pages: j.pages }
}

/** Montra details for one token (null if Montra does not know it) */
export async function memeDetails(token: Address, o: { api?: string; fetch?: typeof fetch } = {}) {
  const f = o.fetch ?? fetch
  const r = await f(`${o.api ?? MONTRA.api}/api/tokens/${token.toLowerCase()}`)
  if (!r.ok) return null
  const t = (await r.json()) as any
  return {
    ...normalizeMontraToken(t),
    supply: BigInt(t.supply ?? 0),
    burned: BigInt(t.burned ?? 0),
    launchBlock: num(t.launchBlock),
    buys: num(t.stats?.buys),
    sells: num(t.stats?.sells),
    description: (t.description as string) ?? '',
  }
}

// ------------------------------------------------------------------ holders + early buyers (explorer API)

/**
 * `fn` over `items` with at most `limit` calls in flight, results in input order. The meme detail page made up to
 * ~75 explorer / RPC calls one after another (40-57 s on a cold load, live 2026-12-01); bounded parallelism keeps the
 * explorer and RPC load the same per token but cuts the wall time to a few round trips.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i)
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return out
}
/** in-flight calls per meme lookup step (explorer API + RPC) */
export const MEME_LOOKUP_CONCURRENCY = 6

export type HolderLabel = 'liquidity' | 'burn' | 'creator' | 'lethe' | 'contract' | 'wallet'

export interface Holder {
  address: Address
  balance: bigint
  pct: number // of total supply
  label: HolderLabel
}

async function explorer(params: Record<string, string>, o: { explorer?: string; fetch?: typeof fetch }) {
  const f = o.fetch ?? fetch
  const q = new URLSearchParams(params).toString()
  const r = await f(`${o.explorer ?? EXPLORER_API}?${q}`)
  if (!r.ok) throw new Error(`explorer ${r.status}`)
  const j = (await r.json()) as { status: string; message: string; result: any }
  if (j.status !== '1') {
    if (/no (token|transactions|records)/i.test(String(j.message) + String(j.result))) return []
    throw new Error(`explorer: ${typeof j.result === 'string' ? j.result : j.message}`)
  }
  return j.result as any[]
}

/** Top holders with labels: the liquidity pool, burn addresses, the creator, Sotto pools, other contracts */
export async function topHolders(
  token: Address, supply: bigint,
  o: { top?: number; creator?: Address | null; sottoPools?: string[]; isContract?: (a: Address) => Promise<boolean>; explorer?: string; fetch?: typeof fetch } = {},
): Promise<Holder[]> {
  const rows = await explorer({ module: 'token', action: 'tokenholderlist', contractaddress: token, page: '1', offset: String(o.top ?? 25) }, o)
  const pools = new Set((o.sottoPools ?? []).map((x) => x.toLowerCase()))
  const out: Holder[] = await mapLimit(rows, MEME_LOOKUP_CONCURRENCY, async (r: any) => {
    const a = getAddress(r.TokenHolderAddress)
    const lower = a.toLowerCase()
    const balance = BigInt(r.TokenHolderQuantity)
    let label: HolderLabel = 'wallet'
    if (lower === POOL_MANAGER) label = 'liquidity'
    else if (DEAD.includes(lower)) label = 'burn'
    else if (o.creator && lower === o.creator.toLowerCase()) label = 'creator'
    else if (pools.has(lower)) label = 'lethe'
    else if (o.isContract && (await o.isContract(a).catch(() => false))) label = 'contract'
    return { address: a, balance, pct: supply > 0n ? Number((balance * 1_000_000n) / supply) / 10_000 : 0, label }
  })
  return out.sort((x, y) => (x.balance > y.balance ? -1 : x.balance < y.balance ? 1 : 0))
}

export interface EarlyBuyer { address: Address; bought: bigint; block: number; secondsAfterLaunch: number }

/**
 * Wallets that bought from the pool in the first `windowSeconds` after launch (snipers / bundled launches).
 * Uses the first `maxTransfers` transfers of the token, oldest first.
 */
export async function earlyBuyers(token: Address, o: { windowSeconds?: number; maxTransfers?: number; explorer?: string; fetch?: typeof fetch } = {}) {
  const rows = await explorer({ module: 'account', action: 'tokentx', contractaddress: token, page: '1', offset: String(o.maxTransfers ?? 200), sort: 'asc' }, o)
  if (!rows.length) return { launchTime: null as number | null, launchBlock: null as number | null, buyers: [] as EarlyBuyer[] }
  const launchTime = Number(rows[0].timeStamp)
  const launchBlock = Number(rows[0].blockNumber)
  const window = o.windowSeconds ?? 60
  const byAddr = new Map<string, EarlyBuyer>()
  for (const r of rows) {
    const dt = Number(r.timeStamp) - launchTime
    if (dt > window) break
    if (r.from.toLowerCase() !== POOL_MANAGER) continue // a buy = tokens leaving the pool
    const to = r.to.toLowerCase()
    if (to === POOL_MANAGER || DEAD.includes(to)) continue
    const prev = byAddr.get(to)
    if (prev) prev.bought += BigInt(r.value)
    else byAddr.set(to, { address: getAddress(r.to), bought: BigInt(r.value), block: Number(r.blockNumber), secondsAfterLaunch: dt })
  }
  return { launchTime, launchBlock, buyers: [...byAddr.values()] }
}

// ------------------------------------------------------------------ bubble-map links (who funded whom)

/** Arbitrum-style bridge alias: a deposit from L1 address A arrives from A + 0x1111…1111 */
const ALIAS_OFFSET = 0x1111000000000000000000000000000000001111n
const unalias = (a: Address) => getAddress(`0x${((BigInt(a) - ALIAS_OFFSET + (1n << 160n)) % (1n << 160n)).toString(16).padStart(40, '0')}`)

export interface FundingLink { address: Address; funder: Address | null; kind: 'direct' | 'self-bridged' | 'unknown'; time: number | null }
export interface HolderCluster { funder: Address; members: Address[]; pct: number }

/** First incoming HYPE transfer of `address` (its funding source) */
export async function fundingSource(address: Address, o: { explorer?: string; fetch?: typeof fetch } = {}): Promise<FundingLink> {
  const rows = await explorer({ module: 'account', action: 'txlist', address, page: '1', offset: '25', sort: 'asc' }, o)
  const first = rows.find((r) => r.to?.toLowerCase() === address.toLowerCase() && BigInt(r.value ?? 0) > 0n && r.isError !== '1')
  if (!first) return { address, funder: null, kind: 'unknown', time: null }
  const from = getAddress(first.from)
  // bridged from the same wallet on the other chain: no link to anyone
  const kind = unalias(from) === getAddress(address) ? 'self-bridged' : 'direct'
  return { address, funder: kind === 'self-bridged' ? getAddress(address) : from, kind, time: Number(first.timeStamp) }
}

/**
 * Links between top holders for the bubble map: each wallet's funding source, clusters of wallets funded by the same
 * address (bundles split over many wallets), and wallets funded by another holder. Busy funders (exchanges, bridges,
 * distributors: nonce above `hubNonce`) are not treated as a common owner.
 */
export async function holderLinks(
  holders: { address: Address; pct: number; label: HolderLabel }[],
  o: { explorer?: string; fetch?: typeof fetch; nonceOf?: (a: Address) => Promise<number>; hubNonce?: number; cache?: Map<string, FundingLink> } = {},
) {
  const wallets = holders.filter((h) => h.label === 'wallet' || h.label === 'creator')
  const links: FundingLink[] = await mapLimit(wallets, MEME_LOOKUP_CONCURRENCY, async (h) => {
    const k = h.address.toLowerCase()
    let l = o.cache?.get(k)
    if (!l) {
      l = await fundingSource(h.address, o).catch(() => ({ address: h.address, funder: null, kind: 'unknown' as const, time: null }))
      if (l.kind !== 'unknown') o.cache?.set(k, l) // funding history never changes
    }
    return l
  })
  const hubs = new Set<string>()
  if (o.nonceOf) {
    const nonceOf = o.nonceOf
    const funders = [...new Set(links.filter((l) => l.kind === 'direct').map((l) => l.funder!.toLowerCase()))]
    const nonces = await mapLimit(funders, MEME_LOOKUP_CONCURRENCY, (f) => nonceOf(getAddress(f)).catch(() => 0))
    funders.forEach((f, i) => { if (nonces[i] > (o.hubNonce ?? 500)) hubs.add(f) })
  }
  const pctOf = new Map(holders.map((h) => [h.address.toLowerCase(), h.pct]))
  const groups = new Map<string, Address[]>()
  for (const l of links) {
    if (l.kind !== 'direct' || hubs.has(l.funder!.toLowerCase())) continue
    const g = groups.get(l.funder!.toLowerCase()) ?? []
    g.push(l.address)
    groups.set(l.funder!.toLowerCase(), g)
  }
  const clusters: HolderCluster[] = []
  for (const [funder, members] of groups) {
    const funderIsHolder = pctOf.has(funder)
    if (members.length < 2 && !funderIsHolder) continue
    const all = funderIsHolder ? [getAddress(funder), ...members] : members
    clusters.push({ funder: getAddress(funder), members: all, pct: round2(all.reduce((s, a) => s + (pctOf.get(a.toLowerCase()) ?? 0), 0)) })
  }
  clusters.sort((a, b) => b.pct - a.pct)
  return { links, clusters, hubs: [...hubs].map((h) => getAddress(h)) }
}

export interface MemeRisk {
  token: Address
  supply: string
  topHolders: (Omit<Holder, 'balance'> & { balance: string })[]
  /** share of supply held by the 10 largest wallets (liquidity, burn and Sotto pools excluded) */
  top10WalletsPct: number
  creatorPct: number
  earlyBuyers: { count: number; boughtPct: number; stillHeldPct: number; windowSeconds: number }
  /** bubble-map links (only when requested with `links: true`) */
  links?: Awaited<ReturnType<typeof holderLinks>>
  flags: { code: 'CONCENTRATED' | 'BUNDLED' | 'CREATOR_HOLDS' | 'SNIPED' | 'CLUSTER'; message: string }[]
}

/** Bubble-map + bundle summary for the terminal */
export async function memeRisk(
  token: Address, supply: bigint,
  o: {
    creator?: Address | null; sottoPools?: string[]; isContract?: (a: Address) => Promise<boolean>; balanceOf?: (holder: Address) => Promise<bigint>
    windowSeconds?: number; explorer?: string; fetch?: typeof fetch
    links?: boolean; nonceOf?: (a: Address) => Promise<number>; linkCache?: Map<string, FundingLink>
  } = {},
): Promise<MemeRisk> {
  const windowSeconds = o.windowSeconds ?? 60
  const [holders, early] = await Promise.all([topHolders(token, supply, { ...o, top: 25 }), earlyBuyers(token, { ...o, windowSeconds })])
  const wallets = holders.filter((h) => h.label === 'wallet' || h.label === 'creator' || h.label === 'contract')
  const top10WalletsPct = round2(wallets.slice(0, 10).reduce((s, h) => s + h.pct, 0))
  const creatorPct = round2(holders.filter((h) => h.label === 'creator').reduce((s, h) => s + h.pct, 0))
  const pct = (x: bigint) => (supply > 0n ? Number((x * 1_000_000n) / supply) / 10_000 : 0)
  const boughtPct = round2(early.buyers.reduce((s, b) => s + pct(b.bought), 0))
  // what early buyers still hold of what they bought early: min(current balance, early buy) per wallet;
  // the balance comes from the holder list, or one balanceOf call when the wallet is not in it
  const held = await mapLimit(early.buyers, MEME_LOOKUP_CONCURRENCY, async (b) => {
    const h = holders.find((x) => x.address === b.address)
    const bal = h ? h.balance : o.balanceOf ? await o.balanceOf(b.address).catch(() => 0n) : 0n
    return bal < b.bought ? bal : b.bought
  })
  const stillHeld = held.reduce((a, x) => a + x, 0n)
  const stillHeldPct = round2(pct(stillHeld))
  const flags: MemeRisk['flags'] = []
  if (top10WalletsPct > 30) flags.push({ code: 'CONCENTRATED', message: `Top 10 wallets hold ${top10WalletsPct}% of the supply` })
  if (stillHeldPct > 15) flags.push({ code: 'BUNDLED', message: `Wallets that bought in the first ${windowSeconds}s still hold ${stillHeldPct}%` })
  else if (early.buyers.length >= 5 && boughtPct > 15) flags.push({ code: 'SNIPED', message: `${early.buyers.length} wallets bought ${boughtPct}% in the first ${windowSeconds}s` })
  if (creatorPct > 5) flags.push({ code: 'CREATOR_HOLDS', message: `The creator holds ${creatorPct}%` })
  let links: MemeRisk['links']
  if (o.links) {
    links = await holderLinks(holders, { explorer: o.explorer, fetch: o.fetch, nonceOf: o.nonceOf, cache: o.linkCache })
    const big = links.clusters.find((c) => c.pct > 10)
    if (big) flags.push({ code: 'CLUSTER', message: `${big.members.length} top wallets funded by the same address hold ${big.pct}%` })
  }
  return {
    token, supply: supply.toString(),
    topHolders: holders.map((h) => ({ ...h, balance: h.balance.toString() })),
    top10WalletsPct, creatorPct,
    earlyBuyers: { count: early.buyers.length, boughtPct, stillHeldPct, windowSeconds },
    links,
    flags,
  }
}

const round2 = (x: number) => Math.round(x * 100) / 100
