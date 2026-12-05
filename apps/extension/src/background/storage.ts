import type { KV } from '@sotto/wallet-core/kv'

export { MemoryKV, type KV } from '@sotto/wallet-core/kv'

const chromeArea = (area: chrome.storage.StorageArea): KV => ({
  async get<T>(key: string) {
    return (await area.get(key))[key] as T | undefined
  },
  set: (key, value) => area.set({ [key]: value }),
  remove: (key) => area.remove(key),
})

/** on disk. Holds only the encrypted vault, the encrypted state, non-secret settings and public phishing lists */
export const chromeLocal = (): KV => chromeArea(chrome.storage.local)
/** in memory, cleared when the browser closes, never written to disk; trusted extension contexts only */
export const chromeSession = (): KV => chromeArea(chrome.storage.session)
