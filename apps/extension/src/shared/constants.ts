/**
 * Brand-NEUTRAL internal constants. Never derive these from src/brand.ts: changing them would change keys, lose
 * stored data or break running pages. Rename-safe by design.
 */

/** window.postMessage channel between the injected provider (MAIN world) and the content script */
export const PAGE_CHANNEL = 'wx-provider/v1'

/** chrome.runtime port names */
export const PORT_PROVIDER = 'wx-provider'
export const PORT_UI = 'wx-ui'

export { STORE, STATE_KEY_INFO, DEFAULT_AUTOLOCK_MINUTES } from '@sotto/wallet-core/constants'
export const KEEPALIVE_MS = 20_000
/** max simultaneous approval windows per origin (stops popup spam) */
export const MAX_PENDING_PER_ORIGIN = 3
