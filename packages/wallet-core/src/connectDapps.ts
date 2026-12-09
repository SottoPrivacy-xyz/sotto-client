/**
 * SOTTO CONNECT, dApp tier: what a THIRD-PARTY site may do (connectDappTier.ts holds the flows, this file the rules). Every
 * origin that is not official is treated as hostile:
 *
 *  - DAPP_METHODS is an explicit allowlist. A sotto_* method added later is closed to third parties until it is added
 *    here AND handled in DappConnect.plan; nothing falls through to the official dispatcher.
 *  - DAPP_EVENTS is the same for events: none of them says anything about balances, perps, sessions or the lock.
 *  - a dApp grant carries `tier: 'dapp'`; official grants carry none. Neither is accepted on the other path.
 *  - errors are rewritten (dappError): a fixed text and code, never the internal message (it can name a balance, a
 *    note or a service). `data.sent` says whether money may have moved: false = certainly not, 'unknown' = it may have.
 *  - DappLimits bounds calls, quotes and windows per site (registrable domain: subdomains share one allowance).
 *
 * Pure logic, no DOM, no chrome.*.
 */
import { ERR, ProviderRpcError, rpcError } from './errors'
import { normalizeName } from './names'

export const DAPP_METHODS: ReadonlySet<string> = new Set([
  'sotto_connect', 'sotto_disconnect', 'sotto_getState', 'sotto_requestAddress', 'sotto_requestPayment', 'sotto_quote', 'sotto_swap',
])

/** the only event a third party gets: the user disconnected it in the wallet (no payload) */
export const DAPP_EVENTS: ReadonlySet<string> = new Set(['sotto_disconnected'])

/** a third party may ask for at most this slippage (the official site: MAX_SLIPPAGE_BPS) */
export const DAPP_MAX_SLIPPAGE_BPS = 500
export const DAPP_LABEL_MAX = 80
/** a payment link with its ML-KEM key is about 1,800 characters */
export const DAPP_TO_MAX = 4_096
/** an equal payment (site, recipient, token, amount) or swap (site, pair, amount) within this time is pointed out; one with an unknown outcome always */
export const DAPP_REPEAT_MS = 10 * 60_000

/**
 * Whether a NON-official origin may use the dApp tier: canonical https origins; in dev builds also http on this
 * computer. `http://localhost` and `http://127.0.0.1` are official in dev builds (connectOriginAllowed), so a dApp is
 * tried on `http://<name>.localhost` (Chrome resolves it to this computer). A host with a trailing dot is another
 * origin that reads like the real one: refused.
 */
export function dappOriginAllowed(origin: string, o: { dev: boolean }): boolean {
  let u: URL
  try {
    u = new URL(origin)
  } catch {
    return false // includes the opaque origin 'null'
  }
  if (u.origin !== origin || !u.hostname || u.hostname.endsWith('.')) return false
  if (u.protocol === 'https:') return true
  return o.dev && u.protocol === 'http:' && (u.hostname.endsWith('.localhost') || u.hostname === '[::1]')
}

/**
 * Country domains and the names right below them that are open to everybody (shop.co.uk belongs to one owner, co.uk to
 * nobody). Per country, because the same label is an ordinary name elsewhere: web.io and id.me have one owner each.
 */
