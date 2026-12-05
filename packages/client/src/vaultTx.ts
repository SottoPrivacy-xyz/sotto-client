/**
 * Multi-asset vault transactions (SottoVault + packages/circuits/noir/vault, UltraHonk).
 *
 * One JoinSplit = 2 main inputs + 1 gas input -> 2 main outputs + 1 gas change output.
 *  - main notes all share one PRIVATE asset; it is bound to the public `token` only when value enters or leaves
 *    (extAmount != 0) or the relayer fee is taken from the main notes (`fee`)
 *  - the gas note pays the relayer (`gasFee` in `gasToken`, usually WHYPE), so a private transfer of any token
 *    reveals nothing about that token
 */
import { encodeAbiParameters, keccak256, getAddress, type Address } from 'viem'
import type { MerkleTree } from 'fixed-merkle-tree'
import { UNIFORM_NOTES } from './encryption'
import { Note } from './note'
import type { SottoKeys } from './keys'
import { getHonkProver, type HonkArtifacts, type ProofLane } from './prover'
import type { ProofPriority, VaultProverLike } from './proverRemote'
import { FIELD_SIZE } from './constants'
import { shuffle, toHex } from './utils'

export interface VaultExtData {
  recipient: Address
  extAmount: bigint
  token: Address
  relayer: Address
  fee: bigint
  gasToken: Address
  gasFee: bigint
  encryptedOutput1: `0x${string}`
  encryptedOutput2: `0x${string}`
  encryptedGasOutput: `0x${string}`
  adapterData: `0x${string}`
}

export interface VaultProofArgs {
  /** UltraHonk proof bytes (SottoVault.Proof.proof) */
  proof: `0x${string}`
  root: `0x${string}`
  inputNullifiers: [`0x${string}`, `0x${string}`, `0x${string}`]
  outputCommitments: [`0x${string}`, `0x${string}`, `0x${string}`]
  publicAmount: bigint
  extDataHash: `0x${string}`
}

export const VAULT_EXT_DATA_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'recipient', type: 'address' },
      { name: 'extAmount', type: 'int256' },
      { name: 'token', type: 'address' },
      { name: 'relayer', type: 'address' },
      { name: 'fee', type: 'uint256' },
      { name: 'gasToken', type: 'address' },
      { name: 'gasFee', type: 'uint256' },
      { name: 'encryptedOutput1', type: 'bytes' },
      { name: 'encryptedOutput2', type: 'bytes' },
      { name: 'encryptedGasOutput', type: 'bytes' },
      { name: 'adapterData', type: 'bytes' },
    ],
  },
] as const

/** Same as SottoVault.hashExtData: keccak256(abi.encode(extData)) % FIELD_SIZE */
export function hashVaultExtData(e: VaultExtData): bigint {
  return BigInt(keccak256(encodeAbiParameters(VAULT_EXT_DATA_ABI, [e]))) % FIELD_SIZE
}

/**
 * compiled circuit + verification key (+ the SRS), see HonkArtifacts; or a ready prover: a HonkProver, or a
 * remote one in a Worker / MV3 offscreen document (connectHonkProver).
 */
export type VaultArtifacts = HonkArtifacts | { prover: VaultProverLike }

/** Circuit inputs with the circom signal names (camelCase); `noirInputs` maps them to the Noir ABI. */
export interface VaultCircuitInputs {
  root: string
  publicAmount: string
  publicAsset: string
  gasFee: string
  gasAsset: string
  extDataHash: string
  inputNullifier: string[]
  inAmount: string[]
  inPrivateKey: string[]
  inBlinding: string[]
  inPathIndices: string[]
  inPathElements: string[][]
  outputCommitment: string[]
  outAmount: string[]
  outPubkey: string[]
  outBlinding: string[]
  asset: string
}

/** Noir ABI of packages/circuits/noir/vault (public inputs first, in verifier order) */
export function noirInputs(i: VaultCircuitInputs) {
  return {
    root: i.root,
    public_amount: i.publicAmount,
    public_asset: i.publicAsset,
    gas_fee: i.gasFee,
    gas_asset: i.gasAsset,
    ext_data_hash: i.extDataHash,
    input_nullifier: i.inputNullifier,
    output_commitment: i.outputCommitment,
    in_amount: i.inAmount,
    in_private_key: i.inPrivateKey,
    in_blinding: i.inBlinding,
    in_path_indices: i.inPathIndices,
    in_path_elements: i.inPathElements,
    out_amount: i.outAmount,
    out_pubkey: i.outPubkey,
    out_blinding: i.outBlinding,
    asset: i.asset,
  }
}

