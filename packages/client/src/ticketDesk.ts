/**
 * Ticket desk: keeps a stock of pre-proved trade tickets for a SottoVaultWallet and executes them at click time.
 * The pure pieces (ticket data, orders, inventory plan, health) live in tickets.ts; this file is
 * the stateful part: proving in the background, the encrypted ticket store, and the click path.
 *
 *   await w.provisionTickets()                 // background (timer / extension alarm): one proof per call
 *   await w.buyFast(MEME, 10n ** 17n)          // 0.1 WHYPE: a ready ticket -> sign + relay, no proof at click
 *   await w.sellFast(MEME, 10_000)             // sell 100% of a position through its sell ticket
 *
 * Click path latency = route quote + local signing (~ms) + relayer + inclusion. With watchToken(token) the route quote
 * and router calldata come from the wallet's background QuoteBook (fresh entry, at most 10 s old) and the click
 * only signs and relays; a ticket whose last order failed always re-quotes. Without a usable ticket the wallet
 * falls back to the normal private swap (proof at click), so a click never fails just because the stock is empty.
 */
import { getAddress, isAddressEqual, keccak256, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import type { SottoKeys } from './keys'
import type { Note } from './note'
import { buildVaultTree } from './tree'
import type { MerkleTree } from 'fixed-merkle-tree'
import { buildVaultTransaction, ZERO_ADDRESS, type VaultArtifacts, type VaultExtData, type VaultProofArgs } from './vaultTx'
import { isRelayerCooldown, type IndexerClient, type RelayerClient, type SubmitAnswer, type VaultKind } from './clients'
import { loadJson, saveJson, type KVStore } from './scheduler'
import { isRelayGuardError } from './relayGuard'
import { roundExitAmount } from './privacy'
import type { Route, RouteExecution } from './uniswap'
import type { OpLike } from './timeline'
import type { PrebuiltExecution, QuoteBookEntry, QuoteKey } from './quoteBook'
import {
  TICKET_SIZES, DEFAULT_TICKETS_PER_SIZE, SELL_FRACTIONS_BPS, TICKET_DEFAULTS,
  ticketKeysFromNonce, ticketKeysOf, randomTicketNonce, ticketAdapterAbi, encodeTicketData, ticketIdOf, quantizeExpiry, buildTicketOrder, signTicketOrder, ticketDomain,
  ticketOutputCiphertext, minOutFromQuote, buyTicketTx, sellTicketTx, ticketHealth, selectTicket,
  planTicketInventory, planSellTickets, readyToProve, reservedCommitments, decodeTicketData,
  type TicketRecord, type ChainView, type TicketPolicy,
} from './tickets'

const treeAbi = parseAbi([
  'function nextIndex() view returns (uint32)',
  'function rootCount() view returns (uint64)',
  'function rootSeq(bytes32) view returns (uint256)',
  'function rootHistorySize() view returns (uint32)',
])

const STORE_KEY = 'tickets/v1'
/** a split output not seen as an unspent note after this long is forgotten (the split failed, or it was spent) */
const SPLIT_UNSEEN_MS = 10 * 60_000
/** a split output reservation ends after this long even if no ticket was proved on it (the soft hold is lifted) */
const SPLIT_MAX_HOLD_MS = 7 * 24 * 3600_000
/** TicketSwap events of this many recent blocks are checked for ticket ids before proving (one unfiltered getLogs) */
const SEEN_BLOCKS = 1_999n
const SEEN_TTL_MS = 10 * 60_000
const hex32 = (x: bigint) => ('0x' + x.toString(16).padStart(64, '0')) as Hex

export interface TicketDeskOptions {
  /** ready buy tickets per standard size (default DEFAULT_TICKETS_PER_SIZE: 2 x 0.1, 2 x 0.5, 2 x 1, 1 x 5 WHYPE) */
  targets?: Record<string, number>
  sizes?: readonly bigint[]
  /** sell tickets proved for every position (default 100% and 50%) */
  sellFractionsBps?: readonly number[]
  /**
   * privacy rule: prove on a root at least this many vault inserts after the newest
   * input note (a sell ticket proved right after its buy would link the two; a buy ticket proved right after the split
   * that made its note would share the split's root). Applies to buy and sell tickets, plus a random extra of up to
   * the same number of inserts per note (privacy audit #7). Default 30; tests use 0.
   */
  minInsertsBeforeProve?: number
  /** default slippage for ticket orders (basis points) */
  slippageBps?: number
  /** tokens that are not "positions" (no sell tickets): default WHYPE and USDC */
  baseTokens?: Address[]
}

/** what the desk uses of the wallet's QuoteBook (quoteBook.ts) */
export interface TicketQuoteSource {
  get(tokenIn: Address, tokenOut: Address, amountIn: bigint, adapter: 'ticket' | 'swap'): QuoteBookEntry | undefined
  prebuilt(entry: QuoteBookEntry | undefined, route: Route, minOut: bigint, slippageBps: number, minLeftSec?: number): PrebuiltExecution | undefined
  watch(entries: QuoteKey[]): unknown
  unwatch(entries?: QuoteKey[]): unknown
}

/** options of a ticket click (buy / sell) */
export interface TicketClickOptions {
  slippageBps?: number
  /** routes quoted by the caller (ignored for a ticket that failed before: it always re-quotes) */
  routes?: Route[]
  /** the action's timeline (timeline.ts) */
  op?: OpLike
  /**
   * sells: the commitments of the token's notes the wallet holds NOW. A sell ticket is a share of the position it was
   * proved for; when the position has other notes (a buy landed since), that ticket would sell only the old part, so
   * it is not used (final mainnet run 2026-12-02: a site "sell all" through a ticket sold 1,300 of a 633,000 position)
   */
  position?: (string | bigint)[]
  /** the least the order accepts, whatever the slippage (the number shown to the user) */
  minOut?: bigint
  /** buys: tickets proved with a higher relayer fee are not used */
  maxFee?: bigint
}

/** what the desk needs from its wallet (closures over the wallet's internals) */
export interface TicketDeskHost {
  keys: SottoKeys
  client: PublicClient
  chainId: number
  vault: Address
  whype: Address
  adapter?: Address
  relayer: RelayerClient
  indexer: IndexerClient
  artifacts: VaultArtifacts
  store: KVStore
  allNotes(): Promise<{ notes: Note[]; leaves: bigint[] }>
  /** the vault tree of exactly these leaves (the wallet's incremental tree; default: built from the leaves) */
  tree?(leaves: bigint[]): MerkleTree
  fee(token: Address, kind: VaultKind): Promise<bigint>
  /** submit, wait for inclusion, mark the inputs spent and insert the new leaves (throws unless it succeeded) */
  relaySubmit(submit: () => Promise<SubmitAnswer>, commitments: bigint[], nullifiers: Hex[], op?: OpLike, proof?: { nullifiers: Hex[]; commitments: Hex[]; order?: Hex }): Promise<Hex>
  /**
   * private self-transfer of `note` into [first, rest] (fee from a gas note or from the rest). It may return the
   * commitment of the `first` output: the desk then keeps that note reserved for its future ticket (see reserved()).
   */
  splitNote(note: Note, first: bigint): Promise<Hex | { hash: Hex; first?: bigint }>
  routes(tokenIn: Address, tokenOut: Address, amountIn: bigint, adapter: Address): Promise<Route[]>
  execution(route: Route, minOut: bigint, adapter: Address, deadline: bigint, slippageBps: number): Promise<RouteExecution>
  progress(p: { stage: 'ticket'; action: string; detail?: string }): void
  /** background quotes (the wallet's QuoteBook): the click takes routes + pre-built calldata from here when fresh */
  quotes?: TicketQuoteSource
}

export interface TicketTrade {
  hash: Hex
  ticket: Hex
  route: Route
  /** what the ticket unshielded (buy: the standard size in WHYPE; sell: the position amount sold) */
  amountIn: bigint
}

/** a note the desk split off for a future buy ticket (waiting for the insert rule before it can be proved) */
export interface SplitReservation {
  /** lower-case 0x commitment of the split's first output */
  commitment: string
  /** its amount (ticket size + fee), decimal string */
  amount: string
  /** unix ms of the split */
  at: number
}

export class TicketDesk {
  private tickets: TicketRecord[] = []
  private splits: SplitReservation[] = []
  private loaded?: Promise<void>
  /** per-process salt of the random extra wait per note (see minInsertsBeforeProve) */
  private readonly jitterSalt = randomTicketNonce()
  private seen?: { at: number; ids: Set<string> }
  private window?: number
  private busy = false

  constructor(private readonly h: TicketDeskHost, private readonly o: TicketDeskOptions = {}) {}

  /** true when the deployment has a ticket adapter */
  get available() {
    return !!this.h.adapter
  }

  load(): Promise<void> {
    return (this.loaded ??= (async () => {
      const raw = await loadJson<{ tickets: any[]; splits?: SplitReservation[] }>(this.h.store, STORE_KEY, { tickets: [] })
      this.tickets = raw.tickets.map(revive)
      this.splits = Array.isArray(raw.splits) ? raw.splits.filter((x) => typeof x?.commitment === 'string' && Number.isFinite(x.at)) : []
      // legacy v1 tickets (counter-derived keys, privacy audit #1): another install of the same seed may hold the same
      // order key / note key, so they are never executed; upkeep drops them and re-proves with random nonces
      for (const t of this.tickets) if (!t.nonce && (t.status === 'ready' || t.status === 'submitted')) t.status = 'dead'
    })())
  }

  private save() {
    const p = saveJson(this.h.store, STORE_KEY, { v: 2, tickets: this.tickets, splits: this.splits })
    void this.syncWatch() // the book follows the stock (sizes with a ready ticket, sell ticket amounts)
    return p
  }

  /** tickets in the store (ready, submitted, used and dead ones until they are cleaned up) */
  async list(): Promise<TicketRecord[]> {
    await this.load()
    return this.tickets.map((t) => ({ ...t }))
  }

  /**
   * commitments (lower-case hex) other spends should leave alone: notes backing ready tickets, and notes the desk split
   * off for a ticket that cannot be proved yet (the insert rule makes it wait; spending it would restart the wait).
   * The split reservations live in the wallet's encrypted store (they survive reloads). Another device of the same
   * seed does not see them: it only avoids such notes by their size (ticketSizedNote, see SottoVaultWallet's pick).
   */
  reserved(): Set<string> {
    const r = reservedCommitments(this.tickets)
    for (const x of this.splits) r.add(x.commitment)
    return r
  }

  /** the split outputs held for future tickets (for a UI / tests) */
  splitReservations(): SplitReservation[] {
    return this.splits.map((x) => ({ ...x }))
  }

  /**
   * ready tickets per kind / size, with their health right now. `coolingUntil` (unix ms): the last order failed, the
   * ticket rests until then (show it as "cooling down", not as ready).
   */
  async stock(): Promise<{ kind: 'buy' | 'sell'; tokenIn: Address; amount: bigint; sellFractionBps?: number; health: string; coolingUntil?: number }[]> {
    await this.load()
    const v = await this.view(2_000)
    const now = Date.now()
    return this.tickets
      .filter((t) => t.status === 'ready')
      .map((t) => ({
        kind: t.kind, tokenIn: t.tokenIn, amount: t.amount, sellFractionBps: t.sellFractionBps, health: ticketHealth(t, v, this.policy()),
        ...((t.coolingUntil ?? 0) > now ? { coolingUntil: t.coolingUntil } : {}),
      }))
  }

  private adapter(): Address {
    if (!this.h.adapter) throw new Error('this deployment has no ticket adapter')
    return this.h.adapter
  }

  private policy(): Partial<TicketPolicy> {
    return { rootWindow: this.window ?? TICKET_DEFAULTS.rootWindow }
  }

  private tree?: { at: number; nextIndex: number; rootCount: number }

  /**
   * Chain view for ticket health. `maxAgeMs` > 0 reuses tree counters read within that time (the click path: no RPC
   * round trip; a few roots of staleness are covered by the ticket's safety margin of 40 roots).
   */
  private async view(maxAgeMs = 0): Promise<ChainView> {
    if (!this.tree || Date.now() - this.tree.at > maxAgeMs || !this.window) await this.refreshTree()
    const nulls = this.tickets.filter((t) => t.status === 'ready').flatMap((t) => t.inputNullifiers)
    const spent = this.h.indexer.spentLocal(this.h.vault, nulls)
    return {
      nextIndex: this.tree!.nextIndex,
      rootCount: this.tree!.rootCount,
      nowSec: Math.floor(Date.now() / 1000),
      spentNullifiers: new Set(nulls.filter((_, i) => spent[i]).map((n) => n.toLowerCase())),
    }
  }

  private async refreshTree() {
    const read = (functionName: 'nextIndex' | 'rootCount' | 'rootHistorySize') =>
      this.h.client.readContract({ address: this.h.vault, abi: treeAbi, functionName }) as Promise<bigint | number>
    const [nextIndex, rootCount, w] = await Promise.all([read('nextIndex'), read('rootCount'), this.window ? this.window : read('rootHistorySize')])
    this.window = Number(w)
    this.tree = { at: Date.now(), nextIndex: Number(nextIndex), rootCount: Number(rootCount) }
  }

  /**
   * Keep the click path free of network reads: call when a trade screen opens and every ~1-2 s while it is open
   * (loads the store and refreshes the tree counters).
   */
  async warm(): Promise<void> {
    // keep-alive connection to the relayer (TLS / TCP ready before the click)
    const relayer = (this.h.relayer as Partial<RelayerClient>).warm?.()
    if (!this.available) return void (await relayer)
    await this.load()
    await Promise.all([this.refreshTree(), relayer])
  }

  // ---------------------------------------------------------------- background quotes for the click path

  private watchTokens = new Set<Address>()
  private watchedKeys = new Map<string, QuoteKey>()

  /**
   * Keep background quotes (the wallet's QuoteBook) for trading `token` with its tickets: WHYPE -> token for the size
   * of every ready buy ticket and token -> WHYPE for the amount of every ready sell ticket of the token (the selected
   * size without a ticket is covered by the quick trade's prepared swap). Kept in sync as tickets are proved / used. Call when the token's trade screen opens, unwatchToken when it
   * closes. Without a quote book (host.quotes) it does nothing.
   */
  async watchToken(token: Address): Promise<void> {
    this.watchTokens.add(getAddress(token))
    await this.load()
    await this.syncWatch()
  }

  unwatchToken(token: Address) {
    this.watchTokens.delete(getAddress(token))
    void this.syncWatch()
  }

  /** the QuoteBook entries trading `token` needs right now (see watchToken) */
  watchSizes(token: Address): QuoteKey[] {
    const t = getAddress(token)
    const whype = getAddress(this.h.whype)
    const ready = this.tickets.filter((x) => x.status === 'ready' && x.nonce)
    // only sizes a READY buy ticket can trade: the no-ticket path of the selected size is the quick trade's prepared
    // swap (quickTrade.ts), which watches its own quote. Watching every configured size made one open token panel
    // re-quote ~6 entries every few seconds and run into the quote proxy's per-client limit (mainnet: "no route").
    const sizes = new Set<bigint>()
    for (const x of ready) if (x.kind === 'buy') sizes.add(x.amount)
    const out: QuoteKey[] = []
    for (const size of [...sizes].sort((a, b) => (a < b ? -1 : 1))) {
      if (this.available) out.push({ tokenIn: whype, tokenOut: t, amountIn: size, adapter: 'ticket' })
    }
    if (this.available) {
      const sells = new Set<bigint>()
      for (const x of ready) if (x.kind === 'sell' && isAddressEqual(x.tokenIn, t)) sells.add(x.amount)
      for (const a of sells) out.push({ tokenIn: t, tokenOut: whype, amountIn: a, adapter: 'ticket' })
    }
    return out
  }

  private syncWatch(): Promise<void> {
    const q = this.h.quotes
    if (!q) return Promise.resolve()
    const key = (k: QuoteKey) => `${k.tokenIn}:${k.tokenOut}:${k.amountIn}:${k.adapter ?? 'swap'}`
    const want = new Map<string, QuoteKey>()
    for (const t of this.watchTokens) for (const k of this.watchSizes(t)) want.set(key(k), k)
    const gone = [...this.watchedKeys].filter(([k]) => !want.has(k)).map(([, v]) => v)
    const added = [...want].filter(([k]) => !this.watchedKeys.has(k)).map(([, v]) => v)
    this.watchedKeys = want
    if (gone.length) q.unwatch(gone)
    return added.length ? Promise.resolve(q.watch(added)).then(() => {}, () => {}) : Promise.resolve()
  }

  // ---------------------------------------------------------------- background

  /**
   * One round of upkeep: drop dead tickets, re-prove old ones, prove missing buy tickets, split a big note when no
   * note fits, prove sell tickets for positions. At most `maxProofs` proofs (default 1) and one split per call, so
   * it can run on a timer without hogging the CPU. Returns what it did.
   */
  async provision(o: { maxProofs?: number } = {}): Promise<string[]> {
    if (!this.available || this.busy) return []
    this.busy = true
    try {
      return await this.provisionOnce(o.maxProofs ?? 1)
    } catch (e) {
      // a ticket fee above the wallet's cap (or an untrusted relayer): no ticket is proved with it, upkeep waits
      if (isRelayGuardError(e)) return [`skipped: ${e.message}`]
      throw e
    } finally {
      this.busy = false
    }
  }

  private async provisionOnce(maxProofs: number): Promise<string[]> {
    await this.load()
    const done: string[] = []
    const { notes, leaves } = await this.h.allNotes()
    const v = await this.view()
    const pol = this.policy()
    const unspent = new Set(notes.map((n) => hex32(n.commitment).toLowerCase()))
    // a ticket whose input notes are gone (used, or spent normally) is dead; old used/dead records are removed
    for (const t of this.tickets) {
      if (t.status === 'ready' && t.inputCommitments.some((c) => !unspent.has(c.toLowerCase()))) t.status = 'dead'
      if (t.status === 'submitted' && (t.holdUntil ?? 0) < Date.now() - 600_000) t.status = 'dead'
    }
    this.tickets = this.tickets.filter((t) => t.status === 'ready' || t.status === 'submitted')
    // split reservations end when a ticket was proved on the note (the ticket holds it now), when the note is gone
    // (spent: by another device, or after the hold) or after the maximum hold
    const inTickets = reservedCommitments(this.tickets)
    const now = Date.now()
    this.splits = this.splits.filter((x) =>
      !inTickets.has(x.commitment) && now - x.at < SPLIT_MAX_HOLD_MS && (unspent.has(x.commitment) || now - x.at < SPLIT_UNSEEN_MS))
    const whype = this.h.whype
    const byCommit = new Map(notes.map((n) => [hex32(n.commitment).toLowerCase(), n]))
    const ticketFee = await this.h.fee(whype, 'ticket')
    let proofs = 0

    // 1. buy tickets (the desk's own split outputs are free for it: they are meant for these tickets)
    const reserved = reservedCommitments(this.tickets)
    const wNotes = notes.filter((n) => n.token && isAddressEqual(n.token as Address, whype) && !reserved.has(hex32(n.commitment).toLowerCase()))
    // a small WHYPE note (below the smallest ticket size) is the gas note of normal transfers: never a ticket. Without
    // one, at least one free note stays untouched instead.
    const sizes = this.o.sizes ?? TICKET_SIZES
    const minSize = sizes.reduce((m, x) => (x < m ? x : m), sizes[0])
    const gasNote = [...wNotes].sort((a, b) => (a.amount < b.amount ? -1 : 1)).find((n) => n.amount >= ticketFee && n.amount < minSize)
    const free = wNotes.filter((n) => n !== gasNote).map((n) => ({ commitment: hex32(n.commitment), amount: n.amount }))
    const actions = planTicketInventory({
      tickets: this.tickets, freeWhype: free, feeOf: () => ticketFee, view: v, policy: pol,
      targets: this.o.targets ?? DEFAULT_TICKETS_PER_SIZE, sizes, keepFreeNotes: gasNote ? 0 : 1,
    })
    for (const a of actions) {
      if (a.type === 'drop') {
        this.tickets = this.tickets.filter((t) => t.id !== a.id)
        done.push(`drop ${a.reason}`)
      } else if (a.type === 'reprove' || a.type === 'prove') {
        if (proofs >= maxProofs) continue
        const old = a.type === 'reprove' ? this.tickets.find((t) => t.id === a.id) : undefined
        const note = byCommit.get((old ? old.inputCommitments[0] : a.type === 'prove' ? a.note : '').toLowerCase())
        const size = old ? old.amount : a.type === 'prove' ? a.size : 0n
        if (!note) continue
        // root-age rule for buy tickets too: not on a root right after the note appeared (e.g. its split)
        if (a.type === 'prove' && !this.oldEnough(note)) {
          done.push('wait: buy ticket note too recent')
          continue
        }
        this.h.progress({ stage: 'ticket', action: a.type, detail: String(size) })
        const t = await this.proveBuy(note, size, ticketFee, leaves)
        if (old) this.tickets = this.tickets.filter((x) => x.id !== old.id)
        this.tickets.push(t)
        await this.save()
        proofs++
        done.push(`${a.type} buy ${size}`)
      } else if (a.type === 'split') {
        const note = byCommit.get(a.note.toLowerCase())
        if (!note) continue
        this.h.progress({ stage: 'ticket', action: 'split' })
        const r = await this.h.splitNote(note, a.outputs[0])
        // hold the new ticket note until a ticket is proved on it (persisted with the stock)
        if (typeof r === 'object' && r?.first !== undefined) this.splits.push({ commitment: hex32(r.first).toLowerCase(), amount: a.outputs[0].toString(), at: Date.now() })
        done.push('split')
        await this.save()
        return done // notes changed: plan again next round
      }
    }
    await this.save()

    // 2. sell tickets for positions (tokens other than the base ones), one position at a time
    const base = (this.o.baseTokens ?? [whype]).map((x) => x.toLowerCase())
    const minInserts = this.o.minInsertsBeforeProve ?? 30
    const held = reservedCommitments(this.tickets)
    for (const x of this.splits) held.add(x.commitment) // never a split-off ticket note as a sell ticket's gas
    for (const pos of notes) {
      if (proofs >= maxProofs) break
      if (!pos.token || base.includes(pos.token.toLowerCase()) || pos.index === null) continue
      const key = hex32(pos.commitment).toLowerCase()
      if (this.tickets.some((t) => t.kind === 'sell' && t.positionCommitment?.toLowerCase() === key)) continue
      // vault transactions add 4 leaves per root: count inserts conservatively
      if (!readyToProve([pos.index], v.nextIndex, minInserts + this.jitter(pos.commitment, minInserts), 4)) continue
      const gas = notes
        .filter((n) => n.token && isAddressEqual(n.token as Address, whype) && n.amount >= ticketFee && !held.has(hex32(n.commitment).toLowerCase()) && n !== gasNote)
        .sort((a, b) => (a.amount < b.amount ? -1 : 1))[0]
      if (!gas) {
        done.push('sell: no spare WHYPE note for its gas (keep a little more private WHYPE)')
        break
      }
      for (const s of planSellTickets(pos.amount, this.o.sellFractionsBps ?? SELL_FRACTIONS_BPS, undefined, roundExitAmount)) {
        if (proofs >= maxProofs) break
        this.h.progress({ stage: 'ticket', action: 'prove', detail: `sell ${s.fractionBps / 100}%` })
        this.tickets.push(await this.proveSell(pos, s.amount, s.fractionBps, gas, ticketFee, leaves))
        await this.save()
        proofs++
        done.push(`prove sell ${s.fractionBps / 100}%`)
      }
      held.add(hex32(gas.commitment).toLowerCase())
    }
    return done
  }

  /** random extra inserts (0..max) a note waits before a ticket is proved on it, fixed per note in this process */
  private jitter(commitment: bigint, max: number): number {
    if (max <= 0) return 0
    return Number(BigInt(keccak256(`${this.jitterSalt}${hex32(commitment).slice(2)}` as Hex)) % BigInt(max + 1))
  }

  private oldEnough(note: Note): boolean {
    const min = this.o.minInsertsBeforeProve ?? 30
    if (!this.tree || note.index === null) return true
    return readyToProve([note.index], this.tree.nextIndex, min + this.jitter(note.commitment, min), 4)
  }

  /**
   * Ticket ids executed recently (TicketSwap events of the last SEEN_BLOCKS blocks, one getLogs on the adapter with
   * no topic filter, so the query names no ticket). Cached; an RPC failure yields an empty set (random 32-byte nonces
   * make a repeat practically impossible anyway: this is defence in depth).
   */
  private async seenOnChain(): Promise<Set<string>> {
    if (this.seen && Date.now() - this.seen.at < SEEN_TTL_MS) return this.seen.ids
    const ids = new Set<string>()
    try {
      const latest = await this.h.client.getBlockNumber()
      const logs = await this.h.client.getLogs({
        address: this.adapter(), event: ticketAdapterAbi.find((x) => x.type === 'event' && x.name === 'TicketSwap') as any,
        fromBlock: latest > SEEN_BLOCKS ? latest - SEEN_BLOCKS : 0n, toBlock: latest,
      })
      for (const l of logs as any[]) if (l.args?.ticket) ids.add(String(l.args.ticket).toLowerCase())
    } catch {}
    this.seen = { at: Date.now(), ids }
    return ids
  }

  /**
   * adapterData of a new ticket with a fresh random nonce (privacy audit #1): never a counter, and never an id this
   * wallet already holds or that was seen executed on chain.
   */
  private async newTicketData(tokenOut: Address) {
    const seen = await this.seenOnChain()
    const mine = new Set(this.tickets.map((t) => t.id.toLowerCase()))
    for (let i = 0; i < 8; i++) {
      const k = ticketKeysFromNonce(this.h.keys, randomTicketNonce())
      const adapterData = encodeTicketData({
        orderSigner: k.orderSigner, notePubkey: k.notePubkey, blinding: k.blinding, tokenOut,
        expiry: quantizeExpiry(Math.floor(Date.now() / 1000)),
      })
      const id = ticketIdOf(adapterData).toLowerCase()
      if (!seen.has(id) && !mine.has(id)) return { nonce: k.nonce, adapterData }
    }
    throw new Error('could not draw a fresh ticket nonce')
  }

  private async proveBuy(note: Note, size: bigint, fee: bigint, leaves: bigint[]): Promise<TicketRecord> {
    const adapter = this.adapter()
    const { nonce, adapterData } = await this.newTicketData(ZERO_ADDRESS)
    const tx = await buildVaultTransaction({
      tree: this.h.tree ? this.h.tree(leaves) : buildVaultTree(leaves), artifacts: this.h.artifacts,
      ...buyTicketTx({ keys: this.h.keys, whype: this.h.whype, adapter, input: note, size, fee, relayer: adapter, adapterData }),
    })
    return this.record(tx, { nonce, kind: 'buy', tokenIn: this.h.whype, amount: size, adapterData, inputs: [note], leaves })
  }

  private async proveSell(pos: Note, amount: bigint, fractionBps: number, gas: Note, gasFee: bigint, leaves: bigint[]): Promise<TicketRecord> {
    const adapter = this.adapter()
    const { nonce, adapterData } = await this.newTicketData(this.h.whype)
    const token = getAddress(pos.token as Address)
    const tx = await buildVaultTransaction({
      tree: this.h.tree ? this.h.tree(leaves) : buildVaultTree(leaves), artifacts: this.h.artifacts,
      ...sellTicketTx({ keys: this.h.keys, token, adapter, position: pos, amount, gasNote: gas, gasFee, relayer: adapter, adapterData }),
    })
    const r = await this.record(tx, { nonce, kind: 'sell', tokenIn: token, amount, adapterData, inputs: [pos, gas], leaves })
    return { ...r, sellFractionBps: fractionBps, positionCommitment: hex32(pos.commitment) }
  }

  private async record(
    tx: { args: VaultProofArgs; extData: VaultExtData },
    o: { nonce: Hex; kind: 'buy' | 'sell'; tokenIn: Address; amount: bigint; adapterData: Hex; inputs: Note[]; leaves: bigint[] },
  ): Promise<TicketRecord> {
    const rootSeq = Number(await this.h.client.readContract({ address: this.h.vault, abi: treeAbi, functionName: 'rootSeq', args: [tx.args.root] }))
    if (!rootSeq) throw new Error('the ticket was proved on a root the vault does not know')
    return {
      id: ticketIdOf(o.adapterData),
      index: -1,
      nonce: o.nonce,
      kind: o.kind,
      tokenIn: o.tokenIn,
      amount: o.amount,
      inputCommitments: o.inputs.map((n) => hex32(n.commitment)),
      inputNullifiers: o.inputs.map((n) => hex32(n.nullifier)),
      rootNextIndex: o.leaves.length,
      rootSeq,
      expiry: decodeTicketData(o.adapterData).expiry,
      status: 'ready',
      args: tx.args,
      extData: tx.extData,
    }
  }

  // ---------------------------------------------------------------- click path

  /** buy `tokenOut` with a ready buy ticket of exactly `size` WHYPE, or null when there is none */
  async buy(tokenOut: Address, size: bigint, o: TicketClickOptions = {}): Promise<TicketTrade | null> {
    if (!this.available) return null
    await this.load()
    const v = await this.view(2_000)
    const now = Date.now()
    const t = selectTicket(this.tickets.filter((x) => (x.holdUntil ?? 0) <= now && (o.maxFee === undefined || x.extData.fee + x.extData.gasFee <= o.maxFee)), { kind: 'buy', amount: size }, v, this.policy())
    if (!t) return null
    o.op?.mark('ticket-selected')
    return this.execute(t, getAddress(tokenOut), o)
  }

  /** sell through a ready sell ticket of `token` (`fractionBps` of one position), or null when there is none */
  async sell(token: Address, fractionBps = 10_000, o: TicketClickOptions = {}): Promise<TicketTrade | null> {
    if (!this.available) return null
    await this.load()
    const v = await this.view(2_000)
    const now = Date.now()
    const covers = (x: TicketRecord) => {
      if (!o.position) return true
      const ins = new Set(x.inputCommitments.map((c) => BigInt(c)))
      return o.position.every((c) => ins.has(BigInt(c)))
    }
    const t = selectTicket(
      this.tickets.filter((x) => (x.holdUntil ?? 0) <= now && isAddressEqual(x.tokenIn, token) && covers(x)),
      { kind: 'sell', sellFractionBps: fractionBps }, v, this.policy(),
    )
    if (!t) return null
    o.op?.mark('ticket-selected')
    return this.execute(t, this.h.whype, o)
  }

  private async execute(t: TicketRecord, tokenOut: Address, o: TicketClickOptions): Promise<TicketTrade> {
    const adapter = this.adapter()
    const slip = o.slippageBps ?? this.o.slippageBps ?? 300
    // after a failed order: always a fresh quote (new route, new minOut), never the caller's or the book's possibly
    // stale one. Otherwise: the caller's routes, else the background quote book when its entry is fresh, else quote now.
    const cooling = t.coolingUntil !== undefined
    let routes = cooling ? undefined : o.routes
    let entry: QuoteBookEntry | undefined
    if (!routes && !cooling) {
      entry = this.h.quotes?.get(t.tokenIn, tokenOut, t.amount, 'ticket')
      routes = entry?.routes
    }
    routes ??= await this.h.routes(t.tokenIn, tokenOut, t.amount, adapter)
    o.op?.mark('quote-ready')
    const route = routes[0]
    if (!route) throw new Error('no route for this pair')
    if (!t.nonce) throw new Error('legacy ticket: not executed (re-proved with a random nonce)')
    const k = ticketKeysOf(this.h.keys, t)
    const own = minOutFromQuote(route.amountOut, slip)
    if (o.minOut !== undefined && route.amountOut < o.minOut) throw Object.assign(new Error('slippage: the price is below the minimum shown'), { code: 'BEYOND_LEVEL' })
    const minOut = o.minOut !== undefined && o.minOut > own ? o.minOut : own
    const nowSec = Math.floor(Date.now() / 1000)
    // calldata the book pre-built for exactly this route / minOut, with at least 30 s of router deadline left
    const pre = entry ? this.h.quotes!.prebuilt(entry, route, own, slip, 30) : undefined
    const exec = pre?.exec ?? (await this.h.execution(route, minOut, adapter, BigInt(nowSec + 120), slip))
    o.op?.mark('exec-ready')
    const order = buildTicketOrder({ ticket: t.id, exec, tokenOut, minOut, encryptedOutput: ticketOutputCiphertext(this.h.keys, k, tokenOut), nowSec })
    const signature = await signTicketOrder(k.orderKey, ticketDomain(this.h.chainId, adapter), order)
    o.op?.mark('signed')
    if (o.op) o.op.quotedOut = route.amountOut
    // one order per ticket at a time: until this order's deadline has passed, the ticket is not offered again
    t.status = 'submitted'
    t.holdUntil = Number(order.deadline) * 1000 + 2_000
    await this.save()
    try {
      const r = this.h.relayer as Partial<RelayerClient> & Pick<RelayerClient, 'submitTicket'>
      const hash = await this.h.relaySubmit(
        // streamed: the relayer answers once sent and again at inclusion on the same connection (older: plain JSON)
        () => (r.submitTicketStream ? r.submitTicketStream(t.args, t.extData, order, signature, ...(o.op?.answerMs ? [{ timeoutMs: o.op.answerMs }] : [])) : r.submitTicket(t.args, t.extData, order, signature)),
        t.inputCommitments.map((c) => BigInt(c)),
        t.inputNullifiers,
        o.op,
        // every order of a ticket has the same proof: its output tells which of them was executed
        { nullifiers: [...t.args.inputNullifiers], commitments: [...t.args.outputCommitments], order: keccak256(order.encryptedOutput) },
      )
      t.status = 'used'
      delete t.coolingUntil
      // it is done: a store that cannot be written does not turn it into a failure
      await this.save().catch(() => {})
      return { hash, ticket: t.id, route, amountIn: t.amount }
    } catch (e) {
      t.status = 'ready' // still valid on chain (a failed order reverts as a whole); held until the deadline passed
      // a refusal of its notes (NOTES_COOLDOWN) or an on-chain revert: rest until the relayer takes the notes again
      // (no click-retry loop against a refusal); the next attempt re-quotes
      const until = isRelayerCooldown(e)
        ? e.retryAfter * 1000
        : /\breverted\b/i.test((e as Error)?.message ?? '') ? Date.now() + TICKET_DEFAULTS.revertCooldownSec * 1000 : 0
      if (until > 0) {
        t.coolingUntil = Math.max(t.coolingUntil ?? 0, until)
        t.holdUntil = Math.max(t.holdUntil ?? 0, t.coolingUntil)
        this.h.progress({ stage: 'ticket', action: 'cooling', detail: new Date(t.coolingUntil).toISOString() })
      }
      await this.save().catch(() => {})
      throw e
    }
  }
}

/** TicketRecord from JSON (bigints were stored as strings) */
function revive(t: any): TicketRecord {
  const b = (x: unknown) => BigInt(x as string)
  return {
    ...t,
    amount: b(t.amount),
    expiry: b(t.expiry),
    args: { ...t.args, publicAmount: b(t.args.publicAmount) },
    extData: { ...t.extData, extAmount: b(t.extData.extAmount), fee: b(t.extData.fee), gasFee: b(t.extData.gasFee) },
  }
}