const SECOND_LEVEL: Readonly<Record<string, string>> = {
  ae: 'co net org sch ac gov mil', ar: 'com edu gob gov int mil net org tur', at: 'ac co gv or', au: 'com net org edu gov id', bd: 'com net org edu gov ac co',
  bo: 'com edu gob org net', br: 'com net org gov edu mil art blog eco ind app dev log tv adv', cn: 'ac com edu gov net org mil', co: 'com edu gov mil net nom org', cr: 'ac co ed fi go or sa',
  cy: 'ac biz com gov ltd net org', do: 'com edu gob gov net org web', ec: 'com edu gob gov net org fin info', eg: 'com edu gov net org', es: 'com nom org gob edu', fr: 'com nom asso gouv',
  ge: 'com net org edu gov', gh: 'com edu gov org', gr: 'com edu net org gov', gt: 'com edu gob ind net org', hk: 'com edu gov idv net org', hu: 'co info org',
  id: 'ac biz co go mil my net or sch web', il: 'ac co gov muni net org', in: 'ac co edu firm gen gov ind net org', io: 'co com edu gov mil net nom org', ir: 'ac co gov id net org sch',
  jo: 'com org net edu gov', jp: 'ac ad co ed go gr lg ne or', ke: 'ac co go info me ne or sc', kh: 'com edu gov net org', kr: 'ac co go ne or pe re', kw: 'com edu gov net org', kz: 'com edu gov net org',
  lb: 'com edu gov net org', lk: 'ac com edu gov net org', ma: 'ac co gov net org', me: 'co net org edu ac gov its priv', mo: 'com net org edu gov', mt: 'com edu net org', mx: 'com org gob edu net',
  my: 'biz com edu gov net org', ng: 'com edu gov net org sch', ni: 'com co edu gob net org', nz: 'ac co geek gen govt iwi kiwi maori net org school', om: 'co com edu gov net org',
  pa: 'com gob net org edu', pe: 'com edu gob net nom org', ph: 'com net org gov edu', pk: 'com net edu org gov', pl: 'com net org edu gov info biz waw', pr: 'com net org gov edu', pt: 'com edu gov org',
  py: 'com coop edu gov net org', qa: 'com edu gov net org sch', ro: 'com info nom org', rs: 'ac co edu gov in org', sa: 'com net org gov edu sch', sg: 'com net org gov edu', sv: 'com edu gob org',
  th: 'ac co go in mi net or', tn: 'com gov ind info net org', tr: 'av bbs bel biz com dr edu gen gov info k12 name net org pol tel tv web', tw: 'com edu gov idv net org', tz: 'ac co go or', ua: 'com edu gov in net org kiev kyiv lviv odessa',
  ug: 'ac co com go ne or org sc', uk: 'ac co gov ltd me net nhs org plc police sch', uy: 'com edu gub net org', uz: 'co com net org', ve: 'co com edu gob info net org web', vn: 'ac com edu gov net org',
  za: 'ac co gov law net nom org school web', zm: 'ac co com edu gov net org', zw: 'ac co gov org',
}
/**
 * Hosts that give a subdomain to anybody: each subdomain is its own site. Regular expressions, because some put a region
 * or a zone of their own between the customer's name and the fixed part.
 */
const SHARED_HOSTS = [
  // sites and apps
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app', 'now.sh', 'netlify.app', 'web.app', 'firebaseapp.com', 'herokuapp.com', 'onrender.com', 'fly.dev', 'surge.sh', 'glitch.me',
  'replit.app', '[^.]+.replit.dev', 'repl.co', 'deno.dev', 'up.railway.app', 'ondigitalocean.app', 'hf.space', 'streamlit.app', 'csb.app', 'stackblitz.io', 'webcontainer.io', 'gitbook.io', 'vercel.dev',
  // site builders
  'lovable.app', 'lovableproject.com', 'bolt.host', 'base44.app', 'bubbleapps.io', 'notion.site', 'webflow.io', 'framer.app', 'framer.website', 'framer.ai', 'framer.media', 'wixsite.com', 'wixstudio.com',
  'myshopify.com', 'square.site', 'carrd.co', 'softr.app', 'weebly.com', 'blogspot.com', 'wordpress.com', 'tumblr.com',
  // clouds
  '[^.]+.run.app', '(?:[^.]+.r.)?appspot.com', '(?:[a-z]+-[0-9]+.)?azurewebsites.net', '(?:[a-z0-9]+.)?(?:[0-9]+.)?azurestaticapps.net', 'blob.core.windows.net', '[^.]+.web.core.windows.net', '[^.]+.cloudapp.azure.com',
  'cloudfront.net', 'amplifyapp.com', '[^.]+.elasticbeanstalk.com', 's3[a-z0-9-]*(?:.dualstack)?(?:.[a-z0-9-]+)?.amazonaws.com', 'r2.dev', '[^.]+(?:.cdn)?.digitaloceanspaces.com',
  // tunnels
  'ngrok.io', 'ngrok.app', 'ngrok.dev', 'ngrok-free.app', 'ngrok-free.dev', 'trycloudflare.com', 'loca.lt',
  // names and content addresses
  'eth.limo', 'eth.link', 'ipfs.dweb.link', 'ipfs.w3s.link',
]
/** the first match from the left is the longest suffix; every dot outside [^.] is a real one */
const SHARED = new RegExp(`(?:^|\\.)([^.]+\\.(?:${SHARED_HOSTS.join('|').replace(/(?<!\^)\./g, '\\.')}))$`)

