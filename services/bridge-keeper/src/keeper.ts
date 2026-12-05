/**
 * Bridge keeper logic. Chain access is injected (`ChainOps`, `RelayStatus`) so the state machine is
 * unit-tested without a network. The keeper can only do what the one-time forwarders allow: forward the user-signed
 * Relay call, refund into the bound sink, complete into the bound sink, rescue to the bound fallback. It cannot
 * redirect money, so a job needs no authentication.
 *
 * PRIVACY: a job holds a transfer's one-time forwarder parameters: the forwarder structs (one-time addresses, token,
 * amount, deadlines, fallback), the user-signed Relay call, the Relay request id and `sinkData`, which for a note sink
 * contains the return note's key and blinding. That is user data, kept only while a step still needs it: a finished
 * job is reduced at once to an in-memory tombstone (id, state, the status booleans) that ages out after `dropAfter`;
 * only unfinished jobs, with only the fields their next steps use, are persisted, and index.ts encrypts that file at
 * rest (src/store.ts, KEEPER_STORE_KEY). The operator still sees which client IP submits / polls which job while it
 * happens (not stored, not logged). The keeper never logs addresses, amounts, request ids or client IPs; `log`
 * receives fixed event names and counters.
 */
import { recoverTypedDataAddress, keccak256, isAddressEqual, type Address, type Hex } from 'viem'
import {
  outAddress, inAddress, forwardTypedData, parseOut, parseIn, RELAY, type BridgeOut, type BridgeIn,
} from '@sotto/client'

export interface ChainOps {
  chainId: number
  bridge: Address
  codeHash: Hex
  balanceOf(token: Address, holder: Address): Promise<bigint>
  isTarget(target: Address): Promise<boolean>
  isForwarded(forwarder: Address): Promise<boolean>
  forward(o: BridgeOut, target: Address, data: Hex, sig: Hex): Promise<Hex>
  refund(o: BridgeOut, sinkData: Hex): Promise<Hex>
  complete(i: BridgeIn, sinkData: Hex): Promise<Hex>
  rescueIn(i: BridgeIn, token: Address): Promise<Hex>
}

/** Relay GET /intents/status/v3 status: waiting | depositing | pending | submitted | success | failure | refund */
export type RelayStatus = (requestId: Hex) => Promise<{ status: string; refundFailReason?: string | null } | null>

export type OutState = 'waiting' | 'forwarded' | 'refunding' | 'done' | 'failed'
export type InState = 'waiting' | 'done'

/** what the keeper has observed for an Out job (GET /v1/jobs/:id; no amounts, no other data) */
export interface OutSeen {
  /** the forwarder held >= amount + keeperFee, or it was forwarded */
  funded?: boolean
  /** forward() was sent or bridge.forwarded() is true */
  forwarded?: boolean
  /** the job ended through a refund into its sink (expired / Relay refund / withdrawn after a Relay failure) */
  refunded?: boolean
}

/** what the keeper has observed for an In job */
export interface InSeen {
  /** the In forwarder held >= minAmount, or it was completed */
  arrived?: boolean
  /** complete() was sent */
  completed?: boolean
  /** a late arrival was sent to the fallback address (rescueIn) */
  rescued?: boolean
}

export interface OutJob extends OutSeen {
  kind: 'out'
  id: Address
  out: BridgeOut
  sinkData: Hex
  /** the user-signed Relay call: only needed (and only persisted) while the job is waiting */
  target?: Address
  data?: Hex
  signature?: Hex
  relayRequestId?: Hex
  notBefore: number
  state: OutState
  touched: number
  /** consecutive failed attempts and the earliest time of the next one (backoff, see Keeper.tick) */
  errors?: number
  retryAt?: number
  /** idle backoff: a waiting job that saw nothing new is looked at again from then on (memory only) */
  nextCheck?: number
}

