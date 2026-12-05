/**
 * SottoWallet: the high-level API for apps (the site / terminal). One object does everything a user needs:
 *
 *   const keys = await keysFromSigner((m) => walletClient.signMessage({ account, message: m }))
 *   const w = new SottoWallet({ keys, publicClient, deployment, indexerUrl, relayerUrl, artifacts })
 *   await w.balances()                                   // private balances per token
 *   await w.deposit(walletClient, WHYPE, parseEther('1')) // public deposit (proofless, no proving)
 *   await w.send(WHYPE, '@alice' | 'sotto1…', amount)      // private transfer via the relayer
 *   await w.withdraw(WHYPE, amount, '0xFresh…')           // to any public address
 *   await w.quoteSwap(WHYPE, TOKEN, amount); await w.swap(WHYPE, TOKEN, amount)
 *
 * Notes are merged automatically when a payment needs more than the 2 inputs the circuit takes. Browser-safe
 * (no node APIs): pass `artifacts` as URLs (fetched by snarkjs) or bytes.
 */
import { getAddress, keccak256, toBytes, concat, parseAbi, type Address, type Hex, type PublicClient, type WalletClient } from 'viem'
import { SottoKeys, decodePaymentLink, isAddressString, withPqPubkey, NAMES_UNAVAILABLE, type ShieldedAddress } from './keys'
import { PRODUCT_TAG } from './domains'
import { Note } from './note'
import { buildTree } from './tree'
import { buildTransaction, type CircuitArtifacts } from './transaction'
import { IndexerClient, RelayerClient, type IndexedCommitment } from './clients'
import { poolAbi, hubAbi, erc20Abi } from './abi'
import { ZERO_VALUE } from './constants'
import { randomField, toHex } from './utils'
import { encodeOrder, afterAdapterFee } from './montra'
import { findBestRoute, type Route, type RouteExecution } from './uniswap'
import { kyberRoute, kyberBuild } from './kyber'
import { SEED_MESSAGE, SEED_SIG_LABEL } from './branding'
import { PRODUCT_NAME } from './domains'
import { LEGACY_POOL_GAS } from './relayFees'
import { FeeGuard, RelayGuardError, trustedRelayer, isRelayGuardError, type FeeCapOptions } from './relayGuard'
import { assertRouteRecipient, deploymentRouters } from './routeCheck'

// ------------------------------------------------------------------ keys from a wallet signature

/** Fixed forever: changing it changes every user's keys (the text lives in branding.ts). */
export const SOTTO_SEED_MESSAGE = SEED_MESSAGE

/** seed = keccak(SEED_SIG_LABEL ‖ signature), SEED_SIG_LABEL = "<PRODUCT_TAG>/seed/sig/v1" */
export function seedFromSignature(signature: Hex): Uint8Array {
  return toBytes(keccak256(concat([toBytes(SEED_SIG_LABEL), toBytes(signature)])))
}

/**
 * Derive Sotto keys from a wallet. Signs the seed message twice and refuses wallets whose signatures are not
 * deterministic (some smart / MPC wallets): with those the user could never recover the same private balance.
 */
export async function keysFromSigner(signMessage: (message: string) => Promise<Hex>): Promise<SottoKeys> {
  const a = await signMessage(SOTTO_SEED_MESSAGE)
  const b = await signMessage(SOTTO_SEED_MESSAGE)
  if (a.toLowerCase() !== b.toLowerCase()) throw new Error(`This wallet does not produce deterministic signatures and cannot be used as a ${PRODUCT_NAME} key`)
  return new SottoKeys(seedFromSignature(a))
}

// ------------------------------------------------------------------ types

export interface SottoDeployment {
  chainId: number
  hub: Address
  registry: Address
  swapAdapter: Address
  WHYPE: Address
  USDC: Address
  v3Quoter?: Address
  /** the relayer address the wallet pays; without it the reported one must be in the `relayers` allowlist */
  relayer?: Address
  [k: string]: unknown
}

