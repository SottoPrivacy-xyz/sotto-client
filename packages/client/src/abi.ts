import { parseAbi } from 'viem'

export const PROOF_TUPLE =
  '(uint256[2] a, uint256[2][2] b, uint256[2] c, bytes32 root, bytes32[] inputNullifiers, bytes32[2] outputCommitments, uint256 publicAmount, bytes32 extDataHash)'
export const EXT_TUPLE =
  '(address recipient, int256 extAmount, address relayer, uint256 fee, bytes encryptedOutput1, bytes encryptedOutput2, bytes adapterData)'

export const poolAbi = parseAbi([
  'event NewCommitment(bytes32 commitment, uint256 index, bytes encryptedOutput)',
  'event NewNullifier(bytes32 nullifier)',
  'event Shielded(address indexed from, uint256 amount, uint256 protocolFee)',
  'function token() view returns (address)',
  'function nextIndex() view returns (uint32)',
  'function getLastRoot() view returns (bytes32)',
  'function isKnownRoot(bytes32) view returns (bool)',
  'function isSpent(bytes32) view returns (bool)',
  `function transact(${PROOF_TUPLE} proof, ${EXT_TUPLE} extData)`,
  'function shield(uint256 amount, uint256 notePubkey, uint256 blinding, bytes encryptedOutput)',
])

/** SottoVault.Proof: UltraHonk proof bytes + the public values the vault checks itself */
export const VAULT_PROOF_TUPLE =
  '(bytes proof, bytes32 root, bytes32[3] inputNullifiers, bytes32[3] outputCommitments, uint256 publicAmount, bytes32 extDataHash)'
export const VAULT_EXT_TUPLE =
  '(address recipient, int256 extAmount, address token, address relayer, uint256 fee, address gasToken, uint256 gasFee, bytes encryptedOutput1, bytes encryptedOutput2, bytes encryptedGasOutput, bytes adapterData)'

export const VAULT_BATCH_ITEM_TUPLE =
  '(bytes32 root, bytes32[3] inputNullifiers, bytes32[3] outputCommitments, uint256 publicAmount, bytes32 extDataHash)'

/** SottoVault: one shielded pool (one tree) for every token */
export const vaultAbi = parseAbi([
  'event NewCommitment(bytes32 commitment, uint256 index, bytes encryptedOutput)',
  'event NewNullifier(bytes32 nullifier)',
  'event Shielded(address indexed token, address indexed from, uint256 amount, uint256 protocolFee)',
  'event Unshielded(address indexed token, address indexed to, uint256 amount, uint256 protocolFee, bool viaAdapter)',
  'event TokenSet(address indexed token, bool enabled, bool blocked)',
  'function nextIndex() view returns (uint32)',
  'function getLastRoot() view returns (bytes32)',
  'function isKnownRoot(bytes32) view returns (bool)',
  'function isSpent(bytes32) view returns (bool)',
  'function isTokenAllowed(address) view returns (bool)',
  'function tokenEnabled(address) view returns (bool)',
  `function transact(${VAULT_PROOF_TUPLE} proof, ${VAULT_EXT_TUPLE} extData)`,
  // Economy lane (relayer aggregator): one aggregated proof for up to BATCH_SIZE transactions
  `function transactBatch(bytes aggregateProof, ${VAULT_BATCH_ITEM_TUPLE}[] items, ${VAULT_EXT_TUPLE}[] exts)`,
  'function BATCH_SIZE() view returns (uint256)',
  'event BatchItemSkipped(uint256 indexed index, bytes reason)',
  'function shield(address token, uint256 amount, uint256 notePubkey, uint256 blinding, bytes encryptedOutput)',
  'function shieldTwo(address token, (uint256 amount, uint256 notePubkey, uint256 blinding, bytes encryptedOutput) a, (uint256 amount, uint256 notePubkey, uint256 blinding, bytes encryptedOutput) b)',
])

export const hubAbi = parseAbi([
  'event PoolSet(address token, address pool, bool enabled)',
  'function isPool(address) view returns (bool)',
  'function poolOf(address) view returns (address)',
  'function shieldFee(address,uint256) view returns (uint256)',
  'function unshieldFee(address,uint256) view returns (uint256)',
])

export const erc20Abi = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function deposit() payable',
])

/** SottoVault large-exit delay (VaultExits): exits above a token's threshold / window budget wait 24 h */
export const vaultExitsAbi = parseAbi([
  'event ExitQueued(uint256 indexed id, address indexed token, address indexed recipient, uint256 amount, uint64 releaseAt)',
  'event ExitStopped(uint256 indexed id, address by, uint64 until)',
  'event ExitResumed(uint256 indexed id, address by)',
  'event ExitReleased(uint256 indexed id)',
  'event ExitLimitsAnnounced(address indexed token, uint128 threshold, uint128 windowCap, uint64 effectiveAt)',
  'event GuardianSet(address guardian)',
  'function isNormalExit(address token, uint256 amount) view returns (bool)',
  'function exitLimitsOf(address token) view returns (uint128 threshold, uint128 windowCap)',
  'function exitBudget(address token) view returns (uint256)',
  'function exitCount() view returns (uint256)',
  'function exits(uint256 id) view returns ((address token, address recipient, uint128 amount, uint64 releaseAt, bool stopped, bool done, uint64 stoppedUntil))',
  'function releaseExit(uint256 id)',
  'function guardian() view returns (address)',
])
