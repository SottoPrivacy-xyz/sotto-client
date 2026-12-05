/**
 * Offscreen document: the only extension context that can start Web Workers, so the only one where bb.js proves
 * multithreaded. Loads the UltraHonk prover (bb.js WASM, circuit, verification key, SRS: all packaged files) as
 * soon as it starts and keeps it warm; answers prove requests from the service worker. It never sees the seed
 * phrase, only the circuit inputs of the proof it is asked to build.
 *
 * Threads need SharedArrayBuffer, i.e. cross-origin isolation (enabled for extension pages in the manifest). Without
 * it bb.js runs single-threaded here (still off the service worker's event loop).
 */
import { getHonkProver, type HonkProver, type ProofLane } from '@sotto/client'
import { proofToWire, vaultFiles, type VaultInputs } from '../integrations/prover'
import type { OffscreenInfo } from '../integrations/provers'

const isolated = globalThis.crossOriginIsolated === true
const cores = navigator.hardwareConcurrency ?? 1
const threads = isolated ? Math.max(1, Math.min(cores, 16)) : 1

let state: OffscreenInfo['state'] = 'loading'
let startupMs: number | undefined
let error: string | undefined
const prover: Promise<HonkProver> = getHonkProver(vaultFiles(threads))
prover.then(
  (p) => { state = 'ready'; startupMs = Math.round(p.startupMs) },
  (e) => { state = 'failed'; error = e?.message ?? String(e) },
)

const beat = () => void chrome.runtime.sendMessage({ type: 'offscreen-heartbeat' }).catch(() => {})

/** one proof at a time: bb.js serialises calls on its worker anyway, this keeps heartbeats honest */
let queue: Promise<unknown> = Promise.resolve()

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen' || sender.id !== chrome.runtime.id) return false
  const reply = (p: Promise<unknown>) => {
    p.then((result) => sendResponse({ ok: true, result }), (e: Error) => sendResponse({ ok: false, error: e?.message ?? String(e) }))
    return true
  }
  if (msg.type === 'info') {
    sendResponse({ ok: true, result: { crossOriginIsolated: isolated, cores, threads, state, startupMs, error } satisfies OffscreenInfo })
    return false
  }
  if (msg.type === 'warmup') return reply(prover.then(() => undefined))
  if (msg.type === 'prove') {
    const run = async () => {
      const t = setInterval(beat, 15_000) // messages from the offscreen document keep the service worker alive
      try {
        return proofToWire(await (await prover).prove(msg.inputs as VaultInputs, (msg.lane as ProofLane) ?? 'fast'))
      } finally {
        clearInterval(t)
      }
    }
    const job = queue.then(run, run)
    queue = job.catch(() => {})
    return reply(job)
  }
  return false
})
