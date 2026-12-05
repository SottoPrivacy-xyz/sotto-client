/**
 * Provers.
 *
 *  - `prove`: Groth16 (snarkjs) for the v1 per-token pools (circuits/transaction2.circom). Unchanged.
 *  - `HonkProver`: UltraHonk (Barretenberg bb.js) for the multi-asset vault (packages/circuits/noir/vault).
 *    No per-circuit trusted setup: it uses the universal Aztec Ignition SRS.
 *
 * HonkProver keeps Barretenberg, the circuit, the verification key and the SRS loaded, so only the first proof
 * pays the start-up cost ("cold"); every later proof only pays witness generation + proving ("warm"). Create it
 * once in a long-lived context (a dedicated Worker, an MV3 offscreen document, or the page itself) and call
 * `warmup()` early, e.g. when the trade screen opens. `getHonkProver(artifacts)` returns a shared instance.
 */
// @ts-ignore snarkjs ships without types
import * as snarkjs from 'snarkjs'
import type { Barretenberg as BarretenbergT } from '@aztec-foundation/bb.js'
import type { CompiledCircuit, InputMap, Noir as NoirT } from '@noir-lang/noir_js'

export interface SolidityProof {
  a: [bigint, bigint]
  b: [[bigint, bigint], [bigint, bigint]]
  c: [bigint, bigint]
}

/** Groth16 proof in the browser or node (WASM witness + zkey). */
export async function prove(input: Record<string, unknown>, wasm: string | Uint8Array, zkey: string | Uint8Array) {
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, wasm, zkey)
  const sol: SolidityProof = {
    a: [BigInt(proof.pi_a[0]), BigInt(proof.pi_a[1])],
    // G2 coordinates are passed to the EVM pairing precompile in reversed order
    b: [
      [BigInt(proof.pi_b[0][1]), BigInt(proof.pi_b[0][0])],
      [BigInt(proof.pi_b[1][1]), BigInt(proof.pi_b[1][0])],
    ],
    c: [BigInt(proof.pi_c[0]), BigInt(proof.pi_c[1])],
  }
  return { proof: sol, publicSignals: publicSignals as string[] }
}

// ------------------------------------------------------------------------------------------------ UltraHonk

/** A file: URL (browser/extension), file path (node), raw bytes, or (circuit only) the parsed JSON */
export type Source = string | Uint8Array

export interface HonkArtifacts {
  /** compiled Noir program (`vault.json` from packages/circuits/artifacts/noir) */
  circuit: Source | CompiledCircuit
  /** verification key (`vault.vk`), computed at build time so the prover does not recompute it */
  vk: Source
  /** verification key of the Economy-lane flavour (`vault.rvk`: Poseidon2 transcript, for recursive aggregation) */
  vkRecursive?: Source
  /**
   * SRS (Aztec Ignition, BN254) for this circuit size: `crs.g1` = uncompressed G1 points (64 B each), `crs.g2` = the
   * G2 point. Ship them with the app (artifacts/noir) so proving needs no third-party download. If omitted,
   * bb.js downloads them from the Aztec CDN (and caches them in IndexedDB or ~/.bb-crs).
   */
  crs?: { g1: Source; g2: Source }
  /** WASM threads. Default: all cores (max 16) where SharedArrayBuffer is available, else 1 */
  threads?: number
}

export interface HonkProof {
  /** UltraHonk proof (ZK, keccak transcript), the `bytes proof` argument of the Solidity verifier */
  proof: Uint8Array
  /** public inputs as 0x-prefixed 32-byte hex, in circuit order */
  publicInputs: string[]
  /** milliseconds: witness generation and proving */
  timings: { witness: number; prove: number }
}

/** proof settings for EVM verification: keccak transcript, zero-knowledge on (needed for privacy) */
const EVM_ZK = { ipaAccumulation: false, oracleHashType: 'keccak', disableZk: false, optimizedSolidityVerifier: false } as const
/** Economy lane: same circuit, Poseidon2 transcript (cheap to verify inside the aggregation circuit), still ZK */
const RECURSIVE_ZK = { ipaAccumulation: false, oracleHashType: 'poseidon2', disableZk: false, optimizedSolidityVerifier: false } as const

/** 'fast': a proof the vault verifies directly (transact). 'economy': a proof for the relayer's aggregator (transactBatch). */
export type ProofLane = 'fast' | 'economy'

const isNode = typeof process !== 'undefined' && !!process.versions?.node && typeof window === 'undefined'
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

async function loadBytes(src: Source): Promise<Uint8Array> {
  if (src instanceof Uint8Array) return src
  if (isNode && !/^https?:/i.test(src)) {
    // non-literal specifier: bundlers leave it alone, so browser/extension bundles do not pull in node modules
    const fsModule = 'node:fs/promises'
    const { readFile } = await import(/* @vite-ignore */ /* webpackIgnore: true */ fsModule)
    return new Uint8Array(await readFile(src))
  }
  const r = await fetch(src)
  if (!r.ok) throw new Error(`cannot load ${src}: HTTP ${r.status}`)
  return new Uint8Array(await r.arrayBuffer())
}

