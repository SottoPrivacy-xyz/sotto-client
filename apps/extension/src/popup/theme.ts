/**
 * Colour theme of the extension pages: System (follows the OS, default) / Light / Dark.
 *
 * The choice is not secret, so it lives in plaintext chrome.storage.local (`wx.theme.v1`, the durable copy) and in
 * localStorage (a synchronous cache). theme.js (themeBoot.ts, a classic script in popup.html's <head>) reads the cache
 * before the first paint and sets <html data-theme="light|dark">, so a dark page never flashes white; popup.css keys every
 * colour off that attribute. The popup then checks chrome.storage.local and follows changes made in another open view
 * (popup and side panel at the same time).
 */
export type ThemePref = 'system' | 'light' | 'dark'

export const THEME_KEY = 'wx.theme.v1'
export const THEME_PREFS: readonly ThemePref[] = ['system', 'light', 'dark']
const DARK_QUERY = '(prefers-color-scheme: dark)'

export const isThemePref = (v: unknown): v is ThemePref => typeof v === 'string' && (THEME_PREFS as readonly string[]).includes(v)

/** the cached choice (localStorage can be unavailable or cleared: then System) */
export function cachedThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(THEME_KEY)
    return isThemePref(v) ? v : 'system'
  } catch {
    return 'system'
  }
}

const systemDark = () => {
  try {
    return matchMedia(DARK_QUERY).matches
  } catch {
    return false
  }
}

/** what a choice means right now */
export const resolveTheme = (pref: ThemePref, dark = systemDark()): 'light' | 'dark' => (pref === 'system' ? (dark ? 'dark' : 'light') : pref)

/** sets the attributes popup.css reads; no storage */
export function paintTheme(pref: ThemePref = cachedThemePref()) {
  const root = document.documentElement
  root.dataset.theme = resolveTheme(pref)
  root.dataset.themePref = pref
}

/** theme.js: paint before the first frame and follow the OS while the choice is System */
export function bootTheme() {
  paintTheme()
  try {
    matchMedia(DARK_QUERY).addEventListener('change', () => paintTheme())
  } catch {}
}

function cache(pref: ThemePref) {
  try {
    localStorage.setItem(THEME_KEY, pref)
  } catch {}
}

/** the Settings choice: shown at once, remembered in both places */
export async function setThemePref(pref: ThemePref) {
  cache(pref)
  paintTheme(pref)
  await chrome.storage?.local?.set({ [THEME_KEY]: pref })
}

/**
 * popup.js start: the durable copy wins over the cache (a cleared localStorage, a choice made in the side panel while this
 * page was closed), and a change made in another open page is followed.
 */
export function syncTheme() {
  const take = (v: unknown) => {
    if (!isThemePref(v) || v === cachedThemePref()) return
    cache(v)
    paintTheme(v)
  }
  void Promise.resolve(chrome.storage?.local?.get(THEME_KEY)).then((r) => take(r?.[THEME_KEY])).catch(() => {})
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[THEME_KEY]) take(changes[THEME_KEY].newValue)
  })
}