/**
 * The registrable domain of a host ('pay.shop.co.uk' -> 'shop.co.uk'): what one owner controls. There is no public suffix
 * list in this repo; this is an approximation that errs towards the SHORTER name: an unknown shared suffix makes unrelated
 * sites share their limits, it does not give the owner of a name more of them.
 */
export function siteDomain(hostname: string): string {
  const h = hostname.toLowerCase()
  if (h.startsWith('[') || /^[\d.]+$/.test(h)) return h
  const shared = SHARED.exec(h)
  if (shared) return shared[1]
  const l = h.split('.')
  const country = l[l.length - 1]
  const open = Object.prototype.hasOwnProperty.call(SECOND_LEVEL, country) ? SECOND_LEVEL[country].split(' ') : []
  return l.slice(l.length > 2 && open.includes(l[l.length - 2]) ? -3 : -2).join('.')
}
const siteOf = (origin: string) => siteDomain(new URL(origin).hostname)

// ------------------------------------------------------------------ errors

export type DappReason =
  | 'OFFICIAL_ONLY' | 'NOT_CONNECTED' | 'LOCKED' | 'SITE_BLOCKED' | 'RATE_LIMITED' | 'PENDING' | 'REJECTED' | 'INVALID' | 'UNSUPPORTED'
  | 'QUOTE_EXPIRED' | 'UNAVAILABLE' | 'WALLET_CHANGED' | 'FAILED' | 'OUTCOME_UNKNOWN'

/** an error written for a third party: passes dappError unchanged */
export class DappError extends ProviderRpcError {}

export const dappFail = (code: number, reason: DappReason, message: string, extra: Record<string, unknown> = {}) =>
  new DappError(code, message, { reason, sent: false, ...extra })

/** the payment / swap reached the relayer and nobody knows how it ended */
export const dappUnknown = (hash?: string) =>
  new DappError(ERR.outcomeUnknown, 'The transaction may have been sent. Do not send it again: check the Sotto wallet first.', {
    reason: 'OUTCOME_UNKNOWN', sent: 'unknown', ...(hash ? { hash } : {}),
  })

const GENERIC: Record<number, [DappReason, string]> = {
  [ERR.userRejected]: ['REJECTED', 'The user rejected the request'],
  [ERR.unauthorized]: ['NOT_CONNECTED', 'Not connected: call sotto_connect first'],
  [ERR.unsupportedMethod]: ['UNSUPPORTED', 'This wallet cannot do that'],
  [ERR.disconnected]: ['LOCKED', 'The Sotto wallet is locked'],
  [ERR.resourceUnavailable]: ['PENDING', 'A request of this site is already open: check the Sotto window'],
  [ERR.quoteExpired]: ['QUOTE_EXPIRED', 'The quote expired or the price moved: get a new quote'],
  [ERR.serviceUnavailable]: ['UNAVAILABLE', 'The Sotto services are not available right now: try again later'],
}

/**
 * Anything thrown before something was sent -> what a third party may read. Parameter errors keep their text (written
 * in connect.ts / here, about the site's own input); everything else gets a fixed text by code.
 */
