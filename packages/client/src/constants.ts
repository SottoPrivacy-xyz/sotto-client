export const FIELD_SIZE = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
/** keccak256("tornado") % FIELD_SIZE: empty leaf, same as Tornado Nova and SottoPool.ZERO_VALUE */
export const ZERO_VALUE = 21663839004416932945382355908790599225266501822907911457504978515578255421292n
/** depth of the legacy per-token pools (SottoPool, circom) */
export const MERKLE_TREE_HEIGHT = 23
/** depth of the multi-asset vault tree (SottoVault, noir/vault LEVELS): 2^32 leaves (security review MEDIUM-3) */
export const VAULT_TREE_HEIGHT = 32
export const MAX_AMOUNT = 2n ** 248n
/** keyIndex value that marks a note owned by the main spending key (not a one-time key) */
export const MAIN_KEY_INDEX = 0xffffffff
