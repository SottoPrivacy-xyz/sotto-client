/**
 * EIP-1193 request router. Pure logic over a `ProviderBackend` (keys, approvals, RPC are injected), so the permission
 * rules are unit-tested without Chrome. `origin` always comes from Chrome (port.sender.origin), never from the page.
 */
import { getAddress, isAddress, isHex, type Hex } from 'viem'
import { parseLabel } from '@sotto/wallet-core/connectDapps'
import { ERR, rpcError } from '../shared/errors'
import { hexChain, type NetworkConfig } from '../shared/networks'
import type { Permissions } from './permissions'
import { parseTypedData, type TypedData } from './security'
import type { ConnectApprovalKind, ConnectApprovalPayloads, ConnectApprovalResults } from './connect'

/** EIP-1193 approvals + the Sotto Connect ones (connect.ts: official site only) */
export type ApprovalKind = 'connect' | 'personalSign' | 'typedData' | 'transaction' | 'addChain' | ConnectApprovalKind

export interface ApprovalPayloads extends ConnectApprovalPayloads {
  connect: { chainId: number }
  personalSign: { address: string; data: string; chainId: number }
  typedData: { address: string; typedData: TypedData; chainId: number }
  transaction: { tx: TxParams; chainId: number }
  addChain: { network: NetworkConfig }
}

export interface ApprovalResults extends ConnectApprovalResults {
  connect: { accounts: string[] }
  personalSign: true
  typedData: true
  transaction: true
  addChain: true
}

export interface TxParams {
  from: `0x${string}`
  to?: `0x${string}`
  data?: Hex
  value?: Hex
  gas?: Hex
  gasPrice?: Hex
  maxFeePerGas?: Hex
  maxPriorityFeePerGas?: Hex
  nonce?: Hex
}

export interface ProviderBackend {
  /** null while locked */
  permissions(): Permissions | null
  /** resolves once unlocked (opens the unlock window if needed); rejects with 4001 if the user closes it */
  ensureUnlocked(origin: string): Promise<void>
  /** asks the user (opens the confirm window, which also handles unlocking). Rejects with 4001 on "Reject" */
  approve<K extends ApprovalKind>(origin: string, kind: K, payload: ApprovalPayloads[K]): Promise<ApprovalResults[K]>
  chainIdFor(origin: string): Promise<number>
  setChainFor(origin: string, chainId: number): Promise<void>
  network(chainId: number): NetworkConfig | undefined
  addNetwork(n: NetworkConfig): Promise<void>
  rpc(chainId: number, method: string, params: unknown[]): Promise<unknown>
  signMessage(address: string, data: string): Promise<Hex>
  signTypedData(address: string, td: TypedData): Promise<Hex>
  sendTransaction(chainId: number, tx: TxParams): Promise<Hex>
  emit(origin: string, event: 'accountsChanged' | 'chainChanged' | 'connect' | 'disconnect', data: unknown): void
}

/** read-only methods forwarded to the chain RPC for any site, connected or not */
export const PASSTHROUGH = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice', 'eth_getBalance', 'eth_getBlockByHash',
  'eth_getBlockByNumber', 'eth_getBlockTransactionCountByHash', 'eth_getBlockTransactionCountByNumber', 'eth_getCode',
  'eth_getLogs', 'eth_getProof', 'eth_getStorageAt', 'eth_getTransactionByBlockHashAndIndex', 'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_maxPriorityFeePerGas', 'eth_syncing',
  'net_listening', 'web3_clientVersion', 'eth_getUncleCountByBlockHash', 'eth_getUncleCountByBlockNumber', 'eth_protocolVersion',
])

/** refused outright: signing arbitrary hashes / unsigned transactions is how wallets get drained */
const REFUSED = new Set(['eth_sign', 'eth_signTransaction', 'eth_signTypedData', 'eth_signTypedData_v1', 'eth_signTypedData_v3'])

const arr = (params: unknown): unknown[] => (params === undefined ? [] : Array.isArray(params) ? params : [params])

function invalid(msg: string): never {
  throw rpcError(ERR.invalidParams, msg)
}

const pendingConnect = new Map<string, Promise<string[]>>()

