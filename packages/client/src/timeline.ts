/**
 * Click-to-inclusion timeline of one user action (a buy, a sell, a swap, a send, a withdrawal).
 *
 * Every action gets an id (`buy-3f9a1c2e`) and a list of marks with wall-clock times (Date.now()). Each mark is also
 * emitted as progress `{ stage: 'mark', op, mark, at }` the moment it happens, so a UI or a benchmark can draw the
 * timeline live. Marks, in the order they normally appear:
 *
 *   click            the method was called (buyFast / sellFast / swap / sendTimed / withdrawTimed / Prepared.submit)
 *   ticket-selected  a ready ticket was picked (ticket path only)
 *   quote-ready      routes are known (from the background QuoteBook, or quoted now)
 *   exec-ready       the router calldata is built (prebuilt by the QuoteBook, or built now: kyberBuild is HTTP)
 *   proof-ready      the zk proof exists (proved now, or prepared earlier: Prepared.submit)
 *   signed           the ticket order is signed (ticket path only)
 *   submitted        the request to the relayer was sent
 *   relayer-sent     the relayer sent the transaction (hash known; relayer timings checkMs / simMs / sendMs)
 *   included         the relayer saw it included (blockNumber; relayer timings includeMs / totalMs)
 *   confirmed        the wallet's OWN RPC receipt was read and applied (leaves / nullifiers inserted)
 *   retry            the action had to take another way (a ticket failed, a prepared proof was refused or became
 *                    invalid, the relayer refused a route): `reason` says why; the result carries it as `retryReason`
 *
 * A mark can repeat (e.g. exec-ready / proof-ready once per route a swap tries). `included` is the moment the UI can
 * show the trade as done (progress `{ stage: 'included', hash, blockNumber }` fires at the same time); `confirmed`
 * is when the wallet's own state is updated from its own RPC (trust model unchanged).
 */
import type { Hex } from 'viem'
import { randomField } from './utils'

export type TimelineMark =
  | 'click' | 'ticket-selected' | 'quote-ready' | 'exec-ready' | 'proof-ready' | 'signed'
  | 'submitted' | 'relayer-sent' | 'included' | 'confirmed' | 'retry'

export interface TimelineEntry {
  mark: TimelineMark | string
  at: number
  /** a `retry` mark: why (a relayer refusal text, no user data), so every retry in a timeline says why */
  reason?: string
}

/** the relayer's own stage timings (streamed submit, services/relayer) */
export interface RelayerTimings {
  checkMs?: number
  simMs?: number
  sendMs?: number
  includeMs?: number
  totalMs?: number
}

/** what a timed action returns next to its own result */
export interface Timed {
  timeline: TimelineEntry[]
  relayer?: RelayerTimings
  blockNumber?: bigint
  /**
   * why the action did not go the first way it tried (the FIRST reason: a relayer refusal text, which holds no user
   * data, or a local reason such as "the relayer fee changed"); absent when nothing was retried
   */
  retryReason?: string
}

export interface MarkEvent {
  stage: 'mark'
  op: string
  mark: TimelineMark | string
  at: number
  hash?: Hex
  blockNumber?: bigint
  timings?: RelayerTimings
  /** mark `retry`: why */
  reason?: string
}

/** max length of a retry reason (relayer messages can carry long revert data) */
export const RETRY_REASON_MAX = 240

/** a retry reason for logs / results: one line, no long hex blobs, bounded */
export function retryReasonOf(e: unknown): string {
  const raw = typeof e === 'string' ? e : String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e)
  return raw.split('\n')[0].replace(/0x[0-9a-fA-F]{66,}/g, (h) => `${h.slice(0, 18)}…`).replace(/\s+/g, ' ').trim().slice(0, RETRY_REASON_MAX)
}

/** a new per-action id: `<kind>-<8 random hex digits>` */
export const newOpId = (kind: string) => `${kind}-${randomField(4).toString(16).padStart(8, '0').slice(-8)}`

