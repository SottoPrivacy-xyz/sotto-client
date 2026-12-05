/**
 * Run the vault prover in another context and call it by messages: a dedicated Worker, an MV3 offscreen document
 * (via a MessagePort or a Worker it owns), an iframe that is cross-origin isolated, ...
 *
 *   // prover side (worker / offscreen document), loads once and stays warm:
 *   exposeHonkProver(self, vaultArtifactFiles('/circuits/noir'))
 *
 *   // wallet side:
 *   const prover = connectHonkProver(new Worker('/prover-worker.js', { type: 'module' }))
 *   await prover.warmup()
 *   new SottoVaultWallet({ ..., artifacts: { prover } })
 *
 * `endpoint` is anything with postMessage + addEventListener('message'): Worker, MessagePort, worker `self`,
 * window. chrome.runtime ports are not structured-clone transports for Uint8Array; use a MessagePort / Worker.
 */
import { getHonkProver, type HonkArtifacts, type HonkProof, type ProofLane } from './prover'
import type { InputMap } from '@noir-lang/noir_js'

export interface MessageEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void
}

/** 'click': the user waits for it; 'background': proved ahead (prepared transactions, tickets, upkeep) */
export type ProofPriority = 'click' | 'background'

/** anything that proves vault inputs: HonkProver or a remote one */
export interface VaultProverLike {
  prove(inputs: InputMap, lane?: ProofLane, o?: { priority?: ProofPriority }): Promise<HonkProof>
}

/**
 * One proof at a time, click proofs first: a proof the user waits for never queues behind background proofs that
 * were requested before it (a background proof that already RUNS is not interrupted: WASM cannot be preempted, so a
 * click waits at most for that one). Wrap the prover of a context that proves both (site wallet worker, extension).
 */
export function priorityProver(inner: VaultProverLike): VaultProverLike & { queued(): { click: number; background: number }; readonly busy: boolean; warmup(): Promise<void> } {
  type Job = { run: () => Promise<void> }
  const click: Job[] = []
  const background: Job[] = []
  let busy = false
  const pump = async () => {
    if (busy) return
    busy = true
    try {
      for (let j = click.shift() ?? background.shift(); j; j = click.shift() ?? background.shift()) await j.run()
    } finally {
      busy = false
    }
  }
  return {
    get busy() {
      return busy
    },
    queued: () => ({ click: click.length, background: background.length }),
    /** load the inner prover now (when it can: `warmup`), so the first proof only pays for proving */
    warmup: () => Promise.resolve((inner as { warmup?: () => Promise<void> }).warmup?.()).then(() => {}),
    prove(inputs, lane, o) {
      return new Promise<HonkProof>((resolve, reject) => {
        const job: Job = { run: () => inner.prove(inputs, lane, o).then(resolve, reject) }
        ;(o?.priority === 'background' ? background : click).push(job)
        void pump()
      })
    },
  }
}

type Req = { id: number; op: 'prove' | 'warmup'; inputs?: InputMap; lane?: ProofLane }
type Res = { id: number; ok: true; result?: HonkProof } | { id: number; ok: false; error: string }

/** serve proofs on `endpoint`, with one prover kept alive for the lifetime of this context */
export function exposeHonkProver(endpoint: MessageEndpoint, artifacts: HonkArtifacts): void {
  endpoint.addEventListener('message', async (ev: MessageEvent) => {
    const req = ev.data as Req
    if (!req || typeof req.id !== 'number' || (req.op !== 'prove' && req.op !== 'warmup')) return
    try {
      const prover = await getHonkProver(artifacts)
      if (req.op === 'warmup') return endpoint.postMessage({ id: req.id, ok: true } satisfies Res)
      const result = await prover.prove(req.inputs!, req.lane ?? 'fast')
      endpoint.postMessage({ id: req.id, ok: true, result } satisfies Res, [result.proof.buffer as ArrayBuffer])
    } catch (e) {
      endpoint.postMessage({ id: req.id, ok: false, error: (e as Error)?.message ?? String(e) } satisfies Res)
    }
  })
}

/** client for a prover served by exposeHonkProver */
export function connectHonkProver(endpoint: MessageEndpoint): VaultProverLike & { warmup(): Promise<void> } {
  let next = 1
  const pending = new Map<number, { resolve: (r: Res) => void }>()
  endpoint.addEventListener('message', (ev: MessageEvent) => {
    const res = ev.data as Res
    const p = res && pending.get(res.id)
    if (p) {
      pending.delete(res.id)
      p.resolve(res)
    }
  })
  const call = (op: Req['op'], inputs?: InputMap, lane?: ProofLane) =>
    new Promise<Res>((resolve) => {
      const id = next++
      pending.set(id, { resolve })
      endpoint.postMessage({ id, op, inputs, lane } satisfies Req)
    }).then((r) => {
      if (!r.ok) throw new Error(r.error)
      return r
    })
  return {
    async warmup() {
      await call('warmup')
    },
    async prove(inputs: InputMap, lane: ProofLane = 'fast') {
      return (await call('prove', inputs, lane) as { result: HonkProof }).result
    },
  }
}
