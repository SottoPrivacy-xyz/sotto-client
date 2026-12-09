/**
 * Content script (isolated world, top frame only). A dumb relay between the injected provider (MAIN world, via
 * window.postMessage) and the service worker (via a runtime port). It holds no state and makes no decisions: the
 * worker learns the site's origin from Chrome (port.sender.origin), not from anything the page sends.
 *
 * The port is opened lazily on the first request, so pages that never use the wallet never wake the worker.
 */
import { PAGE_CHANNEL, PORT_PROVIDER, KEEPALIVE_MS } from '../shared/constants'

let port: chrome.runtime.Port | null = null
let used = false
/** requests in flight: id -> method */
const pending = new Map<number, string>()
/** requests that can move money: when the worker goes away while one runs, nobody here knows whether it was sent */
const MAY_HAVE_SENT = new Set(['sotto_requestPayment', 'sotto_swap', 'sotto_submitPrepared', 'sotto_ticket', 'sotto_hyperEvmSend', 'sotto_perpsFund', 'sotto_perpsOrder', 'sotto_perpsClose'])
const UNKNOWN = { code: 5004, message: 'The transaction may have been sent. Do not send it again: check the Sotto wallet first.', data: { reason: 'OUTCOME_UNKNOWN', sent: 'unknown' } }
let ping: ReturnType<typeof setInterval> | undefined

const toPage = (msg: Record<string, unknown>) => window.postMessage({ channel: PAGE_CHANNEL, ...msg }, location.origin === 'null' ? '*' : location.origin)

function connect() {
  if (port) return port
  const p = chrome.runtime.connect({ name: PORT_PROVIDER })
  p.onMessage.addListener((m: any) => {
    if (typeof m?.id === 'number') {
      pending.delete(m.id)
      toPage({ dir: 'res', id: m.id, result: m.result, error: m.error })
    } else if (typeof m?.event === 'string') toPage({ dir: 'evt', event: m.event, data: m.data })
    if (!pending.size) stopPing()
  })
  p.onDisconnect.addListener(() => {
    port = null
    stopPing()
    // the worker restarted (or the extension was updated): fail what was in flight, reconnect for events
    for (const [id, method] of pending) toPage({ dir: 'res', id, error: MAY_HAVE_SENT.has(method) ? UNKNOWN : { code: 4900, message: 'Wallet disconnected, please retry' } })
    pending.clear()
    if (used && chrome.runtime?.id) setTimeout(() => { try { connect() } catch {} }, 250)
  })
  port = p
  return p
}

function stopPing() {
  clearInterval(ping)
  ping = undefined
}

window.addEventListener('message', (e: MessageEvent) => {
  if (e.source !== window) return
  const d = e.data
  if (!d || d.channel !== PAGE_CHANNEL || d.dir !== 'req' || typeof d.id !== 'number' || typeof d.method !== 'string') return
  used = true
  try {
    connect().postMessage({ id: d.id, method: d.method, params: d.params })
    pending.set(d.id, d.method)
    // while a request waits for the user, keep the worker alive
    ping ??= setInterval(() => port?.postMessage({ type: 'ping' }), KEEPALIVE_MS)
  } catch {
    toPage({ dir: 'res', id: d.id, error: { code: 4900, message: 'Wallet unavailable (extension reloaded?): refresh the page', data: { reason: 'UNREACHABLE', sent: false } } })
  }
})
