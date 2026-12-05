/**
 * UI kit of the wallet screens: line icons (SVG built with createElementNS, no markup strings), token avatars, money
 * formatting, the sub-page header and small controls. Flat, solid surfaces; every size is a whole pixel.
 */
import { formatUnits } from 'viem'
import { h, type Child } from './dom'
import { REGULAR, BOLD, FILL } from './phosphor'

const NS = 'http://www.w3.org/2000/svg'

export type IconWeight = 'regular' | 'bold' | 'fill'

/**
 * One icon set everywhere: Phosphor (MIT, phosphor.ts). Regular (1.5 px at 24) for the interface, Bold for glyphs at
 * 16 px and below and inside the round action buttons, Fill for the selected tab. Always whole-pixel sizes.
 * A numeric third argument (old call sites) above 2.2 means Bold.
 */
export function icon(name: string, size = 20, weight: IconWeight | number = 'regular'): SVGSVGElement {
  let w: IconWeight = typeof weight === 'number' ? (weight > 2.2 ? 'bold' : 'regular') : weight
  if (w === 'regular' && size <= 14 && BOLD[name]) w = 'bold' // thin strokes vanish at small sizes
  const paths = (w === 'fill' ? FILL[name] : w === 'bold' ? BOLD[name] : undefined) ?? REGULAR[name] ?? REGULAR.info
  const px = Math.round(size)
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 256 256')
  svg.setAttribute('width', String(px))
  svg.setAttribute('height', String(px))
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', `ico ico-${w}`)
  for (const d of paths) {
    const p = document.createElementNS(NS, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

// ------------------------------------------------------------------ token avatars

const BRAND_COLOR: Record<string, string> = {
  HYPE: '#0e8a7d', WHYPE: '#0e8a7d', KHYPE: '#0b6f65', USDC: '#2775ca', USDT0: '#1f9a76', USDP: '#3c6ea8',
  UBTC: '#e8891c', BTC: '#e8891c', UETH: '#5b73d6', ETH: '#5b73d6', KNTQ: '#6b4fd1', MONTRA: '#b0457a', SOL: '#7b4ce0',
}
const PALETTE = ['#2f6fb4', '#7a4fc9', '#c2416b', '#1f8a6b', '#c27a12', '#3a5a9a', '#9a3f9a', '#1d7f9a']

/** logos packaged with the extension (static/tokens, see SOURCES.txt): shown with no network request */
const PACKAGED: Record<string, string> = {
  HYPE: 'HYPE', WHYPE: 'HYPE', USDC: 'USDC', UBTC: 'BTC', BTC: 'BTC', UETH: 'ETH', ETH: 'ETH', USDT0: 'USDT', USDT: 'USDT',
  KHYPE: 'KHYPE', SOL: 'SOL', XRP: 'XRP', PURR: 'PURR', USDH: 'USDH', USDE: 'USDE', TSLA: 'TSLA', EQTSLA: 'TSLA',
  NVDA: 'NVDA', EQNVDA: 'NVDA', WNVDAX: 'NVDA',
}

/** the indexer that serves other logos (memes, Hyperliquid coins) through /v1/memes/:token/image and /v1/icons/hl/:name */
let iconBase = ''
export const setIconBase = (indexerUrl: string | undefined) => { iconBase = (indexerUrl ?? '').replace(/\/+$/, '') }

/**
 * Logos seen in lists the user browsed: in memory + chrome.storage.session (64 px WebP data URLs, at most 300 entries /
 * ~1.5 MB; RAM only, gone when the browser closes), so they show instantly while the browser is open without asking
 * the server. Never chrome.storage.local: the token addresses the user looked at are browsing history and the disk
 * holds none (review-3 I-9).
 */
const CACHE_KEY = 'wx.icons.v1'
const CACHE_MAX = 300
let iconCache: Record<string, string> = {}
let saveTimer: ReturnType<typeof setTimeout> | undefined
export const iconsReady: Promise<void> = (async () => {
  try {
    void chrome.storage.local.remove(CACHE_KEY).catch(() => {}) // the pre-1.0.1 copy on disk
    const v = (await chrome.storage.session.get(CACHE_KEY))?.[CACHE_KEY]
    if (v && typeof v === 'object') iconCache = { ...(v as Record<string, string>), ...iconCache }
  } catch {}
})()
const cache = () => iconCache
function remember(key: string, img: HTMLImageElement) {
  try {
    const c = document.createElement('canvas')
    c.width = c.height = 64
    c.getContext('2d')!.drawImage(img, 0, 0, 64, 64)
    const url = c.toDataURL('image/webp', 0.85)
    if (url.length > 16_000) return
    const keys = Object.keys(iconCache)
    if (keys.length >= CACHE_MAX) delete iconCache[keys[0]]
    iconCache[key] = url
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => void chrome.storage.session.set({ [CACHE_KEY]: iconCache }).catch(() => {}), 500)
  } catch {}
}

export interface IconSource {
  /** Elysium token address (meme logos) */
  address?: string
  /** Hyperliquid icon name: a perp coin (`DOGE`, `xyz:TSLA`) or `<BASE>_spot` */
  hl?: string
  /**
   * load from the indexer when not packaged / cached. Lists the user BROWSES (swap picker, markets) may; Home and
   * Activity (what the user holds) never do, so the server is not told which tokens are in the private balance:
   * they show packaged or previously seen logos, else initials.
   */
  fetch?: boolean
}

export function tokenAvatar(symbol: string, size = 32, src: IconSource = {}) {
  const s = symbol.replace(/^@/, '').toUpperCase()
  let color = BRAND_COLOR[s]
  if (!color) {
    let x = 0
    for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0
    color = PALETTE[x % PALETTE.length]
  }
  const letters = s.replace(/^W(?=HYPE|NVDA|QQQ|SPY)/, '').replace(/^EQ(?=[A-Z])/, '').slice(0, 2)
  const el = h('span', { class: 'avatar', 'data-logo': PACKAGED[s] ?? null, style: `width:${size}px;height:${size}px;background:${color};font-size:${size >= 32 ? 12 : 10}px`, 'aria-hidden': 'true' }, letters)
  const key = src.address ? `a:${src.address.toLowerCase()}` : src.hl ? `h:${src.hl}` : ''
  const packaged = PACKAGED[s]
  const cached = key ? cache()[key] : undefined
  const remote = !src.fetch || !iconBase ? '' : src.address ? `${iconBase}/v1/memes/${src.address}/image` : src.hl ? `${iconBase}/v1/icons/hl/${encodeURIComponent(src.hl)}` : ''
  const url = packaged ? `tokens/${packaged}.svg` : cached ?? remote
  if (!url) return el
  const img = h('img', { alt: '', width: size, height: size, decoding: 'async', loading: 'lazy' }) as HTMLImageElement
  if (url === remote) img.crossOrigin = 'anonymous'
  // in the avatar from the start (a detached lazy image never loads); covers the initials once loaded: no layout shift
  img.onload = () => {
    el.classList.add('img')
    if (url === remote && key) remember(key, img)
  }
  img.onerror = () => img.remove() // initials stay
  img.src = url
  el.append(img)
  return el
}

// ------------------------------------------------------------------ numbers

export const usd = (n: number | null | undefined, o: { sign?: boolean; dp?: number } = {}) => {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const a = Math.abs(n)
  const dp = o.dp ?? (a > 0 && a < 0.01 ? 6 : 2)
  const s = a.toLocaleString('en-US', { minimumFractionDigits: Math.min(dp, 2), maximumFractionDigits: dp })
  return `${n < 0 ? '-' : o.sign ? '+' : ''}$${s}`
}
export const pct = (n: number | null | undefined) =>
  n === null || n === undefined || !Number.isFinite(n) ? '—' : Math.abs(n) < 0.005 ? '0.00%' : `${n > 0 ? '+' : ''}${n.toFixed(2)}%`
export const dir = (n: number | null | undefined) => (n === null || n === undefined || n === 0 ? 'flat' : n > 0 ? 'up' : 'down')

/** token amount for lists: up to 6 significant decimals, thousands separators */
export function amount(v: bigint | null | undefined, decimals: number, max = 6) {
  if (v === null || v === undefined) return '—'
  const [i, f = ''] = formatUnits(v, decimals).split('.')
  const int = BigInt(i).toLocaleString('en-US')
  const frac = f.slice(0, Number(i) === 0 ? max : Math.min(max, 4)).replace(/0+$/, '')
  return frac ? `${int}.${frac}` : int
}
export const price = (n: number | null | undefined) => {
  if (n === null || n === undefined || !Number.isFinite(n) || n === 0) return '—'
  const a = Math.abs(n)
  return a >= 1
    ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: a >= 1000 ? 2 : 4 })}`
    : `$${Number(n.toPrecision(4)).toString()}`
}
export const shortAddr = (a: string) => (a.startsWith('sotto1') ? `${a.slice(0, 9)}…${a.slice(-4)}` : `${a.slice(0, 6)}…${a.slice(-4)}`)

// ------------------------------------------------------------------ pieces

/** sub-page header: back arrow, centered title, optional right control */
export function pageHead(title: string, back: () => void, right?: Child) {
  return h('header', { class: 'pagehead' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', 'data-testid': 'back', onclick: back }, icon('back')),
    h('h1', null, title),
    right ?? h('span', { class: 'icon-btn ghost' }))
}

/** a small tag: Private / Public / Main / Meme / Hyperliquid spot */
export const tag = (text: string, kind = '') => h('span', { class: `tag ${kind}` }, text)

/** segmented control */
export function segmented<T extends string>(options: readonly (readonly [T, string])[], value: T, onChange: (v: T) => void, testid?: string) {
  const el = h('div', { class: 'segmented', role: 'tablist', 'data-testid': testid })
  const draw = (v: T) => el.replaceChildren(...options.map(([k, label]) =>
    h('button', { class: k === v ? 'on' : '', role: 'tab', 'aria-selected': k === v ? 'true' : 'false', 'data-value': k, onclick: () => { draw(k); onChange(k) } }, label)))
  draw(value)
  return el
}

/** copy button that shows a check for a moment */
export function copyButton(text: () => string, label: string, testid?: string) {
  const b = h('button', { class: 'icon-btn small', 'aria-label': label, title: label, 'data-testid': testid }, icon('copy', 16)) as HTMLButtonElement
  b.onclick = async (e) => {
    e.stopPropagation()
    await navigator.clipboard.writeText(text()).catch(() => {})
    b.replaceChildren(icon('check', 16))
    b.classList.add('done')
    setTimeout(() => { b.replaceChildren(icon('copy', 16)); b.classList.remove('done') }, 1400)
  }
  return b
}

/** one row of a settings / menu list */
export function listRow(o: { icon?: string; title: string; sub?: string; right?: Child; onclick?: () => void; danger?: boolean; testid?: string }) {
  return h(o.onclick ? 'button' : 'div', { class: `lrow${o.danger ? ' danger' : ''}`, onclick: o.onclick, 'data-testid': o.testid },
    o.icon ? h('span', { class: 'lrow-ico' }, icon(o.icon, 20)) : null,
    h('span', { class: 'lrow-text' }, h('span', { class: 'lrow-title' }, o.title), o.sub ? h('span', { class: 'lrow-sub' }, o.sub) : null),
    o.right ?? (o.onclick ? h('span', { class: 'lrow-chev' }, icon('right', 18)) : null))
}

/** bottom sheet / dropdown overlay that closes on the scrim */
export function overlay(content: HTMLElement, o: { kind?: 'sheet' | 'menu'; onClose?: () => void } = {}) {
  const scrim = h('div', { class: `overlay ${o.kind ?? 'sheet'}` })
  const close = () => { scrim.remove(); o.onClose?.() }
  scrim.onclick = (e) => { if (e.target === scrim) close() }
  scrim.append(content)
  document.body.append(scrim)
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', esc) } }
  document.addEventListener('keydown', esc)
  return close
}
