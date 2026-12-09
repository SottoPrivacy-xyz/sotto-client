/**
 * One at a time for everything that reads, changes and writes a value of the device store: in this process by a queue, and
 * across tabs and workers of one origin by the Web Locks API where it exists. (A browser page without it, which is one that
 * is not served over https, cannot keep another tab out.)
 *
 * Nobody waits for ever, but the lock is free only when the work has really ended: a write that the store finishes late must
 * not go over a newer one.
 */
const tails = new Map<string, Promise<void>>()

type Locks = { request<T>(name: string, o: { signal?: AbortSignal }, fn: () => Promise<T>): Promise<T> }

/** `waited`: the store did not answer in time, so another try at once would only wait again */
const tooLong = (text: string) => Object.assign(new Error(text), { waited: true as const })
const busy = () => tooLong('the device store is busy')
export const noAnswer = () => tooLong('the device store does not answer')

/** `p`, or an error when it takes longer than `ms` */
export async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(noAnswer()), ms)))])
  } finally {
    clearTimeout(t)
  }
}

/**
 * Run `fn` under the lock `name`. Throws when the lock is not free within `waitMs`, and when `fn` takes longer than `runMs`.
 * In the second case `late()` is true from then on: `fn` must stop, or undo what it did. It keeps the lock until it ends.
 * `Infinity`: no limit, for work that the others have to wait for
 */
export async function withStoreLock<T>(name: string, fn: (late: () => boolean) => Promise<T>, waitMs = 10_000, runMs = 10_000): Promise<T> {
  const before = tails.get(name)
  let free = () => {}
  const mine = new Promise<void>((r) => (free = r))
  const tail = before ? before.then(() => mine) : mine
  tails.set(name, tail)
  const stop = new AbortController()
  let late = false
  let t: ReturnType<typeof setTimeout> | undefined
  return new Promise<T>((ok, no) => {
    if (waitMs < Infinity) t = setTimeout(() => stop.abort(busy()), waitMs)
    const run = () => {
      clearTimeout(t)
      if (runMs < Infinity) {
        t = setTimeout(() => {
          late = true
          no(noAnswer())
        }, runMs)
      }
      return fn(() => late)
    }
    const work = async () => {
      if (before) await Promise.race([before, new Promise<never>((_, stopped) => stop.signal.addEventListener('abort', () => stopped(busy())))])
      const locks = (globalThis.navigator as { locks?: Locks } | undefined)?.locks
      return locks ? locks.request(name, { signal: stop.signal }, run) : run()
    }
    work().then(ok, no).finally(() => {
      clearTimeout(t)
      free()
      if (tails.get(name) === tail) tails.delete(name)
    })
  })
}

/** a name for the lock of `what`: the same for every object that uses these values of this account, in every tab */
export const storeLockName = (what: string, scope: string, store: { readonly id?: string }) => `sotto-${what}-${scope}${store.id ? `-${store.id}` : ''}`

/** who holds a lease in this process: -1 one holder alone, n > 0 that many together */
const leases = new Map<string, number>()

type LeaseLocks = { request<T>(name: string, o: { mode: 'exclusive' | 'shared'; ifAvailable: true }, fn: (l: unknown) => Promise<T>): Promise<T> }

/**
 * For work that waits for a network: nobody waits for it. `fn` runs while this process and tab hold the lease `name`;
 * when somebody else holds it, `busy` runs instead. It ends with `fn`, or with the tab. So a free lease also tells that nobody
 * is doing that work any more. `shared`: several may hold it together, but not with one who holds it alone.
 */
export async function withLease<T>(name: string, fn: () => Promise<T>, busy: () => T | Promise<T>, o: { shared?: boolean } = {}): Promise<T> {
  const n = leases.get(name) ?? 0
  if (o.shared ? n < 0 : n !== 0) return busy()
  leases.set(name, o.shared ? n + 1 : -1)
  let mine = true
  let r: T | undefined
  try {
    const locks = (globalThis.navigator as { locks?: LeaseLocks } | undefined)?.locks
    if (locks) {
      r = await locks.request<T | undefined>(name, { mode: o.shared ? 'shared' : 'exclusive', ifAvailable: true }, async (l) => {
        if (l) return fn()
        mine = false
        return undefined
      })
    } else r = await fn()
  } finally {
    const left = o.shared ? leases.get(name)! - 1 : 0
    if (left) leases.set(name, left)
    else leases.delete(name)
  }
  return mine ? (r as T) : busy()
}
