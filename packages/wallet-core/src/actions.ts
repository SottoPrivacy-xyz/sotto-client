/**
 * A finished wallet action, as the wallet itself saw it succeed: what kind it was and, for value-moving actions, its
 * USD value at execution (the wallet's own prices: Pricer in connect.ts, the popup's price book). Emitted by Sotto
 * Connect (`ConnectBackend.onAction`), the site wallet's account methods and orders, and the extension's popup
 * actions, to listeners in the SAME wallet process only. Nothing here is ever sent anywhere: no address, no amount
 * in token units, no hash, no note. A listener keeps what it needs on this device (encrypted where the wallet already
 * encrypts).
 */
export type DoneAction =
  /** public → private: a shield from the wallet's own public account, or a deposit paid by another wallet */
  | { kind: 'shield'; usd?: number }
  /** a private send to a Sotto address */
  | { kind: 'send'; usd?: number }
  /** a private swap (swap screen, prepared swap) */
  | { kind: 'swap'; usd?: number }
  /** a quick buy / quick sell of a meme token (ticket, prepared quick trade or proof at the click) */
  | { kind: 'memeBuy'; usd?: number }
  | { kind: 'memeSell'; usd?: number }
  /** private → public; `fresh`: the address is not one of this wallet's own (privacy rule: withdraw to a new address) */
  | { kind: 'withdraw'; usd?: number; fresh: boolean }
  /** a client-side order was placed; one of its swaps / withdrawals ran (an order "filled") */
  | { kind: 'orderPlaced' }
  | { kind: 'orderFilled' }
  /** perps: a private funding, an order that opens or adds, a close */
  | { kind: 'perpsFund'; usd?: number }
  | { kind: 'perpsOpen' }
  | { kind: 'perpsClose' }
  /** a private send to an address on HyperEVM (the bridge) */
  | { kind: 'hyperEvm'; usd?: number }
  /** the official site was connected through Sotto Connect (the user approved it in the wallet's window) */
  | { kind: 'connect' }

export type DoneActionKind = DoneAction['kind']

/** a non-negative, finite USD value (anything else: undefined) */
export const usdOrUndefined = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
