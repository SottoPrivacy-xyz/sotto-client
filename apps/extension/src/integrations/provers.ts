/**
 * The two UltraHonk (bb.js) provers.
 *
 *  - InWorkerProver (the fallback; the choice "Inside the wallet" in Settings): bb.js directly in the service worker, one thread (a service worker
 *    cannot start Web Workers, and bb.js's threads are Web Workers). The witness never leaves the context that holds
 *    the keys. The proof blocks the worker's event loop while it runs. Kept warm for the worker's lifetime only
 *    (Chrome stops idle workers, the next proof then loads bb.js again).
 *  - OffscreenProver (faster: a vault proof 0.39 s against 1.15 s in the worker, 8 cores, test/e2e/prover-bench.ts): bb.js in the offscreen document, multithreaded (one Web Worker per core, needs
 *    SharedArrayBuffer: the offscreen document is cross-origin isolated, see the manifest). The circuit inputs
 *    (which contain the spending key) are passed to that extension-origin document by chrome.runtime messaging.
 *    The document stays open, so bb.js stays loaded between proofs.
 *  - AutoProver (the default since 1.0.20): the offscreen prover, and the in-worker one whenever the offscreen one
 *    fails (document not created, bb.js not loaded, a crash, no answer in time); then the offscreen prover is skipped
 *    for a while. The user can still pick "Inside the wallet" in Settings.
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

/** how long the offscreen prover is skipped after it failed (the in-worker one proves meanwhile) */
export const OFFSCREEN_RETRY_MS = 10 * 60_000
/** an offscreen proof (or load) taking longer than this counts as failed: the in-worker prover takes over */
export const OFFSCREEN_TIMEOUT_MS = 60_000

const timed = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`${what}: no answer in ${Math.round(ms / 1000)} s`)), ms)
  p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
})

/** offscreen first, the in-worker prover on any failure of it (see the top of this file) */
export class AutoProver implements Prover {
  readonly id = 'auto'
  private skipUntil = 0
  /** the last time the offscreen prover failed and why (Settings / diagnostics) */
  lastFailure?: { at: number; error: string }

  constructor(
    private readonly fast: Prover,
    private readonly safe: Prover,
    private readonly o: { now?: () => number; timeoutMs?: number; retryMs?: number } = {},
  ) {}

  private get now() { return (this.o.now ?? Date.now)() }

  /** whether the next proof goes to the offscreen prover */
  get usingFast(): boolean {
    return this.now >= this.skipUntil
  }

  private failed(e: unknown) {
    this.lastFailure = { at: this.now, error: (e as Error)?.message ?? String(e) }
    this.skipUntil = this.now + (this.o.retryMs ?? OFFSCREEN_RETRY_MS)
  }

  async prove(inputs: VaultInputs, lane: ProofLane = 'fast'): Promise<HonkProof> {
    if (this.usingFast) {
      try {
        return await timed(this.fast.prove(inputs, lane), this.o.timeoutMs ?? OFFSCREEN_TIMEOUT_MS, 'offscreen prover')
      } catch (e) {
        this.failed(e)
        try {
          return await this.safe.prove(inputs, lane)
        } catch (e2) {
          // the in-worker prover refused the same inputs: the inputs were the problem, not the offscreen prover
          this.skipUntil = 0
          throw e2
        }
      }
    }
    return this.safe.prove(inputs, lane)
  }

  async warmup() {
    if (this.usingFast) {
      try {
        await timed(this.fast.warmup(), this.o.timeoutMs ?? OFFSCREEN_TIMEOUT_MS, 'offscreen prover')
        return
      } catch (e) {
        this.failed(e)
      }
    }
    await this.safe.warmup()
  }
}
