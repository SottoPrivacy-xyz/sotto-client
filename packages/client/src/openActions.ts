/**
 * What this wallet's actions handed to the relayer and is not known to be over: each of these transactions may still land,
 * whatever the relayer answered. A transaction is put on record BEFORE it is handed over, so a crash, a closed client or a
 * lost answer does not lose it. The same action again excludes what is on record, so that the chain accepts at most one.
 *
 * Several clients (tabs) can share the record. An action looks at it when it begins and again right before its hand-over. In
 * between another client may have made the same one and be done with it, so what went through stays on record for a while
 * (`done`), and every end has a number. When those numbers show that an end was forgotten since the first look, the action is
 * not handed over either: however long it took, it never goes out on an old look.
 *
 * Kept on the device (encrypted store). Every change reads, changes and writes the record under one lock per store and account
 * (storeMutex). An entry goes only when it is known how it ended. When there is no room left, nothing new is handed over.
 */
import { randomBytes, bytesToHex } from '@noble/hashes/utils'
import { getAddress, type Address, type Hex } from 'viem'
import { saveJson, type KVStore } from './scheduler'
import { noAnswer, within, withStoreLock } from './storeMutex'

const KEY = 'openActions'
/** transactions on record, in one entry and in all of them (about 100 bytes each) */
export const OPEN_LIMITS = { entry: 2_000, all: 4_000 }
/** what went through is kept so long, and so many of them. An action that began before one was forgotten is not handed over */
export const DONE_LIMITS = { ms: 3_600_000, count: 50 }
/** two equal calls at the same time are two actions. One that still runs after this time counts as open for the next */
const PARALLEL_MS = 60_000
/** the same action within this time after one that failed is taken for its second try: it counts from the first one's start */
const RETRY_MS = 120_000
/** how long a read or write of the record may take, and the wait for another one, each */
export const STORE_WAIT = { ms: 10_000 }

/** what makes two actions the same */
export interface ActionId {
  kind: 'send' | 'withdraw' | 'swap' | 'adapter'
  token: Address
  /** the recipient, the token bought, or the adapter */
  with: string
  /** the amount asked for, also as it was rounded */
  amounts: bigint[]
  /** a sale of a share of the position (basis points): the same share is the same sale, whatever the position is by then */
  share?: number
}

/** one transaction that was handed to the relayer, or is about to be */
export interface OpenProof {
  nullifiers: Hex[]
  /** its first output: enough to tell whether it landed */
  commitments: Hex[]
  /** a ticket: the order that came with the proof (SpendFingerprints.order) */
  order?: Hex
  refused?: boolean
  /** its action ended well, on the relayer's word alone: no news when it turns out to be on chain */
  told?: boolean
  /** unix ms */
  at: number
}

export interface OpenAction {
  id: string
  kind: ActionId['kind']
  token: Address
  with: string
  amounts: string[]
  share?: number
  open: OpenProof[]
  /** withdrawals: the indexes of the one-time addresses they would pay */
  fresh?: number[]
}

type Same = Pick<OpenAction, 'kind' | 'token' | 'with' | 'amounts' | 'share'>
/** the end of an action that went through, or whose earlier try did. `by`: the client that knows */
type Done = Same & { seq: number; at: number; by: string }
interface State {
  /** the number of the last end */
  seq: number
  open: OpenAction[]
  done: Done[]
  /** client -> the last of its ends that `done` does not have any more */
  gone: Record<string, { seq: number; at: number }>
}
/** what an action knows: the ends up to this number, and that none later than `since` (unix ms) can be one it waited for */
interface Look {
  seq: number
  since: number
}

/** 'told': it landed, and its own action said so */
export type ProofEnd = 'landed' | 'told' | 'dead' | 'open'
/** what became of each transaction of these entries */
type Ended = (xs: readonly OpenAction[]) => Promise<ProofEnd[][]>
type Fingerprints = { nullifiers: readonly Hex[]; commitments?: readonly Hex[]; order?: Hex }
/** one proof, or one order of a ticket's proof */
export const proofKey = (p: Fingerprints) => `${p.commitments?.[0] ?? p.nullifiers.join()}:${p.order ?? ''}`.toLowerCase()