export function dappError(e: unknown): DappError {
  if (e instanceof DappError) return e
  const code = (e as { code?: unknown })?.code
  if (e instanceof ProviderRpcError && code === ERR.invalidParams) return dappFail(ERR.invalidParams, 'INVALID', e.message)
  if (code === ERR.outcomeUnknown) return dappUnknown()
  const g = typeof code === 'number' && Object.prototype.hasOwnProperty.call(GENERIC, code) ? GENERIC[code] : undefined
  if (g) return dappFail(code as number, g[0], g[1])
  return dappFail(ERR.internal, 'FAILED', 'The wallet could not complete the request. Nothing was sent.')
}

// ------------------------------------------------------------------ untrusted text

/**
 * letters, marks, digits, punctuation, symbols and the plain space. That leaves out control and format characters
 * (bidi overrides, zero-width), line separators, private use and unassigned ones; DI also drops the invisible letters
 */
const VISIBLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]*$/u
const INVISIBLE = /[\p{DI}⠀]/u
/** stacked combining marks draw over the lines around them */
const STACKED = /\p{M}{3,}/u

/** a site's own words, shown as such (a payment's label, a network's name). Refused, not cleaned, when anything in it is invisible */
export function parseLabel(v: unknown, what = 'label', max = DAPP_LABEL_MAX): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw rpcError(ERR.invalidParams, `${what} must be a string`)
  if (v.length > max * 2) throw rpcError(ERR.invalidParams, `${what} must be at most ${max} characters`)
  const s = v.normalize('NFC').trim()
  if (!s) return undefined
  if ([...s].length > max) throw rpcError(ERR.invalidParams, `${what} must be at most ${max} characters`)
  if (!VISIBLE.test(s) || INVISIBLE.test(s) || STACKED.test(s)) throw rpcError(ERR.invalidParams, `${what} must be one line of visible characters (no control, bidirectional or invisible characters)`)
  return s
}

/** text kept from before parseLabel checked it: what it would refuse is shown as '?' */
export const cleanLine = (v: string) => [...v.normalize('NFC')].map((c) => (VISIBLE.test(c) && !INVISIBLE.test(c) && !/\p{M}/u.test(c) ? c : '?')).join('')

/** a token contract's own symbol: printable ASCII only, so a lookalike letter is visible as '?' */
export function cleanSymbol(v: unknown): string {
  const s = [...String(v ?? '').slice(0, 64)].map((c) => (/^[\x21-\x7e]$/.test(c) ? c : '?')).join('').slice(0, 16)
  return s || '?'
}

/** the known symbol an unverified token's symbol reads like ('usdc', 'U5DC' is not caught: every unverified token is flagged) */
export function symbolLookalike(symbol: string, known: readonly string[]): string | undefined {
  const k = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '')
  const me = k(symbol)
  return me ? known.find((x) => k(x) === me) : undefined
}

/** `to` of a payment: '@name', a sotto1… address or a sotto: payment link (the wallet decodes and checks it) */
export function parsePayTo(v: unknown): { to: string; name?: string } {
  const bad = () => rpcError(ERR.invalidParams, 'to must be a sotto1… address, a sotto: payment link or an @name')
  if (typeof v !== 'string' || v.length > DAPP_TO_MAX) throw bad()
  const t = v.trim()
  if (t.startsWith('@')) {
    try {
      const name = normalizeName(t)
      return { to: `@${name}`, name: `@${name}` }
    } catch {
      throw bad()
    }
  }
  if (!/^(sotto:)?sotto1[0-9a-fA-F]+(\?[\x21-\x7e]*)?$/.test(t)) throw bad()
  return { to: t }
}

// ------------------------------------------------------------------ limits

interface SiteUse {
  calls: Bucket
  quotes: Bucket
  windows: Bucket
  quoting: number
  /** a request from its lookup to its end; `sending`: confirmed, no window any more */
  open: boolean
  sending: boolean
  /** when the user said no (or closed the window, or the page went away), newest last */
  rejected: number[]
  at: number
}

interface Bucket { left: number; at: number }