export interface InJob extends InSeen {
  kind: 'in'
  id: Address
  in: BridgeIn
  sinkData: Hex
  state: InState
  touched: number
  errors?: number
  retryAt?: number
  nextCheck?: number
}

export type Job = OutJob | InJob

/**
 * A finished job without its parameters: answers GET /v1/jobs/:id (and a re-submission) until `dropAfter` has passed.
 * Memory only, never persisted.
 */
export type Tombstone = { id: Address; state: 'done'; touched: number } & (({ kind: 'out' } & OutSeen) | ({ kind: 'in' } & InSeen))

/** GET /v1/jobs/:id: `{ id, state }` plus the fixed observation booleans of the job's kind */
export type JobStatus =
  | { id: Address; state: string; funded: boolean; forwarded: boolean; refunded: boolean }
  | { id: Address; state: string; arrived: boolean; completed: boolean; rescued: boolean }

export interface KeeperConfig {
  /** jobs with nothing left to do are forgotten this long after their window closes, finished ones (tombstones) this
   *  long after they finished (s) */
  dropAfter: number
  /** a forwarded job whose Relay request never resolves is forgotten after this (s) */
  forwardedTimeout: number
  /**
   * minimum keeper fee per token (lowercase address); jobs below it are refused, and so are jobs in a token that has
   * no entry (review-3 M-9: no zero-fee jobs in arbitrary tokens)
   */
  minKeeperFee: Record<string, bigint>
  /** a job whose call fails (reverts, RPC error, dry run) is retried after 1, 2, 4, ... s, at most this (s) */
  maxRetryDelay: number
  /** an Out deadline / In openUntil further than this from now is refused (s; the client library's longest window is 7 days) */
  maxWindow: number
  /** unfinished jobs at most (new ones are refused with KeeperBusy beyond it) */
  maxJobs: number
  /** jobs looked at per tick at most, most urgent first (each costs one or two RPC reads) */
  tickBudget: number
  /** a waiting job that saw nothing new is looked at again after age / 10 s, at most this (s) */
  maxIdleDelay: number
}

/** USDC on Elysium and HyperEVM (the bridge, perps and HyperEVM-send token): 0.02 USDC at least */
const USDC_FLOOR: Record<string, bigint> = Object.fromEntries(Object.values(RELAY.usdc).map((a) => [a.toLowerCase(), 20_000n]))

export const DEFAULT_CONFIG: KeeperConfig = {
  dropAfter: 86_400, forwardedTimeout: 2 * 86_400, minKeeperFee: USDC_FLOOR, maxRetryDelay: 600,
  maxWindow: 8 * 86_400, maxJobs: 5_000, tickBudget: 200, maxIdleDelay: 60,
}

/** the keeper holds `maxJobs` unfinished jobs: try again later (HTTP 503) */
export class KeeperBusy extends Error {
  constructor() {
    super('keeper busy: too many open jobs, try again later')
  }
}
/**
 * Thrown by a ChainOps call in dry-run mode after its simulation passed: nothing was sent, so the job keeps its state
 * (a dry run must not pretend that a forward / refund / completion happened) and is retried with the usual backoff.
 */
export class DryRunSkip extends Error {
  constructor(what: string) {
    super(`dry run: ${what} not sent`)
  }
}

export type Log = (event: string, n?: number) => void

/** error text without addresses, hashes or calldata */
export function safeErr(e: unknown): string {
  const m = (e as any)?.shortMessage ?? (e as any)?.message ?? String(e)
  return String(m).split('\n')[0].replace(/0x[0-9a-fA-F]{6,}/g, '0x…').slice(0, 160)
}

export class Keeper {
  /** unfinished jobs (the only ones persisted) */
  readonly jobs = new Map<string, Job>()
  /** finished jobs with their parameters dropped (memory only) */
  readonly done = new Map<string, Tombstone>()
  private chains = new Map<number, ChainOps>()
  /** bridge.isTarget answers (chainId:target -> until, s): one RPC read per Relay target, not per submit */
  private targets = new Map<string, number>()

