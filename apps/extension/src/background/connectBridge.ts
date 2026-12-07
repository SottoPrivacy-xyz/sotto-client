/**
 * The popup Swap's own HyperEVM bridge as Sotto Connect sees it (same quotes, same send, same Activity line). Its own
 * module so the tests run this adapter, not a copy: 1.0.10 and 1.0.11 dropped `assets` and the quote's `asset` here, so
 * the extension never offered HYPE payouts to the site.
 */
import { formatUnits } from 'viem'
import type { HyperEvmBridge } from '@sotto/wallet-core/hyperEvm'
import type { ConnectHyperEvm } from './connect'

export interface BridgeActivity { kind: 'bridge'; title: string; detail: string; amount: string; status: 'pending'; private: true; hash?: string }

export function connectBridge(
  b: Pick<HyperEvmBridge, 'availability' | 'assets' | 'quote' | 'jobs' | 'send'>,
  o: { keepAlive<T>(fn: () => Promise<T>): Promise<T>; logActivity(a: BridgeActivity): Promise<unknown> },
): ConnectHyperEvm {
  return {
    availability: () => b.availability(),
    assets: () => b.assets(),
    quote: (amount, recipient, q) => b.quote(amount, recipient, q),
    jobs: () => b.jobs(),
    async send(quoteId, s) {
      const job = await o.keepAlive(() => b.send(quoteId, s))
      await o.logActivity({ kind: 'bridge', title: 'Sent to HyperEVM', detail: `to ${job.recipient.slice(0, 6)}…${job.recipient.slice(-4)} (from the site)`, amount: `-${formatUnits(BigInt(job.amount), 6)} USDC`, status: 'pending', private: true, hash: job.vaultTx })
      return job
    },
  }
}
