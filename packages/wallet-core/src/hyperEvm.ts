/**
 * Swap screen, "To network: HyperEVM": a private send of USDC from the vault to an address on HyperEVM (chain 999),
 * through the deployed perps bridge, the bridge keeper and Relay (client hyperEvmSend.ts). Runs where the keys are (the
 * extension's worker, the site wallet's worker); the page only sees amounts, addresses and job states.
 *
 *   quote(amount, recipient, { asset })  the recipient gets USDC or native HYPE (Relay's solver converts; the private
 *                             balance pays USDC either way; for HYPE the least accepted comes from Hyperliquid's price)
 *   quote(...)                plan (one-time Out forwarder, random transfer index) + Relay quote through the keeper's
 *                             quote proxy, checked before anything is signed; the cost breakdown for the user
 *   send(quoteId)             keeper job first (it waits for the money), then the private vault transaction
 *   jobs()                    the sends of this wallet with the keeper's view (forwarded / refunded)
 *
 * The caller rounds the amount first (vault exitPreview) so the public payout does not repeat an exact private amount.
 * Nothing here needs a contract or keeper change: the keeper runs it as an ordinary Out job.
 */
import { getAddress, parseUnits, formatUnits, type Address, type Hex } from 'viem'
import {
  planHyperEvmSend, hyperEvmSendQuoteRequest, checkHyperEvmSendQuote, signHyperEvmSend, hyperEvmSendKeeperJob,
  hyperEvmSendCosts, fetchPerpsQuote, loadJson, saveJson, type SottoKeys, type KVStore, type HyperEvmSendPlan,
  type CheckedFundingQuote, type HyperEvmAsset,
} from '@sotto/client'

export const HYPEREVM_NOTE = 'Arrives publicly on HyperEVM. The link to your wallet stays hidden: it leaves the shared vault through a one-time address, not from your address.'

export interface HyperEvmDeps {
  keys: SottoKeys
  /** encrypted device store */
  store: KVStore
  chainId: number
  keeperUrl?: string
  /** Hyperliquid info API (the wallet's HL proxy): the HYPE price that bounds a HYPE payout */
  hlApi?: string
  deployment?: Record<string, unknown>
  vault?: {
    spendToAdapter(token: Address, amount: bigint, adapter: Address, adapterData: Hex, o?: { allowVisibleFee?: boolean }): Promise<Hex>
    /** how the relayer fee would be paid now (a private WHYPE gas note keeps the token hidden) */
    feePreview?(token: Address, kind: 'swap'): Promise<{ via: 'gas-note' | 'token'; fee: bigint; feeToken: Address }>
  }
  chain?: { forwarderCodeHash(bridge: Address): Promise<Hex>; feeBps(bridge: Address): Promise<bigint> }
  fetch?: typeof fetch
  now?: () => number
}

export interface HyperEvmJob {
  id: string
  recipient: Address
  /** USDC (base units) that went into the bridge */
  amount: string
  /** what the recipient gets (absent on sends made before HYPE payouts: USDC) */
  asset?: HyperEvmAsset
  forwarder: Address
  transferIndex: number
  stage: 'submitting' | 'sent' | 'forwarded' | 'refunded' | 'failed'
  vaultTx?: Hex
  error?: string
  createdAt: number
  updatedAt: number
}

const QUOTE_TTL_MS = 60_000
const usd6 = (v: bigint) => formatUnits(v, 6)
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300)

export class HyperEvmBridge {
  private readonly f: typeof fetch
  private readonly now: () => number
  private quotes = new Map<string, { plan: HyperEvmSendPlan; q: CheckedFundingQuote; at: number; feeVisible?: boolean }>()

  constructor(private readonly d: HyperEvmDeps) {
    const base = d.fetch ?? fetch
    this.f = ((...a: Parameters<typeof fetch>) => base(...a)) as typeof fetch
    this.now = d.now ?? Date.now
  }

  private get storeKey() {
    return `hyperevm.v1.${this.d.chainId}`
  }

  /** payout assets this wallet can quote now (HYPE needs the Hyperliquid price) */
  assets(): HyperEvmAsset[] {
    return this.d.hlApi ? ['USDC', 'HYPE'] : ['USDC']
  }