/** public amounts are rounded with a random pick of at most 3 % and can have a fee taken off: near enough is the same */
const near = (a: bigint, b: bigint) => (a < b ? a : b) * 100n >= (a < b ? b : a) * 97n
const same = (x: Same, id: ActionId) =>
  x.kind === id.kind && x.token === getAddress(id.token) && x.with === id.with.toLowerCase() &&
  ((id.share !== undefined && x.share === id.share) || x.amounts.some((a) => id.amounts.some((b) => (id.kind === 'send' ? BigInt(a) === b : near(BigInt(a), b)))))
const named = (id: ActionId): Same => ({ kind: id.kind, token: getAddress(id.token), with: id.with.toLowerCase(), amounts: id.amounts.map(String), ...(id.share !== undefined ? { share: id.share } : {}) })
const conflict = (a: Fingerprints, b: Fingerprints) => a.nullifiers.some((n) => b.nullifiers.some((m) => m.toLowerCase() === n.toLowerCase()))
const count = (list: readonly OpenAction[]) => list.reduce((s, x) => s + x.open.length, 0)

/** a list that is full still takes another try of something on it */
const roomFor = (repeat: boolean) => OPEN_LIMITS.all + (repeat ? OPEN_LIMITS.entry : 0)

/** the error of an action whose store cannot be used before anything was handed over */
export const unusable = (cause: unknown) => {
  if ((cause as { code?: unknown })?.code === 'RECORD_DAMAGED') return cause as Error
  const waited = (cause as { waited?: unknown })?.waited === true
  return Object.assign(new Error(`the device store ${waited ? 'does not answer' : 'cannot be read or written'}, so the transaction could not be put on record: nothing was sent`), { code: 'NOT_RECORDED', cause, ...(waited ? { retryable: false } : {}) })
}
/** never repeated by itself: the user has to look first */
const elsewhere = () =>
  Object.assign(new Error('the same action was made in another tab or client at the same time, or may have been: this one was not sent. Check the balance, and do it again only if you want another one'), { code: 'MADE_ELSEWHERE', retryable: false })
const damaged = (newer: boolean, cause?: unknown) =>
  Object.assign(new Error(newer
    ? 'the record of open transactions on this device was written by a newer version: nothing was sent. Update this one'
    : 'the record of open transactions on this device is damaged: nothing was sent, because an earlier payment can still land. Check which of your last payments arrived before you start a new record'), { code: 'RECORD_DAMAGED', retryable: false, newer, cause })
const full = (one: boolean) =>
  Object.assign(new Error(one
    ? 'nothing was sent: this action was tried too often, and each try can still land as long as its notes are unspent. Merge your notes or make another transaction first'
    : 'nothing was sent: too many earlier transactions can still land, because their notes are unspent. Try one of them again, or merge your notes, first'), { code: 'TOO_MANY_OPEN' })

// tries of one action mostly spend the same notes: those are stored once
type Packed = Omit<OpenAction, 'open'> & { sets: Hex[][]; tries: [set: number, commitment: Hex, at: number, flags: number, order?: Hex][] }
function pack(x: OpenAction): Packed {
  const { open, ...rest } = x
  const at = new Map<string, number>()
  const sets: Hex[][] = []
  const tries = open.map((p): Packed['tries'][number] => {
    const k = p.nullifiers.join()
    let i = at.get(k)
    if (i === undefined) at.set(k, (i = sets.push(p.nullifiers) - 1))
    const t = [i, p.commitments[0], p.at, (p.refused ? 1 : 0) + (p.told ? 2 : 0)] as const
    return p.order ? [...t, p.order] : [...t]
  })
  return { ...rest, sets, tries }
}
const unpack = ({ sets, tries, ...rest }: Packed): OpenAction => ({
  ...rest,
  open: tries.map(([i, c, at, flags, order]) => ({ nullifiers: sets[i], commitments: [c], at, ...(flags & 1 ? { refused: true } : {}), ...(flags & 2 ? { told: true } : {}), ...(order ? { order } : {}) })),
})

const isText = (x: unknown): x is string => typeof x === 'string'
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const isSame = (x: any) => isText(x?.kind) && isText(x.token) && isText(x.with) && Array.isArray(x.amounts) && x.amounts.every((a: unknown) => isText(a) && /^\d+$/.test(a))
const isPacked = (x: any) =>
  isSame(x) && isText(x.id) && Array.isArray(x.sets) && x.sets.every((n: unknown) => Array.isArray(n) && n.every(isText)) &&
  Array.isArray(x.tries) && x.tries.every((t: unknown) => Array.isArray(t) && Array.isArray(x.sets[t[0]]) && isText(t[1]) && isNumber(t[2]))
