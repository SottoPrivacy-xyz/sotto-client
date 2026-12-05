/**
 * Fast transaction sender of the relayer: ONE eth_sendRawTransaction per relayed transaction.
 *
 * viem's wallet.sendTransaction (with its nonceManager) asked the RPC for the nonce and the fee data before every send
 * (~3 round trips). Here:
 *  - the nonce lives in memory: loaded once from eth_getTransactionCount(address, 'pending'), then counted up locally.
 *    The caller serializes sends (relayer `serial` queue), so nonces go out in order. This process must be the ONLY
 *    sender with this key (any other sender makes the local count wrong; the resync below recovers, at the cost of one
 *    failed attempt).
 *  - fees come from the caller's cache (`maxFeePerGas()`: 2 x the cached eth_gasPrice, the same headroom the
 *    simulation runs with); maxPriorityFeePerGas = 0 (on Nitro a transaction pays the base fee only).
 *  - the transaction is signed locally (account.signTransaction, EIP-1559) and sent with one eth_sendRawTransaction via
 *    the public client's transport (@sotto/rpc failover: the same signed bytes go to a fallback only when the primary
 *    is unreachable).
 *
 * Errors: a nonce error ("nonce too low / too high", "replacement transaction underpriced", "already known") first
 * checks whether these exact signed bytes are known (eth_getTransactionByHash, primary first, a few tries): if so, that
 * IS the sent transaction. Otherwise, ONLY when the very first endpoint refused the bytes cleanly (nothing timed out,
 * nothing failed over), the nonce is resynced from the chain and the transaction re-signed ONCE with the new nonce
 * (only if it differs: two different transactions are never knowingly sent with one nonce).
 *
 * AMBIGUOUS sends (security review 3, M-6): a send that timed out, failed over to a fallback, or whose answer came
 * after an earlier failed attempt (@sotto/rpc `isAmbiguousSend`) may already be in a pool, so it is NEVER re-signed:
 * the original hash is looked up (primary first, a few tries); found -> that is the result; not found -> a
 * SendOutcomeUnknown error carrying the original hash (the caller keeps watching that hash instead of failing the
 * request or sending it again). The nonce is reloaded from the chain before the next send either way, so the local
 * count follows what the chain really took.
 */
import { keccak256, type Account, type Address, type Hex } from 'viem'
import { isAmbiguousSend } from '@sotto/rpc'

export interface TxRequest {
  to: Address
  data?: Hex
  value?: bigint
  /** the exact gas limit (relayed tx: the simulated limit) */
  gas: bigint
}

/** the JSON-RPC requests the sender makes (a viem public client's `request` fits) */
export type RpcRequest = (args: { method: string; params?: unknown }) => Promise<unknown>

export interface SenderDeps {
  request: RpcRequest
  account: Account
  chainId: number
  /** cached, never awaits an RPC: max fee per gas of the next transaction */
  maxFeePerGas: () => bigint | Promise<bigint>
}

const NONCE_TEXT = /nonce too (low|high)|nonce has already been used|invalid nonce|replacement transaction underpriced|already known|known transaction|already imported|transaction already exists/i
const KNOWN_TEXT = /already known|known transaction|already imported|transaction already exists/i

/** the send may or may not have been accepted: `hash` is the original transaction, never re-signed (M-6) */
export class SendOutcomeUnknown extends Error {
  constructor(readonly hash: Hex, cause: unknown) {
    super('the transaction was sent but its acceptance could not be confirmed yet', { cause })
    this.name = 'SendOutcomeUnknown'
  }
}
/** the original hash of a send whose outcome is unknown, else null */
export const unknownSendHash = (e: unknown): Hex | null => (e instanceof SendOutcomeUnknown ? e.hash : null)

/** every message of an error and its cause chain (viem wraps JSON-RPC errors) */
export function errorText(e: unknown): string {
  const out: string[] = []
  const seen = new Set<unknown>()
  for (let c: any = e; c && typeof c === 'object' && !seen.has(c) && out.length < 24; c = c.cause) {
    seen.add(c)
    for (const f of ['details', 'shortMessage', 'message']) if (typeof c[f] === 'string') out.push(c[f])
  }
  if (!out.length) out.push(String(e))
  return out.join(' | ')
}

/** a refusal the sender treats as a nonce problem (the bytes may be known under that nonce: never re-send as new) */
export const isNonceRefusal = (e: unknown): boolean => NONCE_TEXT.test(errorText(e))

