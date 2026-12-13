/**
 * PROVER INTEGRATION POINT.
 *
 * Vault proofs are Noir + UltraHonk (bb.js). The client library takes any `VaultProverLike` (`artifacts: { prover }` in
 * `SottoVaultWallet` / `buildVaultTransaction`); the background hands it `routedProver` below, which forwards to the
 * prover chosen in Settings (in-worker or offscreen, see ./provers.ts). Switching needs no new wallet object.
 */
import { vaultArtifactFiles, type HonkArtifacts, type HonkProof, type ProofLane, type VaultProverLike } from '@sotto/client'

/** the circuit inputs (Noir ABI names) handed to a prover: they contain spending keys */
export type VaultInputs = Parameters<VaultProverLike['prove']>[0]

export interface Prover extends VaultProverLike {
  readonly id: 'in-worker' | 'offscreen' | 'auto'
  prove(inputs: VaultInputs, lane?: ProofLane): Promise<HonkProof>
  /** load bb.js, the circuit, the verification key and the SRS now, so the next proof only pays for proving */
  warmup(): Promise<void>
}

/** packaged circuit files (build.ts copies packages/circuits/artifacts/noir to circuits/noir) */
export const vaultFiles = (threads?: number): HonkArtifacts => vaultArtifactFiles(chrome.runtime.getURL('circuits/noir'), threads)

let active: Prover | null = null

export function setProver(p: Prover) {
  active = p
}

export function getProver(): Prover {
  if (!active) throw new Error('no prover configured')
  return active
}

/** what the client library wallet gets: always the currently selected prover */
export const routedProver: VaultProverLike & { warmup(): Promise<void> } = {
  prove: (inputs, lane) => getProver().prove(inputs, lane),
  warmup: () => getProver().warmup(),
}

// ------------------------------------------------------------------ wire format (chrome.runtime messaging)
// chrome.runtime messages are JSON, not structured clone: a Uint8Array would arrive as {"0":..,"1":..}. Proof
// bytes travel as hex.

export interface WireProof {
  proof: string
  publicInputs: string[]
  timings: HonkProof['timings']
}

export const proofToWire = (p: HonkProof): WireProof => ({
  proof: Array.from(p.proof, (x) => x.toString(16).padStart(2, '0')).join(''),
  publicInputs: p.publicInputs,
  timings: p.timings,
})

export function proofFromWire(w: WireProof): HonkProof {
  if (typeof w?.proof !== 'string' || w.proof.length % 2 || !/^[0-9a-f]*$/.test(w.proof)) throw new Error('malformed proof from prover')
  const proof = new Uint8Array(w.proof.length / 2)
  for (let i = 0; i < proof.length; i++) proof[i] = parseInt(w.proof.slice(2 * i, 2 * i + 2), 16)
  return { proof, publicInputs: w.publicInputs, timings: w.timings }
}
