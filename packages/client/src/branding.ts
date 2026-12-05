/**
 * Name-bearing constants of wallet sign-in, fresh withdrawal addresses and device storage, built from PRODUCT_NAME /
 * PRODUCT_TAG (domains.ts, the one place the product name is spelled).
 *
 * Every value here is effectively permanent once real users exist: changing one changes users' keys, their fresh
 * withdrawal addresses or the meaning of a signature, and old funds would no longer be found. Never change them after
 * the mainnet launch.
 *
 * Wired from here: wallet.ts (seed message + label), vaultWallet.ts (fresh withdrawal addresses), scheduler.ts
 * (device storage). The other name-bearing strings (keys, note encryption, mnemonic, address prefix, tickets,
 * sessions, perps, bridge) are in domains.ts, bridge.ts (BRIDGE_DOMAIN) and perpsFunding.ts (PERPS_DOMAINS).
 */
import { PRODUCT_NAME, PRODUCT_TAG } from './domains'

/** message signed by the user's EVM wallet to derive the private keys (keysFromSigner). Fixed forever after launch. */
export const SEED_MESSAGE =
  `${PRODUCT_NAME} private account v1\n\nSign to unlock your ${PRODUCT_NAME} private balance.\nThis signature is your private key: only sign it on the official ${PRODUCT_NAME} site.`

/** seed = keccak(SEED_SIG_LABEL ‖ signature) */
export const SEED_SIG_LABEL = `${PRODUCT_TAG}/seed/sig/v1`

/** fresh one-time withdrawal accounts: key_i = keccak(WITHDRAW_LABEL ‖ spendingKey ‖ i) */
export const WITHDRAW_LABEL = `${PRODUCT_TAG}/withdraw/v1`

/** device storage encryption key and per-account namespace (scheduler.ts EncryptedStore) */
export const LOCAL_STORE_LABEL = `${PRODUCT_TAG}/local/v1`
export const LOCAL_NS_LABEL = `${PRODUCT_TAG}/local/ns/v1`
export const LOCAL_KEY_PREFIX = `${PRODUCT_TAG}:`