/** records on a failed request's error which JSON-RPC method it was for (first one wins); returns the error */
export function tagRpcMethod<E>(e: E, method: string): E {
  if (e && typeof e === 'object' && !Object.prototype.hasOwnProperty.call(e, 'rpcMethod')) {
    try { Object.defineProperty(e, 'rpcMethod', { value: method, enumerable: false, configurable: true }) } catch {}
  }
  return e
}
/** the JSON-RPC method a failed request was for (tagRpcMethod, or viem's request body), else null */
export function rpcMethodOf(e: unknown): string | null {
  const seen = new Set<unknown>()
  for (let c: any = e; c && typeof c === 'object' && !seen.has(c); c = c.cause) {
    seen.add(c)
    if (typeof c.rpcMethod === 'string') return c.rpcMethod
    if (c.body && typeof c.body === 'object' && typeof c.body.method === 'string') return c.body.method
  }
  // viem's RpcRequestError keeps the request body only in its message
  return /Request body: \{"method":"(\w+)"/.exec(errorText(e))?.[1] ?? null
}

/**
 * errorText for a log line: the cause chain's own messages, without viem's request echo (URL, request body, version,
 * call arguments) and with every hex value of 6+ digits cut to 0x… (no address, hash or signed bytes of a user)
 */
export function logSafeErrorText(e: unknown, max = 600): string {
  const out: string[] = []
  for (const part of errorText(e).split(' | ')) {
    for (const raw of part.split('\n')) {
      const l = raw.trim()
      // viem's echo of the request (URL, body, call arguments: they carry the user's address / signed bytes)
      if (!l || /^(URL|Request body|Version|Docs|Details|Raw Call Arguments|Request Arguments|Estimate Gas Arguments|Contract Call):/i.test(l)) continue
      if (/^(from|to|value|data|gas|gasPrice|maxFeePerGas|maxPriorityFeePerGas|nonce|chain|account):/.test(l)) continue
      const v = l.replace(/0x[0-9a-fA-F]{6,}/g, '0x…')
      if (!out.includes(v)) out.push(v)
    }
  }
  const s = out.join(' | ') || 'unknown error'
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

export function createSender(d: SenderDeps) {
  const acct = d.account as Account & { signTransaction?: (tx: any) => Promise<Hex> }
  if (typeof acct.signTransaction !== 'function') throw new Error('the relayer account must be a local account (signTransaction)')
  const address = d.account.address
  /** next nonce to use; null = load from the chain before the next send */
  let next: number | null = null
  let loading: Promise<number> | null = null
  const counters = { sent: 0, resyncs: 0, retries: 0, ambiguous: 0 }
  /** d.request; a failure carries its method (rpcMethodOf) for the caller's log */
  const rpc = (method: string, params: unknown[]) => d.request({ method, params }).catch((e) => { throw tagRpcMethod(e, method) })

  async function chainNonce(): Promise<number> {
    const n = Number(BigInt((await rpc('eth_getTransactionCount', [address, 'pending'])) as string))
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('bad nonce from the RPC')
    return n
  }
  /** (re)load the nonce from the chain; concurrent callers share one request */
  function load(): Promise<number> {
    loading ??= chainNonce()
      .then((n) => {
        next = n
        return n
      })
      .finally(() => {
        loading = null
      })
    return loading
  }

  /** whether `hash` is known; the transport asks the primary first. `tries` lookups; null = could not tell */
  async function known(hash: Hex, tries = 1): Promise<boolean | null> {
    let failed = false
    for (let i = 0; i < tries; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 200 * i))
      try {
        if (await rpc('eth_getTransactionByHash', [hash])) return true
        failed = false
      } catch {
        failed = true
      }
    }
    return failed ? null : false
  }

  /** signs and sends `tx` with the next nonce; the CALLER serializes calls (nonce order) */
  async function send(tx: TxRequest): Promise<Hex> {
    if (next === null) await load()
    for (let attempt = 0; ; attempt++) {
      const nonce = next!
      const raw = await acct.signTransaction!({
        chainId: d.chainId, type: 'eip1559', nonce, to: tx.to, data: tx.data, value: tx.value ?? 0n, gas: tx.gas,
        maxFeePerGas: await d.maxFeePerGas(), maxPriorityFeePerGas: 0n,
      })
      const local = keccak256(raw)
      try {
        const hash = (await rpc('eth_sendRawTransaction', [raw])) as Hex
        next = nonce + 1
        counters.sent++
        return typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : local
      } catch (e) {
        const text = errorText(e)
        if (isAmbiguousSend(e) || isTimeoutOrNetwork(e)) {
          // maybe accepted (timeout, failover, or an answer after an earlier failed attempt): never re-sign these calldata
          // under another nonce. Reload the nonce before the next send; resolve by the original hash.
          next = null
          counters.resyncs++
          if (KNOWN_TEXT.test(text) || (await known(local, 3))) {
            counters.sent++
            return local
          }
          counters.ambiguous++
          throw new SendOutcomeUnknown(local, e)
        }
        if (!NONCE_TEXT.test(text)) {
          // a clean refusal of another kind (revert-type, insufficient funds ...): reload before the next send
          next = null
          counters.resyncs++
          throw e
        }
        // a clean nonce refusal by the first endpoint: these exact bytes may be known from an earlier attempt
        const k = KNOWN_TEXT.test(text) ? true : await known(local, 2)
        if (k) {
          next = nonce + 1
          counters.sent++
          return local
        }
        if (k === null) {
          // the lookup failed: could not tell, so no second copy; the request fails (these bytes were refused)
          next = null
          counters.resyncs++
          throw e
        }
        next = null
        counters.resyncs++
        const fresh = await load().catch(() => null)
        if (attempt === 0 && fresh !== null && fresh !== nonce) {
          counters.retries++
          continue // the first endpoint refused these bytes cleanly: re-sign once with the chain's nonce
        }
        throw e
      }
    }
  }

  return {
    send,
    /** loads the nonce now (start-up), so the first send needs no extra round trip */
    warm: () => load(),
    /** aggregate counters only */
    stats: () => ({ ...counters, nonce: next }),
  }
}

export type Sender = ReturnType<typeof createSender>

/** a timeout / unreachable endpoint anywhere in the cause chain (the bytes may have arrived) */
function isTimeoutOrNetwork(e: unknown): boolean {
  const seen = new Set<unknown>()
  for (let c: any = e; c && typeof c === 'object' && !seen.has(c); c = c.cause) {
    seen.add(c)
    if (c.name === 'TimeoutError' || c.name === 'HttpRequestError' && !c.status) return true
  }
  return false
}
