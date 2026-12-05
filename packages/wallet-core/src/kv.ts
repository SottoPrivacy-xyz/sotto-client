/** Small async key-value interface so the keyring and permissions can be unit-tested without Chrome. */
export interface KV {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export class MemoryKV implements KV {
  readonly data = new Map<string, unknown>()
  async get<T>(key: string) {
    const v = this.data.get(key)
    return v === undefined ? undefined : (structuredClone(v) as T)
  }
  async set(key: string, value: unknown) {
    this.data.set(key, structuredClone(value))
  }
  async remove(key: string) {
    this.data.delete(key)
  }
}
