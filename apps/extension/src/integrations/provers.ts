/**
 * The two UltraHonk (bb.js) provers.
 *
 *  - InWorkerProver (default, max privacy): bb.js directly in the service worker, one thread (a service worker
 *    cannot start Web Workers, and bb.js's threads are Web Workers). The witness never leaves the context that holds
 *    the keys. The proof blocks the worker's event loop while it runs. Kept warm for the worker's lifetime only
 *    (Chrome stops idle workers, the next proof then loads bb.js again).
 *  - OffscreenProver (opt-in, faster): bb.js in the offscreen document, multithreaded (one Web Worker per core, needs
 *    SharedArrayBuffer: the offscreen document is cross-origin isolated, see the manifest). The circuit inputs
 *    (which contain the spending key) are passed to that extension-origin document by chrome.runtime messaging.
 *    The document stays open, so bb.js stays loaded between proofs.
 */
import { getHonkProver, type HonkProof, type ProofLane } from '@sotto/client'
import { proofFromWire, vaultFiles, type Prover, type VaultInputs, type WireProof } from './prover'

export class InWorkerProver implements Prover {
  readonly id = 'in-worker'
  private readonly prover = () => getHonkProver(vaultFiles(1))

  async prove(inputs: VaultInputs, lane: ProofLane = 'fast'): Promise<HonkProof> {
    return (await this.prover()).prove(inputs, lane)
  }

  async warmup() {
    await this.prover()
  }

  /** off-chain verification against the packaged verification key (dev bench) */
  async verify(p: { proof: Uint8Array; publicInputs: string[] }, lane: ProofLane = 'fast'): Promise<boolean> {
    return (await this.prover()).verify(p, lane)
  }
}

export const OFFSCREEN_URL = 'offscreen.html'

export interface OffscreenInfo {
  crossOriginIsolated: boolean
  cores: number
  /** bb.js threads the offscreen prover uses */
  threads: number
  /** 'loading' until bb.js, circuit, vk and SRS are loaded; 'ready' afterwards */
  state: 'loading' | 'ready' | 'failed'
  startupMs?: number
  error?: string
}

export class OffscreenProver implements Prover {
  readonly id = 'offscreen'
  private creating: Promise<void> | null = null

  private async ensureDocument() {
    const has = (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })).length > 0
    if (has) return
    this.creating ??= chrome.offscreen
      .createDocument({ url: OFFSCREEN_URL, reasons: [chrome.offscreen.Reason.WORKERS], justification: 'Zero-knowledge proofs in Web Workers' })
      .finally(() => { this.creating = null })
    await this.creating
  }

  private async send<T>(msg: Record<string, unknown>): Promise<T> {
    await this.ensureDocument()
    const r = await chrome.runtime.sendMessage({ target: 'offscreen', ...msg })
    if (!r?.ok) throw new Error(`offscreen prover: ${r?.error ?? 'no response'}`)
    return r.result as T
  }

  async prove(inputs: VaultInputs, lane: ProofLane = 'fast'): Promise<HonkProof> {
    return proofFromWire(await this.send<WireProof>({ type: 'prove', inputs, lane }))
  }

  /** the document loads the prover as soon as it starts; this waits until it is loaded */
  async warmup() {
    await this.send({ type: 'warmup' })
  }

  async info(): Promise<OffscreenInfo> {
    return this.send({ type: 'info' })
  }
}