const isEnd = (x: any) => isNumber(x?.seq) && isNumber(x.at)

/** anything that is not a whole record of this format is an error: what it does not show could be paid a second time */
function parse(text: string | null): State {
  if (text === null) return { seq: 0, open: [], done: [], gone: {} }
  let x: any
  try {
    x = JSON.parse(text)
  } catch (e) {
    throw damaged(false, e)
  }
  if (Array.isArray(x) && !x.length) return parse(null)
  if (x?.v > 2) throw damaged(true)
  if (x?.v !== 2 || !isNumber(x.seq) || !Array.isArray(x.open) || !x.open.every(isPacked) || !Array.isArray(x.done) || !x.done.every((d: any) => isSame(d) && isEnd(d) && isText(d.by)) || typeof x.gone !== 'object' || !x.gone || !Object.values(x.gone).every(isEnd)) throw damaged(false)
  return { seq: x.seq, open: x.open.map(unpack), done: x.done, gone: x.gone }
}

/** one more action went through; the oldest ends are only remembered as "there was one" */
function addDone(s: State, x: Same, by: string, at = Date.now()): void {
  s.done.push({ kind: x.kind, token: x.token, with: x.with, amounts: x.amounts, ...(x.share !== undefined ? { share: x.share } : {}), seq: ++s.seq, at, by })
  while (s.done.length > DONE_LIMITS.count || (s.done[0] && at - s.done[0].at > DONE_LIMITS.ms)) {
    const d = s.done.shift()!
    s.gone[d.by] = { seq: d.seq, at: d.at }
  }
  // many clients one after the other: the oldest of them become one
  for (const [k, v] of Object.entries(s.gone).filter(([k]) => k !== ANYBODY).sort(([, a], [, b]) => b.seq - a.seq).slice(8)) {
    if (v.seq > (s.gone[ANYBODY]?.seq ?? 0)) s.gone[ANYBODY] = v
    delete s.gone[k]
  }
}
const ANYBODY = '*'

export class OpenActions {
  /** this client among those that share the record */
  readonly me = bytesToHex(randomBytes(6))
  /** entries of calls of this wallet object that still run and repeat nothing -> when they began */
  private readonly running = new Map<string, number>()
  /**
   * How actions of this client ended, as changes of the record that the store does not have yet. A write that fails must not lose
   * one: without the entry and without the line that it went through, a slow second tab would do the same again. So the next
   * change makes them too. Until then the entry is still in the store, where other tabs find it
   */
  private owed: ((s: State) => void)[] = []
  /** actions of this client that failed: the next same one may be their second try. `entry`: what they left on record */
  private failed: (Look & { id: Same; until: number; entry?: string })[] = []
  private readonly lock: string

  /** `scope`: the same for every wallet object of this account, on every tab */
  constructor(private readonly store: KVStore, scope: string) {
    this.lock = `sotto-open-${scope}${store.id ? `-${store.id}` : ''}`
  }

  /** read every time: another tab of the wallet may have had the first try */
  async state(): Promise<State> {
    const s = await this.stored()
    // what ended here is no longer open. The numbers stay those of the store: other tabs count on from them
    const now = structuredClone(s)
    for (const f of this.owed) f(now)
    return { ...s, open: now.open }
  }

  private async stored(): Promise<State> {
    return parse(await this.store.get(KEY).catch((e) => {
      throw (e as { code?: unknown })?.code === 'VALUE_DAMAGED' ? damaged(false, e) : e
    }))
  }

  async list(): Promise<OpenAction[]> {
    return (await this.state()).open
  }

  private save(s: State) {
    return saveJson(this.store, KEY, { v: 2, seq: s.seq, open: s.open.map(pack), done: s.done, gone: s.gone })
  }

