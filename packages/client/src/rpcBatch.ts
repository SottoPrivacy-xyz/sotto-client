import {
  createPublicClient, custom, decodeFunctionResult, encodeFunctionData, parseAbi, RpcRequestError,
  type Address, type Hex, type PublicClient,
} from 'viem'

/**
 * Read calls made at the same moment, sent as ONE eth_call to Multicall3 (`aggregate3`) instead of one request each.
 *
 * Why: the independent price check (PriceGuard, review-3 M-3) reads a 9-point ladder of every venue of a pair on the
 * wallet's own RPC: 110-230 eth_calls for one pair. The public Elysium RPC answers about 25 state reads per burst and
 * refuses the rest (HTTP 429, -32017 "Rate Limit Exceeded"; a JSON-RPC batch counts each call, measured 2026-12-11),
 * so a cold reading spent 3-4 s of its 7.5-8.8 s waiting for retries. In one aggregate3 call they count once.
 *
 * What is aggregated: `eth_call` with only `to` + `data` (+ `gas`; no from / value: what readContract /
 * simulateContract / call send without an account), grouped by block tag and state override (an override applies to the whole aggregate, so
 * only calls with the same override share one). Everything else (getLogs, getStorageAt, getCode, calls with a sender)
 * goes to the client unchanged.
 *
 * Same answers as one call each:
 *  - success: the call's return data;
 *  - revert: an RpcRequestError with code 3 and the revert data, as an http transport throws for a reverted eth_call
 *    (viem decodes it the same way: CallExecutionError / ContractFunctionRevertedError);
 *  - a call must not fail because it shared the aggregate's gas: a gas meter (GAS_METER, placed by a state override,
 *    it returns gasleft()) is read before and after every call. A call that failed and used up the gas it was given
 *    (it would have had the RPC's whole eth_call gas alone) or started with less than MIN_GAS is read again on its own.
 *    So a venue is never dropped because another call (even one that burns gas on purpose) shared its aggregate; a
 *    dropped venue would weaken the price bound. Plain reverts (e.g. a v2 pair that does not exist) stay reverts;
 *  - an aggregate that fails as a whole (limit, gas cap, node error) is read again call by call.
 * Calls inside one aggregate run one after another on the same block state, from Multicall3 as sender. Quoters undo
 * their swaps (they revert internally); a swap that does not revert has to be paid for, which a read cannot do, so no
 * call can move a pool's price for the next one.
 */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'

/** where the gas meter is placed (no code there on chain) and its runtime code: GAS PUSH1 0 MSTORE PUSH1 32 PUSH1 0 RETURN */
export const GAS_METER: Address = '0x00000000000000000000000000000000005a5a00'
const GAS_METER_CODE: Hex = '0x5a60005260206000f3'
/** a failed call that started with less gas than this is read again on its own (an honest quote uses well under 3M) */
export const MIN_GAS = 8_000_000n

const mc3Abi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
])

export interface BatchedReadsOptions {
  /** Multicall3 address (default the canonical one, deployed on Elysium) */
  multicall3?: Address
  /** calls per aggregate (default 24: each quoter call is ~0.1-1M gas, well under an RPC's eth_call gas cap) */
  maxCalls?: number
  /** how long calls are collected before they are sent (default 2 ms; calls of one tick always go together) */
  waitMs?: number
  /** called per HTTP-level request sent (tests / bench) */
  onSend?: (calls: number) => void
}

type Pending = { to: Address; data: Hex; params: unknown[]; resolve: (v: unknown) => void; reject: (e: unknown) => void }

// `gas`: a call's own gas limit is not kept inside an aggregate (it gets what the aggregate has left, at most the
// RPC's eth_call gas); the gas meter re-reads one that ran short on its own, with its own limit
const AGGREGABLE_KEYS = new Set(['to', 'data', 'gas'])

