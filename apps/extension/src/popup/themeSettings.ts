/** Settings → Theme: System / Light / Dark (theme.ts). */
import { h, hint } from './dom'
import { REGULAR } from './phosphor'
import { THEME_PREFS, cachedThemePref, setThemePref, type ThemePref } from './theme'

// the row's icon: a ring with its left half filled (nonzero fill: outer circle, hole, half disc), on Phosphor's 256 grid
REGULAR.circleHalf ??= ['M128,24a104,104,0,1,1,0,208a104,104,0,1,1,0-208ZM128,40a88,88,0,1,0,0,176a88,88,0,1,0,0-176ZM128,216A88,88,0,0,1,128,40Z']

export const THEME_LABEL: Record<ThemePref, string> = { system: 'System', light: 'Light', dark: 'Dark' }
export const themeLabel = () => THEME_LABEL[cachedThemePref()]

export function themeSettings(body: HTMLElement) {
  const ok = h('div', { class: 'ok' })
  const current = cachedThemePref()
  const opts = h('div', { class: 'radio-list', 'data-testid': 'theme-options' }, ...THEME_PREFS.map((p) => {
    const r = h('input', { type: 'radio', name: 'theme', value: p, checked: p === current, 'data-testid': `theme-${p}` }) as HTMLInputElement
    r.onchange = () => {
      ok.textContent = ''
      void setThemePref(p).then(() => { ok.textContent = 'Saved' }, () => {})
    }
    return h('label', { class: 'radio' }, r, h('span', null, p === 'system' ? 'System (same as your computer)' : THEME_LABEL[p]))
  }))
  body.append(h('p', { class: 'field-label' }, 'Theme'), opts,
    hint('System switches between light and dark together with your computer. Applies to the popup, the side panel and every Sotto window.'), ok)
}
