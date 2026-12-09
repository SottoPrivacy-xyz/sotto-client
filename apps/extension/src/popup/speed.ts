/**
 * Click-to-inclusion speed in the popup:
 *  - `preparedSlot`: a form's transaction is proved while it is edited (600 ms after the last change; the previous
 *    one is cancelled), and the click only relays it (`submitOr`, falling back to the normal path when it is gone);
 *  - `recordSpeed`: measurement hook. With chrome.storage.local `sotto.speedlog` = '1' (or a dev build) every finished
 *    action's timeline is kept in `window.__sottoSpeed` of this page (op id, marks, relayer timings, hash, block; no
 *    amounts, nothing secret), for a Playwright driver.
 */
import { call } from './dom'
import type { StageTimes } from './stage'

declare const __DEV__: boolean

export interface SpeedEntry {
  action: string
  op?: string
  timeline?: { mark: string; at: number }[]
  relayer?: Record<string, number>
  blockNumber?: number
  hash?: string
  viaTicket?: boolean
  reproved?: boolean
  /** quick buy / sell: the wallet's path ('ticket' | 'prepared' | 'fallback'); forms: the page's ('prepared' | ...) */
  path?: string
  /** why the wallet retried (relayer refusal text, no user data) */
  retryReason?: string
  /** the button showed "ready" (ticket or prepared swap) at the click */
  readyAtClick?: boolean
  pageClickAt: number
  pageIncludedAt?: number
  pageDoneAt: number
  ok: boolean
  error?: string
}

declare global {
  interface Window {
    __sottoSpeed?: SpeedEntry[]
  }
}

declare const __STORE__: boolean | undefined
// the store build: compiled out entirely, no switch in chrome.storage turns it on (review-3 I-10); the check is written
// inline so the bundler drops the code (a constant in a variable is kept)
let logOn = typeof __DEV__ !== 'undefined' && __DEV__
if (!(typeof __STORE__ !== 'undefined' && __STORE__)) void chrome.storage?.local?.get('sotto.speedlog').then((v) => { if (v?.['sotto.speedlog'] === '1') logOn = true }).catch(() => {})

/** keep a finished action in window.__sottoSpeed (speed log on only) */
export function recordSpeed(action: string, times: StageTimes, r: any, extra: { path?: string; ok?: boolean; error?: string; readyAtClick?: boolean } = {}) {
  if ((typeof __STORE__ !== 'undefined' && __STORE__) || !logOn) return
  const e: SpeedEntry = {
    action, pageClickAt: times.clickAt, ...(times.includedAt !== undefined ? { pageIncludedAt: times.includedAt } : {}), pageDoneAt: Date.now(),
    ok: extra.ok ?? true, ...(extra.path ? { path: extra.path } : {}), ...(extra.error ? { error: extra.error.slice(0, 200) } : {}),
    ...(extra.readyAtClick !== undefined ? { readyAtClick: extra.readyAtClick } : {}),
  }
  if (r && typeof r === 'object') {
    if (r.op) e.op = String(r.op)
    if (Array.isArray(r.timeline)) e.timeline = r.timeline
    if (r.relayer) e.relayer = r.relayer
    if (r.blockNumber !== undefined) e.blockNumber = Number(r.blockNumber)
    if (r.hash) e.hash = String(r.hash)
    if (r.viaTicket !== undefined) e.viaTicket = !!r.viaTicket
    if (r.reproved !== undefined) e.reproved = !!r.reproved
    if (typeof r.retryReason === 'string' && r.retryReason) e.retryReason = r.retryReason.slice(0, 240)
  }
  ;(window.__sottoSpeed ??= []).push(e)
}

const slots = new Set<{ cancel(): void }>()

/** cancel every prepared transaction of this page (forms re-rendered, page closing): their notes are free again */
export function cancelAllPrepared() {
  for (const s of slots) s.cancel()
  slots.clear()
}
addEventListener('pagehide', () => {
  cancelAllPrepared()
  void call('unwatch').catch(() => {})
  void call('quickStop').catch(() => {}) // the trade card is gone: no prepared quick trades in the background
})

