import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import {
  SottoKeys, Note, buildVaultTree, buildVaultTransaction, prepareVaultTransaction, noirInputs, vaultArtifactFiles,
  vaultCommitment, getHonkProver, releaseHonkProvers, assetOf, poseidonV2, ZERO_VALUE, FIELD_SIZE,
  exposeHonkProver, connectHonkProver,
  type VaultCircuitInputs,
} from '../src'

const artifacts = vaultArtifactFiles(resolve(import.meta.dirname, '../../circuits/artifacts/noir'))
const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice'))
const bob = new SottoKeys(seed('bob'))
const A = '0x000000000000000000000000000000000000a0A0' as const
const W = '0x000000000000000000000000000000000000e3e3' as const
const RECIPIENT = '0x000000000000000000000000000000000000bEEF' as const

/** prove raw circuit inputs (bypasses every client check: only the circuit decides) */
async function proveRaw(i: VaultCircuitInputs) {
  const prover = await getHonkProver(artifacts)
  return prover.prove(noirInputs(i))
}

test('vault note: Poseidon2 commitment with the asset, asset in the encrypted note', () => {
  const n = new Note({ amount: 5n, owner: alice, asset: assetOf(A) })
  assert.equal(n.commitment, poseidonV2([5n, n.pubkey, poseidonV2([n.blinding, assetOf(A)])]))
  assert.equal(n.commitment, vaultCommitment(5n, n.pubkey, n.blinding, assetOf(A)))
  // the note key is unchanged (circomlib Poseidon): the same shielded address works for v1 and the vault
  assert.equal(n.pubkey, alice.notePubkey)
  const got = Note.tryDecrypt(alice, n.encrypt(), n.commitment, 3)
  assert.equal(got?.asset, assetOf(A))
  assert.equal(got?.token?.toLowerCase(), A.toLowerCase())
  // a v1 note (no asset) still decrypts as v1, with the v1 hash
  const v1 = new Note({ amount: 5n, owner: alice })
  assert.equal(Note.tryDecrypt(alice, v1.encrypt(), v1.commitment, 0)?.asset, undefined)
})

test('empty vault tree root matches VaultMerkleTree.zeros(32) (depth 32, security review MEDIUM-3)', () => {
  assert.equal(BigInt(buildVaultTree([]).root), 0x1f14b46be1aee521d5ebcdbdd0ec0f16dae2c43b4a56780d3fab2be2c6b539ban)
  assert.equal(BigInt(buildVaultTree([], 23).root), 0x08e3ae3a17598651ad3fd1c71ec9933e474610edf1471babb7dfe53752201d00n)
  assert.equal(poseidonV2([ZERO_VALUE, ZERO_VALUE]), 0x23a68130b6eaf098ac9787f6db712fedac1a6e61131b8f1910882fd97ac9640cn)
})

// one tree: Alice holds 10 A and a 3 W gas note
const a = new Note({ amount: 10n, owner: alice, asset: assetOf(A) })
const g = new Note({ amount: 3n, owner: alice, keyIndex: 2, asset: assetOf(W) })
const leaves = [a.commitment, g.commitment, 7n, ZERO_VALUE]

test('honest hidden-asset transfer proves and verifies; any changed public input fails', async () => {
  const tx = await buildVaultTransaction({
    tree: buildVaultTree(leaves), token: A, inputs: [a], outputs: [new Note({ amount: 10n, recipient: bob.address, asset: assetOf(A) })],
    gasInput: g, gasFee: 1n, owner: alice, artifacts,
  })
  assert.equal(tx.extData.token, '0x0000000000000000000000000000000000000000')
  assert.ok(tx.args.proof.length > 1000)
  const prover = await getHonkProver(artifacts)
  const p = prepareVaultTransaction({
    tree: buildVaultTree(leaves), token: A, inputs: [a], gasInput: g, gasFee: 1n, owner: alice, recipient: RECIPIENT,
  })
  const proof = await prover.prove(noirInputs(p.inputs))
  assert.equal(proof.publicInputs.length, 12)
  assert.ok(await prover.verify(proof))
  for (const k of [0, 2, 5, 8]) {
    const pub = [...proof.publicInputs]
    pub[k] = '0x' + (BigInt(pub[k]) ^ 1n).toString(16).padStart(64, '0')
    assert.equal(await prover.verify({ proof: proof.proof, publicInputs: pub }).catch(() => false), false, `public input ${k}`)
  }
})

