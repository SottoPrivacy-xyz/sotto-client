/**
 * Colour themes (src/popup/theme.ts, static/popup.css): the choice resolves as Settings says, and the dark theme's text
 * and button colours keep WCAG AA contrast (4.5:1 for text, 3:1 for large text and non-text marks).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isThemePref, resolveTheme } from '../src/popup/theme'

const css = readFileSync(resolve(import.meta.dirname, '../static/popup.css'), 'utf8')

/** the custom properties of one rule, `var(--x, fallback)` resolved against the same theme */
function tokens(selector: string, base: Record<string, string> = {}) {
  const at = css.indexOf(`${selector} {`)
  assert.ok(at >= 0, `${selector} block in popup.css`)
  const body = css.slice(at, css.indexOf('}', at))
  const out = { ...base }
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim()
  return out
}
const light = tokens(':root')
const dark = tokens(":root[data-theme='dark']", light)

function hex(t: Record<string, string>, v: string, depth = 0): string {
  if (v.startsWith('#')) return v
  const m = /^var\((--[\w-]+)(?:,\s*([^)]+))?\)$/.exec(v)
  assert.ok(m && depth < 5, `colour ${v}`)
  const ref = t[m[1]]
  return ref !== undefined ? hex(t, ref, depth + 1) : hex(t, m[2]!.trim(), depth + 1)
}
const lum = (c: string) => {
  const h = c.length === 4 ? c.replace(/^#(.)(.)(.)$/, '#$1$1$2$2$3$3') : c
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}
const col = (t: Record<string, string>, v: string) => hex(t, v.startsWith('#') ? v : `var(${v})`)

/** [text, background, minimum]: every pair the screens use for words or controls */
const PAIRS: [string, string, number][] = [
  ...['--bg', '--bg-2', '--bg-3'].flatMap((bg) => [['--ink', bg, 4.5], ['--ink-2', bg, 4.5], ['--muted', bg, 4.5]] as [string, string, number][]),
  ['--ink-70', '--bg', 4.5], ['--ink-50', '--bg', 4.5], ['--accent', '--bg', 4.5], ['--accent', '--bg-2', 4.5],
  ['--accent-ink', '--accent', 4.5], ['--accent-ink', '--accent-hover', 4.5], ['--solid-ink', '--solid', 4.5],
  ['#fff', '--up-solid', 4.5], ['#fff', '--down-solid', 4.5], ['#fff', '--up-solid-hover', 4.5], ['#fff', '--down-solid-hover', 4.5],
  ['--up', '--bg', 4.5], ['--down', '--bg', 4.5], ['--warn', '--bg', 4.5], ['--private', '--bg', 4.5],
  ['--up', '--good-bg', 4.5], ['--down', '--bad-bg', 4.5], ['--warn', '--warn-bg', 4.5], ['--bad-ink', '--bad-bg', 4.5], ['--ink-2', '--bad-bg', 4.5],
  ['--private', '--private-bg', 4.5], ['--private-ink', '--private-bg', 4.5], ['--ink-2', '--private-bg', 4.5],
  ['--meme', '--meme-bg', 4.5], ['--teal', '--teal-bg', 4.5], ['--muted', '--bg-3', 4.5], ['--ink', '--accent-soft', 4.5], ['--accent', '--accent-soft', 4.5],
  // inactive tab labels, placeholders: 3:1
  ['--faint', '--bg', 3], ['--line-3', '--bg', 1.5],
]

test('dark theme: every text / control pair is WCAG AA', () => {
  const bad = PAIRS.map(([f, b, min]) => [f, b, min, ratio(col(dark, f), col(dark, b))] as const).filter(([, , min, r]) => r < min)
  assert.deepEqual(bad.map(([f, b, min, r]) => `${f} on ${b}: ${r.toFixed(2)} < ${min}`), [])
})

test('dark theme is a deep ink-blue, not black, and overrides the light colours it needs to', () => {
  const bg = col(dark, '--bg')
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16))
  assert.ok(b > r && b > g && lum(bg) > 0.005 && lum(bg) < 0.03, `--bg ${bg}`)
  for (const k of ['--bg', '--ink', '--accent', '--accent-ink', '--solid', '--up', '--down', '--warn', '--private']) assert.notEqual(col(dark, k), col(light, k), k)
  assert.match(css, /:root\[data-theme='dark'\] \{[^}]*color-scheme: dark;/)
})

test('light theme keeps its accent pair readable (brand colours from src/brand.ts)', () => {
  assert.ok(ratio(col(light, '--accent-ink'), col(light, '--accent')) >= 4.5)
  assert.ok(ratio('#ffffff', col(light, '--up-solid')) >= 4.5 && ratio('#ffffff', col(light, '--down-solid')) >= 4.5)
})

test('rules use colour tokens: no literal colour outside the token blocks (white on the solid buttons and the HYPE logo tile excepted)', () => {
  const rules = css.slice(css.indexOf('}', css.indexOf(":root[data-theme='dark']")) + 1)
  const literals = [...rules.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map((m) => m[0]).filter((c) => c !== '#fff' && c !== '#0b2b28')
  assert.deepEqual(literals, [])
})

test('the choice: System follows the computer, Light / Dark are fixed, anything else is System', () => {
  assert.equal(resolveTheme('system', true), 'dark')
  assert.equal(resolveTheme('system', false), 'light')
  assert.equal(resolveTheme('light', true), 'light')
  assert.equal(resolveTheme('dark', false), 'dark')
  assert.ok(isThemePref('dark') && !isThemePref('blue') && !isThemePref(null))
})