/** the state of a form's prepared transaction, for its submit button */
export type PreparedSlotState = 'none' | 'preparing' | 'ready'

/**
 * one form's prepared transaction; `hint` shows "Preparing…" / "Ready"; `onState` hears it too (the submit button says
 * "warming up" while a click would still have to prove)
 */
export function preparedSlot(hint: HTMLElement, onState?: (s: PreparedSlotState) => void) {
  let cur: { key: string; id: string; ready: boolean } | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let seq = 0
  const state = (s: PreparedSlotState) => {
    try {
      onState?.(s)
    } catch {}
  }
  const drop = () => {
    if (cur) void call('cancelPrepared', { id: cur.id }).catch(() => {})
    cur = null
    hint.textContent = ''
    hint.removeAttribute('data-ready')
    state('none')
  }
  const slot = {
    /** the form changed: `key` describes it (null = nothing valid to prepare) */
    update(key: string | null, prepare: () => Promise<{ id: string }>) {
      if (cur && key && cur.key === key) return
      clearTimeout(timer)
      const my = ++seq
      drop()
      if (!key) return
      state('preparing')
      timer = setTimeout(async () => {
        try {
          const p = await prepare()
          if (my !== seq) return void call('cancelPrepared', { id: p.id }).catch(() => {})
          cur = { key, id: p.id, ready: false }
          hint.textContent = 'Preparing the proof…'
          hint.setAttribute('data-ready', '0')
          await call('preparedWait', { id: p.id })
          if (cur?.id === p.id) {
            cur.ready = true
            hint.textContent = '⚡ Ready: the proof is made, it goes out at the click.'
            hint.setAttribute('data-ready', '1')
            state('ready')
          }
        } catch {
          if (my === seq) drop()
        }
      }, 600)
    },
    /** the click: the prepared id for exactly this form, or null (it is used up either way) */
    take(key: string): string | null {
      clearTimeout(timer)
      seq++
      if (cur?.key !== key) {
        drop()
        return null
      }
      const id = cur.id
      cur = null
      hint.textContent = ''
      hint.removeAttribute('data-ready')
      state('none')
      return id
    },
    cancel() {
      clearTimeout(timer)
      seq++
      drop()
    },
  }
  slots.add(slot)
  return slot
}

/** relay the prepared transaction `id` (a swap: within the `limit` on screen), else (none, or it is gone) the normal call; `path` says which ran */
export async function submitOr(id: string | null, normal: () => Promise<any>, limit?: unknown): Promise<any> {
  if (id) {
    try {
      return { ...(await call('submitPrepared', limit ? { id, limit } : { id })), path: 'prepared' }
    } catch (e) {
      if (!/prepared transaction is gone/i.test(String((e as Error)?.message))) throw e
      return { ...(await normal()), path: 'fallback' }
    }
  }
  return { ...(await normal()), path: 'normal' }
}

/** a positive decimal amount as typed */
export const validAmount = (v: string) => /^\d*\.?\d+$/.test(v) && Number(v) > 0

/** ms from the click to the wallet's `included` mark (else to the end of the call) */
export const untilIncluded = (stage: { times: StageTimes }, t0: number) =>
  stage.times.includedAt !== undefined ? stage.times.includedAt - stage.times.clickAt : performance.now() - t0

/** a private action with its stages, kept in the speed log (window.__sottoSpeed) when that is on */
export async function timed(name: string, stage: { run<T>(first: string, fn: () => Promise<T>): Promise<T>; times: StageTimes }, first: string, fn: () => Promise<any>): Promise<any> {
  try {
    const r = await stage.run(first, fn)
    recordSpeed(name, stage.times, r, { path: r?.path })
    return r
  } catch (e) {
    recordSpeed(name, stage.times, null, { ok: false, error: String((e as Error)?.message ?? e) })
    throw e
  }
}
