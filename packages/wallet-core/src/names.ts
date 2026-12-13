/**
 * @names with post-quantum keys (extension and site wallet). A name lives in SottoRegistry (note key, x25519 key,
 * controller = a public address) and, since the post-quantum notes, needs its ML-KEM key hash in SottoRegistryV2:
 * without it nobody can pay the name (wallets refuse, never an x25519-only note).
 *
 *  - nameStatus: what the registries say about a name for THIS wallet (free, someone else's, points to another
 *    wallet, post-quantum key missing / stale / ok) and the one action that fixes it
 *  - registerName: SottoRegistry.register (the name -> this wallet's keys) + SottoRegistryV2.setPqKeyHash: two
 *    transactions from the controller, which is publicly linked to the name
 *  - setNamePqKey: only SottoRegistryV2.setPqKeyHash (a name already pointing to this wallet)
 *
 * No DOM, no chrome.*: the extension's worker and the site wallet's worker call these with their own clients.
 */
import { parseAbi, zeroAddress, type Address, type Hex, type PublicClient, type WalletClient, type Chain, type LocalAccount } from 'viem'
import { waitReceipt, type SottoKeys } from '@sotto/client'

export const nameRegistryAbi = parseAbi([
  'function resolve(string name) view returns ((uint256 notePubkey, bytes32 encryptionKey, address controller))',
  'function register(string name, uint256 notePubkey, bytes32 encryptionKey)',
])
export const nameRegistryV2Abi = parseAbi([
  'function legacy() view returns (address)',
  'function resolve(string name) view returns ((uint256 notePubkey, bytes32 encryptionKey, bytes32 pqKeyHash, address controller))',
  'function pqKeyHashOf(string name) view returns (bytes32 pqKeyHash, bool current)',
  'function setPqKeyHash(string name, bytes32 pqKeyHash)',
])

export interface NameRegistries {
  registry: Address
  /** SottoRegistryV2; absent until deployed */
  registryV2?: Address
}

/**
 *  - free: nobody holds the name (registerName)
 *  - taken: another public address controls it (nothing to do)
 *  - other-wallet: you control it, but it points to other private keys (registerName points it here again)
 *  - missing / stale / other-key: it points here but its ML-KEM key hash is not set, was set for older keys, or is
 *    not this wallet's (setNamePqKey)
 *  - ok: it can be paid
 *  - unavailable: SottoRegistryV2 is not deployed (nothing can make the name payable yet)
 */
export type NamePqState = 'free' | 'taken' | 'other-wallet' | 'missing' | 'stale' | 'other-key' | 'ok' | 'unavailable'

export interface NameStatus {
  name: string
  state: NamePqState
  controller: Address | null
  /** the controller is the address asking */
  yours: boolean
  /** the legacy entry holds this wallet's note key and x25519 key */
  pointsHere: boolean
  /** the action that fixes the state, if any */
  action: 'register' | 'set-pq-key' | null
  message: string
}

/** 3-20 characters a-z 0-9 _ (SottoRegistry's rule), without the @ */
export function normalizeName(n: string): string {
  const t = String(n ?? '').trim().replace(/^@/, '').toLowerCase()
  if (!/^[a-z0-9_]{3,20}$/.test(t)) throw new Error('invalid @name (3-20 characters: a-z 0-9 _)')
  return t
}

const hex32 = (b: Uint8Array) => ('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')) as Hex
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase()

const MESSAGES: Record<NamePqState, (n: string) => string> = {
  free: (n) => `@${n} is free. Registering it takes two transactions from your public account (the name, then its post-quantum key); that account becomes publicly linked to the name.`,
  taken: (n) => `@${n} belongs to another address.`,
  'other-wallet': (n) => `@${n} is yours but points to other private keys. Registering it again points it to this wallet and sets its post-quantum key (two transactions).`,
  missing: (n) => `@${n} has no post-quantum key yet: nobody can pay it. Set it (one transaction from the controller).`,
  stale: (n) => `@${n} has a post-quantum key set for keys it no longer points to: nobody can pay it. Set it again (one transaction).`,
  'other-key': (n) => `@${n} carries the post-quantum key of another wallet. Set this wallet's key (one transaction).`,
  ok: (n) => `@${n} can be paid: its post-quantum key is set.`,
  unavailable: () => '@names are not available yet: the post-quantum name registry is not deployed.',
}