  /** USD per HYPE from Hyperliquid (allMids through the wallet's HL proxy) */
  private async hypePrice(): Promise<number> {
    if (!this.d.hlApi) throw new Error('HYPE payouts need the Hyperliquid proxy URL (Settings)')
    const r = await this.f(`${this.d.hlApi.replace(/\/+$/, '')}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'allMids' }) })
    if (!r.ok) throw new Error(`Hyperliquid price: ${r.status}`)
    const mids = (await r.json()) as Record<string, string>
    const p = Number(mids?.HYPE)
    if (!(Number.isFinite(p) && p > 0)) throw new Error('Hyperliquid price: no HYPE price')
    return p
  }

  availability(): { ok: true } | { ok: false; reason: string } {
    if (!this.d.keeperUrl) return { ok: false, reason: 'Set the bridge keeper URL in Settings' }
    if (!this.d.deployment?.perpsBridge || !this.d.deployment?.USDC) return { ok: false, reason: 'The bridge is not deployed on this network' }
    if (!this.d.vault) return { ok: false, reason: 'The private balance is not available on this network' }
    if (!this.d.chain) return { ok: false, reason: 'No RPC for this network' }
    return { ok: true }
  }

  private async ends() {
    const a = this.availability()
    if (!a.ok) throw new Error(a.reason)
    const bridge = getAddress(String(this.d.deployment!.perpsBridge))
    const [codeHash, feeBps] = await Promise.all([this.d.chain!.forwarderCodeHash(bridge), this.d.chain!.feeBps(bridge)])
    return { ends: { elysiumBridge: bridge, elysiumCodeHash: codeHash, elysiumChainId: this.d.chainId, usdc: getAddress(String(this.d.deployment!.USDC)) }, feeBps }
  }

  /** plan + checked Relay quote + costs; nothing is signed or sent */
  async quote(amountUsdc: string, recipient: Address, o: { asset?: HyperEvmAsset } = {}) {
    const asset = o.asset ?? 'USDC'
    if (asset !== 'USDC' && asset !== 'HYPE') throw new Error('asset must be USDC or HYPE')
    const { ends, feeBps } = await this.ends()
    const amount = parseUnits(String(amountUsdc).trim().replace(/,/g, ''), 6)
    const hypePriceUsd = asset === 'HYPE' ? await this.hypePrice() : undefined
    const transferIndex = crypto.getRandomValues(new Uint32Array(1))[0] // CSPRNG, never a counter (privacy audit #1)
    const plan = planHyperEvmSend(this.d.keys, ends, { transferIndex, amount, recipient: getAddress(recipient), asset, hypePriceUsd, now: Math.floor(this.now() / 1000), config: { bridgeFeeBps: feeBps } })
    const raw = await fetchPerpsQuote(hyperEvmSendQuoteRequest(plan), { proxyUrl: this.d.keeperUrl, fetch: this.f })
    const q = checkHyperEvmSendQuote(raw, plan, undefined, { now: this.now() }) // throws on anything we did not plan (the proxy is not trusted)
    const c = hyperEvmSendCosts(plan, q)
    const out = (v: bigint) => formatUnits(v, c.decimals)
    const id = rid()
    for (const [k, v] of this.quotes) if (this.now() - v.at > QUOTE_TTL_MS) this.quotes.delete(k)
    // the relayer fee of the vault transaction: from a private WHYPE gas note (hidden), else in USDC, which makes the
    // token visible in that transaction: the quote says so and the total includes it (mainnet 2026-12-02: the plan
    // said 5.2025 USDC, 5.7025 left)
    const fp = await this.d.vault!.feePreview?.(ends.usdc, 'swap').catch(() => undefined)
    const feeVisible = fp?.via === 'token'
    const relayerFee = fp ? (feeVisible ? usd6(fp.fee) : formatUnits(fp.fee, 18)) : undefined
    const total = feeVisible ? c.vaultOutflow + fp!.fee : c.vaultOutflow
    this.quotes.set(id, { plan, q, at: this.now(), feeVisible })
    return {
      id, recipient: plan.recipient, expiresAt: this.now() + QUOTE_TTL_MS,
      /** what arrives: expectedArrival / minArrival are in this asset (USDC 6 decimals, HYPE 18) */
      asset, assetDecimals: c.decimals,
      /** true: no free private HYPE, the relayer fee would be paid in USDC (visible): send only with allowVisibleFee */
      feeVisible,
      costs: {
        amount: usd6(amount), vaultOutflow: usd6(c.vaultOutflow), bridgeFee: usd6(c.bridgeFee), keeperFee: usd6(c.keeperFee),
        relayFee: usd6(c.relayFee), expectedArrival: out(c.expectedArrival), minArrival: out(c.minArrival),
        /** USDC that leaves the private balance in all (vault outflow + a USDC relayer fee when there is one) */
        total: usd6(total),
        ...(relayerFee !== undefined ? { relayerFee, relayerFeeToken: feeVisible ? 'USDC' : 'HYPE' } : {}),
      },
    }
  }

  /** confirm: keeper job first (it waits for the money), then the private vault transaction */
  /** `allowVisibleFee`: the user agreed to pay the relayer fee in USDC (no private HYPE); otherwise that is refused */
  async send(quoteId: string, o: { allowVisibleFee?: boolean } = {}): Promise<HyperEvmJob> {
    const x = this.quotes.get(quoteId)
    if (!x || this.now() - x.at > QUOTE_TTL_MS) throw new Error('This quote expired. Get a new quote.')
    if (x.feeVisible && !o.allowVisibleFee) {
      throw Object.assign(new Error('No free private HYPE for the relayer fee: confirm paying it in USDC (the token becomes visible in that transaction), or add a little private HYPE.'), { code: 'FEE_TOKEN_VISIBLE' })
    }
    this.quotes.delete(quoteId)
    const { plan, q } = x
    const job: HyperEvmJob = {
      id: rid(), recipient: plan.recipient, amount: plan.amount.toString(), asset: plan.asset, forwarder: plan.outAddress, transferIndex: plan.transferIndex,
      stage: 'submitting', createdAt: this.now(), updatedAt: this.now(),
    }
    await this.save(job)
    try {
      const sig = await signHyperEvmSend(plan, q)
      await this.keeper('/v1/jobs', hyperEvmSendKeeperJob(plan, q, sig))
    } catch (e) {
      await this.save({ ...job, stage: 'failed', error: `Nothing left your private balance: ${errMsg(e)}`, updatedAt: this.now() })
      throw new Error(`Nothing left your private balance: ${errMsg(e)}`)
    }
    let hash: Hex
    try {
      hash = await this.d.vault!.spendToAdapter(plan.out.token, plan.vaultAmount, plan.elysiumBridge, plan.adapterData, { allowVisibleFee: !!o.allowVisibleFee })
    } catch (e) {
      // the keeper's job expires with the forwarder's deadline; nothing was paid into it
      await this.save({ ...job, stage: 'failed', error: errMsg(e), updatedAt: this.now() })
      throw new Error(`The private payment failed: ${errMsg(e)}`)
    }
    const done: HyperEvmJob = { ...job, stage: 'sent', vaultTx: hash, updatedAt: this.now() }
    await this.save(done)
    return done
  }

  /** this wallet's sends, newest first, with the keeper's view of the ones still moving */
  async jobs(): Promise<HyperEvmJob[]> {
    const list = await loadJson<HyperEvmJob[]>(this.d.store, this.storeKey, [])
    for (const j of list.filter((x) => x.stage === 'sent')) {
      try {
        const v = await this.keeperGet(`/v1/jobs/${j.forwarder}`)
        if (v?.refunded) Object.assign(j, { stage: 'refunded', updatedAt: this.now() })
        else if (v?.forwarded) Object.assign(j, { stage: 'forwarded', updatedAt: this.now() })
      } catch {}
    }
    await saveJson(this.d.store, this.storeKey, list)
    return list.sort((a, b) => b.createdAt - a.createdAt)
  }

  private async save(job: HyperEvmJob) {
    const list = await loadJson<HyperEvmJob[]>(this.d.store, this.storeKey, [])
    const i = list.findIndex((x) => x.id === job.id)
    if (i >= 0) list[i] = job
    else list.push(job)
    await saveJson(this.d.store, this.storeKey, list.slice(-100))
  }

  private async keeper(path: string, body: unknown) {
    const r = await this.f(`${this.d.keeperUrl!.replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(`bridge keeper: ${(j as any)?.error ?? r.status}`)
    return j
  }

  private async keeperGet(path: string) {
    const r = await this.f(`${this.d.keeperUrl!.replace(/\/+$/, '')}${path}`)
    if (!r.ok) throw new Error(`bridge keeper: ${r.status}`)
    return r.json() as Promise<any>
  }
}
