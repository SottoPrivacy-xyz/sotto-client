/**
 * DOM helpers shared by the popup pages. No framework, no innerHTML: text is always set with textContent (h() appends
 * strings as text nodes), so values from sites, Hyperliquid or the network can never inject markup.
 */
import { formatUnits } from 'viem'
import { fromWire } from '../shared/json'
import { humanError } from './humanize'

export type Child = Node | string | number | null | undefined | false
export type Props = Record<string, any>

export function h(tag: string, props: Props | null = null, ...children: (Child | Child[])[]): HTMLElement {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v)
    else if (k === 'class') el.className = v
    else if (k === 'value') (el as HTMLInputElement).value = v
    else if (k === 'checked') (el as HTMLInputElement).checked = !!v
    else if (k === 'disabled') (el as HTMLButtonElement).disabled = !!v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(typeof c === 'number' ? String(c) : c)
  return el
}

export async function call<T = any>(action: string, args?: unknown): Promise<T> {
  const r = await chrome.runtime.sendMessage({ ui: action, args })
  if (!r?.ok) throw new Error(r?.error ?? 'no response from the wallet')
  return fromWire(r.result)
}

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`
export const fmt = (v: bigint | null | undefined, d: number, max = 6) => {
  if (v === null || v === undefined) return '—'
  const [i, f = ''] = formatUnits(v, d).split('.')
  const ff = f.slice(0, max).replace(/0+$/, '')
  return ff ? `${i}.${ff}` : i
}
export const field = (labelText: string, input: HTMLElement, hintText?: string) =>
  h('div', null, h('label', null, labelText), input, hintText ? h('div', { class: 'hint' }, hintText) : null)
/** one short line under a heading or a field that explains a term */
export const hint = (text: string) => h('p', { class: 'hint' }, text)
export const errBox = () => h('div', { class: 'err', role: 'alert' })
/**
 * an error as a plain sentence with the next step (humanize.ts); the original message stays one click away under
 * "Details" for support
 */
export const setErr = (box: HTMLElement, e: unknown) => {
  if (!e) return void box.replaceChildren()
  const x = humanError(e)
  box.replaceChildren(h('span', null, x.text))
  if (x.detail) box.append(h('details', { class: 'tech' }, h('summary', null, 'Details'), h('span', { class: 'mono' }, x.detail)))
}
/** an error as a standalone block (load failures): sentence, details, optional retry */
export function errorBlock(e: unknown, retry?: () => void, testid?: string) {
  const box = h('div', { class: 'err block', role: 'alert', 'data-testid': testid })
  setErr(box, e)
  if (retry) box.append(h('div', null, h('button', { class: 'small', onclick: retry }, 'Try again')))
  return box
}

/**
 * runs an action with a busy button and an error line. While it runs the button is disabled and shows `busy`
 * (with a small spinner); its label comes back afterwards.
 */
export function action(btn: HTMLButtonElement, box: HTMLElement, fn: () => Promise<unknown>, busy?: string) {
  return async () => {
    const label = btn.textContent
    btn.disabled = true
    btn.classList.add('busy')
    if (busy) btn.textContent = busy
    setErr(box, null)
    try {
      await fn()
    } catch (e) {
      setErr(box, e)
    } finally {
      btn.disabled = false
      btn.classList.remove('busy')
      if (btn.isConnected) btn.textContent = label
    }
  }
}
