/** JSON-safe conversion for chrome messaging (structured clone in Chrome does not handle bigint across ports) */
export const toWire = (v: unknown): any =>
  typeof v === 'bigint'
    ? { $big: v.toString() }
    : v instanceof Uint8Array
      ? { $bytes: Array.from(v) }
      : Array.isArray(v)
        ? v.map(toWire)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toWire(x)]))
          : v

export const fromWire = (v: any): any =>
  Array.isArray(v)
    ? v.map(fromWire)
    : v && typeof v === 'object'
      ? '$big' in v
        ? BigInt(v.$big)
        : '$bytes' in v
          ? Uint8Array.from(v.$bytes)
          : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fromWire(x)]))
      : v
