import type { VaultDeployment } from '@sotto/client'

export interface TokenInfo {
  symbol: string
  address: `0x${string}`
  decimals: number
}

/** where the private (shielded) features of a chain live; absent = public wallet only on that chain */
export interface PrivateConfig {
  /** deployment file of the contracts; `vault` must be set for the multi-asset vault */
  deployment: Partial<VaultDeployment> & Record<string, unknown>
  indexerUrl?: string
  relayerUrl?: string
}

/**
 * Perps (Hyperliquid, variant A): the services the one-time accounts use. The
 * perps bridge (`perpsBridge`) comes from the deployment file in `private.deployment`.
 */
export interface PerpsNetworkConfig {
  /** services/hl-proxy: every Hyperliquid request goes through it (Hyperliquid never sees the user's IP) */
  hlProxyUrl?: string
  /** services/bridge-keeper: Relay quote proxy (/v1/bridge/quote, /authorize) and keeper jobs */
  keeperUrl?: string
  /** our Hyperliquid builder address (0.025 % fee on every order). OWNER DECISION: unset = orders carry no fee */
  builder?: `0x${string}`
}

export interface NetworkConfig {
  chainId: number
  name: string
  rpcUrl: string
  explorer?: string
  currency: { name: string; symbol: string; decimals: number }
  tokens: TokenInfo[]
  builtin: boolean
  testnet?: boolean
  private?: PrivateConfig
  perps?: PerpsNetworkConfig
}