/**
 * The vault prover files under one base URL or directory (packages/circuits/artifacts/noir):
 * `vault.json` (circuit, 42 KB), `vault.vk` (2 KB), `crs.g1` + `crs.g2` (SRS slice, 512 KB).
 */
export const vaultArtifactFiles = (base: string, threads?: number): HonkArtifacts => ({
  circuit: `${base}/vault.json`,
  vk: `${base}/vault.vk`,
  crs: { g1: `${base}/crs.g1`, g2: `${base}/crs.g2` },
  threads,
})

export async function vaultProver(a: VaultArtifacts): Promise<VaultProverLike> {
  return 'prover' in a ? a.prover : getHonkProver(a)
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address
export const assetOf = (token: Address) => BigInt(getAddress(token))
export const tokenOf = (asset: bigint) => getAddress('0x' + asset.toString(16).padStart(40, '0'))

function pathOf(tree: MerkleTree, n: Note) {
  if (n.amount === 0n) return { index: 0, elements: new Array(tree.levels).fill('0') as string[] }
  const idx = tree.indexOf(n.commitment.toString())
  if (idx < 0) throw new Error(`input commitment ${n.commitment} not found in tree`)
  n.index = idx
  return { index: idx, elements: tree.path(idx).pathElements.map((x) => x.toString()) }
}

export interface VaultTxOptions {
  tree: MerkleTree
  token: Address // main asset
  inputs?: Note[]
  outputs?: Note[]
  fee?: bigint // relayer fee from the main notes (reveals the token)
  gasInput?: Note
  gasFee?: bigint
  owner?: SottoKeys // receives the gas change
  recipient?: Address
  relayer?: Address
  adapterData?: `0x${string}`
  /**
   * 'fast' (default): proof for SottoVault.transact. 'economy': proof for the relayer's aggregator
   * (SottoVault.transactBatch); same circuit and public inputs, Poseidon2 transcript.
   */
  lane?: ProofLane
  /**
   * 'click' (default): the user waits for this proof. 'background': proved ahead (prepared transactions, tickets,
   * upkeep); a priority prover (priorityProver, proverRemote.ts) runs click proofs first.
   */
  priority?: ProofPriority
}

/**
 * Build and prove a vault JoinSplit. extAmount = fee + sum(outputs) - sum(inputs) (main asset):
 *   > 0 deposit, < 0 withdrawal (to `recipient` or an adapter), 0 private transfer.
 * Gas: pass `gasInput` (a note of `gasToken`) and `gasFee`; the change goes back to `owner`.
 */
export async function buildVaultTransaction(
  opts: VaultTxOptions & { artifacts: VaultArtifacts },
): Promise<{ args: VaultProofArgs; extData: VaultExtData; timings: { witness: number; prove: number } }> {
  const prover = vaultProver(opts.artifacts) // loads in parallel on the first call, shared afterwards
  prover.catch(() => {})
  const tx = prepareVaultTransaction(opts)
  const p = await (await prover).prove(noirInputs(tx.inputs), opts.lane ?? 'fast', opts.priority ? { priority: opts.priority } : undefined)
  return { extData: tx.extData, args: { ...tx.args, proof: toHexBytes(p.proof) }, timings: p.timings }
}

const toHexBytes = (b: Uint8Array) =>
  ('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')) as `0x${string}`

