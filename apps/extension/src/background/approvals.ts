/**
 * Pending user approvals. Each request opens its own small window (popup.html#approve/<id>); closing the window
 * rejects the request. The security report is computed in the background while the window opens.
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
  windowId?: number
  resolve: (v: unknown) => void
  reject: (e: unknown) => void
}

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

  request(origin: string, kind: AnyKind, payload: ApprovalPayloads[ApprovalKind] | Record<string, never>): Promise<unknown> {
    const mine = [...this.pending.values()].filter((p) => p.origin === origin)
    if (mine.length >= MAX_PENDING_PER_ORIGIN) throw rpcError(ERR.resourceUnavailable, 'Too many pending requests from this site')
    // a second "unlock" for the same site joins the first one
    const sameUnlock = kind === 'unlock' && mine.find((p) => p.kind === 'unlock')
    if (sameUnlock) return new Promise((res, rej) => {
      const { resolve, reject } = sameUnlock
      sameUnlock.resolve = (v) => (resolve(v), res(v))
      sameUnlock.reject = (e) => (reject(e), rej(e))
    })
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const p: Pending = {
        id, origin, kind, payload, createdAt: Date.now(), resolve, reject,
        report: this.makeReport(origin, kind, payload).catch((e) => ({ error: (e as Error).message })),
      }
      this.pending.set(id, p)
      this.ui.open(id).then((w) => { p.windowId = w }).catch((e) => this.reject(id, e))
    })
  }

  get(id: string) {
    return this.pending.get(id)
  }

  list() {
    return [...this.pending.values()]
  }

  resolve(id: string, result: unknown) {
    const p = this.take(id)
    p.resolve(result)
  }

  reject(id: string, err: unknown = rpcError(ERR.userRejected, 'User rejected the request')) {
    const p = this.pending.get(id)
    if (!p) return
    this.take(id)
    p.reject(err)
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
