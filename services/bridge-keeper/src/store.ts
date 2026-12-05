/**
 * The keeper's job file, encrypted at rest. The rows are user data (one-time forwarder parameters incl. the return
 * note's key / blinding in sinkData, Relay request ids; see keeper.ts), so they are written only as
 * AES-256-GCM ciphertext under KEEPER_STORE_KEY (32 bytes, 64 hex chars):
 *
 *   { "v": 2, "iv": base64(12 bytes), "tag": base64(16 bytes), "ct": base64(AES-256-GCM(JSON rows)) }
 *
 * written atomically (tmp + rename, mode 0600). A legacy plaintext file (a JSON array of rows) is still read once; the
 * caller re-writes it encrypted right away. Error messages never contain the key or any plaintext.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

const VERSION = 2
/** binds the ciphertext to its purpose (GCM additional data) */
const AAD = Buffer.from('lethe-bridge-keeper-jobs-v2')

/** KEEPER_STORE_KEY: unset / empty -> undefined; exactly 64 hex characters -> the key; anything else throws */
export function parseStoreKey(v: string | undefined): Buffer | undefined {
  if (v === undefined || v.trim() === '') return undefined
  const s = v.trim()
  if (!/^[0-9a-fA-F]{64}$/.test(s)) {
    throw new Error('KEEPER_STORE_KEY must be 32 bytes as 64 hex characters (e.g. `openssl rand -hex 32`)')
  }
  return Buffer.from(s, 'hex')
}

export function encryptRows(rows: unknown[], key: Buffer): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(AAD)
  const ct = Buffer.concat([c.update(JSON.stringify(rows), 'utf8'), c.final()])
  return JSON.stringify({ v: VERSION, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') })
}

/**
 * @returns the rows, and `legacy` = the file was a plaintext array (migrate it: write it again encrypted)
 * @throws on a file that does not decrypt with `key` or has an unknown format (no key / plaintext in the message)
 */
export function decryptRows(text: string, key: Buffer): { rows: unknown[]; legacy: boolean } {
  let j: any
  try {
    j = JSON.parse(text)
  } catch {
    throw new Error('job file is not readable (unknown format); refusing to start')
  }
  if (Array.isArray(j)) return { rows: j, legacy: true }
  if (!j || j.v !== VERSION || typeof j.iv !== 'string' || typeof j.tag !== 'string' || typeof j.ct !== 'string') {
    throw new Error('job file has an unknown format; refusing to start')
  }
  let plain: string
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(j.iv, 'base64'))
    d.setAAD(AAD)
    d.setAuthTag(Buffer.from(j.tag, 'base64'))
    plain = Buffer.concat([d.update(Buffer.from(j.ct, 'base64')), d.final()]).toString('utf8')
  } catch {
    throw new Error('job file does not decrypt with KEEPER_STORE_KEY (wrong key or damaged file); refusing to start')
  }
  const rows = JSON.parse(plain)
  if (!Array.isArray(rows)) throw new Error('job file has an unknown format; refusing to start')
  return { rows, legacy: false }
}

/** missing file -> no rows */
export function readStore(file: string, key: Buffer): { rows: unknown[]; legacy: boolean } {
  if (!existsSync(file)) return { rows: [], legacy: false }
  return decryptRows(readFileSync(file, 'utf8'), key)
}

/** atomic: a crash leaves either the old or the new file, never a torn one */
export function writeStore(file: string, rows: unknown[], key: Buffer) {
  const tmp = file + '.tmp'
  writeFileSync(tmp, encryptRows(rows, key), { mode: 0o600 })
  renameSync(tmp, file)
}

/**
 * STORE_FILE set but no KEEPER_STORE_KEY (review-3 I-13): the keeper runs memory-only, and a leftover PLAINTEXT job
 * file (rows with note keys in sinkData, from before the encryption) must not stay on disk forever. Its rows are
 * returned (the keeper keeps running those jobs in memory) and the file (and a stray .tmp) is deleted. An encrypted
 * file is left alone (a later start with the key resumes it); an unreadable one too (nothing to leak or lose).
 */
export function dropPlaintextStore(file: string): { rows: unknown[]; deleted: boolean } {
  if (!existsSync(file)) return { rows: [], deleted: false }
  let j: unknown
  try {
    j = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { rows: [], deleted: false }
  }
  if (!Array.isArray(j)) return { rows: [], deleted: false }
  unlinkSync(file)
  if (existsSync(file + '.tmp')) unlinkSync(file + '.tmp')
  return { rows: j, deleted: true }
}

/**
 * Coalesces job-file writes (review-3 M-9: a burst of submits rewrote and re-encrypted the whole file once per job):
 * `schedule()` writes once, `delayMs` after the first change of a burst; `flush()` writes now if anything is pending
 * (shutdown).
 */
export function createPersister(write: () => void, delayMs = 1_000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    if (!timer) return
    clearTimeout(timer)
    timer = undefined
    write()
  }
  const schedule = () => {
    if (timer) return
    timer = setTimeout(flush, delayMs)
    ;(timer as any).unref?.()
  }
  return { schedule, flush, pending: () => timer !== undefined }
}