/** a client whose simultaneous read calls go out as Multicall3 aggregates (see above); same chain as `client` */
export function batchedReads(client: PublicClient, o: BatchedReadsOptions = {}): PublicClient {
  // a client without a JSON-RPC request function (a stand-in of tests, a wrapper) is used as it is
  if (typeof (client as Partial<PublicClient> | undefined)?.request !== 'function') return client
  const mc3 = o.multicall3 ?? MULTICALL3
  const max = Math.max(1, o.maxCalls ?? 24)
  const wait = o.waitMs ?? 2
  const queues = new Map<string, { block: unknown; override: unknown; calls: Pending[] }>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const raw = (method: string, params: unknown[]) => {
    o.onSend?.(1)
    return client.request({ method, params } as never) as Promise<unknown>
  }

  /** the override of the aggregate: the calls' own (all the same in one aggregate) and the gas meter's code */
  const withMeter = (override: unknown): unknown => {
    const m = { [GAS_METER]: { code: GAS_METER_CODE } }
    if (override === undefined || override === null) return m
    if (typeof override === 'object' && !Array.isArray(override)) {
      if (Object.keys(override).some((k) => k.toLowerCase() === GAS_METER.toLowerCase())) throw new Error('multicall3: override at the gas meter')
      return { ...(override as Record<string, unknown>), ...m }
    }
    throw new Error('multicall3: unknown override format')
  }

  const revert = (p: Pending, data: Hex) => new RpcRequestError({
    body: { method: 'eth_call', params: p.params },
    error: data && data !== '0x' ? { code: 3, message: 'execution reverted', data } : { code: -32000, message: 'execution reverted' },
    url: 'multicall3',
  })

  async function send(block: unknown, override: unknown, calls: Pending[]) {
    if (calls.length === 1) {
      const p = calls[0]
      return raw('eth_call', p.params).then(p.resolve, p.reject)
    }
    let results: readonly { success: boolean; returnData: Hex }[]
    try {
      // meter, call 1, meter, call 2, ..., call n, meter: the gas each call was given and what it left
      const meter = { target: GAS_METER, allowFailure: true, callData: '0x' as Hex }
      const list = calls.flatMap((c) => [meter, { target: c.to, allowFailure: true, callData: c.data }])
      list.push(meter)
      const data = encodeFunctionData({ abi: mc3Abi, functionName: 'aggregate3', args: [list] })
      const params: unknown[] = [{ to: mc3, data }, block ?? 'latest', withMeter(override)]
      const out = (await raw('eth_call', params)) as Hex
      results = decodeFunctionResult({ abi: mc3Abi, functionName: 'aggregate3', data: out }) as typeof results
      if (results.length !== list.length) throw new Error('multicall3: wrong number of results')
      for (let i = 0; i < list.length; i += 2) if (!results[i].success || results[i].returnData.length !== 66) throw new Error('multicall3: no gas reading')
    } catch {
      // the aggregate failed as a whole: every call on its own (the client's retries apply)
      await Promise.all(calls.map((p) => raw('eth_call', p.params).then(p.resolve, p.reject)))
      return
    }
    await Promise.all(calls.map(async (p, i) => {
      const r = results[2 * i + 1]
      if (r.success) return p.resolve(r.returnData)
      const before = BigInt(results[2 * i].returnData)
      const after = BigInt(results[2 * i + 2].returnData)
      // it had too little or used up all it was given: not its own answer, read it on its own (the client's retries apply)
      if (before < MIN_GAS || after * 16n < before) return raw('eth_call', p.params).then(p.resolve, p.reject)
      p.reject(revert(p, r.returnData))
    }))
  }

  function flush() {
    timer = undefined
    const qs = [...queues.values()]
    queues.clear()
    for (const q of qs) for (let i = 0; i < q.calls.length; i += max) void send(q.block, q.override, q.calls.slice(i, i + max))
  }

  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    const ps = (Array.isArray(params) ? params : []) as unknown[]
    const tx = ps[0] as Record<string, unknown> | undefined
    const aggregable = method === 'eth_call' && tx && typeof tx === 'object' && typeof tx.to === 'string' && typeof tx.data === 'string'
      && Object.keys(tx).every((k) => AGGREGABLE_KEYS.has(k) && tx[k] !== undefined) && ps.length <= 3
    if (!aggregable) return raw(method, ps)
    const block = ps[1] ?? 'latest'
    const override = ps[2]
    const key = `${JSON.stringify(block)}|${override === undefined ? '' : JSON.stringify(override)}`
    return new Promise((resolve, reject) => {
      let q = queues.get(key)
      if (!q) queues.set(key, (q = { block, override, calls: [] }))
      q.calls.push({ to: tx.to as Address, data: tx.data as Hex, params: ps, resolve, reject })
      timer ??= setTimeout(flush, wait)
    })
  }

  return createPublicClient({ chain: client.chain, transport: custom({ request }, { retryCount: 0 }) }) as PublicClient
}
