/**
 * Visible stages for long private operations (proof + relay take several seconds): a small step bar, the current
 * stage in words and the seconds elapsed, fed by the worker's `progress` messages (client VaultProgress). One operation
 * shows its stages at a time; progress that arrives with no operation running (sync, background ticket upkeep) goes
 * to the popup's status line, or nowhere.
 */
import { fromWire } from '../shared/json'
import { h } from './dom'

export const PRIVATE_STEPS = ['Prepare proof', 'Send privately', 'Confirm']
export const SHIELD_STEPS = ['Approve', 'Deposit', 'Confirm']

interface Stage {
  el: HTMLElement
  set(text: string, step?: number): void
  note(text: string): void
  mark?(mark: string): void
}

/** page-clock times of the last run of a stage box (speed log) */
export interface StageTimes {
  clickAt: number
  includedAt?: number
}

let active: Stage | null = null
let idleLine: HTMLElement | null = null

/** where progress goes when no operation is running (the popup's status line) */
export function setIdleLine(el: HTMLElement) {
  idleLine = el
}

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** a VaultProgress event in words: the stage (with its step) or a one-off note */
export function describe(p: any, shield = false): { text?: string; step?: number; note?: string } | null {
  switch (p?.stage) {
    case 'syncing': return { text: 'Syncing your private balance…' }
    case 'merging': return { text: `Combining small parts of your balance (${p.step} of ${p.of})…`, step: 0 }
    case 'route': return p.rejected ? { text: 'A route failed the safety check. Trying another…', step: 0 } : { text: 'Best route found. Preparing the proof…', step: 0 }
    case 'proving': return { text: 'Preparing the private proof…', step: 0 }
    case 'retrying': return { text: 'The vault was busy. Preparing a fresh proof…', step: 0 }
    case 'relaying': return p.hash ? { text: 'Sent privately. Waiting for confirmation…', step: 2 } : { text: 'Sending privately…', step: 1 }
    case 'approving': return { text: 'Approving the token for the vault (public)…', step: 0 }
    case 'depositing': return { text: shield ? 'Depositing into the vault (public). Waiting for confirmation…' : 'Depositing…', step: shield ? 2 : 1 }
    case 'fee-visible': return { note: 'No private HYPE for the fee: it is paid in this token, so the token is visible in this transaction.' }
    case 'gas-drop': return { note: 'A little HYPE for gas goes to the new address (included in the fee).' }
    case 'exit-queued': return { note: `Large withdrawal: the vault releases it after its 24 h safety delay (${new Date(Number(p.releaseAt) * 1000).toLocaleString()}).` }
    case 'scheduled': return { note: `Part of it is scheduled for later (private timing)${p.item?.notBefore ? `, around ${time(Number(p.item.notBefore))}` : ''}.` }
    default: return null // 'ticket' and unknown: background upkeep, not shown
  }
}

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type !== 'progress') return
  const p = fromWire(m.progress)
  // the wallet's click-to-inclusion marks (client timeline): signed -> sent -> included, shown as they happen
  if (p?.stage === 'mark') {
    active?.mark?.(String(p.mark))
    return
  }
  if (active) {
    const d = describe(p, active.el.dataset.kind === 'shield')
    if (d?.text) active.set(d.text, d.step)
    if (d?.note) active.note(d.note)
    return
  }
  if (idleLine && p?.stage === 'syncing') idleLine.textContent = 'Syncing your private balance…'
})

/**
 * a stage box for one form. `run(first, fn)` shows the stages while `fn` runs and clears them after (the form's
 * done / error line takes over).
 */
export function stageBox(steps: string[], kind: 'private' | 'shield' = 'private') {
  const bar = h('div', { class: 'steps' }, steps.map((t) => h('span', { title: t }, t)))
  const label = h('span', { class: 'stage-text' })
  const secs = h('span', { class: 'stage-time' })
  const notes = h('div', { class: 'stage-notes' })
  const line = h('div', { class: 'row between' }, label, secs)
  const el = h('div', { class: 'stage', role: 'status', 'aria-live': 'polite', 'data-testid': 'stage', 'data-kind': kind, hidden: true },
    bar, line, notes)
  const stage: Stage = {
    el,
    set(text, step) {
      label.textContent = text
      if (step !== undefined) bar.querySelectorAll('span').forEach((s, i) => { s.className = i < step ? 'on' : i === step ? 'now' : '' })
    },
    note(text) {
      if (![...notes.children].some((c) => c.textContent === text)) notes.append(h('div', null, text))
    },
  }
  const times: StageTimes = { clickAt: 0 }
  async function run<T>(first: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now()
    times.clickAt = t0
    times.includedAt = undefined
    el.hidden = bar.hidden = line.hidden = false
    notes.replaceChildren()
    stage.set(first, 0)
    secs.textContent = ''
    const tick = setInterval(() => { if (times.includedAt === undefined) secs.textContent = `${Math.round((Date.now() - t0) / 1000)} s` }, 1000)
    stage.mark = (m) => {
      if (times.includedAt !== undefined) return
      if (m === 'signed' || m === 'proof-ready') stage.set('Signed. Sending privately…', 1)
      else if (m === 'submitted' || m === 'relayer-sent') stage.set('Sent. Waiting for the block…', 2)
      else if (m === 'included') {
        times.includedAt = Date.now()
        const s = ((times.includedAt - t0) / 1000).toFixed(2)
        stage.set(`Included in ${s} s`, steps.length)
        secs.textContent = `${s} s`
      }
    }
    active = stage
    try {
      return await fn()
    } finally {
      clearInterval(tick)
      if (active === stage) active = null
      // notes (fee paid in the token, gas drop, scheduled part, 24 h exit) stay after the operation
      bar.hidden = line.hidden = true
      el.hidden = !notes.children.length
    }
  }
  return { el, run, times }
}
