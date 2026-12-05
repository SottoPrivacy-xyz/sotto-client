import { defineChain } from 'viem'

// NOTE: viem's built-in `elysiumTestnet` is Vulcan Forged's chain (id 1338), NOT Kinetiq's Elysium. Do not use it.

/** Kinetiq Elysium Testnet. Token addresses verified on-chain 2026-11-29 (symbol/decimals + bridge l1Address). */
export const elysiumTestnet = defineChain({
  id: 99801,
  name: 'Elysium Testnet',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet-rpc.elysium.kinetiq.xyz'] } },
  blockExplorers: { default: { name: 'Elysium Explorer', url: 'https://testnet.elysium.kinetiq.xyz' } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
  testnet: true,
})

/** Kinetiq Elysium Mainnet (addresses from elysium.kinetiq.xyz/docs/contract-addresses) */
export const elysiumMainnet = defineChain({
  id: 99901,
  name: 'Elysium',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.elysium.kinetiq.xyz'] } },
  blockExplorers: { default: { name: 'Elysium Explorer', url: 'https://elysium.kinetiq.xyz' } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
})

export const TOKENS = {
  [elysiumTestnet.id]: {
    // canonical bridged WHYPE, l1Address() = 0x5555...5555 (WHYPE on HyperEVM)
    WHYPE: { address: '0xCD57F65c2B0e5881CFC2E609F7CD53b746E1F234', decimals: 18 },
    // canonical bridged USDC, l1Address() = 0x2B3370eE501B4a559b57D449569354196457D8Ab (Circle native USDC, HyperEVM testnet)
    USDC: { address: '0x7D29d8047B905000459c0E80c34a26CeedcB47b2', decimals: 6 },
  },
  [elysiumMainnet.id]: {
    WHYPE: { address: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81', decimals: 18 },
    USDC: { address: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', decimals: 6 },
  },
} as const
