import { encodeAbiParameters, keccak256, getAddress } from 'viem'
import type { MerkleTree } from 'fixed-merkle-tree'
import { UNIFORM_NOTES } from './encryption'
import { Note } from './note'
import { prove, SolidityProof } from './prover'
import { FIELD_SIZE } from './constants'
import { shuffle, toHex } from './utils'

export interface ExtData {
  recipient: `0x${string}`
  extAmount: bigint
  relayer: `0x${string}`
  fee: bigint
  encryptedOutput1: `0x${string}`
  encryptedOutput2: `0x${string}`
  adapterData: `0x${string}`
}

export interface ProofArgs extends SolidityProof {
  root: `0x${string}`
  inputNullifiers: `0x${string}`[]
  outputCommitments: [`0x${string}`, `0x${string}`]
  publicAmount: bigint
  extDataHash: `0x${string}`
}

export const EXT_DATA_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'recipient', type: 'address' },
      { name: 'extAmount', type: 'int256' },
      { name: 'relayer', type: 'address' },
      { name: 'fee', type: 'uint256' },
      { name: 'encryptedOutput1', type: 'bytes' },
      { name: 'encryptedOutput2', type: 'bytes' },
      { name: 'adapterData', type: 'bytes' },
    ],
  },
] as const

/** Same as SottoPool.hashExtData: keccak256(abi.encode(extData)) % FIELD_SIZE */
export function hashExtData(e: ExtData): bigint {
  return BigInt(keccak256(encodeAbiParameters(EXT_DATA_ABI, [e]))) % FIELD_SIZE
}

export interface CircuitArtifacts {
  wasm2: string | Uint8Array
  zkey2: string | Uint8Array
  wasm16: string | Uint8Array
  zkey16: string | Uint8Array
}

const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const

/**
 * Build and prove a JoinSplit. extAmount = fee + sum(outputs) - sum(inputs):
 *  > 0 deposit, < 0 withdrawal (to recipient or an adapter), 0 private transfer.
 */
export async function buildTransaction(opts: {
  tree: MerkleTree
  inputs?: Note[]
  outputs?: Note[]
  fee?: bigint
  recipient?: `0x${string}`
  relayer?: `0x${string}`
  adapterData?: `0x${string}`
  artifacts: CircuitArtifacts
}): Promise<{ args: ProofArgs; extData: ExtData }> {
  let inputs = [...(opts.inputs ?? [])]
  let outputs = [...(opts.outputs ?? [])]
  const fee = opts.fee ?? 0n
  if (inputs.length > 16 || outputs.length > 2) throw new Error('max 16 inputs and 2 outputs')
  while (inputs.length !== 2 && inputs.length < 16) inputs.push(new Note())
  while (outputs.length < 2) outputs.push(new Note())

  const extAmount =
    fee + outputs.reduce((s, x) => s + x.amount, 0n) - inputs.reduce((s, x) => s + x.amount, 0n)

  inputs = shuffle(inputs)
  outputs = shuffle(outputs)

  const tree = opts.tree
  const pathIndices: number[] = []
  const pathElements: string[][] = []
  for (const input of inputs) {
    if (input.amount > 0n) {
      const idx = tree.indexOf(input.commitment.toString())
      if (idx < 0) throw new Error(`input commitment ${input.commitment} not found in tree`)
      input.index = idx
      pathIndices.push(idx)
      pathElements.push(tree.path(idx).pathElements.map((x) => x.toString()))
    } else {
      pathIndices.push(0)
      pathElements.push(new Array(tree.levels).fill('0'))
    }
  }

  // one length for every output of the transaction: long (1224 bytes) with UNIFORM_NOTES or when one pays someone
  const long = UNIFORM_NOTES || outputs.some((n) => n.needsHybrid)
  const extData: ExtData = {
    recipient: opts.recipient ? getAddress(opts.recipient) : ZERO_ADDR,
    extAmount,
    relayer: opts.relayer ? getAddress(opts.relayer) : ZERO_ADDR,
    fee,
    encryptedOutput1: outputs[0].encrypt({ long }),
    encryptedOutput2: outputs[1].encrypt({ long }),
    adapterData: opts.adapterData ?? '0x',
  }
  const extDataHash = hashExtData(extData)
  const publicAmount = (((extAmount - fee) % FIELD_SIZE) + FIELD_SIZE) % FIELD_SIZE
  const root = BigInt(tree.root.toString())

  const input = {
    root: root.toString(),
    publicAmount: publicAmount.toString(),
    extDataHash: extDataHash.toString(),
    inputNullifier: inputs.map((x) => x.nullifier.toString()),
    inAmount: inputs.map((x) => x.amount.toString()),
    inPrivateKey: inputs.map((x) => x.privkey.toString()),
    inBlinding: inputs.map((x) => x.blinding.toString()),
    inPathIndices: pathIndices.map(String),
    inPathElements: pathElements,
    outputCommitment: outputs.map((x) => x.commitment.toString()),
    outAmount: outputs.map((x) => x.amount.toString()),
    outPubkey: outputs.map((x) => x.pubkey.toString()),
    outBlinding: outputs.map((x) => x.blinding.toString()),
  }

  const a = opts.artifacts
  const { proof } =
    inputs.length === 2 ? await prove(input, a.wasm2, a.zkey2) : await prove(input, a.wasm16, a.zkey16)

  return {
    extData,
    args: {
      ...proof,
      root: toHex(root),
      inputNullifiers: inputs.map((x) => toHex(x.nullifier)),
      outputCommitments: [toHex(outputs[0].commitment), toHex(outputs[1].commitment)],
      publicAmount,
      extDataHash: toHex(extDataHash),
    },
  }
}