  /**
   * `fn` changes the record and nobody else does meanwhile. `durable`: it survives a crash once this resolves. `undo`: done
   * instead when the store was so slow that the caller has given up
   */
  change(fn: (s: State) => void, o: { durable?: boolean; undo?: (s: State) => void } = {}): Promise<void> {
    return withStoreLock(this.lock, async (late) => {
      const owed = [...this.owed]
      const s = await this.stored()
      if (late()) return
      for (const f of owed) f(s)
      fn(s)
      await this.save(s)
      if (o.durable) await this.store.flush?.()
      this.owed = this.owed.filter((f) => !owed.includes(f))
      if (!late() || !o.undo) return
      o.undo(s)
      await this.save(s)
    }, STORE_WAIT.ms, STORE_WAIT.ms)
  }

  /** a change that must not get lost, see `owed`. Never throws */
  async owe(fn: (s: State) => void): Promise<void> {
    this.owed.push(fn)
    await this.change(() => {}).catch(() => {})
  }

  /**
   * The earlier tries of this action, the latest first. All of them have a note in common, which the next try spends; one
   * without it (a near amount between two that are not near each other) is left out, because it could not be excluded too
   */
  private tries(list: OpenAction[], id: ActionId): { tried: OpenAction[]; seen: Set<string> } {
    const like = list.filter((x) => same(x, id))
    let common: Set<string> | undefined
    const tried = like.filter((x) => !(Date.now() - (this.running.get(x.id) ?? 0) < PARALLEL_MS)).reverse().filter((x) => {
      const next = x.open.reduce<Set<string> | undefined>((s, p) => new Set(p.nullifiers.map((n) => n.toLowerCase()).filter((n) => !s || s.has(n))), common)
      if (common && !next?.size) return false
      common = next
      return true
    })
    return { tried, seen: new Set(like.map((x) => x.id)) }
  }

  /**
   * Did another client make the same action since `look`, or could it have? Its own ends do not count: two equal calls at the
   * same time in one client are two actions
   */
  overtaken(s: State, id: ActionId, look: Look): boolean {
    // (an end in the future: the clock was set back since, so it says nothing)
    const later = (x: { seq: number; at: number }) => x.seq > look.seq || (x.at > look.since && x.at <= Date.now())
    return s.seq < look.seq || s.done.some((d) => d.by !== this.me && later(d) && same(d, id)) || Object.entries(s.gone).some(([by, x]) => by !== this.me && later(x))
  }

  /** what an earlier call of this action knew, when this one may be its second try */
  private lookOf(s: State, id: ActionId, since: number): Look {
    const mine = this.failed.filter((x) => same(x.id, id))
    this.failed = this.failed.filter((x) => x.until > Date.now() && !mine.includes(x))
    // what it left is still on record: nobody went on with it
    const first = mine.filter((x) => x.until > Date.now() && !s.open.some((y) => y.id === x.entry))
    return { seq: Math.min(s.seq, ...first.map((x) => x.seq)), since: Math.min(since, ...first.map((x) => x.since)) }
  }

  /** `entry`: what the failed action left on record */
  failedOne(id: ActionId, look: Look, entry?: string) {
    this.failed = [...this.failed, { ...look, id: named(id), until: entry ? Infinity : Date.now() + RETRY_MS, ...(entry ? { entry } : {}) }].slice(-1_000)
  }

  /**
   * An action begins. `since`: when the user asked for it (unix ms). `ended`: what became of these entries, asked only when
   * there are too many. Throws NOT_RECORDED, RECORD_DAMAGED, TOO_MANY_OPEN or MADE_ELSEWHERE before anything is made
   */
  async begin(opId: string, id: ActionId, ended: Ended, since = Date.now()): Promise<ActionRecord> {
    const read = async () => {
      const s = await within(this.state(), STORE_WAIT.ms)
      return { s, ...this.tries(s.open, id) }
    }
    let now: Awaited<ReturnType<typeof read>>
    try {
      now = await read()
      if (count(now.s.open) >= OPEN_LIMITS.all || count(now.tried) >= OPEN_LIMITS.entry) {
        await this.prune(now.s.open, ended, id)
        now = await read()
      }
    } catch (e) {
      throw unusable(e)
    }
    const { s, tried, seen } = now
    const look = this.lookOf(s, id, since)
    if (this.overtaken(s, id, look)) throw elsewhere()
    const tooMany = count(tried) >= OPEN_LIMITS.entry
    if (tooMany || count(s.open) >= roomFor(tried.length > 0)) {
      this.failedOne(id, look)
      throw full(tooMany)
    }
    if (!tried.length) this.running.set(opId, Date.now())
    return new ActionRecord(opId, id, tried, seen, look, this, this.running)
  }

