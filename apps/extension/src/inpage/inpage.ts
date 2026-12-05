/**
 * Injected provider (page MAIN world, document_start). EIP-1193 + EIP-6963.
 *
 * Coexistence: announced via EIP-6963 always; `window.ethereum` is only set when no other wallet set it first, and it
 * stays configurable so MetaMask & co. can replace it. Nothing here is trusted: the page can tamper with this object
 * freely; every decision is made in the service worker.
 */
import { BRAND, logoDataUri } from '../brand'
import { PAGE_CHANNEL } from '../shared/constants'

type Listener = (...args: any[]) => void

class ProviderRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message)
  }
}

class Provider {
  private nextId = 1
  private readonly calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private chainId: string | null = null
  private accounts: string[] = []

  constructor() {
    window.addEventListener('message', (e: MessageEvent) => {
      if (e.source !== window) return
      const d = e.data
      if (!d || d.channel !== PAGE_CHANNEL) return
      if (d.dir === 'res' && typeof d.id === 'number') {
        const c = this.calls.get(d.id)
        if (!c) return
        this.calls.delete(d.id)
        if (d.error) c.reject(new ProviderRpcError(d.error.code ?? -32603, d.error.message ?? 'error', d.error.data))
        else c.resolve(d.result)
      } else if (d.dir === 'evt' && typeof d.event === 'string') {
        if (d.event === 'chainChanged') this.chainId = d.data
        if (d.event === 'accountsChanged') {
          if (JSON.stringify(d.data) === JSON.stringify(this.accounts)) return
          this.accounts = d.data
        }
        this.fire(d.event, d.data)
      }
    })
  }

  request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<any> {
    if (!args || typeof args !== 'object' || typeof args.method !== 'string') {
      return Promise.reject(new ProviderRpcError(-32600, 'request() needs { method, params? }'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.calls.set(id, {
        resolve: (r) => {
          if (args.method === 'eth_chainId') this.chainId = r as string
          if (args.method === 'eth_requestAccounts' || args.method === 'eth_accounts') this.accounts = r as string[]
          resolve(r)
        },
        reject,
      })
      window.postMessage({ channel: PAGE_CHANNEL, dir: 'req', id, method: args.method, params: args.params }, location.origin === 'null' ? '*' : location.origin)
    })
  }

  on(event: string, fn: Listener) {
    let s = this.listeners.get(event)
    if (!s) this.listeners.set(event, (s = new Set()))
    s.add(fn)
    return this
  }

  once(event: string, fn: Listener) {
    const w: Listener = (...a) => {
      this.removeListener(event, w)
      fn(...a)
    }
    return this.on(event, w)
  }

  removeListener(event: string, fn: Listener) {
    this.listeners.get(event)?.delete(fn)
    return this
  }

  off(event: string, fn: Listener) {
    return this.removeListener(event, fn)
  }

  removeAllListeners(event?: string) {
    if (event) this.listeners.delete(event)
    else this.listeners.clear()
    return this
  }

  isConnected() {
    return true
  }

  /** legacy: some dapps still call enable() */
  enable() {
    return this.request({ method: 'eth_requestAccounts' })
  }

  /** legacy sendAsync / send(payload, cb) used by old web3 libraries */
  sendAsync(payload: { id?: number; method: string; params?: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
    this.request(payload).then((result) => cb(null, { id: payload.id, jsonrpc: '2.0', result }), (err) => cb(err))
  }

  send(methodOrPayload: any, paramsOrCb?: any) {
    if (typeof methodOrPayload === 'string') return this.request({ method: methodOrPayload, params: paramsOrCb })
    if (typeof paramsOrCb === 'function') return this.sendAsync(methodOrPayload, paramsOrCb)
    throw new Error('synchronous send is not supported; use request()')
  }

  private fire(event: string, data: unknown) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try {
        fn(data)
      } catch (e) {
        setTimeout(() => { throw e })
      }
    }
  }
}

const provider = new Provider()
Object.defineProperty(provider, BRAND.providerFlag, { value: true })

// EIP-6963: multi-wallet discovery
const info = Object.freeze({ uuid: crypto.randomUUID(), name: BRAND.name, icon: logoDataUri(), rdns: BRAND.rdns })
const detail = Object.freeze({ info, provider })
const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
window.addEventListener('eip6963:requestProvider', announce)
announce()

// legacy window.ethereum: only if nobody else claimed it
if (!(window as any).ethereum) {
  try {
    Object.defineProperty(window, 'ethereum', { value: provider, configurable: true, writable: true })
    window.dispatchEvent(new Event('ethereum#initialized'))
  } catch {}
}