test('circuit refuses a note of another token', async () => {
  // an honest withdrawal of Alice's 10 A ...
  const p = prepareVaultTransaction({ tree: buildVaultTree(leaves), token: A, inputs: [a], recipient: RECIPIENT })
  await proveRaw(p.inputs) // sanity: the honest one proves
  // ... cannot pay out W instead: public asset W, private asset still A
  await assert.rejects(proveRaw({ ...p.inputs, publicAsset: assetOf(W).toString() }), /public asset mismatch/)
  // ... and relabelling the note as W changes its commitment: it is not in the tree
  await assert.rejects(
    proveRaw({ ...p.inputs, publicAsset: assetOf(W).toString(), asset: assetOf(W).toString() }),
    /bad nullifier|note not in tree/,
  )
  // the client library refuses mixed-asset main notes before proving
  const w = new Note({ amount: 1n, owner: alice, asset: assetOf(W) })
  await assert.rejects(buildVaultTransaction({ tree: buildVaultTree(leaves), token: A, inputs: [a, w], artifacts }), /same token/)
})

test('circuit refuses a gas fee above the gas note and a raised fee', async () => {
  const p = prepareVaultTransaction({
    tree: buildVaultTree(leaves), token: A, inputs: [a], outputs: [new Note({ amount: 10n, owner: alice, asset: assetOf(A) })],
    gasInput: g, gasFee: 1n, owner: alice,
  })
  // fee 4 from a 3 W note: the change would be -1 = p - 1, which fails the 248-bit range check
  // (the forged change note gets a matching commitment, so only the range check can stop it)
  const bad = { ...p.inputs, gasFee: '4', outAmount: [...p.inputs.outAmount], outputCommitment: [...p.inputs.outputCommitment] }
  bad.outAmount[2] = (FIELD_SIZE - 1n).toString()
  bad.outputCommitment[2] = vaultCommitment(FIELD_SIZE - 1n, BigInt(bad.outPubkey[2]), BigInt(bad.outBlinding[2]), assetOf(W)).toString()
  await assert.rejects(proveRaw(bad), (e: Error) => !/bad output commitment|gas amounts do not balance/.test(e.message))
  // a raised fee with the change unchanged does not balance
  await assert.rejects(proveRaw({ ...p.inputs, gasFee: '2' }), /gas amounts do not balance|bad output commitment/)
  // the client library refuses before proving
  await assert.rejects(
    buildVaultTransaction({ tree: buildVaultTree(leaves), token: A, inputs: [a], gasInput: g, gasFee: 4n, owner: alice, artifacts }),
    /gas note smaller/,
  )
})

test('circuit refuses duplicate nullifiers and unbalanced amounts', async () => {
  const p = prepareVaultTransaction({
    tree: buildVaultTree(leaves), token: A, inputs: [a], outputs: [new Note({ amount: 10n, owner: alice, asset: assetOf(A) })],
  })
  const real = p.inputs.inAmount.findIndex((x) => x === '10')
  const dup = { ...p.inputs }
  for (const k of ['inputNullifier', 'inAmount', 'inPrivateKey', 'inBlinding', 'inPathIndices', 'inPathElements'] as const) {
    const arr = [...(dup[k] as unknown[])]
    arr[1 - real] = arr[real]
    ;(dup as Record<string, unknown>)[k] = arr
  }
  await assert.rejects(proveRaw(dup), /duplicate nullifier|main amounts do not balance/)
  // minting: an output above the inputs with publicAmount 0 (commitment recomputed so only the balance can fail)
  const k = p.inputs.outAmount.indexOf('10')
  const mint = { ...p.inputs, outAmount: [...p.inputs.outAmount], outputCommitment: [...p.inputs.outputCommitment] }
  mint.outAmount[k] = '11'
  mint.outputCommitment[k] = vaultCommitment(11n, BigInt(mint.outPubkey[k]), BigInt(mint.outBlinding[k]), assetOf(A)).toString()
  await assert.rejects(proveRaw(mint), /main amounts do not balance/)
})

test('remote prover over a MessagePort (Worker / MV3 offscreen document pattern)', async () => {
  const { port1, port2 } = new MessageChannel()
  exposeHonkProver(port1 as any, artifacts)
  const remote = connectHonkProver(port2 as any)
  port1.start()
  port2.start()
  await remote.warmup()
  const tx = await buildVaultTransaction({
    tree: buildVaultTree(leaves), token: A, inputs: [a], recipient: RECIPIENT, artifacts: { prover: remote },
  })
  const proof = Uint8Array.from((tx.args.proof.slice(2).match(/../g) ?? []).map((x) => parseInt(x, 16)))
  const p = prepareVaultTransaction({ tree: buildVaultTree(leaves), token: A, inputs: [a], recipient: RECIPIENT })
  assert.equal(proof.length, 8000)
  await assert.rejects(remote.prove({ ...noirInputs(p.inputs), asset: '1' }))
  port1.close()
  port2.close()
})

after(async () => {
  await releaseHonkProvers()
})