export async function handleRequest(b: ProviderBackend, origin: string, req: { method: unknown; params?: unknown }): Promise<unknown> {
  const method = req.method
  if (typeof method !== 'string' || !method) invalid('method must be a non-empty string')
  const params = arr(req.params)
  const perms = b.permissions()
  const connected = () => (perms ? perms.accounts(origin) : [])

  if (PASSTHROUGH.has(method)) return b.rpc(await b.chainIdFor(origin), method, params)
  if (REFUSED.has(method)) throw rpcError(ERR.unsupportedMethod, `${method} is disabled in this wallet for your safety`)

  switch (method) {
    case 'eth_chainId':
      return hexChain(await b.chainIdFor(origin))
    case 'net_version':
      return String(await b.chainIdFor(origin))

    case 'eth_accounts':
      return connected()
    case 'eth_coinbase':
      return connected()[0] ?? null

    case 'eth_requestAccounts':
      return requestAccounts(b, origin)

    case 'wallet_requestPermissions': {
      const p = params[0] as Record<string, unknown> | undefined
      if (!p || typeof p !== 'object' || !('eth_accounts' in p)) invalid('only eth_accounts can be requested')
      const accounts = await requestAccounts(b, origin, true)
      return [permissionObject(origin, accounts)]
    }
    case 'wallet_getPermissions': {
      const a = connected()
      return a.length ? [permissionObject(origin, a)] : []
    }
    case 'wallet_revokePermissions': {
      if (perms && (await perms.revoke(origin))) b.emit(origin, 'accountsChanged', [])
      return null
    }

    case 'wallet_switchEthereumChain': {
      const id = parseChainId((params[0] as any)?.chainId)
      if (!b.network(id)) throw rpcError(ERR.unrecognizedChain, `Unrecognized chain ${hexChain(id)}. Add it with wallet_addEthereumChain first.`)
      await switchTo(b, origin, id)
      return null
    }

    case 'wallet_addEthereumChain': {
      const n = parseAddChain(params[0])
      if (!b.network(n.chainId)) {
        await b.approve(origin, 'addChain', { network: n })
        await b.addNetwork(n)
      }
      await switchTo(b, origin, n.chainId)
      return null
    }

    case 'personal_sign': {
      let [data, address] = params as [string, string]
      // some dapps swap the two parameters; accept both orders like other wallets do
      if (isAddress(String(data)) && !isAddress(String(address))) [data, address] = [address, data]
      if (typeof data !== 'string') invalid('message must be a string')
      const from = await requirePermitted(b, origin, address)
      await b.approve(origin, 'personalSign', { address: from, data, chainId: await b.chainIdFor(origin) })
      return b.signMessage(from, data)
    }

    case 'eth_signTypedData_v4': {
      const [address, raw] = params as [string, unknown]
      const from = await requirePermitted(b, origin, address)
      let td: TypedData
      try {
        td = parseTypedData(raw)
      } catch (e) {
        invalid((e as Error).message)
      }
      const chainId = await b.chainIdFor(origin)
      if (td.domain.chainId !== undefined && Number(td.domain.chainId) !== chainId) {
        invalid(`typed data chainId ${Number(td.domain.chainId)} does not match the active chain ${chainId}`)
      }
      await b.approve(origin, 'typedData', { address: from, typedData: td, chainId })
      return b.signTypedData(from, td)
    }

    case 'eth_sendTransaction': {
      const tx = parseTx(params[0])
      const from = await requirePermitted(b, origin, tx.from)
      const chainId = await b.chainIdFor(origin)
      const t = { ...tx, from: from as `0x${string}` }
      await b.approve(origin, 'transaction', { tx: t, chainId })
      return b.sendTransaction(chainId, t)
    }
  }
  throw rpcError(ERR.unsupportedMethod, `Method ${method} is not supported`)
}

async function requestAccounts(b: ProviderBackend, origin: string, force = false): Promise<string[]> {
  let perms = b.permissions()
  if (!perms && !force) {
    // locked: if this site was connected before, unlocking is enough (no second prompt)
    if (pendingConnect.has(origin)) throw rpcError(ERR.resourceUnavailable, 'A connection request is already pending: check the wallet window')
    const p = b.ensureUnlocked(origin).then(() => b.permissions()?.accounts(origin) ?? [])
    pendingConnect.set(origin, p)
    try {
      await p
    } finally {
      pendingConnect.delete(origin)
    }
    perms = b.permissions()
  }
  if (!force && perms?.isConnected(origin)) {
    const a = perms.accounts(origin)
    b.emit(origin, 'accountsChanged', a)
    return a
  }
  // one connect prompt per origin at a time
  const pending = pendingConnect.get(origin)
  if (pending) throw rpcError(ERR.resourceUnavailable, 'A connection request is already pending: check the wallet window')
  const p = (async () => {
    const { accounts } = await b.approve(origin, 'connect', { chainId: await b.chainIdFor(origin) })
    const now = b.permissions()
    if (!now) throw rpcError(ERR.unauthorized, 'wallet locked')
    await now.grant(origin, accounts)
    const granted = now.accounts(origin)
    b.emit(origin, 'connect', { chainId: hexChain(await b.chainIdFor(origin)) })
    b.emit(origin, 'accountsChanged', granted)
    return granted
  })()
  pendingConnect.set(origin, p)
  try {
    return await p
  } finally {
    pendingConnect.delete(origin)
  }
}

