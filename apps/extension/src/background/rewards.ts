/**
 * The rewards tasks in the extension (wallet-core rewards.ts), built in only with `--rewards` (build.ts `__REWARDS__`;
 * default off: then nothing here is bundled and the build fails on any trace of it).
 *
 * Progress lives in the keyring's ENCRYPTED state (the same place as the Activity list), one record per account of
 * each wallet (`rewards[account]`): points, counts and USD sums only, readable only while unlocked, never sent anywhere.
 * It is never keyed by, reset by or migrated with the pool contract: a new pool (V2 -> V3) keeps every point. Every
 * action made with the extension also counts toward "Use the extension".
 *
 * The official site reads it with `sotto_rewards` (Sotto Connect; connected + balances shared, like the balances).
 * The popup's Rewards tab reads it and the pool's public state. CLAIMING happens on the site (owner rule 2026-12-02,
 * after a bot drained the V1 pool): the pool (`SottoRewardsV3`, like V2) pays only with the site's attestation, which
 * needs a Turnstile check in a page of sottoprivacy.xyz and this wallet's disclosure (`sotto_rewardsDisclose`, built
 * here: proofs that it holds the station's USD amount, and the notes of its private actions, so the site can check the
 * tasks on chain; the site shows the privacy warning before asking). The tab opens
 * /app/rewards; there the extension's account signs the claim like any browser wallet. Withdrawing a failed payout
 * (`withdrawOwed`) needs no attestation and stays here. The tab shows each station's own state (V3: each station once
 * per address; `claims(user)`, 4 = claimed in the earlier pool).
 *
 * "Check" (`rewardsCheck`, the popup asks after CHECK_WARNING): the same disclosure in check mode, for the selected
 * account, sent to the official site's POST /api/rewards/check, which answers what a claim would get now (per station
 * and per task) and never signs or remembers anything for the address. No transaction, no Turnstile.
 */
import { createPublicClient, createWalletClient, defineChain, getAddress, http, parseUnits, zeroAddress, type Address, type Hex } from 'viem'
import { RewardBook, REWARDS_USER_ABI, requestRewardCheck, rewardsConnectMethods, stationClaimPhases, withdrawOwedCalldata, type StationClaimPhase } from '@sotto/wallet-core/rewards'
import { buildRewardDisclosure, vaultDisclosureSource } from '@sotto/wallet-core/rewardsProof'
import { swapKind, type DoneAction } from '@sotto/wallet-core/actions'
import type { ConnectBackend } from '@sotto/wallet-core/connect'
import type { NetworkConfig } from '../shared/networks'

interface RewardsKeyring {
  readonly unlocked: boolean
  readonly state: { selected: number }
  readonly selected: { address: string }
  owns(address: string): boolean
  signer(address: string): Parameters<typeof createWalletClient>[0]['account']
  update(fn: (s: { selected: number }) => void): Promise<void>
}

/** the SDK vault wallet as the disclosure reads it: notes, holding proofs and its local history (what each transaction was) */
type DisclosureCore = Parameters<typeof vaultDisclosureSource>[0]

export interface ExtensionRewardsDeps {
  keyring: RewardsKeyring
  /** the network the popup uses */
  uiNetwork(): Promise<NetworkConfig>
  /** USD value at the wallet's own prices (SottoConnect.usdValue) */
  usd(token: Address, amount: bigint): Promise<number | undefined>
  /** the extension's token address for a symbol / address (HYPE -> WHYPE) */
  tokenAddress(n: NetworkConfig, v: unknown): Address
  /** the private balance of `token` (for the value of a quick sell) */
  privateBalance(n: NetworkConfig, token: Address): Promise<bigint>
  /** whether the origin prepared a deposit from another wallet lately (SottoConnect.takeDepositPrepared) */
  takeDepositPrepared(origin: string): boolean
  /** the SDK vault wallet and network an origin uses (the disclosure's notes and proofs) */
  vaultFor(origin: string): Promise<{ core: DisclosureCore; network: NetworkConfig }>
  /** keep the service worker alive while `fn` runs (proofs take seconds) */
  keepAlive<T>(fn: () => Promise<T>): Promise<T>
  /** the SDK vault wallet of the popup's network (the check's disclosure) */
  uiVault(): Promise<{ core: DisclosureCore; network: NetworkConfig }>
  /** the site that answers the check (tests); the official site by default */
  checkSite?: string
  fetchImpl?: typeof fetch
}

/** the official site: claims are made there, and it answers the check (it allows the Web Store build's pages) */
export const CHECK_SITE = 'https://sottoprivacy.xyz'

type RewardsState = { rewards?: Record<string, string> }

/** one station's claim for the popup: its phase and, while queued, its position (1 = next) */
export interface StationClaimRow {
  level: number
  phase: StationClaimPhase
  position: string
}

/** the pool's address on a network (deployment file key `rewards`), or null */
export const rewardsPool = (n: NetworkConfig): Address | null => {
  const a = (n.private?.deployment as Record<string, unknown> | undefined)?.rewards
  return typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) ? getAddress(a) : null
}