/** a transaction of an action that was handed to a relayer: whatever the relayer answered, it may still land */
export interface EarlierSpend {
  nullifiers: Hex[]
  /** its outputs: with them the wallet can tell whether it landed. Without, it always counts as open */
  commitments?: Hex[]
  /** a ticket: the order that came with the proof (SpendFingerprints.order) */
  order?: Hex
  /** the relayer refused its notes (in flight or spent elsewhere) */
  busy?: boolean
  /** handed over by this action (not given by its caller, not from an earlier action) */
  mine?: boolean
  /** the relayer answered with a clean refusal, or the transaction reverted. Not set: its answer was lost */
  refused?: boolean
  /** from an earlier try of the same action, which handed it over at this time (unix ms) */
  triedAt?: number
  /** its action ended well, on the relayer's word alone (the own RPC had no receipt) */
  told?: boolean
}

/** the timeline of one action; `emit` receives every mark as a progress event */
export class OpTimeline {
  readonly id: string
  readonly timeline: TimelineEntry[] = []
  relayer?: RelayerTimings
  blockNumber?: bigint
  /** set once the relayer has sent the transaction (after that, a failure is not a pre-send rejection) */
  hash?: Hex
  /** the first `retry` reason of this action */
  retryReason?: string
  /** a swap: the output the wallet's own quote named for the route being submitted (never in marks or results) */
  quotedOut?: bigint
  /**
   * what this action handed to the relayer so far and is not known to be dead. Every further proof of the action spends a
   * note of each of them, so that the chain accepts at most one
   */
  earlier: EarlierSpend[] = []
  /** SendOptions.beforeRelay of this action */
  beforeRelay?: (a: { nullifiers: Hex[]; commitments: Hex[]; order?: Hex }) => Promise<void>
  /** SendOptions.mayRelay of this action */
  mayRelay?: () => Promise<void>
  /** puts a proof on the wallet's own record before it is handed over (openActions.ts); resolves to what takes it off again */
  keep?: (a: { nullifiers: Hex[]; commitments: Hex[]; order?: Hex }) => Promise<() => Promise<void>>
  /** SendOptions.answerMs of this action */
  answerMs?: number
  /**
   * checks that must pass before anything is handed to the relayer but need not hold up the proof (the independent
   * price check of a swap's route runs while the proof is made): awaited right before the relay, a rejection stops it
   */
  gate?: Promise<unknown>
  /** beforeRelay / onRelay threw: no further try */
  calledOff?: boolean
  /** it waited for notes in flight elsewhere (once per action) */
  waited?: boolean
  /** the own RPC has the receipt of its transaction */
  receipt?: boolean
  /** a withdrawal: the index of its one-time address (at the start: the one of an earlier try) */
  freshIndex?: number

  constructor(kind: string, private readonly emit: (e: MarkEvent) => void = () => {}) {
    this.id = newOpId(kind)
  }

  mark(mark: TimelineMark, extra: { hash?: Hex; blockNumber?: bigint; timings?: RelayerTimings; reason?: string } = {}) {
    const at = Date.now()
    if (mark === 'retry' && extra.reason !== undefined) {
      extra = { ...extra, reason: retryReasonOf(extra.reason) }
      this.retryReason ??= extra.reason
    }
    this.timeline.push({ mark, at, ...(mark === 'retry' && extra.reason ? { reason: extra.reason } : {}) })
    if (extra.timings) this.relayer = { ...(this.relayer ?? {}), ...extra.timings }
    if (extra.blockNumber !== undefined) this.blockNumber = extra.blockNumber
    if (extra.hash) this.hash = extra.hash
    try {
      this.emit({ stage: 'mark', op: this.id, mark, at, ...extra })
    } catch {}
  }

  /** timeline / relayer timings / block of this action, for a result object */
  result(): Timed {
    return {
      timeline: this.timeline.map((e) => ({ ...e })),
      ...(this.relayer ? { relayer: { ...this.relayer } } : {}),
      ...(this.blockNumber !== undefined ? { blockNumber: this.blockNumber } : {}),
      ...(this.retryReason !== undefined ? { retryReason: this.retryReason } : {}),
    }
  }

  /** a `retry` mark with its reason (the first one becomes the result's `retryReason`) */
  retry(reason: unknown) {
    this.mark('retry', { reason: retryReasonOf(reason) })
  }
}

/** what the ticket desk and the relay core need of an op (optional everywhere) */
export type OpLike = Pick<OpTimeline, 'mark'> & Partial<Pick<OpTimeline, 'id' | 'hash' | 'retry' | 'quotedOut' | 'earlier' | 'beforeRelay' | 'mayRelay' | 'keep' | 'answerMs' | 'gate' | 'calledOff' | 'waited' | 'receipt'>>