  constructor(
    chains: ChainOps[],
    private relayStatus: RelayStatus,
    private cfg: KeeperConfig = DEFAULT_CONFIG,
    private log: Log = () => {},
    private onChange: () => void = () => {},
  ) {
    for (const c of chains) this.chains.set(c.chainId, c)
  }

  /** validate and add a job from the wallet (JSON as produced by the client library's keeperOutJob / keeperInJob) */
  async submit(body: any, now: number): Promise<{ id: Address; state: string }> {
    if (body?.kind === 'out') return this.submitOut(body, now)
    if (body?.kind === 'in') return this.submitIn(body, now)
    throw new Error('kind must be out or in')
  }

  private chain(id: bigint): ChainOps {
    const c = this.chains.get(Number(id))
    if (!c) throw new Error('unsupported chain')
    return c
  }

  private checkFee(token: Address, fee: bigint) {
    const min = this.cfg.minKeeperFee[token.toLowerCase()]
    if (min === undefined) throw new Error('token not served by this keeper')
    if (fee < min) throw new Error('keeper fee too low')
  }

  /** the job's window must end in the future and within maxWindow (review-3 M-9: no never-expiring jobs) */
  private checkWindow(end: bigint, now: number, what: string) {
    if (end < BigInt(now)) throw new Error(what === 'deadline' ? 'expired' : 'closed')
    if (end > BigInt(now + this.cfg.maxWindow)) throw new Error(`${what} too far in the future`)
  }

  private checkRoom() {
    if (this.jobs.size >= this.cfg.maxJobs) throw new KeeperBusy()
  }

  private hexOf(v: unknown, what: string, max = 100_000): Hex {
    if (typeof v !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(v) || v.length > max) throw new Error(`bad ${what}`)
    return v as Hex
  }

  private async isTarget(c: ChainOps, target: Address, now: number): Promise<boolean> {
    const k = `${c.chainId}:${target.toLowerCase()}`
    if ((this.targets.get(k) ?? 0) > now) return true
    const ok = await c.isTarget(target)
    if (ok) this.targets.set(k, now + 600)
    return ok
  }

  // cheap checks first (parse, chain, fee, window, size, sinkHash, room), then the signature, then RPC reads
  private async submitOut(b: any, now: number) {
    const out = parseOut(b.out)
    const c = this.chain(out.chainId)
    this.checkFee(out.token, out.keeperFee)
    const id = outAddress(c.bridge, c.codeHash, out)
    const known = this.jobs.get(id.toLowerCase()) ?? this.done.get(id.toLowerCase())
    if (known) return { id, state: known.state }
    this.checkWindow(out.deadline, now, 'deadline')
    const sinkData = this.hexOf(b.sinkData, 'sinkData', 4_096), data = this.hexOf(b.data, 'data'), signature = this.hexOf(b.signature, 'signature', 300)
    if (typeof b.target !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(b.target)) throw new Error('bad target')
    const target = b.target as Address
    if (keccak256(sinkData) !== out.sinkHash) throw new Error('sinkData does not match sinkHash')
    this.checkRoom()
    const signer = await recoverTypedDataAddress({ ...forwardTypedData(c.bridge, c.chainId, id, target, data), signature })
    if (!isAddressEqual(signer, out.signer)) throw new Error('signature is not from the one-time signer')
    if (!(await this.isTarget(c, target, now))) throw new Error('target not allowed by the bridge')
    const forwarded = await c.isForwarded(id)
    this.checkRoom() // the reads above awaited: another submit may have taken the last slot
    const job: OutJob = {
      kind: 'out', id, out, sinkData, target, data, signature,
      relayRequestId: b.relayRequestId, notBefore: Number(b.notBefore ?? 0),
      state: forwarded ? 'forwarded' : 'waiting', touched: now,
      ...(forwarded ? { funded: true, forwarded: true } : {}),
    }
    this.jobs.set(id.toLowerCase(), job)
    this.log('job.out')
    this.onChange()
    return { id, state: job.state }
  }

