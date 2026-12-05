import { elysiumMainnet, elysiumTestnet } from '@sotto/client'
// the mainnet deployment of 2026-12-01 (hub, vault, adapters, perps bridge): packages/client/deployments/99901.json
import mainnet from '../../../../packages/client/deployments/99901.json'

declare const __DEV__: boolean | undefined
declare const __LOCAL_DEPLOYMENT__: Record<string, unknown> | null | undefined
/**
 * `pnpm build:live` only (a dev build): service URLs for Elysium mainnet baked in at build time, e.g. services
 * running on localhost (build.ts). Never set in release builds.
 */
declare const __LIVE_SERVICES__: { indexerUrl: string; relayerUrl: string; hlProxyUrl: string; keeperUrl: string } | null | undefined

export type { TokenInfo, PrivateConfig, PerpsNetworkConfig, NetworkConfig } from '@sotto/wallet-core/networkTypes'
import type { NetworkConfig, TokenInfo } from '@sotto/wallet-core/networkTypes'

const isDev = typeof __DEV__ !== 'undefined' && !!__DEV__
const localDeployment = typeof __LOCAL_DEPLOYMENT__ !== 'undefined' ? __LOCAL_DEPLOYMENT__ : null
const liveServices = isDev && typeof __LIVE_SERVICES__ !== 'undefined' ? __LIVE_SERVICES__ : null

/**
 * our Hyperliquid builder address = the server's builder wallet (REQUIRE_BUILDER of services/hl-proxy): without it every order is refused by our proxy and the 0.025 % fee is never
 * charged. Public address only
 */
export const MAINNET_BUILDER = '0xdF23163Ba1BD39c49cfe2D2635347c1E84914C77' as const

/** our public services (HTTPS, 2026-12-01): the default for every build that does not bake in others */
export const PUBLIC_SERVICES = {
  indexerUrl: 'https://indexer.sottoprivacy.xyz',
  relayerUrl: 'https://relayer.sottoprivacy.xyz',
  hlProxyUrl: 'https://hl.sottoprivacy.xyz',
  keeperUrl: 'https://bridge.sottoprivacy.xyz',
} as const

const tokensOf = (d: Record<string, unknown>): TokenInfo[] =>
  [
    d.WHYPE ? { symbol: 'WHYPE', address: d.WHYPE as `0x${string}`, decimals: 18 } : null,
    d.USDC ? { symbol: 'USDC', address: d.USDC as `0x${string}`, decimals: 6 } : null,
  ].filter(Boolean) as TokenInfo[]

export const ELYSIUM: NetworkConfig = {
  chainId: elysiumMainnet.id,
  name: elysiumMainnet.name,
  rpcUrl: elysiumMainnet.rpcUrls.default.http[0],
  explorer: elysiumMainnet.blockExplorers.default.url,
  currency: elysiumMainnet.nativeCurrency,
  tokens: tokensOf(mainnet as Record<string, unknown>),
  builtin: true,
  // the mainnet deployment (2026-12-01) and our public services over HTTPS (2026-12-01); a `build:live` dev build
  // bakes in other URLs (e.g. tunnelled to localhost), and Settings can override them per user
  private: {
    deployment: mainnet as Record<string, unknown>,
    indexerUrl: liveServices?.indexerUrl ?? PUBLIC_SERVICES.indexerUrl,
    relayerUrl: liveServices?.relayerUrl ?? PUBLIC_SERVICES.relayerUrl,
  },
  perps: {
    builder: MAINNET_BUILDER,
    hlProxyUrl: liveServices?.hlProxyUrl ?? PUBLIC_SERVICES.hlProxyUrl,
    keeperUrl: liveServices?.keeperUrl ?? PUBLIC_SERVICES.keeperUrl,
  },
}

export const ELYSIUM_TESTNET: NetworkConfig = {
  chainId: elysiumTestnet.id,
  name: elysiumTestnet.name,
  rpcUrl: elysiumTestnet.rpcUrls.default.http[0],
  explorer: elysiumTestnet.blockExplorers.default.url,
  currency: elysiumTestnet.nativeCurrency,
  tokens: [],
  builtin: true,
  testnet: true,
}

/**
 * dev builds only: a local anvil chain with the contracts deployed (sotto-contracts), its deployment file embedded at build time. Release builds
 * fold this to null (no localhost URL in the store package).
 */
export const LOCAL: NetworkConfig | null = (typeof __DEV__ !== 'undefined' && __DEV__) ? {
  chainId: 31337,
  name: 'Local (anvil)',
  rpcUrl: 'http://127.0.0.1:8545',
  currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  tokens: localDeployment ? tokensOf(localDeployment) : [],
  builtin: true,
  testnet: true,
  private: localDeployment
    ? { deployment: localDeployment, indexerUrl: 'http://localhost:8081', relayerUrl: 'http://localhost:8082' }
    : undefined,
  // services/hl-proxy (PORT 8085) and services/bridge-keeper (PORT 8084) run locally; Hyperliquid and Relay cannot,
  // so perps on this network talk to whatever answers there (tests point them at mocks in Settings)
  perps: { hlProxyUrl: 'http://localhost:8085', keeperUrl: 'http://localhost:8084', builder: '0x00000000000000000000000000000000000b1d00' },
} : null

export const BUILTIN_NETWORKS: NetworkConfig[] = isDev && LOCAL ? [ELYSIUM, ELYSIUM_TESTNET, LOCAL] : [ELYSIUM, ELYSIUM_TESTNET]
export const DEFAULT_CHAIN_ID = ELYSIUM.chainId

export const hexChain = (id: number) => `0x${id.toString(16)}`