async function gunzip(b: Uint8Array): Promise<Uint8Array> {
  if (b[0] !== 0x1f || b[1] !== 0x8b) return b
  const stream = new Blob([b as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function base64ToBytes(s: string): Uint8Array {
  if (typeof atob === 'function') return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
  return new Uint8Array(Buffer.from(s, 'base64'))
}

const toHex = (b: Uint8Array) => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

function defaultThreads(): number {
  const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4
  if (!isNode && !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) return 1
  return Math.min(cores, 16)
}

export class HonkProver {
  private constructor(
    private readonly api: BarretenbergT,
    private readonly noir: NoirT,
    private readonly bytecode: Uint8Array,
    private readonly vk: Uint8Array,
    private vkRecursive: Uint8Array | undefined,
    readonly threads: number,
    /** milliseconds spent in create() (loading wasm, circuit, vk, SRS) */
    readonly startupMs: number,
  ) {}

  static async create(a: HonkArtifacts): Promise<HonkProver> {
    const t0 = now()
    const [{ Barretenberg }, { Noir }] = await Promise.all([import('@aztec-foundation/bb.js'), import('@noir-lang/noir_js')])
    const circuit: CompiledCircuit =
      typeof a.circuit === 'object' && !(a.circuit instanceof Uint8Array)
        ? a.circuit
        : JSON.parse(new TextDecoder().decode(await loadBytes(a.circuit as Source)))
    const [bytecode, vk, vkRecursive] = await Promise.all([
      gunzip(base64ToBytes(circuit.bytecode)),
      loadBytes(a.vk),
      a.vkRecursive ? loadBytes(a.vkRecursive) : Promise.resolve(undefined),
    ])
    const threads = a.threads ?? defaultThreads()
    const api = await Barretenberg.new({ threads, skipSrsInit: !!a.crs })
    if (a.crs) {
      const [g1, g2] = await Promise.all([loadBytes(a.crs.g1), loadBytes(a.crs.g2)])
      // our artifacts carry uncompressed G1 points (64 B each)
      await api.srsInitSrs({ pointsBuf: g1, numPoints: g1.length / 64, g2Point: g2 })
    }
    return new HonkProver(api, new Noir(circuit), bytecode, vk, vkRecursive, threads, now() - t0)
  }

  private async laneKey(lane: ProofLane): Promise<Uint8Array> {
    if (lane === 'fast') return this.vk
    this.vkRecursive ??= (
      await this.api.circuitComputeVk({ circuit: { name: 'vault', bytecode: this.bytecode }, settings: RECURSIVE_ZK })
    ).bytes
    return this.vkRecursive
  }

  /** witness + UltraHonk proof for `inputs` (Noir ABI names). lane 'economy' = proof for the batch aggregator. */
  async prove(inputs: InputMap, lane: ProofLane = 'fast'): Promise<HonkProof> {
    const t0 = now()
    const { witness } = await this.noir.execute(inputs)
    const t1 = now()
    const { proof, publicInputs } = await this.api.circuitProve({
      witness: await gunzip(witness),
      circuit: { name: 'vault', bytecode: this.bytecode, verificationKey: await this.laneKey(lane) },
      settings: lane === 'fast' ? EVM_ZK : RECURSIVE_ZK,
    })
    const t2 = now()
    const flat = new Uint8Array(proof.length * 32)
    proof.forEach((fr, i) => flat.set(fr, i * 32))
    return { proof: flat, publicInputs: publicInputs.map(toHex), timings: { witness: t1 - t0, prove: t2 - t1 } }
  }

  /** Economy-lane verification key as field elements + its hash (what the aggregation circuit hard-codes) */
  async recursiveKey(): Promise<{ bytes: Uint8Array; fields: string[]; hash: string }> {
    const r = await this.api.circuitComputeVk({ circuit: { name: 'vault', bytecode: this.bytecode }, settings: RECURSIVE_ZK })
    this.vkRecursive ??= r.bytes
    return { bytes: r.bytes, fields: r.fields.map(toHex), hash: toHex(r.hash) }
  }

  /** off-chain verification with the same verification key (tests, sanity checks) */
  async verify(p: { proof: Uint8Array; publicInputs: string[] }, lane: ProofLane = 'fast'): Promise<boolean> {
    const fr: Uint8Array[] = []
    for (let i = 0; i < p.proof.length; i += 32) fr.push(p.proof.slice(i, i + 32))
    const hexToBytes = (h: string) => Uint8Array.from((h.slice(2).match(/../g) ?? []).map((x) => parseInt(x, 16)))
    const { verified } = await this.api.circuitVerify({
      verificationKey: await this.laneKey(lane),
      publicInputs: p.publicInputs.map(hexToBytes),
      proof: fr,
      settings: lane === 'fast' ? EVM_ZK : RECURSIVE_ZK,
    })
    return verified
  }

  async destroy() {
    await this.api.destroy()
  }
}

const provers = new Map<unknown, Promise<HonkProver>>()

/** shared, lazily created prover for these artifacts (same object or same circuit URL -> same prover) */
export function getHonkProver(a: HonkArtifacts): Promise<HonkProver> {
  const key = typeof a.circuit === 'string' ? `${a.circuit}|${a.threads ?? ''}` : a
  let p = provers.get(key)
  if (!p) {
    p = HonkProver.create(a)
    p.catch(() => provers.delete(key))
    provers.set(key, p)
  }
  return p
}

/** drop and destroy every shared prover (frees the WASM memory) */
export async function releaseHonkProvers() {
  const all = [...provers.values()]
  provers.clear()
  await Promise.all(all.map(async (p) => (await p.catch(() => null))?.destroy()))
}
