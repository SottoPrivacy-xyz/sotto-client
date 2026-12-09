/**
 * "Unwrap to HYPE" for the popup: WHYPE on the selected public account -> native HYPE (WHYPE.withdraw), the same code
 * as the site wallet (wallet-core unwrapWhype.ts). Signed here in the service worker like every other public-account
 * transaction; the popup only sends the amount it showed on its confirm screen.
 *
 *   unwrapQuote  read-only: the checks and the network fee for the confirm screen (refusals come back as data)
 *   unwrapWhype  checks again, signs, sends, waits for the receipt; returns the hash
 */
import { formatUnits, type Address, type LocalAccount } from 'viem'
import { parseUnwrapAmount, planUnwrap, sendUnwrap, UnwrapError, type UnwrapClient } from '@sotto/wallet-core/unwrapWhype'
import type { NetworkConfig } from '../shared/networks'

export interface UnwrapDeps {
  network(): Promise<NetworkConfig>
  client(n: NetworkConfig): UnwrapClient
  /** the selected public account's address (no key) */
  address(): Address
  /** the selected public account's signer: only used inside the worker */
  signer(): LocalAccount
  log(x: { kind: string; title: string; detail?: string; amount?: string; status: 'confirmed' | 'failed'; hash?: string }): Promise<void>
  /** keeps the worker up while it waits for the receipt (index.ts keepAlive) */
  keepAlive?<T>(fn: () => Promise<T>): Promise<T>
}

export type UnwrapQuote =
  | { ok: true; amount: string; held: string; native: string; maxFee: string; whype: Address; from: Address }
  | { ok: false; reason: 'NO_GAS' | 'AMOUNT' | 'NO_WHYPE'; message: string; needWei?: string }

export function unwrapActions(d: UnwrapDeps) {
  return {
    async unwrapQuote(a: any): Promise<UnwrapQuote> {
      try {
        const n = await d.network()
        const p = await planUnwrap(d.client(n), n, d.address(), parseUnwrapAmount(a?.amount))
        return { ok: true, amount: p.amount.toString(), held: p.held.toString(), native: p.native.toString(), maxFee: p.maxFee.toString(), whype: p.whype, from: p.from }
      } catch (e) {
        if (e instanceof UnwrapError) return { ok: false, reason: e.data.reason, message: e.message, ...(e.data.needWei ? { needWei: e.data.needWei } : {}) }
        throw e
      }
    },
    async unwrapWhype(a: any): Promise<string> {
      const n = await d.network()
      const amount = parseUnwrapAmount(a?.amount)
      const c = d.client(n)
      // the checks again right before signing: balances may have moved since the confirm screen
      const plan = await planUnwrap(c, n, d.address(), amount)
      const shown = `${formatUnits(amount, 18)} WHYPE`
      let hash: string
      try {
        const send = () => sendUnwrap(c, n, d.signer(), plan)
        hash = await (d.keepAlive ? d.keepAlive(send) : send())
      } catch (e) {
        await d.log({ kind: 'unwrap', title: 'Unwrap to HYPE', amount: shown, status: 'failed' })
        throw e
      }
      await d.log({ kind: 'unwrap', title: 'Unwrapped WHYPE to HYPE', detail: 'public account', amount: shown, status: 'confirmed', hash })
      return hash
    },
  }
}