export type Recipient = string | ShieldedAddress // '@name', 'sotto1…' or a decoded address

export type Progress =
  | { stage: 'syncing'; pool: Address }
  | { stage: 'merging'; pool: Address; step: number; of: number }
  | { stage: 'proving'; pool: Address }
  | { stage: 'relaying'; pool: Address; hash?: Hex }
  | { stage: 'approving' | 'depositing'; token: Address; hash?: Hex }
  | { stage: 'route'; description: string; rejected?: string }
  | { stage: 'retrying'; reason: string }

export interface PrivateBalance {
  token: Address
  pool: Address
  symbol: string
  decimals: number
  balance: bigint
  notes: number
}

const registryAbi = parseAbi([
  'function resolve(string name) view returns ((uint256 notePubkey, bytes32 encryptionKey, address controller))',
  'function register(string name, uint256 notePubkey, bytes32 encryptionKey)',
])
const whypeAbi = parseAbi(['function deposit() payable'])
const ZERO = '0x0000000000000000000000000000000000000000' as Address
const bytesToHex32 = (b: Uint8Array) => ('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')) as Hex
/** the pool forgets roots after 100 newer ones: under load a proof can expire before it lands (review I-1) */
const isStaleRoot = (e: unknown) => /invalid merkle root/i.test((e as Error)?.message ?? '')
const MAX_PROOF_ATTEMPTS = 3
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------ wallet

export class SottoWallet {
  readonly keys: SottoKeys
  readonly client: PublicClient
  readonly dep: SottoDeployment
  readonly indexer: IndexerClient
  readonly relayer: RelayerClient
  readonly artifacts: CircuitArtifacts
  onProgress?: (p: Progress) => void
  private leaves = new Map<string, IndexedCommitment[]>()
  private poolCache = new Map<string, Address>()

  constructor(o: {
    keys: SottoKeys
    publicClient: PublicClient
    deployment: SottoDeployment
    indexerUrl: string
    relayerUrl: string
    artifacts: { wasm2: string | Uint8Array; zkey2: string | Uint8Array }
    onProgress?: (p: Progress) => void
    /** relayer addresses the wallet may pay when the deployment pins none (`deployment.relayer`) */
    relayers?: Address[]
    /** independent relayer fee cap (relayGuard.ts; LEGACY_POOL_GAS instead of VAULT_GAS) */
    feeCap?: FeeCapOptions
  }) {
    this.keys = o.keys
    this.client = o.publicClient
    this.dep = o.deployment
    this.indexer = new IndexerClient(o.indexerUrl)
    this.relayer = new RelayerClient(o.relayerUrl)
    this.artifacts = { ...o.artifacts, wasm16: '', zkey16: '' }
    this.onProgress = o.onProgress
    this.relayers = o.relayers ?? []
    this.feeGuard = new FeeGuard({
      client: this.client, whype: this.dep.WHYPE, usdc: this.dep.USDC, gas: LEGACY_POOL_GAS, cap: o.feeCap,
      usdcDecimals: async () => Number(await this.client.readContract({ address: this.dep.USDC, abi: erc20Abi, functionName: 'decimals' })),
    })
  }

  /** independent relayer fee cap (relayGuard.ts) */
  readonly feeGuard: FeeGuard
  private readonly relayers: Address[]

  /** token of a pool, from the chain (never from the relayer) */
  private async tokenOfPool(pool: Address): Promise<Address> {
    for (const [t, p] of this.poolCache) if (p.toLowerCase() === pool.toLowerCase()) return getAddress(t)
    return getAddress((await this.client.readContract({ address: pool, abi: poolAbi, functionName: 'token' })) as Address)
  }

  private emit(p: Progress) {
    this.onProgress?.(p)
  }

  // ---------------------------------------------------------------- reads