  /**
   * What is known to be over goes: first what can never land, then the oldest that landed, as many as needed. One that is the
   * same as `id` stays: that action is about to report it
   */
  private async prune(list: OpenAction[], ended: Ended, id: ActionId) {
    const how = await ended(list)
    const ends = new Map(list.flatMap((x, i) => x.open.map((p, k) => [`${x.id}/${proofKey(p)}`, how[i][k]] as const)))
    await this.change((s) => {
      const landed: OpenAction[] = []
      s.open = s.open.flatMap((x) => {
        const endOf = (p: OpenProof) => ends.get(`${x.id}/${proofKey(p)}`) ?? 'open'
        if (x.open.some((p) => endOf(p) === 'told')) return []
        // the tries of one action exclude each other
        const it = x.open.filter((p) => endOf(p) === 'landed').slice(0, 1)
        const open = it.length ? it : x.open.filter((p) => endOf(p) !== 'dead')
        if (!open.length) return []
        const y = { ...x, open }
        if (it.length && !same(x, id)) landed.push(y)
        return [y]
      })
      for (const x of landed) {
        if (count(s.open) < OPEN_LIMITS.all) break
        s.open = s.open.filter((y) => y !== x)
        addDone(s, x, this.me)
      }
    })
  }

  /** the own RPC has the receipt of a transaction with these nullifiers: whatever spends one of them is over */
  async confirmed(nullifiers: readonly Hex[], proof: Fingerprints): Promise<void> {
    const mine = proofKey(proof)
    if (!(await this.list()).some((x) => x.open.some((p) => p.told && proofKey(p) === mine))) return
    await this.change((s) => {
      s.open = s.open.filter((x) => !x.open.some((p) => p.told && proofKey(p) === mine) || !x.open.every((p) => conflict(p, { nullifiers })))
    })
  }

  /**
   * Start a new record in place of one that cannot be read. What the old one knew is lost: an earlier payment in it may still
   * land next to the next one, so the user has to check first. False: the record is fine and stays
   */
  async reset(): Promise<boolean> {
    return withStoreLock(this.lock, async (late) => {
      try {
        await this.state()
        return false
      } catch (e) {
        if ((e as { code?: unknown }).code !== 'RECORD_DAMAGED' || (e as { newer?: unknown }).newer) throw e
      }
      if (late()) throw noAnswer()
      // higher than every number before: what began with the old record is not handed over
      const end = { seq: Date.now(), at: Date.now() }
      await this.save({ seq: end.seq, open: [], done: [], gone: { [ANYBODY]: end } })
      await this.store.flush?.()
      return true
    }, STORE_WAIT.ms, STORE_WAIT.ms)
  }
}

/** the record of one running action */
export class ActionRecord {
  /** proofs this action knows of: found at its start, or its own */
  private readonly known = new Set<string>()
  private wrote = false

  constructor(
    private readonly opId: string, private readonly id: ActionId, readonly tried: readonly OpenAction[], private readonly seen: ReadonlySet<string>,
    private readonly look: Look, private readonly all: OpenActions, private readonly running: Map<string, number>,
  ) {
    for (const x of tried) for (const p of x.open) this.known.add(proofKey(p))
  }

  /** another client went on with the same action, or is done with it, since this one looked */
  private elsewhere(s: State): boolean {
    return this.all.overtaken(s, this.id, this.look) || s.open.some((x) => x.id !== this.opId && same(x, this.id) && !this.seen.has(x.id) && !this.running.has(x.id))
  }