  private async submitIn(b: any, now: number) {
    const inn = parseIn(b.in)
    const c = this.chain(inn.chainId)
    this.checkFee(inn.token, inn.keeperFee)
    const id = inAddress(c.bridge, c.codeHash, inn)
    const known = this.jobs.get(id.toLowerCase()) ?? this.done.get(id.toLowerCase())
    if (known) return { id, state: known.state }
    this.checkWindow(inn.openUntil, now, 'openUntil')
    const sinkData = this.hexOf(b.sinkData, 'sinkData', 4_096)
    if (keccak256(sinkData) !== inn.sinkHash) throw new Error('sinkData does not match sinkHash')
    this.checkRoom()
    const job: InJob = { kind: 'in', id, in: inn, sinkData, state: 'waiting', touched: now }
    this.jobs.set(id.toLowerCase(), job)
    this.log('job.in')
    this.onChange()
    return { id, state: job.state }
  }

  status(id: string): JobStatus | null {
    const j = this.jobs.get(id.toLowerCase()) ?? this.done.get(id.toLowerCase())
    if (!j) return null
    return j.kind === 'out'
      ? { id: j.id, state: j.state, funded: !!j.funded, forwarded: !!j.forwarded, refunded: !!j.refunded }
      : { id: j.id, state: j.state, arrived: !!j.arrived, completed: !!j.completed, rescued: !!j.rescued }
  }

  /** a job reached 'done': drop its parameters at once, keep only the tombstone (memory only) */
  private finish(key: string, j: Job, now: number) {
    this.jobs.delete(key)
    this.done.set(key, j.kind === 'out'
      ? { kind: 'out', id: j.id, state: 'done', touched: now, funded: !!j.funded, forwarded: !!j.forwarded, refunded: !!j.refunded }
      : { kind: 'in', id: j.id, state: 'done', touched: now, arrived: !!j.arrived, completed: !!j.completed, rescued: !!j.rescued })
  }

  /** when the job's window ends (Out deadline / In openUntil), s */
  private static end(j: Job): number {
    return Number(j.kind === 'out' ? j.out.deadline : j.in.openUntil)
  }

  /** sort key: jobs with something in flight first, then the waiting ones by the end of their window */
  private static urgency(j: Job): number {
    if (j.state !== 'waiting' || (j.kind === 'out' ? j.funded : j.arrived)) return -Infinity
    return Keeper.end(j)
  }