export function extensionRewards(d: ExtensionRewardsDeps) {
  const k = d.keyring
  /** one book per account (its writes are serialized: two actions finishing together both count) */
  const books = new Map<string, RewardBook>()
  const book = (): RewardBook | null => {
    if (!k.unlocked) return null
    const account = String(k.state.selected)
    const id = `${k.selected.address.toLowerCase()}:${account}`
    const known = books.get(id)
    if (known) return known
    const b = new RewardBook(
      {
        get: async () => (k.state as RewardsState).rewards?.[account] ?? null,
        set: (v) => k.update((s) => {
          const x = s as RewardsState
          x.rewards = { ...(x.rewards ?? {}), [account]: v }
        }),
      },
      Date.now,
      { extension: true },
    )
    books.set(id, b)
    return b
  }
  const record = (a: DoneAction) => void book()?.record(a)
  const amountOf = (a: { amount?: unknown; decimals?: unknown }, decimals?: number) => {
    try {
      return parseUnits(String(a.amount), decimals ?? Number(a.decimals ?? 18))
    } catch {
      return null
    }
  }
  const prepared = new Map<string, DoneAction | (() => Promise<DoneAction>)>()
  const pendingSell = new Map<object, Promise<number | undefined>>()

  const chainRead = async (n: NetworkConfig, pool: Address, who: Address) => {
    const c = createPublicClient({ chain: chainOf(n), transport: http(n.rpcUrl) })
    const r = <T>(functionName: string, args: readonly unknown[] = []) =>
      c.readContract({ address: pool, abi: REWARDS_USER_ABI, functionName, args } as Parameters<typeof c.readContract>[0]) as Promise<T>
    const [a0, a1, a2, paused, available, queued, queueLength, claimedLevel, gas] = await Promise.all([
      r<bigint>('levelAmount', [0]), r<bigint>('levelAmount', [1]), r<bigint>('levelAmount', [2]), r<boolean>('paused'), r<bigint>('available'),
      r<bigint>('owed'), r<bigint>('queueLength'), r<readonly [boolean, number]>('claimedLevel', [who]), c.getBalance({ address: who }),
    ])
    // V2 / V3 (the V1 pool has no thresholds): USD cents of own deposits per station; V3 only: the per-station view
    const [mins, perStation] = await Promise.all([
      r<readonly bigint[]>('minDepositsCents').catch(() => null),
      r<readonly number[]>('claims', [who]).catch(() => null),
    ])
    const levels = [0, 1, 2] as const
    const [states, positions] = await Promise.all([
      perStation ? Promise.resolve(null) : Promise.all(levels.map((l) => r<number>('claimState', [who, l]))),
      Promise.all(levels.map((l) => r<bigint>('queuePosition', [who, l]))),
    ])
    const phases = stationClaimPhases({ claims: perStation ? perStation.map(Number) : null, claimedLevel, claimState: (states ?? [0, 0, 0]).map(Number) })
    const claims: StationClaimRow[] = levels.map((l) => ({ level: l, phase: phases[l] ?? 'none', position: phases[l] === 'queued' ? positions[l].toString() : '0' }))
    return {
      pool, address: who, amounts: [a0, a1, a2].map(String), paused, available: available.toString(), queued: queued.toString(),
      queueLength: queueLength.toString(), claims, perStation: !!perStation, gas: gas.toString(),
      minDepositsCents: mins ? mins.map((m) => Number(m)) : null,
    }
  }
  const send = async (data: Hex) => {
    const n = await d.uiNetwork()
    const pool = rewardsPool(n)
    if (!pool) throw new Error('Claiming is not available on this network yet')
    const account = k.signer(k.selected.address)
    if (!account) throw new Error('The wallet is locked')
    const pub = createPublicClient({ chain: chainOf(n), transport: http(n.rpcUrl) })
    const gas = await pub.estimateGas({ account, to: pool, data })
    const wallet = createWalletClient({ account, chain: chainOf(n), transport: http(n.rpcUrl) })
    const hash = await wallet.sendTransaction({ account, chain: chainOf(n), to: pool, data, gas: (gas * 12n) / 10n })
    const r = await pub.waitForTransactionReceipt({ hash })
    if (r.status !== 'success') throw new Error('The transaction reverted')
    return { hash }
  }

  return {
    /** for the Sotto Connect backend: finished actions count, sotto_rewards answers the site */
    connectExtras: {
      onAction: (_origin: string, a: DoneAction) => record(a),
      extraMethods: rewardsConnectMethods({
        book,
        takeDepositPrepared: d.takeDepositPrepared,
        // the claim's disclosure for the official site (rewardsProof.ts): held-funds proofs and the notes of its
        // private actions, built here (the proofs are made in the extension; no key leaves it)
        disclose: async (origin, o) => {
          const { core, network } = await d.vaultFor(origin)
          return d.keepAlive(() => buildRewardDisclosure(vaultDisclosureSource(core, network, d.usd), o))
        },
      }),
    } satisfies Pick<ConnectBackend, 'onAction' | 'extraMethods'>,

    /** an orders event (OrdersHost onEvent) */
    order(type: string) {
      if (type === 'created') record({ kind: 'orderPlaced' })
      if (type === 'submitted') record({ kind: 'orderFilled' })
    },

    /** before a popup action runs (a quick sell's value is read from the position before it) */
    beforeUi(action: string, a: Record<string, unknown>, key: object) {
      if (action !== 'sellFast') return
      pendingSell.set(key, (async () => {
        const n = await d.uiNetwork()
        const token = getAddress(String(a.token))
        const bal = await d.privateBalance(n, token)
        return d.usd(token, (bal * BigInt(Math.round(Number(a.fractionBps)))) / 10_000n)
      })().catch(() => undefined))
    },

    /** a popup action succeeded: what it counts for */
    async afterUi(action: string, a: Record<string, unknown>, result: unknown, key: object) {
      const n = await d.uiNetwork()
      const usdOf = async (token: Address, amount: bigint | null) => (amount === null ? undefined : d.usd(token, amount))
      switch (action) {
        case 'shield':
          return record({ kind: 'shield' })
        case 'sendPrivate':
          return record({ kind: 'send', usd: await usdOf(getAddress(String(a.token)), amountOf(a)) })
        case 'unshield':
          return record({ kind: 'withdraw', fresh: !k.owns(String(a.to)), usd: await usdOf(getAddress(String(a.token)), amountOf(a)) })
        case 'swapPrivate':
          {
            const tin = d.tokenAddress(n, a.tokenIn)
            return record({ kind: swapKind(n.chainId, n.private?.deployment, tin, d.tokenAddress(n, a.tokenOut)), usd: await usdOf(tin, amountOf(a)) })
          }
        case 'buyFast':
          return record({ kind: 'memeBuy', usd: await usdOf(d.tokenAddress(n, 'WHYPE'), amountOf(a, 18)) })
        case 'sellFast': {
          const v = await pendingSell.get(key)
          pendingSell.delete(key)
          return record({ kind: 'memeSell', usd: v })
        }
        case 'prepareSend':
        case 'prepareUnshield':
        case 'prepareSwap': {
          const id = (result as { id?: unknown } | null)?.id
          if (typeof id !== 'string') return
          const token = action === 'prepareSwap' ? d.tokenAddress(n, a.tokenIn) : getAddress(String(a.token))
          const amount = amountOf(a)
          const fresh = action === 'prepareUnshield' ? !k.owns(String(a.to)) : false
          const kind = action === 'prepareSend' ? 'send' : action === 'prepareSwap' ? swapKind(n.chainId, n.private?.deployment, token, d.tokenAddress(n, a.tokenOut)) : 'withdraw'
          prepared.set(id, async () => {
            const usd = await usdOf(token, amount)
            return kind === 'withdraw' ? { kind, fresh, usd } : { kind, usd }
          })
          if (prepared.size > 20) prepared.delete(prepared.keys().next().value as string)
          return
        }
        case 'submitPrepared': {
          const x = prepared.get(String(a.id))
          if (!x) return
          prepared.delete(String(a.id))
          return record(typeof x === 'function' ? await x() : x)
        }
        case 'bridgeSend':
          return record({ kind: 'hyperEvm' })
        case 'perpsFund':
          return record({ kind: 'perpsFund' })
        case 'perpsOrderConfirm':
          return record({ kind: 'perpsOpen' })
        case 'perpsClose':
          return record({ kind: 'perpsClose' })
      }
    },

    /** the popup's Rewards tab */
    ui: {
      rewardsStatus: async () => {
        const b = book()
        if (!b) throw new Error('The wallet is locked')
        return b.status()
      },
      rewardsChain: async () => {
        const n = await d.uiNetwork()
        const pool = rewardsPool(n)
        if (!pool) return { pool: null }
        const who = k.unlocked ? (getAddress(k.selected.address) as Address) : zeroAddress
        return chainRead(n, pool, who)
      },
      rewardsWithdrawOwed: async () => send(withdrawOwedCalldata()),
      /**
       * What a claim from the selected account would get now: this wallet's disclosure in check mode (it proves what
       * it holds, up to `requiredCents`: the highest open station's threshold) checked by the site. Read only.
       */
      rewardsCheck: async (a) => {
        if (!k.unlocked) throw new Error('The wallet is locked')
        const requiredCents = a.requiredCents
        if (typeof requiredCents !== 'number' || !Number.isSafeInteger(requiredCents) || requiredCents < 0 || requiredCents > 1e12) throw new Error('requiredCents must be whole cents')
        const claimant = getAddress(k.selected.address)
        const { core, network } = await d.uiVault()
        const disclosure = await d.keepAlive(() => buildRewardDisclosure(vaultDisclosureSource(core, network, d.usd), { claimant, requiredCents, check: true }))
        return requestRewardCheck(d.checkSite ?? CHECK_SITE, claimant, disclosure, d.fetchImpl ? { fetchImpl: d.fetchImpl } : {})
      },
    } satisfies Record<string, (a: Record<string, unknown>) => Promise<unknown>>,
  }
}

const chainOf = (n: NetworkConfig) => defineChain({ id: n.chainId, name: n.name, nativeCurrency: n.currency, rpcUrls: { default: { http: [n.rpcUrl] } } })