  /** Sotto pool of a token (zero address if none yet) */
  async poolOf(token: Address): Promise<Address> {
    const k = token.toLowerCase()
    const cached = this.poolCache.get(k)
    if (cached) return cached
    const p = (await this.client.readContract({ address: this.dep.hub, abi: hubAbi, functionName: 'poolOf', args: [getAddress(token)] })) as Address
    if (p !== ZERO) this.poolCache.set(k, p)
    return p
  }

  /** Sync the pool's leaves (incremental) and return this wallet's unspent notes, largest first. */
  async notes(pool: Address): Promise<{ notes: Note[]; leaves: bigint[] }> {
    this.emit({ stage: 'syncing', pool })
    const onchain = Number(await this.client.readContract({ address: pool, abi: poolAbi, functionName: 'nextIndex' }))
    let rows = this.leaves.get(pool) ?? []
    for (let i = 0; rows.length < onchain && i < 60; i++) {
      rows = rows.concat(await this.indexer.commitments(pool, rows.length))
      if (rows.length < onchain) await sleep(1000)
    }
    if (rows.length !== onchain) {
      this.leaves.delete(pool)
      throw new Error(rows.length < onchain ? `indexer is behind (${rows.length}/${onchain})` : 'indexer data does not match the chain (stale indexer)')
    }
    this.leaves.set(pool, rows)
    const mine: Note[] = []
    for (const r of rows) {
      if (r.encryptedOutput === '0x' || BigInt(r.commitment) === ZERO_VALUE) continue
      const n = Note.tryDecrypt(this.keys, r.encryptedOutput, BigInt(r.commitment), r.index, r.shieldAmount ? BigInt(r.shieldAmount) : undefined)
      if (n && n.amount > 0n) mine.push(n)
    }
    const spent = mine.length ? await this.indexer.spent(pool, mine.map((n) => toHex(n.nullifier))) : []
    const notes = mine.filter((_, i) => !spent[i]).sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0))
    return { notes, leaves: rows.map((r) => BigInt(r.commitment)) }
  }

  async balance(token: Address): Promise<bigint> {
    const pool = await this.poolOf(token)
    if (pool === ZERO) return 0n
    return (await this.notes(pool)).notes.reduce((s, n) => s + n.amount, 0n)
  }

  /** Private balance in every pool the indexer knows (skips empty ones) */
  async balances(): Promise<PrivateBalance[]> {
    const out: PrivateBalance[] = []
    for (const p of await this.indexer.pools()) {
      const { notes } = await this.notes(p.pool)
      const balance = notes.reduce((s, n) => s + n.amount, 0n)
      if (balance > 0n) out.push({ token: p.token, pool: p.pool, symbol: p.symbol, decimals: p.decimals, balance, notes: notes.length })
    }
    return out
  }

  /**
   * A `sotto1…` address (or payment link) or a decoded address -> the recipient with its ML-KEM key (from the link, else
   * the key directory; checked against the address). @names need SottoRegistryV2, which these v1 pools do not use.
   */
  async resolve(to: Recipient): Promise<ShieldedAddress> {
    return withPqPubkey(await this.resolveName(to), (h) => this.indexer.pqKey(h))
  }

  private async resolveName(to: Recipient): Promise<ShieldedAddress> {
    if (typeof to !== 'string') return to
    const t = to.trim()
    if (isAddressString(t) || t.startsWith(`${PRODUCT_TAG}:`)) return decodePaymentLink(t)
    throw new Error(NAMES_UNAVAILABLE)
  }

  /**
   * Publish this wallet's ML-KEM-768 key to the key directory (an HTTP request to the indexer, not a transaction: no
   * public wallet is linked). Needed once before others can pay the address without a payment link.
   */
  async publishPqKey(): Promise<{ hash: string; added: boolean }> {
    return this.indexer.publishPqKey(this.keys.pq.publicKey)
  }

  /** true if the key directory serves this wallet's ML-KEM key */
  async pqKeyPublished(): Promise<boolean> {
    try {
      await this.indexer.pqKey(this.keys.pq.keyHash)
      return true
    } catch {
      return false
    }
  }

  /**
   * Register @name for this wallet's Sotto address. Sent from `wallet`, which becomes the name's controller and is
   * publicly linked to the name: use a fresh address if that matters. 3-20 chars: a-z 0-9 _
   */
  async register(wallet: WalletClient, name: string): Promise<Hex> {
    const account = wallet.account
    if (!account) throw new Error('wallet has no account')
    const n = name.replace(/^@/, '').toLowerCase()
    const h = await wallet.writeContract({
      account, chain: wallet.chain, address: this.dep.registry, abi: registryAbi, functionName: 'register',
      args: [n, this.keys.notePubkey, bytesToHex32(this.keys.encryptionPubkey)],
    })
    const r = await this.client.waitForTransactionReceipt({ hash: h })
    if (r.status !== 'success') throw new Error(`register reverted (name taken or invalid?): ${h}`)
    return h
  }

  /** Relayer fee (pool token units), checked against the wallet's own cap (RELAYER_FEE_TOO_HIGH / _UNPRICEABLE) */
  async fee(pool: Address, kind: 'transfer' | 'withdraw' | 'swap' | 'swap_new_pool'): Promise<bigint> {
    const token = await this.tokenOfPool(pool)
    await this.feeGuard.requirePriceable(token, kind)
    return this.feeGuard.check(token, kind, BigInt((await this.relayer.quote(pool, kind)).fee))
  }

  // ---------------------------------------------------------------- deposit (public by nature)

  /**
   * Deposit `amount` of `token` (WHYPE: native HYPE is wrapped automatically). Uses the proofless `shield`, so
   * nothing is proved. The deposit is public (address + amount); a one-time note key keeps it unlinkable later.
   */
  async deposit(wallet: WalletClient, token: Address, amount: bigint): Promise<Hex> {
    const account = wallet.account
    if (!account) throw new Error('wallet has no account')
    const pool = await this.poolOf(token)
    if (pool === ZERO) throw new Error(`this token has no ${PRODUCT_NAME} pool yet: buy it privately first`)
    const fee = (await this.client.readContract({ address: this.dep.hub, abi: hubAbi, functionName: 'shieldFee', args: [account.address, amount] })) as bigint
    const need = amount + fee
    const chain = wallet.chain
    const bal = (await this.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] })) as bigint
    if (bal < need) {
      if (getAddress(token) !== getAddress(this.dep.WHYPE)) throw new Error('not enough tokens')
      const h = await wallet.writeContract({ account, chain, address: token, abi: whypeAbi, functionName: 'deposit', value: need - bal })
      await this.client.waitForTransactionReceipt({ hash: h })
    }
    const allowance = (await this.client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [account.address, pool] })) as bigint
    if (allowance < need) {
      const h = await wallet.writeContract({ account, chain, address: token, abi: erc20Abi, functionName: 'approve', args: [pool, need] })
      this.emit({ stage: 'approving', token, hash: h })
      await this.client.waitForTransactionReceipt({ hash: h })
    }
    const note = new Note({ owner: this.keys, keyIndex: Number(randomField(4) % 0xfffffff0n), amount })
    const h = await wallet.writeContract({
      account, chain, address: pool, abi: poolAbi, functionName: 'shield', args: [amount, note.pubkey, note.blinding, note.encrypt()],
    })
    this.emit({ stage: 'depositing', token, hash: h })
    const r = await this.client.waitForTransactionReceipt({ hash: h })
    if (r.status !== 'success') throw new Error(`deposit reverted: ${h}`)
    return h
  }

  // ---------------------------------------------------------------- private actions (via the relayer)

  /** Private transfer. `amount` arrives in full; the relayer fee is paid on top from your notes. */
  async send(token: Address, to: Recipient, amount: bigint): Promise<Hex> {
    const pool = await this.requirePool(token)
    const recipient = await this.resolve(to)
    const fee = await this.fee(pool, 'transfer')
    return this.spend(pool, amount + fee, fee, (change) => [new Note({ recipient, amount }), ...change], {})
  }

  /** Withdraw to a public address. The recipient gets `amount` minus the protocol fee (0.3%). */
  async withdraw(token: Address, amount: bigint, recipient: Address): Promise<Hex> {
    const pool = await this.requirePool(token)
    const fee = await this.fee(pool, 'withdraw')
    return this.spend(pool, amount + fee, fee, (change) => change, { recipient })
  }

  /**
   * Merge notes down to at most `maxNotes` (background housekeeping). Dust notes (worth no more than the relayer
   * fee) are left alone and not counted: merging them would cost more than they hold. Returns the tx hashes.
   */
  async consolidate(token: Address, maxNotes = 2): Promise<Hex[]> {
    const pool = await this.requirePool(token)
    const fee = await this.fee(pool, 'transfer')
    const out: Hex[] = []
    for (;;) {
      const { notes, leaves } = await this.notes(pool)
      const useful = notes.filter((n) => n.amount > fee).reverse() // smallest first
      if (useful.length <= maxNotes) return out
      out.push(await this.merge(pool, useful[0], useful[1], leaves, fee)) // the two smallest useful notes
    }
  }

  // ---------------------------------------------------------------- swaps

  /** All routes for a private swap, best first. `amountIn` is what leaves your notes (adapter fee 0.3% included). */
  async quoteSwap(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<Route[]> {
    const net = afterAdapterFee(amountIn)
    const direct = await findBestRoute({
      client: this.client as any, tokenIn, tokenOut, amountIn: net, v3Quoter: this.dep.v3Quoter, whype: this.dep.WHYPE,
      montraTwoHop: false, // the v1 pool SwapAdapter has no two-leg orders and no Ramses target
    }).catch(() => [] as Route[])
    const k = await kyberRoute({ tokenIn, tokenOut, amountIn: net, adapter: this.dep.swapAdapter }).catch(() => null)
    return [...direct, ...(k ? [k] : [])].sort((a, b) => (a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0))
  }

  /**
   * Private swap: `amountIn` of tokenIn from your notes -> tokenOut, shielded straight back into a new note.
   * Tries routes best-first; if the relayer's simulation rejects one, re-proves with the next.
   */
  async swap(
    tokenIn: Address, tokenOut: Address, amountIn: bigint,
    o: { slippageBps?: number; routes?: Route[]; /** take the relayer fee out of amountIn (e.g. "sell all") */ includeFee?: boolean } = {},
  ): Promise<{ hash: Hex; route: Route; amountIn: bigint; fee: bigint }> {
    const slip = BigInt(o.slippageBps ?? 300)
    const poolIn = await this.requirePool(tokenIn)
    const newPool = (await this.poolOf(tokenOut)) === ZERO
    const fee = await this.swapFee(poolIn, tokenIn, amountIn, newPool ? 'swap_new_pool' : 'swap')
    if (o.includeFee) {
      if (fee >= amountIn) throw new Error('amount is smaller than the relayer fee')
      amountIn -= fee
    }
    const routes = o.routes ?? (await this.quoteSwap(tokenIn, tokenOut, amountIn))
    if (!routes.length) throw new Error('no route for this pair')
    let lastErr: unknown
    for (const route of routes) {
      this.emit({ stage: 'route', description: route.description })
      const minOut = (route.amountOut * (10_000n - slip)) / 10_000n
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 900)
      let ex: RouteExecution
      if (route.venue === 'kyberswap') {
        const { amountOut: _, ...rest } = await kyberBuild(route, { adapter: this.dep.swapAdapter, slippageBps: Number(slip), deadline })
        ex = rest
      } else ex = route.build(minOut, this.dep.swapAdapter, deadline)
      // the router must pay the output to the adapter: checked before proving (routeCheck.ts)
      assertRouteRecipient(ex, { adapter: this.dep.swapAdapter, tokenIn: route.tokenIn, tokenOut: route.tokenOut, ...deploymentRouters(this.dep) })
      const out = new Note({ owner: this.keys, keyIndex: Number(randomField(4) % 0xfffffff0n), amount: 0n })
      const adapterData = encodeOrder({ ...ex, tokenOut, minOut, notePubkey: out.pubkey, blinding: out.blinding, encryptedOutput: out.encrypt() })
      try {
        const hash = await this.spend(poolIn, amountIn + fee, fee, (change) => change, { recipient: this.dep.swapAdapter, adapterData })
        return { hash, route, amountIn, fee }
      } catch (e) {
        lastErr = e
        const msg = (e as Error).message
        if (!/relayer 4\d\d|simulat|revert/i.test(msg)) throw e // not a route problem
        this.emit({ stage: 'route', description: route.description, rejected: msg.slice(0, 200) })
      }
    }
    throw lastErr
  }

  // ---------------------------------------------------------------- internals

  private async requirePool(token: Address) {
    const p = await this.poolOf(token)
    if (p === ZERO) throw new Error('no private balance in this token')
    return p
  }

  /** relayer fee for a swap out of `poolIn`, in tokenIn units */
  private async swapFee(poolIn: Address, tokenIn: Address, amountIn: bigint, kind: 'swap' | 'swap_new_pool') {
    try {
      return await this.fee(poolIn, kind)
    } catch (e) {
      if (isRelayGuardError(e, 'RELAYER_FEE_TOO_HIGH') || isRelayGuardError(e, 'RELAYER_NOT_TRUSTED')) throw e
      // a token the wallet cannot bound by itself: convert WHYPE amounts at this trade's own price (+10%)
      const whypePool = await this.requirePool(this.dep.WHYPE)
      const feeW = await this.fee(whypePool, kind)
      const probe = (await this.quoteSwap(tokenIn, this.dep.WHYPE, amountIn))[0]
      if (!probe || probe.amountOut === 0n) throw new Error('cannot price the relayer fee for this token')
      const inToken = (w: bigint) => (w * afterAdapterFee(amountIn) * 11n) / (probe.amountOut * 10n) + 1n
      // the relayer's own quote, if any, is accepted up to the wallet's WHYPE cap at that price
      const quoted = isRelayGuardError(e) ? await this.relayer.quote(poolIn, kind).then((q) => BigInt(q.fee)).catch(() => null) : null
      if (quoted === null) return inToken(feeW)
      const cap = inToken(await this.feeGuard.capWei(kind))
      if (quoted > cap) throw new RelayGuardError('RELAYER_FEE_TOO_HIGH', `the relayer asks ${quoted} (${kind}) in ${tokenIn}, the wallet's cap is ${cap}`)
      return quoted
    }
  }

  private async merge(pool: Address, a: Note, b: Note, leaves: bigint[], fee: bigint): Promise<Hex> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.mergeOnce(pool, a, b, leaves, fee)
      } catch (e) {
        if (!isStaleRoot(e) || attempt >= MAX_PROOF_ATTEMPTS) throw e
        this.emit({ stage: 'retrying', reason: 'the proof expired (busy pool): building a fresh one' })
        leaves = (await this.notes(pool)).leaves
      }
    }
  }

  private async mergeOnce(pool: Address, a: Note, b: Note, leaves: bigint[], fee: bigint): Promise<Hex> {
    this.emit({ stage: 'proving', pool })
    const tx = await buildTransaction({
      tree: buildTree(leaves), inputs: [a, b], outputs: [new Note({ owner: this.keys, amount: a.amount + b.amount - fee })],
      fee, relayer: await this.relayerAddress(pool), artifacts: this.artifacts,
    })
    return this.relay(pool, tx, [a, b])
  }

  /**
   * Spend `need` (payload + relayer fee) from this pool. Picks 1-2 notes; if two are not enough, first merges
   * notes (largest first) until they are. `outputs(change)` builds the outputs given the change note list.
   */
  private async spend(
    pool: Address, need: bigint, fee: bigint, outputs: (change: Note[]) => Note[],
    o: { recipient?: Address; adapterData?: Hex },
  ): Promise<Hex> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.spendOnce(pool, need, fee, outputs, o)
      } catch (e) {
        if (!isStaleRoot(e) || attempt >= MAX_PROOF_ATTEMPTS) throw e
        this.emit({ stage: 'retrying', reason: 'the proof expired (busy pool): building a fresh one' })
      }
    }
  }

  private async spendOnce(
    pool: Address, need: bigint, fee: bigint, outputs: (change: Note[]) => Note[],
    o: { recipient?: Address; adapterData?: Hex },
  ): Promise<Hex> {
    let { notes, leaves } = await this.notes(pool)
    const total = notes.reduce((s, n) => s + n.amount, 0n)
    if (total < need) throw new Error('insufficient private balance')
    const mergeFee = await this.fee(pool, 'transfer')
    const plan = () => {
      const single = [...notes].reverse().find((n) => n.amount >= need) // smallest note that covers it
      if (single) return [single]
      if (notes.length >= 2 && notes[0].amount + notes[1].amount >= need) return [notes[0], notes[1]]
      return null
    }
    let ins = plan()
    for (let step = 1; !ins; step++) {
      // fold the 2nd and 3rd largest together: the top two grow by notes[2] - fee each step
      if (notes.length < 3 || notes[2].amount <= mergeFee) throw new Error('insufficient private balance after merge fees')
      if (notes.reduce((s, n) => s + n.amount, 0n) - mergeFee < need) throw new Error('insufficient private balance after merge fees')
      this.emit({ stage: 'merging', pool, step, of: Math.max(step, notes.length - 2) })
      await this.merge(pool, notes[1], notes[2], leaves, mergeFee)
      ;({ notes, leaves } = await this.notes(pool))
      ins = plan()
    }
    const have = ins.reduce((s, n) => s + n.amount, 0n)
    const change = have > need ? [new Note({ owner: this.keys, amount: have - need })] : []
    const outs = outputs(change)
    this.emit({ stage: 'proving', pool })
    const tx = await buildTransaction({
      tree: buildTree(leaves), inputs: ins, outputs: outs, fee, relayer: await this.relayerAddress(pool),
      recipient: o.recipient, adapterData: o.adapterData, artifacts: this.artifacts,
    })
    return this.relay(pool, tx, ins)
  }

  private relayerAddr?: Address
  /** extData.relayer: pinned by the deployment, or the reported address if allowlisted (else RELAYER_NOT_TRUSTED) */
  private async relayerAddress(pool: Address) {
    if (this.relayerAddr) return this.relayerAddr
    const pinned = this.dep.relayer
    let reported: string | undefined
    try {
      reported = (await this.relayer.quote(pool, 'transfer')).relayer
    } catch (e) {
      if (!pinned) throw e
    }
    return (this.relayerAddr = trustedRelayer(reported, { pinned, allow: this.relayers }))
  }

  /** submit, wait for inclusion, then wait until the indexer has seen the spend */
  private async relay(pool: Address, tx: Awaited<ReturnType<typeof buildTransaction>>, spentNotes: Note[]): Promise<Hex> {
    const { hash } = await this.relayer.submit(pool, tx.args, tx.extData)
    this.emit({ stage: 'relaying', pool, hash })
    const s = await this.relayer.wait(hash, 180_000)
    if (s.status !== 'success') throw new Error(`transaction ${hash} ${s.status}`)
    const nulls = spentNotes.map((n) => toHex(n.nullifier))
    for (let i = 0; i < 60; i++) {
      const sp = await this.indexer.spent(pool, nulls)
      if (sp.every(Boolean)) break
      await sleep(1000)
    }
    return hash
  }
}
