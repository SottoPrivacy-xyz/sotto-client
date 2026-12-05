/**
 * One eth_getLogs per sync range for every contract the indexer follows (hub + vault + legacy pools), instead of
 * one per contract. Logs are decoded with the ABI of the contract that emitted them (the pool and vault `Shielded`
 * events differ), and only the hub's PoolSet is taken from the hub, exactly as before.
 *
 * A pool registered on the hub inside the range can emit in the same range: its address was not in the request, so
 * its logs for the range are fetched with one more request.
 */
import { formatLog, getAddress, parseEventLogs, toEventSelector, toHex, type Abi, type Address, type Hex } from 'viem'

export type Request = (args: { method: 'eth_getLogs'; params: [unknown] }) => Promise<unknown>

export interface Sources {
  hub: Address
  hubAbi: Abi
  vault?: Address
  vaultAbi: Abi
  pools: Address[]
  poolAbi: Abi
}

export const eventSelectors = (abi: Abi) => abi.filter((x) => x.type === 'event').map((e) => toEventSelector(e as any) as Hex)

/** the topic-0 filter of everything the indexer decodes (also the WebSocket logs filter) */
export function topic0(s: Pick<Sources, 'hubAbi' | 'vaultAbi' | 'poolAbi'>): Hex[] {
  const hubPoolSet = s.hubAbi.filter((x) => x.type === 'event' && x.name === 'PoolSet') as Abi
  return [...new Set([...eventSelectors(hubPoolSet), ...eventSelectors(s.poolAbi), ...eventSelectors(s.vaultAbi)])]
}
export const addresses = (s: Sources): Address[] => [s.hub, ...(s.vault ? [s.vault] : []), ...s.pools]

async function raw(request: Request, address: Address[], topics: Hex[], from: bigint, to: bigint) {
  const logs = (await request({ method: 'eth_getLogs', params: [{ address, topics: [topics], fromBlock: toHex(from), toBlock: toHex(to) }] })) as any[]
  return (logs ?? []).map((l) => formatLog(l))
}

export interface RangeLogs {
  /** PoolSet events of the hub, chain order */
  poolSets: any[]
  /** pool + vault events, chain order */
  logs: any[]
  requests: number
}

/**
 * @param newPools  called with the PoolSet logs before the rest is decoded; returns the pools to add to this range
 *                  (the caller registers them, e.g. in its database)
 */
export async function fetchRange(request: Request, s: Sources, from: bigint, to: bigint, newPools: (poolSets: any[]) => Promise<Address[]>): Promise<RangeLogs> {
  const topics = topic0(s)
  let all = await raw(request, addresses(s), topics, from, to)
  let requests = 1
  const hub = getAddress(s.hub)
  const poolSets = parseEventLogs({ abi: s.hubAbi, eventName: 'PoolSet' as any, logs: all.filter((l) => getAddress(l.address) === hub) })
  const known = new Set(s.pools.map((p) => getAddress(p)))
  const added = (await newPools(poolSets)).map((p) => getAddress(p)).filter((p) => !known.has(p) && p !== hub && p !== (s.vault && getAddress(s.vault)))
  if (added.length) {
    all = all.concat(await raw(request, [...new Set(added)], topics, from, to))
    requests++
  }
  const pools = new Set([...known, ...added])
  const vault = s.vault ? getAddress(s.vault) : undefined
  const logs = [
    ...parseEventLogs({ abi: s.poolAbi, logs: all.filter((l) => pools.has(getAddress(l.address))) }),
    ...(vault ? parseEventLogs({ abi: s.vaultAbi, logs: all.filter((l) => getAddress(l.address) === vault) }) : []),
  ]
  logs.sort((a: any, b: any) => (a.blockNumber === b.blockNumber ? Number(a.logIndex) - Number(b.logIndex) : Number(a.blockNumber - b.blockNumber)))
  return { poolSets, logs, requests }
}

/** a request function bound to one RPC endpoint (@sotto/rpc `failover.pinned()`) */
export type PassRequest = (args: { method: string; params?: unknown }) => Promise<unknown>

/**
 * One sync pass (security review 3 M-10): the head AND every range of the pass are read through ONE pinned endpoint
 * (`pin()` is called once per pass), so a lagging fallback can never serve logs for blocks it has not seen while the
 * head came from a node that has. `range(from, to, request)` reads + commits one range; the cursor moves only after it
 * returned. Any failure aborts the pass with the cursor at the last committed range.
 * @returns the head of the pinned endpoint and the cursor after the pass
 */
export async function syncPass(o: {
  pin: () => { request: PassRequest }
  cursor: () => bigint
  step: bigint
  range: (from: bigint, to: bigint, request: PassRequest) => Promise<void>
}): Promise<{ head: bigint; cursor: bigint }> {
  const pass = o.pin()
  const head = BigInt((await pass.request({ method: 'eth_blockNumber' })) as string)
  let c = o.cursor()
  while (c < head) {
    const to = c + o.step < head ? c + o.step : head
    await o.range(c + 1n, to, pass.request)
    c = to
  }
  return { head, cursor: c }
}
