/**
 * Secret hygiene for RPC endpoints. Hosted RPC providers put the API key in the URL (Alchemy / Infura:
 * https://elysium-mainnet.g.alchemy.com/v2/<KEY>, wss://.../v2/<KEY>), so a full RPC URL must never reach a log line,
 * an error message, an HTTP answer or a health / status endpoint.
 *
 *  - redactUrl(url)          a URL safe to show: scheme + host + path with every secret-looking part replaced by ***
 *  - redactText(text)        the same for every URL inside free text, plus every registered secret
 *  - registerSecretsFromUrl  remembers the secret parts of a configured URL (path key, query values, user/password)
 *  - sanitizeError(err)      rewrites an error (and its cause chain) in place: message, shortMessage, details,
 *                            metaMessages, url, stack. The class, `code` and revert `data` stay as they are.
 *  - installConsoleRedaction every console.* argument passes through redactText / sanitizeError
 */

const MASK = '***'
/** a path segment that looks like an API key / token: long, letters AND digits (ordinary path words have no digits) */
const KEYLIKE = /^(?=[A-Za-z0-9_\-]*\d)(?=[A-Za-z0-9_\-]*[A-Za-z])[A-Za-z0-9_\-]{20,}$/
/** path markers after which providers put the key */
const KEY_MARKERS = new Set(['v2', 'v3', 'key', 'apikey', 'api-key', 'token'])

const secrets = new Set<string>()

/** a URL with nothing secret left in it (host stays: it names the provider, not the account) */
export function redactUrl(url: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return '[rpc url]'
  }
  const parts = u.pathname.split('/')
  const out: string[] = []
  let afterMarker = false
  for (const p of parts) {
    if (p === '') {
      out.push(p)
      continue
    }
    if (afterMarker || KEYLIKE.test(p)) out.push(MASK)
    else out.push(p)
    afterMarker = KEY_MARKERS.has(p.toLowerCase())
  }
  const auth = u.username || u.password ? `${MASK}@` : ''
  const query = u.search ? `?${MASK}` : ''
  return `${u.protocol}//${auth}${u.host}${out.join('/')}${query}`
}

/** the secret parts of a configured URL; they are redacted wherever they show up later (registerSecretsFromUrl) */
export function secretsOfUrl(url: string): string[] {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return []
  }
  const found: string[] = []
  if (u.username) found.push(decodeURIComponent(u.username))
  if (u.password) found.push(decodeURIComponent(u.password))
  for (const [, v] of u.searchParams) if (v.length >= 8) found.push(v)
  const parts = u.pathname.split('/').filter(Boolean)
  for (let i = 0; i < parts.length; i++) {
    const p = decodeURIComponent(parts[i])
    if (KEYLIKE.test(p) || (i > 0 && KEY_MARKERS.has(parts[i - 1].toLowerCase()) && p.length >= 8)) found.push(p)
  }
  return found
}

export function registerSecret(s: string) {
  if (s && s.length >= 8) secrets.add(s)
}
export function registerSecretsFromUrl(url: string | undefined) {
  if (url) for (const s of secretsOfUrl(url)) registerSecret(s)
}
/** tests only */
export function clearSecrets() {
  secrets.clear()
}

const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s"'`<>()[\]{},]+/gi
/** a URL is rewritten in free text only when it carries something secret-looking (keeps ordinary links readable) */
function looksSecret(url: string): boolean {
  return redactUrl(url).includes(MASK)
}

/** every URL with a key in it and every registered secret, replaced */
export function redactText(text: string): string {
  if (!text) return text
  let s = text.replace(URL_IN_TEXT, (m) => {
    // trailing punctuation is not part of the URL
    const tail = /[.:;!?]+$/.exec(m)?.[0] ?? ''
    const url = tail ? m.slice(0, -tail.length) : m
    return (looksSecret(url) ? redactUrl(url) : url) + tail
  })
  for (const sec of secrets) if (s.includes(sec)) s = s.split(sec).join(MASK)
  return s
}

const TEXT_FIELDS = ['message', 'shortMessage', 'details', 'stack', 'url', 'docsPath'] as const

/** rewrite an error and its cause chain in place (class, code and data untouched); returns the same object */
export function sanitizeError<T>(err: T): T {
  const seen = new Set<unknown>()
  let e: any = err
  for (let depth = 0; e && typeof e === 'object' && !seen.has(e) && depth < 12; depth++) {
    seen.add(e)
    for (const f of TEXT_FIELDS) {
      try {
        if (typeof e[f] === 'string') {
          const r = redactText(e[f])
          if (r !== e[f]) Object.defineProperty(e, f, { value: r, writable: true, configurable: true, enumerable: f !== 'stack' && Object.prototype.propertyIsEnumerable.call(e, f) })
        }
      } catch {}
    }
    try {
      if (Array.isArray(e.metaMessages)) e.metaMessages = e.metaMessages.map((m: unknown) => (typeof m === 'string' ? redactText(m) : m))
    } catch {}
    e = e.cause
  }
  return err
}

function redactArg(a: unknown): unknown {
  if (typeof a === 'string') return redactText(a)
  if (a instanceof Error) return sanitizeError(a)
  return a
}

let installed = false
/** process-wide: console.log / info / warn / error / debug never print an RPC key (idempotent) */
export function installConsoleRedaction(target: Console = console) {
  if (installed && target === console) return
  if (target === console) installed = true
  for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
    const orig = target[m].bind(target)
    ;(target as any)[m] = (...args: unknown[]) => orig(...args.map(redactArg))
  }
}
