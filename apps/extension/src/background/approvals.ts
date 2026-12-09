/**
 * Pending user approvals. Each request opens its own small window (popup.html#approve/<id>); closing the window
 * rejects the request. The security report is computed in the background while the window opens; a window can also open
 * with a part of its payload and get the rest later (`rest`): until then it cannot be confirmed.
 */
import { ERR, rpcError } from '../shared/errors'
import { MAX_PENDING_PER_ORIGIN } from '../shared/constants'
import type { ApprovalKind, ApprovalPayloads } from './provider'

export type AnyKind = ApprovalKind | 'unlock'

export interface Pending {
  id: string
  origin: string
  kind: AnyKind
  payload: unknown
  createdAt: number
  report: Promise<unknown>
  /** the payload is not complete yet: no confirm */
  loading: boolean
  /** the payload is complete (fails when the request ended before its window was open) */
  ready: Promise<void>
  windowId?: number
  /** the requests this window answers (several only for 'unlock') */
  waiting: Set<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }>
}

const rejected = () => rpcError(ERR.userRejected, 'User rejected the request')

export interface ApprovalUi {
  open(id: string): Promise<number | undefined>
  close(windowId: number): Promise<void>
}

export class Approvals {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly ui: ApprovalUi,
    private readonly makeReport: (origin: string, kind: AnyKind, payload: unknown) => Promise<unknown>,
  ) {}

  /**
   * `gone`: the page that asks went away; its request fails, and the window closes when nobody else waits for it. `rest`: the
   * whole payload, worked out once the window is open; the request does not wait for it when the page or the window goes
   */
  request(origin: string, kind: AnyKind, payload: ApprovalPayloads[ApprovalKind] | Record<string, never>, gone?: AbortSignal, rest?: () => Promise<unknown>): Promise<unknown> {
    if (gone?.aborted) return Promise.reject(rejected())
    const mine = [...this.pending.values()].filter((p) => p.origin === origin)
    if (mine.length >= MAX_PENDING_PER_ORIGIN) throw rpcError(ERR.resourceUnavailable, 'Too many pending requests from this site')
    // a second "unlock" for the same site joins the first one
    const sameUnlock = kind === 'unlock' && mine.find((p) => p.kind === 'unlock')
    if (sameUnlock) return this.join(sameUnlock, gone)
    const id = crypto.randomUUID()
    const p: Pending = {
      id, origin, kind, payload, createdAt: Date.now(), waiting: new Set(), loading: !!rest, ready: Promise.resolve(),
      report: this.makeReport(origin, kind, payload).catch((e) => ({ error: (e as Error).message })),
    }
    this.pending.set(id, p)
    const opened = this.ui.open(id).then((w) => {
      p.windowId = w
      if (this.pending.get(id) === p) return
      if (w !== undefined) void this.ui.close(w).catch(() => {}) // over before it was open
      throw rejected()
    })
    opened.catch((e) => this.reject(id, e))
    if (rest) {
      p.ready = opened.then(rest).then((whole) => {
        p.payload = whole
        p.loading = false
      })
      p.ready.catch(() => {}) // the window stays, without a confirm button
    }
    return this.join(p, gone)
  }

  private join(p: Pending, gone?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const me = { resolve, reject }
      p.waiting.add(me)
      gone?.addEventListener('abort', () => {
        if (!p.waiting.delete(me)) return
        reject(rejected())
        if (!p.waiting.size) this.reject(p.id)
      }, { once: true })
    })
  }

  get(id: string) {
    return this.pending.get(id)
  }

  list() {
    return [...this.pending.values()]
  }

  resolve(id: string, result: unknown) {
    if (this.pending.get(id)?.loading) throw new Error('The wallet is still preparing this request')
    this.settle(this.take(id), (w) => w.resolve(result))
  }

  reject(id: string, err: unknown = rejected()) {
    const p = this.pending.get(id)
    if (!p) return
    this.settle(this.take(id), (w) => w.reject(err))
  }

  private settle(p: Pending, how: (w: { resolve: (v: unknown) => void; reject: (e: unknown) => void }) => void) {
    const all = [...p.waiting]
    p.waiting.clear()
    all.forEach(how)
  }

  /** the wallet was unlocked: every "unlock" request is done */
  unlocked() {
    for (const p of this.list()) if (p.kind === 'unlock') this.resolve(p.id, true)
  }

  windowClosed(windowId: number) {
    for (const p of this.list()) if (p.windowId === windowId) this.reject(p.id)
  }

  private take(id: string) {
    const p = this.pending.get(id)
    if (!p) throw new Error('unknown or expired request')
    this.pending.delete(id)
    if (p.windowId !== undefined && !this.list().some((x) => x.windowId === p.windowId)) void this.ui.close(p.windowId).catch(() => {})
    return p
  }
}