export const DAPP_LIMITS = {
  /** every call, reads included */
  calls: { burst: 40, perMs: 500 },
  /** quotes ask our services: 6 at once, then one every 2 s, at most 2 running */
  quotes: { burst: 6, perMs: 2_000 },
  quoting: 2,
  /** requests that can open a window: 5 at once, then one every 10 s; one open per site, 3 over all third parties */
  windows: { burst: 5, perMs: 10_000 },
  openTotal: 3,
  /** after this many refusals in a row within the time, the site must wait until the oldest is that old */
  rejections: 3,
  rejectionMs: 10 * 60_000,
} as const

/** what one third party (siteDomain) may ask for (memory only) */
export class DappLimits {
  private readonly m = new Map<string, SiteUse>()
  constructor(private readonly now: () => number) {}

  private use(origin: string): SiteUse {
    const t = this.now()
    const site = siteOf(origin)
    let u = this.m.get(site)
    if (!u) {
      if (this.m.size >= 200) for (const [o, x] of this.m) if (!x.open && !x.quoting && t - x.at > DAPP_LIMITS.rejectionMs) this.m.delete(o)
      const b = (burst: number): Bucket => ({ left: burst, at: t })
      u = {
        calls: b(DAPP_LIMITS.calls.burst), quotes: b(DAPP_LIMITS.quotes.burst), windows: b(DAPP_LIMITS.windows.burst),
        quoting: 0, open: false, sending: false, rejected: [], at: t,
      }
      this.m.set(site, u)
    }
    u.at = t
    return u
  }

  private limited(ms: number) {
    return dappFail(ERR.limitExceeded, 'RATE_LIMITED', 'Too many requests from this site: wait a moment', { retryAfterMs: Math.max(1, Math.ceil(ms)) })
  }

  private take(b: Bucket, r: { burst: number; perMs: number }) {
    const t = this.now()
    b.left = Math.min(r.burst, b.left + Math.max(0, t - b.at) / r.perMs)
    b.at = t
    if (b.left < 1) throw this.limited((1 - b.left) * r.perMs)
    b.left -= 1
  }

  call(origin: string) {
    this.take(this.use(origin).calls, DAPP_LIMITS.calls)
  }

  async quote<T>(origin: string, fn: () => Promise<T>): Promise<T> {
    const u = this.use(origin)
    if (u.quoting >= DAPP_LIMITS.quoting) throw this.limited(DAPP_LIMITS.quotes.perMs)
    this.take(u.quotes, DAPP_LIMITS.quotes)
    u.quoting++
    try {
      return await fn()
    } finally {
      u.quoting--
    }
  }

  /**
   * One request that opens a window, from before anything is looked up until it is finished (a payment: until it is
   * included), so a double click or a second tab of the site cannot start the same payment twice at once.
   */
  async window<T>(origin: string, fn: (approved: () => void) => Promise<T>): Promise<T> {
    const u = this.use(origin)
    if (u.open) throw dappFail(ERR.resourceUnavailable, 'PENDING', 'A request of this site is already open: check the Sotto window')
    const t = this.now()
    u.rejected = u.rejected.filter((x) => t - x < DAPP_LIMITS.rejectionMs)
    if (u.rejected.length >= DAPP_LIMITS.rejections) throw this.limited(u.rejected[0] + DAPP_LIMITS.rejectionMs - t)
    if ([...this.m.values()].filter((x) => x.open && !x.sending).length >= DAPP_LIMITS.openTotal) throw this.limited(DAPP_LIMITS.windows.perMs)
    this.take(u.windows, DAPP_LIMITS.windows)
    u.open = true
    try {
      return await fn(() => {
        u.rejected = []
        u.sending = true
      })
    } catch (e) {
      if ((e as { code?: unknown })?.code === ERR.userRejected) u.rejected.push(this.now())
      throw e
    } finally {
      u.open = u.sending = false
    }
  }
}

/** `p`, or undefined when it fails or takes longer than `ms` */
export function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(undefined) })
  })
}
