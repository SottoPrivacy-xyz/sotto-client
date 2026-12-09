/**
 * @sotto/wallet-core — the wallet logic both Sotto wallets run: the browser extension (service worker) and the site
 * wallet (a dedicated Web Worker on sottoprivacy.xyz). Same seed phrase → same keys in both (client derivation).
 * Environment-free: storage comes in as a `KV`, proving as a `VaultProverLike`, approvals as callbacks.
 */
export * from './constants'
export * from './kv'
export * from './networkTypes'
export * from './errors'
export * from './keyring'
export * from './permissions'
export * from './privateWallet'
export * from './speed'
export * from './actions'
export * from './relayer'
export * from './perps'
export * from './perpsActions'
export * from './connect'
export * from './connectDapps'
export * from './siteWallet'
export * from './siteConnect'
export * from './walletSet'
export * from './orders'
export * from './publicSwap'
export * from './publicRoutes'
// the order form parser (parseAmount there is the form's; connect.ts exports its own)
export { parseOrderForm, parsePrice, parseDuration, parseCount, parseAmount as parseOrderAmount, OrderFormError, type OrderForm, type OrderFormKind, type DurationUnit, type DurationField, type FormContext } from './orderForm'
