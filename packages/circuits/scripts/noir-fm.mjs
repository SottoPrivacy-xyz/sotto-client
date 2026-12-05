// noir_wasm's Node file manager mixes `\` and `/` on Windows and the compiler then cannot find its own files.
// Workaround: switch Node's `path` module to POSIX semantics while compiling and serve the Noir sources from a
// virtual POSIX tree rooted at packages/circuits/noir (works the same on Linux and macOS).
import path from 'node:path'
import { promises as fsp, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const WIN = { ...path }

/** run `fn` with POSIX `path` semantics (import every module before calling this) */
export async function withPosixPath(fn) {
  if (process.platform !== 'win32') return fn()
  Object.assign(path, path.posix)
  try {
    return await fn()
  } finally {
    Object.assign(path, WIN)
  }
}

export const NOIR_ROOT = fileURLToPath(new URL('../noir/', import.meta.url))
const real = (p) => NOIR_ROOT + String(p).replace(/^\/+/, '')

/** FileManager-compatible object for @noir-lang/noir_wasm (virtual root "/" = packages/circuits/noir) */
export function noirFileManager() {
  return {
    getDataDir: () => '/',
    async readFile(name, encoding) {
      const data = await fsp.readFile(real(name), encoding)
      return encoding ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    },
    hasFileSync: (name) => existsSync(real(name)),
    async readdir(dir, options) {
      if (!options?.recursive) return (await fsp.readdir(real(dir))).map(String)
      const walk = async (d) => {
        let out = []
        for (const h of await fsp.readdir(real(d))) {
          const p = `${d.replace(/\/$/, '')}/${h}`
          out = (await fsp.stat(real(p))).isFile() ? [...out, p] : [...out, ...(await walk(p))]
        }
        return out
      }
      return walk(dir)
    },
    async writeFile() {
      throw new Error('read-only')
    },
    async moveFile() {
      throw new Error('read-only')
    },
  }
}