async function requirePermitted(b: ProviderBackend, origin: string, address: unknown): Promise<string> {
  if (typeof address !== 'string' || !isAddress(address)) invalid('a valid account address is required')
  if (!b.permissions()) await b.ensureUnlocked(origin)
  const perms = b.permissions()
  if (!perms) throw rpcError(ERR.unauthorized, 'The wallet is locked')
  if (!perms.isPermitted(origin, address)) throw rpcError(ERR.unauthorized, 'This account is not connected to this site')
  return getAddress(address)
}

async function switchTo(b: ProviderBackend, origin: string, id: number) {
  if ((await b.chainIdFor(origin)) === id) return
  await b.setChainFor(origin, id)
  b.emit(origin, 'chainChanged', hexChain(id))
}

function permissionObject(origin: string, accounts: string[]) {
  return {
    invoker: origin,
    parentCapability: 'eth_accounts',
    caveats: [{ type: 'restrictReturnedAccounts', value: accounts }],
  }
}

export function parseChainId(v: unknown): number {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{1,13}$/.test(v)) invalid('chainId must be a 0x-prefixed hex string')
  const n = Number.parseInt(v, 16)
  if (!Number.isSafeInteger(n) || n <= 0) invalid('invalid chainId')
  return n
}

export function parseAddChain(p: any): NetworkConfig {
  if (!p || typeof p !== 'object') invalid('chain parameters required')
  const chainId = parseChainId(p.chainId)
  const rpcUrl = Array.isArray(p.rpcUrls) ? p.rpcUrls.find((u: unknown) => typeof u === 'string' && /^https:\/\//.test(u)) : undefined
  if (!rpcUrl) invalid('an https:// rpcUrl is required')
  const cur = p.nativeCurrency ?? {}
  if (typeof cur.symbol !== 'string' || !/^[A-Za-z0-9.]{1,12}$/.test(cur.symbol)) invalid('nativeCurrency.symbol is required (1-12 chars)')
  if (cur.decimals !== 18) invalid('nativeCurrency.decimals must be 18')
  const explorer = Array.isArray(p.blockExplorerUrls) ? p.blockExplorerUrls.find((u: unknown) => typeof u === 'string' && /^https:\/\//.test(u)) : undefined
  // both names are printed in approval windows: the rules of a payment label (no control, bidirectional, invisible characters)
  const text = (v: unknown, what: string, max: number) => (typeof v === 'string' ? parseLabel([...v.normalize('NFC')].slice(0, max).join(''), what, max) : undefined)
  const name = text(p.chainName, 'chainName', 40) ?? `Chain ${chainId}`
  return {
    chainId, name, rpcUrl, explorer,
    currency: { name: text(cur.name, 'nativeCurrency.name', 20) ?? cur.symbol, symbol: cur.symbol, decimals: 18 },
    tokens: [], builtin: false,
  }
}

const HEX_FIELDS = ['value', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce'] as const

export function parseTx(p: any): TxParams {
  if (!p || typeof p !== 'object') invalid('transaction object required')
  if (typeof p.from !== 'string' || !isAddress(p.from)) invalid('from must be an address')
  if (p.to !== undefined && p.to !== null && (typeof p.to !== 'string' || !isAddress(p.to))) invalid('to must be an address')
  const data = p.data ?? p.input
  if (data !== undefined && (typeof data !== 'string' || !isHex(data))) invalid('data must be hex')
  const tx: TxParams = { from: getAddress(p.from), ...(p.to ? { to: getAddress(p.to) } : {}), ...(data ? { data } : {}) }
  for (const k of HEX_FIELDS) {
    if (p[k] === undefined || p[k] === null) continue
    if (typeof p[k] !== 'string' || !isHex(p[k])) invalid(`${k} must be a hex quantity`)
    tx[k] = p[k]
  }
  return tx
}
