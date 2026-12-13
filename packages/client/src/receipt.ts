import type { Hex, TransactionReceipt } from 'viem'

/** the client calls waitReceipt uses (a viem PublicClient has both) */
export interface ReceiptClient {
  waitForTransactionReceipt(a: { hash: Hex; pollingInterval?: number }): Promise<any>
  getTransactionReceipt?(a: { hash: Hex }): Promise<any>
}

/**
 * The receipt of a transaction this wallet just sent, as soon as the node has it.
 *
 * viem's waitForTransactionReceipt asks once, then waits for a new block number, reads the transaction, then asks again
 * (three round trips after a miss), and between misses it waits its polling interval: 4 s for a chain without a
 * block time. Elysium includes a transaction about 0.34 s after it arrives (the relayer's p50), so the first ask
 * usually misses. Here the receipt is asked for every `everyMs` (default 200) without waiting for the previous answer,
 * for `fastMs` (default 3 s); after that viem's own wait takes over (500 ms polling), so a slow or replaced
 * transaction is handled as before. A failed ask (not found yet, rate limit) is ignored; viem's wait decides then.
 * The result is the same receipt object either way.
 */
export function waitReceipt(client: ReceiptClient, hash: Hex, o: { everyMs?: number; fastMs?: number } = {}): Promise<TransactionReceipt> {
  const slow = () => client.waitForTransactionReceipt({ hash, pollingInterval: 500 })
  if (typeof client.getTransactionReceipt !== 'function') return slow()
  const every = o.everyMs ?? 200
  const fast = o.fastMs ?? 3000
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (f: () => void) => { if (!done) { done = true; clearInterval(timer); f() } }
    const t0 = Date.now()
    const ask = () => {
      if (done) return
      if (Date.now() - t0 >= fast) {
        clearInterval(timer)
        slow().then((r) => finish(() => resolve(r)), (e) => finish(() => reject(e)))
        return
      }
      client.getTransactionReceipt!({ hash }).then((r) => { if (r) finish(() => resolve(r)) }, () => {})
    }
    const timer = setInterval(ask, every)
    ask()
  })
}