  /**
   * One pass over the due jobs, most urgent first and at most `tickBudget` of them (review-3 M-9: a backlog of
   * never-funded jobs cannot stall the real ones); returns how many changed state.
   */
  async tick(now: number): Promise<number> {
    let changed = 0
    // tombstones only age out (they hold nothing to act on and are not persisted, so no onChange)
    for (const [key, t] of this.done) if (now > t.touched + this.cfg.dropAfter) this.done.delete(key)
    const due = [...this.jobs].filter(([, j]) =>
      // a failing call (e.g. a refund that keeps reverting) must not be re-sent every tick: exponential backoff
      !(j.retryAt !== undefined && now < j.retryAt) && !(j.nextCheck !== undefined && now < j.nextCheck))
    due.sort((a, b) => Keeper.urgency(a[1]) - Keeper.urgency(b[1]))
    for (const [key, job] of due.slice(0, Math.max(1, this.cfg.tickBudget))) {
      try {
        const before = job.state
        const seen = job.kind === 'out' ? job.funded : job.arrived
        const drop = job.kind === 'out' ? await this.stepOut(job, now) : await this.stepIn(job, now)
        if (drop) {
          this.jobs.delete(key)
          changed++
        } else if (job.state === 'done') {
          this.finish(key, job, now)
          changed++
          continue
        } else if (job.state !== before) {
          job.touched = now
          changed++
        }
        // idle backoff: a waiting job with nothing new is looked at less often as it ages (never past its window end)
        if (job.state === 'waiting' && (job.kind === 'out' ? job.funded : job.arrived) === seen) {
          const since = Math.max(job.touched, job.kind === 'out' ? job.notBefore : 0)
          const delay = Math.min(this.cfg.maxIdleDelay, Math.max(0, Math.floor((now - since) / 10)))
          const end = Keeper.end(job)
          job.nextCheck = delay > 0 ? (now < end ? Math.min(now + delay, end + 1) : now + delay) : undefined
        } else {
          job.nextCheck = undefined
        }
        if (job.errors) {
          job.errors = undefined
          job.retryAt = undefined
        }
      } catch (e) {
        job.errors = (job.errors ?? 0) + 1
        job.retryAt = now + Math.min(2 ** Math.min(job.errors - 1, 30), this.cfg.maxRetryDelay)
        if (!(e instanceof DryRunSkip)) this.log(`error.${job.kind}: ${safeErr(e)}`)
      }
    }
    if (changed) this.onChange()
    return changed
  }

  /** @returns true when the job can be forgotten */
  private async stepOut(j: OutJob, now: number): Promise<boolean> {
    const c = this.chain(j.out.chainId)
    const deadline = Number(j.out.deadline)
    if (j.state === 'failed') {
      // stuck at Relay: the wallet withdraws it with the one-time signer (ERC-1271 of the forwarder, recipient = the
      // forwarder itself); when it lands, put it into the note / alias
      const bal = await c.balanceOf(j.out.token, j.id)
      if (bal > j.out.keeperFee) {
        await c.refund(j.out, j.sinkData)
        j.state = 'done'
        j.refunded = true
        j.touched = now
        this.log('refund.withdrawn')
        return false
      }
      return now > j.touched + this.cfg.forwardedTimeout
    }
    if (j.state === 'done') return now > j.touched + this.cfg.dropAfter

    if (j.state === 'waiting') {
      const bal = await c.balanceOf(j.out.token, j.id)
      if (bal >= j.out.amount + j.out.keeperFee) j.funded = true
      if (now > deadline) {
        // never forwarded: put the money back into the note / alias
        if (bal > j.out.keeperFee) {
          await c.refund(j.out, j.sinkData)
          j.state = 'done'
          j.refunded = true
          this.log('refund.expired')
          return false
        }
        return now > deadline + this.cfg.dropAfter
      }
      if (now < j.notBefore || bal < j.out.amount + j.out.keeperFee) return false
      if (await c.isForwarded(j.id)) {
        j.state = 'forwarded'
        j.forwarded = true
        return false
      }
      if (!j.target || !j.data || !j.signature) throw new Error('job lacks its forward call')
      await c.forward(j.out, j.target, j.data, j.signature)
      j.state = 'forwarded'
      j.forwarded = true
      j.touched = now
      this.log('forward')
      return false
    }

    // forwarded / refunding: watch Relay; a refund lands back on the Out forwarder (refundTo)
    const bal = await c.balanceOf(j.out.token, j.id)
    if (bal > j.out.keeperFee) {
      await c.refund(j.out, j.sinkData)
      this.log('refund.relay')
      if (j.state === 'refunding' || !j.relayRequestId) {
        j.state = 'done'
        j.refunded = true
        return false
      }
      // money came back before Relay reported the refund (or it was surplus): keep watching the request
    }
    if (j.relayRequestId) {
      const s = await this.relayStatus(j.relayRequestId).catch(() => null)
      if (s?.status === 'success') {
        j.state = 'done'
        this.log('relay.success')
        return false
      }
      if (s?.status === 'refund') j.state = 'refunding' // the refund transfer may still be on its way
      if (s?.status === 'failure' && s.refundFailReason && s.refundFailReason !== 'N/A') {
        j.state = 'failed' // funds stay with Relay; the depositor (Out forwarder) must use Relay's withdrawal flow
        this.log('relay.failed')
        return false
      }
    }
    return now > j.touched + this.cfg.forwardedTimeout
  }

