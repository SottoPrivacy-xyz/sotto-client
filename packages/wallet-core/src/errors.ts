/** EIP-1193 / EIP-1474 error codes */
export const ERR = {
  userRejected: 4001,
  unauthorized: 4100,
  unsupportedMethod: 4200,
  disconnected: 4900,
  chainDisconnected: 4901,
  unrecognizedChain: 4902,
  invalidParams: -32602,
  internal: -32603,
  resourceUnavailable: -32002,
  // Sotto Connect (sotto-connect-api.md): official site only
  /** a trading session limit: spend cap, kind not allowed, or the $5k perps cap */
  limitExceeded: 5001,
  /** the quote expired or the price moved beyond the quote's minOut */
  quoteExpired: 5002,
  /** relayer / indexer / hl-proxy / keeper unreachable, no route, no USD price */
  serviceUnavailable: 5003,
  /** a payment / trade reached the relayer and may still go through, or an earlier equal try went through (data.reason): look before trying again */
  outcomeUnknown: 5004,
} as const

export class ProviderRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message)
  }
  toJSON() {
    return { code: this.code, message: this.message, data: this.data }
  }
}

export const rpcError = (code: number, message: string, data?: unknown) => new ProviderRpcError(code, message, data)

/** serialise any thrown value to a plain {code, message} (safe to postMessage) */
export function toRpcError(e: unknown): { code: number; message: string; data?: unknown } {
  if (e instanceof ProviderRpcError) return e.toJSON()
  const m = (e as any)?.shortMessage ?? (e as Error)?.message ?? String(e)
  const code = typeof (e as any)?.code === 'number' ? (e as any).code : ERR.internal
  return { code, message: String(m).split('\n')[0] }
}