  /** this action failed before it handed anything over: the error to report when another client made the same one */
  async madeElsewhere(): Promise<Error | undefined> {
    try {
      return this.elsewhere(await within(this.all.state(), STORE_WAIT.ms)) ? elsewhere() : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Put a proof on record, BEFORE it is handed over: resolves once that survives a crash, throws when it is not on record.
   * `open`: what may still land of the proofs this action knows of
   */
  async add(proof: Fingerprints, open: readonly Fingerprints[], fresh?: number): Promise<void> {
    const alive = new Set(open.map(proofKey))
    const refuse: { e?: Error } = {}
    try {
      await this.all.change((s) => {
        const stop = (e: Error) => {
          refuse.e = e
          throw e
        }
        if (this.elsewhere(s)) stop(elsewhere())
        // the entries it repeats, then the one it wrote instead of them
        const ids = this.wrote ? [this.opId] : this.tried.map((x) => x.id)
        const mine = s.open.filter((x) => ids.includes(x.id))
        const others = s.open.filter((x) => !ids.includes(x.id))
        // an entry that is gone: fine when its end is no news (it was reported as done before this action began, or is dead)
        const missing = this.wrote ? mine.length === 0 : this.tried.some((x) => !mine.some((y) => y.id === x.id) && !x.open.every((p) => p.told || !alive.has(proofKey(p))))
        if (missing) stop(elsewhere())
        const kept = mine.flatMap((x) => x.open).filter((p) => alive.has(proofKey(p)) || !this.known.has(proofKey(p)))
        if (!kept.every((p) => conflict(p, proof))) stop(elsewhere())
        if (kept.length >= OPEN_LIMITS.entry) stop(full(true))
        if (count(others) + kept.length >= roomFor(kept.length > 0)) stop(full(false))
        const me = named(this.id)
        const share = me.share ?? mine.find((x) => x.share !== undefined)?.share
        const spares = [...new Set([...mine.flatMap((x) => x.fresh ?? []), ...(fresh !== undefined ? [fresh] : [])])]
        s.open = [...others, {
          ...me, id: this.opId,
          // what is open may be of a slightly different amount: it counts for that one too
          amounts: [...new Set([...mine.flatMap((x) => x.amounts), ...me.amounts])],
          ...(share !== undefined ? { share } : {}), ...(spares.length ? { fresh: spares } : {}),
          open: [...kept, { nullifiers: [...proof.nullifiers], commitments: [...(proof.commitments ?? [])].slice(0, 1), at: Date.now(), ...(proof.order ? { order: proof.order } : {}) }],
        }]
      }, { durable: true, undo: (s) => this.without(s, proof) })
    } catch (e) {
      // it may be in the store although the write failed at its end (a store that does not answer undoes it itself, see change)
      if (!refuse.e && !(e as { waited?: unknown }).waited) await this.drop(proof)
      throw refuse.e ?? unusable(e)
    }
    this.wrote = true
    this.known.add(proofKey(proof))
  }

  private without(s: State, proof: Fingerprints) {
    const k = proofKey(proof)
    s.open = s.open.flatMap((x) => {
      const open = x.id === this.opId ? x.open.filter((p) => proofKey(p) !== k) : x.open
      return open.length ? [{ ...x, open }] : []
    })
  }

  /** called off after add(): it was never handed over */
  async drop(proof: Fingerprints): Promise<void> {
    await this.all.change((s) => this.without(s, proof)).catch(() => {})
  }

  /**
   * The action ended. `open`: what may still land of the proofs it knows of; undefined: all of it is over. `done`: it went
   * through, or an earlier try did, and the user is told so. Never throws: what the store does not take now it gets with the
   * next change; if there is none, the entry stays, and the next same action finds out how it ended
   */
  async end(o: { open?: readonly (Fingerprints & { refused?: boolean; told?: boolean })[]; done?: boolean; elsewhere?: boolean }): Promise<void> {
    const ids = [...this.tried.map((x) => x.id), this.opId]
    let left = false
    if (this.tried.length || this.wrote) {
      const alive = new Map(o.open?.map((p) => [proofKey(p), p]))
      left = alive.size > 0
      const at = Date.now()
      await this.all.owe((s) => {
        s.open = s.open.flatMap((x) => {
          if (!ids.includes(x.id)) return [x]
          if (!o.open) return []
          const open = x.open.flatMap((p) => {
            const now = alive.get(proofKey(p))
            if (!now) return this.known.has(proofKey(p)) ? [] : [p]
            return [{ ...p, ...(now.refused ? { refused: true } : {}), ...(now.told ? { told: true } : {}) }]
          })
          return open.length ? [{ ...x, open }] : []
        })
        const me = named(this.id)
        if (o.done) addDone(s, { ...me, amounts: [...new Set([...this.tried.flatMap((x) => x.amounts), ...me.amounts])] }, this.all.me, at)
      })
    }
    this.running.delete(this.opId)
    if (!o.done && !o.elsewhere) this.all.failedOne(this.id, this.look, left ? (this.wrote ? this.opId : this.tried[0]?.id) : undefined)
  }
}
