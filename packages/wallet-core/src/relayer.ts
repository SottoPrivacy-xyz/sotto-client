/**
 * RELAYER INTEGRATION POINT.
 *
 * TODO(backend: relayer privacy rework): the relayer API is changing (privacy changes in relayer/indexer). Today the
 * client's SottoVaultWallet creates its own `RelayerClient` from a URL, so this interface is used by the extension only
 * for health checks and fee display. When the client library accepts an injected relayer client, pass `createRelayer()` into
 * the vault wallet so every submission goes through here (e.g. to add a privacy transport or relayer rotation).
 */
import { RelayerClient, type RelayerVaultQuote, type VaultKind } from '@sotto/client'

export interface RelayerApi {
  readonly url: string
  info(): Promise<{ relayer: string } & Record<string, unknown>>
  quoteVault(token: string, kind: VaultKind): Promise<RelayerVaultQuote>
  status(hash: string): Promise<{ status: 'pending' | 'success' | 'reverted'; blockNumber?: string }>
}

export function createRelayer(url: string): RelayerApi {
  const c = new RelayerClient(url)
  return {
    url,
    async info() {
      const r = await fetch(`${url}/v1/info`)
      if (!r.ok) throw new Error(`relayer ${r.status}`)
      return r.json()
    },
    quoteVault: (token, kind) => c.quoteVault(token, kind),
    status: (hash) => c.status(hash),
  }
}
