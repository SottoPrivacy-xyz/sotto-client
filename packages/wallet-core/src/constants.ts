/**
 * Brand-NEUTRAL wallet constants shared by the extension and the site wallet. Never derive these from a brand name:
 * changing them would change keys or lose stored data. Rename-safe by design.
 */

/** storage keys (chrome.storage in the extension, IndexedDB in the site wallet) */
export const STORE = {
  vault: 'wx.vault.v1', // client encryptVault() output: scrypt + XChaCha20-Poly1305 over the seed phrase
  state: 'wx.state.v1', // encrypted private state (accounts, permissions, networks, service URLs)
  settings: 'wx.settings.v1', // non-secret settings readable while locked (auto-lock minutes)
  phishing: 'wx.phishing.v1', // public phishing lists cache
  originChains: 'wx.originChains.v1', // chrome.storage.session only: per-origin selected chain (never on disk)
  session: 'wx.session.v1', // chrome.storage.session only: unlocked phrases + last activity (survives worker restarts, not browser restarts)
} as const

/** HKDF label for the key that encrypts the private state (derived from the seed phrase) */
export const STATE_KEY_INFO = 'wx/state-key/v1'

/** extension default (owner, 2026-12-01): ask for the password after 20 minutes without use */
export const DEFAULT_AUTOLOCK_MINUTES = 20
/** Settings -> Auto-lock choices in minutes; 0 = when the browser closes */
export const AUTOLOCK_CHOICES = [5, 10, 20, 60, 240, 0] as const
