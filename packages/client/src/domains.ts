/**
 * THE product-name constants module of the client library. Every string that carries the product name AND feeds a key
 * derivation, an encryption key, a signed message, an EIP-712 domain, the private-address format or a name shown to
 * third parties is built here from PRODUCT_TAG / PRODUCT_NAME (or in branding.ts / bridge.ts / perpsFunding.ts from
 * these two). No other file may spell the name in such a string.
 *
 * The product is "Sotto". These
 * values are permanent once real users exist: a different tag derives different spending/viewing keys, note
 * encryption keys, order keys, session and one-time addresses, and invalidates every signature, so funds created
 * under the old values could only be found with the old values. Never change them after the mainnet launch.
 *
 * The Solidity side lives in ProductNames.sol of the sotto-contracts repo; test/names.test.ts fails if the two drift.
 */
export const PRODUCT_TAG = 'sotto'
export const PRODUCT_NAME = 'Sotto'

/**
 * Pre-launch working name. Nothing may be derived from it: it is only used to reject input in the old format (e.g. a
 * private address copied from a pre-launch build) with a clear error instead of a confusing one.
 */
export const LEGACY_PRODUCT_TAGS = ['lethe'] as const

/** core keys and note encryption (keys.ts, encryption.ts, mnemonic.ts, perps.ts, hyperliquid.ts) */
export const KEY_DOMAINS = {
  /** spending key = keccak(spend ‖ seed) mod p */
  spend: `${PRODUCT_TAG}/spend/v1`,
  /** viewing key = keccak(view ‖ seed) */
  view: `${PRODUCT_TAG}/view/v1`,
  /** note encryption key = sha256(note ‖ x25519 shared secret) */
  note: `${PRODUCT_TAG}/note/v1`,
  /**
   * symmetric self-note key = HKDF-SHA256(seed, info = selfNote), 32 bytes (encryption.ts deriveSelfNoteKey). Encrypts
   * the notes a wallet makes for itself without a public-key step (post-quantum); independent of the viewing key.
   */
  selfNote: `${PRODUCT_TAG}/self-note/v1`,
  /** ML-KEM-768 KeyGen seed (d ‖ z) = HKDF-SHA256(seed, info = pqKem, 64) (pq.ts) */
  pqKem: `${PRODUCT_TAG}/pq-kem/v1`,
  /**
   * hybrid note key ‖ nonce = HKDF-SHA256(x25519 shared ‖ ML-KEM shared, info = noteHybrid ‖ version ‖ ephemeral x25519
   * key ‖ recipient x25519 key ‖ SHA3-256(recipient ML-KEM key) ‖ ML-KEM ciphertext) (encryption.ts)
   */
  noteHybrid: `${PRODUCT_TAG}/note/hybrid/v1`,
  /**
   * long (1224-byte) self-note key ‖ nonce = HKDF-SHA256(self-note key, info = noteSelfLong ‖ head), the note shaped
   * exactly like a hybrid note (encryption.ts encryptSelfNoteLong)
   */
  noteSelfLong: `${PRODUCT_TAG}/note/self-long/v1`,
  /** seed of the private keys from a BIP39 seed (mnemonic.ts) */
  mnemonicSeed: `${PRODUCT_TAG}/seed/mnemonic/v1`,
  /** seed of the private keys from a raw EVM private key (CLI scripts only, scripts/lib.ts) */
  cliSeed: `${PRODUCT_TAG}/seed/v1`,
  /** stealth Hyperliquid account i (PerpEscrow v0, perps.ts) */
  hlStealth: `${PRODUCT_TAG}/hl-stealth/v1`,
  /** trade-only Hyperliquid agent key i (hyperliquid.ts) */
  hlAgent: `${PRODUCT_TAG}/hl-agent/v1`,
} as const

/**
 * Shielded (private) address = ADDRESS_PREFIX + 64 hex note pubkey + 64 hex x25519 encryption key + 64 hex SHA3-256 of
 * the ML-KEM-768 public key (198 characters; the key itself comes from the key directory or a payment link and is
 * checked against the hash). The `1` separates the name from the data, as in bech32 human-readable parts. The
 * pre-PQ form (ADDRESS_PREFIX + 128 hex, no key hash) is refused with a clear error.
 */
export const ADDRESS_PREFIX = `${PRODUCT_TAG}1`

export const DOMAINS = {
  /** secp256k1 one-time order key of ticket i */
  ticketOrderKey: `${PRODUCT_TAG}/ticket/order-key/v1`,
  /** output note one-time key index + blinding of ticket i (lets a restored wallet re-find ticket outputs) */
  ticketOutput: `${PRODUCT_TAG}/ticket/output/v1`,
  /**
   * v2 (privacy audit #1): order key of the ticket with random 32-byte nonce n. v1 numbered tickets with a local
   * counter, which restarted at 0 on a second install of the same seed and re-used order keys / output secrets.
   */
  ticketOrderKeyV2: `${PRODUCT_TAG}/ticket/order-key/v2`,
  /** v2: output note key index + blinding, derived from the (public, once executed) order signer: re-findable */
  ticketOutputV2: `${PRODUCT_TAG}/ticket/output/v2`,
  /** symmetric key of the encrypted client-side ticket store */
  ticketStore: `${PRODUCT_TAG}/ticket/store/v1`,
  /** secp256k1 key of Fast-mode session i */
  sessionKey: `${PRODUCT_TAG}/session/key/v1`,
  /** symmetric key of the encrypted client-side session store */
  sessionStore: `${PRODUCT_TAG}/session/store/v1`,
  /** sweep-back note key index + blinding of session i */
  sessionSweep: `${PRODUCT_TAG}/session/sweep/v1`,
} as const

/**
 * EIP-712 domain of TicketSwapAdapter. The contract takes name/version as constructor arguments; the deploy scripts
 * pass ProductNames.TICKET_EIP712_NAME, which must equal this (test/names.test.ts). Changing them needs a new adapter
 * deployment, not new user keys.
 */
export const TICKET_EIP712 = { name: `${PRODUCT_TAG} ticket`, version: '1' } as const

/** names shown to third parties: Hyperliquid agent name (approveAgent), KyberSwap client id / route source */
export const INTEGRATOR_ID = PRODUCT_TAG