/** Everything except the proof: extData, public values and the circuit inputs. */
export function prepareVaultTransaction(opts: VaultTxOptions): {
  extData: VaultExtData
  args: Omit<VaultProofArgs, 'proof'>
  inputs: VaultCircuitInputs
} {
  const asset = assetOf(opts.token)
  const fee = opts.fee ?? 0n
  const gasFee = opts.gasFee ?? 0n
  let inputs = [...(opts.inputs ?? [])]
  let outputs = [...(opts.outputs ?? [])]
  if (inputs.length > 2 || outputs.length > 2) throw new Error('max 2 inputs and 2 outputs')
  for (const n of [...inputs, ...outputs]) {
    if (n.asset === undefined) n.asset = asset
    if (n.asset !== asset) throw new Error('all main notes must be of the same token')
  }
  while (inputs.length < 2) inputs.push(new Note({ asset }))
  while (outputs.length < 2) outputs.push(new Note({ asset }))

  // gas group
  const gasIn = opts.gasInput
  if (gasFee > 0n && !gasIn) throw new Error('gasFee needs a gas note')
  if (gasIn && gasIn.asset === undefined) throw new Error('gas note has no asset')
  if (gasIn && gasIn.amount < gasFee) throw new Error('gas note smaller than the gas fee')
  const gasAsset = gasFee > 0n ? gasIn!.asset! : 0n
  const gasInput = gasIn && gasFee > 0n ? gasIn : new Note({ asset: gasAsset })
  const gasChange =
    gasInput.amount > gasFee
      ? (() => {
          if (!opts.owner) throw new Error('owner is needed for the gas change')
          return new Note({ owner: opts.owner, amount: gasInput.amount - gasFee, asset: gasAsset })
        })()
      : new Note({ asset: gasAsset })

  const extAmount = fee + outputs.reduce((s, x) => s + x.amount, 0n) - inputs.reduce((s, x) => s + x.amount, 0n)
  const tokenPublic = extAmount !== 0n || fee !== 0n

  inputs = shuffle(inputs)
  outputs = shuffle(outputs)
  const allIns = [...inputs, gasInput]
  const allOuts = [...outputs, gasChange]

  const tree = opts.tree
  const paths = allIns.map((n) => pathOf(tree, n))

  // one length for every output of the transaction: long (1224 bytes) with UNIFORM_NOTES or when one pays someone
  const long = UNIFORM_NOTES || allOuts.some((n) => n.needsHybrid)
  const extData: VaultExtData = {
    recipient: opts.recipient ? getAddress(opts.recipient) : ZERO_ADDRESS,
    extAmount,
    token: tokenPublic ? getAddress(opts.token) : ZERO_ADDRESS,
    relayer: opts.relayer ? getAddress(opts.relayer) : ZERO_ADDRESS,
    fee,
    gasToken: gasFee > 0n ? tokenOf(gasAsset) : ZERO_ADDRESS,
    gasFee,
    encryptedOutput1: outputs[0].encrypt({ long }),
    encryptedOutput2: outputs[1].encrypt({ long }),
    encryptedGasOutput: gasChange.encrypt({ long }),
    adapterData: opts.adapterData ?? '0x',
  }
  const extDataHash = hashVaultExtData(extData)
  const publicAmount = (((extAmount - fee) % FIELD_SIZE) + FIELD_SIZE) % FIELD_SIZE
  const root = BigInt(tree.root.toString())

  const circuit: VaultCircuitInputs = {
    root: root.toString(),
    publicAmount: publicAmount.toString(),
    publicAsset: BigInt(extData.token).toString(),
    gasFee: gasFee.toString(),
    gasAsset: BigInt(extData.gasToken).toString(),
    extDataHash: extDataHash.toString(),
    inputNullifier: allIns.map((x) => x.nullifier.toString()),
    inAmount: allIns.map((x) => x.amount.toString()),
    inPrivateKey: allIns.map((x) => x.privkey.toString()),
    inBlinding: allIns.map((x) => x.blinding.toString()),
    inPathIndices: paths.map((p) => String(p.index)),
    inPathElements: paths.map((p) => p.elements),
    outputCommitment: allOuts.map((x) => x.commitment.toString()),
    outAmount: allOuts.map((x) => x.amount.toString()),
    outPubkey: allOuts.map((x) => x.pubkey.toString()),
    outBlinding: allOuts.map((x) => x.blinding.toString()),
    asset: asset.toString(),
  }

  return {
    extData,
    inputs: circuit,
    args: {
      root: toHex(root),
      inputNullifiers: allIns.map((x) => toHex(x.nullifier)) as VaultProofArgs['inputNullifiers'],
      outputCommitments: allOuts.map((x) => toHex(x.commitment)) as VaultProofArgs['outputCommitments'],
      publicAmount,
      extDataHash: toHex(extDataHash),
    },
  }
}