  private async stepIn(j: InJob, now: number): Promise<boolean> {
    const c = this.chain(j.in.chainId)
    const openUntil = Number(j.in.openUntil)
    if (j.state === 'done') return now > j.touched + this.cfg.dropAfter
    const bal = await c.balanceOf(j.in.token, j.id)
    if (bal >= j.in.minAmount) j.arrived = true
    if (now <= openUntil) {
      if (bal >= j.in.minAmount && bal > j.in.keeperFee) {
        await c.complete(j.in, j.sinkData)
        j.state = 'done'
        j.completed = true
        this.log('complete')
      }
      return false
    }
    // late arrival: to the fallback address (the alias's own address on the return path)
    if (bal > 0n) {
      await c.rescueIn(j.in, j.in.token)
      j.state = 'done'
      j.rescued = true
      this.log('rescue.late')
      return false
    }
    return now > openUntil + this.cfg.dropAfter
  }

  // ------------------------------------------------------------------ persistence
  // The rows ARE user data (one-time forwarder parameters incl. sinkData = the return note's key / blinding, Relay
  // request ids). Only unfinished jobs, only the fields their next steps use; never transient fields (errors, retryAt)
  // or the status booleans (re-derived from the state). index.ts writes them encrypted (src/store.ts).

  toJSON(): unknown[] {
    const rows: Record<string, unknown>[] = []
    for (const j of this.jobs.values()) {
      if (j.kind === 'out') {
        const base = { kind: j.kind, id: j.id, out: j.out, sinkData: j.sinkData, state: j.state, touched: j.touched }
        if (j.state === 'waiting') {
          rows.push({ ...base, target: j.target, data: j.data, signature: j.signature, relayRequestId: j.relayRequestId, notBefore: j.notBefore })
        } else if (j.state === 'forwarded' || j.state === 'refunding') {
          rows.push({ ...base, relayRequestId: j.relayRequestId })
        } else if (j.state === 'failed') {
          rows.push(base) // only waits for the withdrawal to land, then refunds
        }
      } else if (j.state === 'waiting') {
        rows.push({ kind: j.kind, id: j.id, in: j.in, sinkData: j.sinkData, state: j.state, touched: j.touched })
      }
    }
    return rows.map((r) => JSON.parse(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))))
  }

  load(rows: any[]) {
    for (const r of rows) {
      if (r?.kind === 'out' && ['waiting', 'forwarded', 'refunding', 'failed'].includes(r.state)) {
        const sent = r.state !== 'waiting' // forwarded / refunding / failed all come after a forward
        const j: OutJob = {
          kind: 'out', id: r.id, out: parseOut(r.out), sinkData: r.sinkData, notBefore: Number(r.notBefore ?? 0),
          state: r.state, touched: Number(r.touched),
          ...(r.state === 'waiting' ? { target: r.target, data: r.data, signature: r.signature } : {}),
          ...(r.state !== 'failed' && r.relayRequestId ? { relayRequestId: r.relayRequestId } : {}),
          ...(sent ? { funded: true, forwarded: true } : {}),
        }
        this.jobs.set(String(r.id).toLowerCase(), j)
      } else if (r?.kind === 'in' && r.state === 'waiting') {
        const j: InJob = { kind: 'in', id: r.id, in: parseIn(r.in), sinkData: r.sinkData, state: 'waiting', touched: Number(r.touched) }
        this.jobs.set(String(r.id).toLowerCase(), j)
      }
      // anything else (finished jobs from an older file) is not loaded
    }
  }
}