export async function nameStatus(client: Pick<PublicClient, 'readContract'>, reg: NameRegistries, name: string, keys: SottoKeys, me?: Address | null): Promise<NameStatus> {
  const n = normalizeName(name)
  const out = (state: NamePqState, controller: Address | null, pointsHere: boolean, action: NameStatus['action']): NameStatus => ({
    name: n, state, controller, yours: same(controller, me), pointsHere, action, message: MESSAGES[state](n),
  })
  const legacy = (await client.readContract({ address: reg.registry, abi: nameRegistryAbi, functionName: 'resolve', args: [n] })) as {
    notePubkey: bigint; encryptionKey: Hex; controller: Address
  }
  const controller = legacy.controller === zeroAddress ? null : legacy.controller
  const pointsHere = !!controller && legacy.notePubkey === keys.notePubkey && same(legacy.encryptionKey, hex32(keys.encryptionPubkey))
  if (!reg.registryV2) return out('unavailable', controller, pointsHere, null)
  if (!controller) return out('free', null, false, me ? 'register' : null)
  const yours = same(controller, me)
  if (!pointsHere) return out(yours ? 'other-wallet' : 'taken', controller, false, yours ? 'register' : null)
  const [stored, current] = (await client.readContract({ address: reg.registryV2, abi: nameRegistryV2Abi, functionName: 'pqKeyHashOf', args: [n] })) as [Hex, boolean]
  const mine = hex32(keys.pq.keyHash)
  const state: NamePqState = BigInt(stored) === 0n ? 'missing' : !current ? 'stale' : same(stored, mine) ? 'ok' : 'other-key'
  return out(state, controller, true, state === 'ok' || !yours ? null : 'set-pq-key')
}

type Writer = Pick<WalletClient, 'writeContract'>
interface TxCtx { client: Pick<PublicClient, 'readContract' | 'waitForTransactionReceipt'> & Partial<Pick<PublicClient, 'getTransactionReceipt'>>; wallet: Writer; account: LocalAccount | Address; chain: Chain }

async function send(ctx: TxCtx, address: Address, abi: typeof nameRegistryAbi | typeof nameRegistryV2Abi, functionName: string, args: unknown[]): Promise<Hex> {
  const h = await ctx.wallet.writeContract({ account: ctx.account, chain: ctx.chain, address, abi, functionName, args } as never)
  const r = await waitReceipt(ctx.client, h)
  if (r.status !== 'success') throw new Error(`the transaction reverted: ${h}`)
  return h
}

const accountAddress = (a: LocalAccount | Address) => (typeof a === 'string' ? a : a.address)

/** SottoRegistryV2.setPqKeyHash(name, this wallet's ML-KEM key hash), from the name's controller */
export async function setNamePqKey(ctx: TxCtx, reg: NameRegistries, name: string, keys: SottoKeys): Promise<{ hash: Hex; status: NameStatus }> {
  if (!reg.registryV2) throw new Error(MESSAGES.unavailable(''))
  const s = await nameStatus(ctx.client, reg, name, keys, accountAddress(ctx.account))
  if (s.action !== 'set-pq-key') throw new Error(s.state === 'ok' ? s.message : `cannot set the post-quantum key: ${s.message}`)
  const hash = await send(ctx, reg.registryV2, nameRegistryV2Abi, 'setPqKeyHash', [s.name, hex32(keys.pq.keyHash)])
  return { hash, status: await nameStatus(ctx.client, reg, s.name, keys, accountAddress(ctx.account)) }
}

/**
 * SottoRegistry.register(name, note key, x25519 key) then SottoRegistryV2.setPqKeyHash: the name points to this wallet
 * and can be paid. Two transactions from `account`, which becomes (or stays) the name's public controller.
 */
export async function registerName(ctx: TxCtx, reg: NameRegistries, name: string, keys: SottoKeys): Promise<{ hashes: [Hex, Hex]; status: NameStatus }> {
  if (!reg.registryV2) throw new Error(MESSAGES.unavailable(''))
  const s = await nameStatus(ctx.client, reg, name, keys, accountAddress(ctx.account))
  if (s.action !== 'register') throw new Error(s.state === 'taken' ? s.message : `nothing to register: ${s.message}`)
  const h1 = await send(ctx, reg.registry, nameRegistryAbi, 'register', [s.name, keys.notePubkey, hex32(keys.encryptionPubkey)])
  const h2 = await send(ctx, reg.registryV2, nameRegistryV2Abi, 'setPqKeyHash', [s.name, hex32(keys.pq.keyHash)])
  return { hashes: [h1, h2], status: await nameStatus(ctx.client, reg, s.name, keys, accountAddress(ctx.account)) }
}
