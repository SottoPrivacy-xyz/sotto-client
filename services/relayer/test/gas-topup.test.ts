/**
 * Automatic gas top-up: the relayer earns WHYPE and pays gas in native HYPE. Below RELAYER_MIN_GAS_HYPE it unwraps
 * (WHYPE.withdraw) up to RELAYER_TARGET_GAS_HYPE, keeping RELAYER_WHYPE_RESERVE, at most once per
 * RELAYER_TOPUP_INTERVAL_SEC, through the same sender / `serial` queue as user sends. Mocked RPC, no network.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { decodeFunctionData, getAddress, keccak256, parseEther, parseTransaction, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { VAULT_GAS, bucketUp } from '@sotto/client'
import { createRelayer, planTopUp, relayerConfig, topUpConfig, type RelayerConfig, type RelayerPublicClient } from '../src/relayer'

const CHAIN_ID = 31337
const GP = 1_000_000_000n
const account = privateKeyToAccount(('0x' + '22'.repeat(32)) as Hex)
const RELAYER = account.address
const addr = (n: number) => getAddress('0x' + n.toString(16).padStart(40, '0'))
const ZERO = addr(0)
const [HUB, WHYPE, USDC, VAULT, ADAPTER] = [0x1001, 0x1002, 0x1003, 0x1004, 0x1005].map(addr)
const MEME = addr(0x1007)
const USER = addr(0xbeef)
const ENC = ('0x' + '00'.repeat(1224)) as Hex
const h32 = (n: bigint | number) => ('0x' + BigInt(n).toString(16).padStart(64, '0')) as Hex
let seq = 9000
const fresh = () => h32(++seq)
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))
const E = (x: string) => parseEther(x)
const withdrawAbi = [{ type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] }] as const

// ---------------------------------------------------------------- fake chain with native + WHYPE balances
interface St {
  hype: bigint
  whype: bigint
  /** the eth_call of the unwrap reverts */
  callFails: boolean
  /** receipt status of the unwrap */
  unwrapStatus: 'success' | 'reverted'
  /** eth_sendRawTransaction waits for this (one shot) */
  gate: Promise<void> | null
}
function fakeChain(init: Partial<St>) {
  const st: St = { hype: E('1'), whype: 0n, callFails: false, unwrapStatus: 'success', gate: null, ...init }
  const log = { sent: [] as any[], unwrapCalls: 0, balanceOf: 0 }
  let nonce = 0
  const mined = new Map<string, { tx: any; applied: boolean }>()
  const pub = {
    getGasPrice: async () => GP,
    getBalance: async () => st.hype,
    getCode: async () => undefined,
    getBlockNumber: async () => 1n,
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === 'isSpent' ? false : functionName === 'balanceOf' ? (log.balanceOf++, st.whype) : 18,
    call: async (a: any) => {
      if (a.to && getAddress(a.to) === WHYPE) {
        log.unwrapCalls++
        assert.equal(a.gas, 100_000n, 'simulated at the fixed gas limit')
        if (st.callFails) throw new Error('execution reverted')
      }
      return { data: undefined }
    },
    createAccessList: async () => ({ accessList: [], gasUsed: 2_710_000n }),
    estimateGas: async () => 2_710_000n,
    getTransactionReceipt: async () => { throw new Error('unused') },
    request: async ({ method, params }: { method: string; params?: any[] }) => {
      switch (method) {
        case 'eth_getTransactionCount': return '0x' + nonce.toString(16)
        case 'eth_sendRawTransaction': {
          const g = st.gate
          if (g) { st.gate = null; await g }
          const raw = params![0] as Hex
          const t = parseTransaction(raw) as any
          const tx = { ...t, to: t.to ? getAddress(t.to) : undefined }
          log.sent.push(tx)
          nonce = Math.max(nonce, Number(t.nonce) + 1)
          const hash = keccak256(raw)
          mined.set(hash, { tx, applied: false })
          return hash
        }
        case 'eth_getTransactionByHash': return null
        case 'eth_getTransactionReceipt': {
          const m = mined.get(String(params![0]).toLowerCase())
          if (!m) return null
          const unwrap = m.tx.to === WHYPE
          const ok = !unwrap || st.unwrapStatus === 'success'
          if (unwrap && ok && !m.applied) {
            const { args } = decodeFunctionData({ abi: withdrawAbi, data: m.tx.data })
            st.whype -= args[0]
            st.hype += args[0]
          }
          m.applied = true
          return { status: ok ? '0x1' : '0x0', blockNumber: '0x2a', logs: [] }
        }
      }
      throw new Error(`unexpected request ${method}`)
    },
  }
  return { st, log, pub: pub as unknown as RelayerPublicClient }
}
const dep = { hub: HUB, WHYPE, USDC, vault: VAULT, ticketSwapAdapter: ADAPTER }
const fakeFetch = (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch
function setup(init: Partial<St>, cfg: Partial<RelayerConfig> = {}, env: Record<string, string> = {}) {
  const chain = fakeChain(init)
  const config = { ...relayerConfig({ RATE_LIMIT_PER_MIN: '0', ...env }, dep, CHAIN_ID), ...cfg }
  return { ...chain, relayer: createRelayer({ pub: chain.pub, account, config, fetch: fakeFetch }) }
}
const vaultFee = (kind: string) => bucketUp((VAULT_GAS[kind] * GP * 13_000n) / 10_000n)
function body() {
  return {
    proof: {
      proof: ('0x' + 'ab'.repeat(64)) as Hex, root: h32(1), inputNullifiers: [fresh(), fresh(), fresh()],
      outputCommitments: [h32(4), h32(5), h32(6)], publicAmount: '0', extDataHash: h32(7),
    },
    extData: {
      recipient: USER, extAmount: '0', token: MEME, relayer: RELAYER, fee: '0',
      gasToken: WHYPE, gasFee: String(vaultFee('transfer')),
      encryptedOutput1: ENC, encryptedOutput2: ENC, encryptedGasOutput: ENC, adapterData: '0x',
    },
  }
}
const unwraps = (sent: any[]) => sent.filter((t) => t.to === WHYPE).map((t) => decodeFunctionData({ abi: withdrawAbi, data: t.data }).args[0])
async function until(cond: () => boolean, ms = 2_000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting')
    await sleep(5)
  }
}
async function serve(handle: Parameters<typeof createServer>[1]) {
  const server: Server = createServer(handle)
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()) }) }
}
/** console.log / console.error lines written during the test */
function captureLogs(t: { mock: { method: (o: any, m: string, impl: (...a: any[]) => void) => unknown } }) {
  const out: string[] = []
  t.mock.method(console, 'log', (...a: any[]) => out.push(a.join(' ')))
  t.mock.method(console, 'error', (...a: any[]) => out.push(a.join(' ')))
  return out
}

// ---------------------------------------------------------------- planning + config
test('planTopUp: up to the target, bounded by WHYPE above the reserve, nothing above min, tiny amounts skipped', () => {
  const base = { min: E('0.3'), target: E('0.8'), reserve: E('0.05'), minUnwrap: E('0.01') }
  assert.deepEqual(planTopUp({ ...base, hype: E('0.2'), whype: E('5') }), { amount: E('0.6'), available: E('4.95'), short: false })
  assert.equal(planTopUp({ ...base, hype: E('0.2'), whype: E('0.25') }).amount, E('0.2'), 'partial: all above the reserve')
  assert.equal(planTopUp({ ...base, hype: E('0.3'), whype: E('5') }).amount, 0n, 'at the minimum: nothing')
  assert.equal(planTopUp({ ...base, hype: E('0.5'), whype: E('5') }).amount, 0n, 'above the minimum: nothing')
  const tiny = planTopUp({ ...base, hype: E('0.2'), whype: E('0.055') })
  assert.equal(tiny.amount, 0n, 'below 0.01: skipped')
  assert.equal(tiny.short, true, 'and the minimum cannot be reached: alert')
  assert.equal(planTopUp({ ...base, hype: E('0.2'), whype: E('0.04') }).amount, 0n, 'WHYPE below the reserve: nothing')
  assert.equal(planTopUp({ ...base, hype: E('0.2'), whype: E('0.15') }).short, false, '0.2 + 0.1 reaches the minimum')
  assert.equal(planTopUp({ ...base, min: 0n, hype: 0n, whype: E('5') }).amount, 0n, 'min 0 = off')
})

test('topUpConfig: defaults 0.3 / 0.8 / 0.05 / 600 s; bad values refused', () => {
  const c = topUpConfig({})
  assert.equal(c.gasMinWei, E('0.3'))
  assert.equal(c.gasTargetWei, E('0.8'))
  assert.equal(c.whypeReserveWei, E('0.05'))
  assert.equal(c.topUpIntervalMs, 600_000)
  assert.equal(c.topUpMinWei, E('0.01'))
  const d = topUpConfig({ RELAYER_MIN_GAS_HYPE: '0.5', RELAYER_TARGET_GAS_HYPE: '1.25', RELAYER_WHYPE_RESERVE: '0', RELAYER_TOPUP_INTERVAL_SEC: '60' })
  assert.deepEqual([d.gasMinWei, d.gasTargetWei, d.whypeReserveWei, d.topUpIntervalMs], [E('0.5'), E('1.25'), 0n, 60_000])
  assert.throws(() => topUpConfig({ RELAYER_MIN_GAS_HYPE: 'abc' }))
  assert.throws(() => topUpConfig({ RELAYER_MIN_GAS_HYPE: '-1' }))
  assert.throws(() => topUpConfig({ RELAYER_MIN_GAS_HYPE: '1', RELAYER_TARGET_GAS_HYPE: '0.5' }), /TARGET/)
  assert.throws(() => topUpConfig({ RELAYER_TOPUP_INTERVAL_SEC: 'x' }))
  assert.equal(topUpConfig({ RELAYER_MIN_GAS_HYPE: '0' }).gasMinWei, 0n, '0 = off')
})

// ---------------------------------------------------------------- the background job
test('below the minimum: start() unwraps WHYPE up to the target (one tx to WHYPE, fixed gas), logs and reports it', async (t) => {
  const logs = captureLogs(t)
  const { relayer, log, st } = setup({ hype: E('0.2'), whype: E('5') })
  await relayer.start()
  await until(() => relayer.stats().topUp.ok === 1)
  relayer.stop()
  assert.deepEqual(unwraps(log.sent), [E('0.6')])
  assert.equal(log.sent[0].gas, 100_000n)
  assert.equal(log.sent[0].value ?? 0n, 0n)
  assert.equal(st.hype, E('0.8'))
  assert.equal(st.whype, E('4.4'))
  const line = logs.find((l) => l.startsWith('gas top-up: unwrapped'))
  assert.ok(line, logs.join('\n'))
  assert.match(line!, /^gas top-up: unwrapped 0\.6 WHYPE -> HYPE \(balance 0\.2 -> 0\.8 HYPE, tx 0x[0-9a-f]{64}\)$/)
  assert.ok(!logs.some((l) => l.includes('ALERT')))
})

test('partial top-up bounded by the reserve; nothing above the minimum; ALERT when the reserve leaves too little', async (t) => {
  const logs = captureLogs(t)
  // 0.25 WHYPE: only 0.2 above the 0.05 reserve
  const a = setup({ hype: E('0.2'), whype: E('0.25') })
  a.relayer.checkGas()
  await until(() => a.relayer.stats().topUp.ok === 1)
  assert.deepEqual(unwraps(a.log.sent), [E('0.2')])
  assert.equal(a.st.whype, E('0.05'), 'the reserve is kept')
  assert.ok(!logs.some((l) => l.includes('ALERT')), '0.2 + 0.2 reaches the minimum: no alert')

  // above the minimum: no WHYPE read, no transaction
  const b = setup({ hype: E('0.5'), whype: E('5') })
  b.relayer.checkGas()
  await until(() => !b.relayer.stats().topUp.running)
  await sleep(30)
  assert.equal(b.log.sent.length, 0)
  assert.equal(b.log.balanceOf, 0)
  assert.equal(b.relayer.stats().topUp.attempts, 0)

  // 0.055 WHYPE: 0.005 above the reserve, below the 0.01 minimum unwrap -> nothing sent, ALERT
  const c = setup({ hype: E('0.1'), whype: E('0.055') })
  c.relayer.checkGas()
  await until(() => logs.some((l) => l.startsWith('ALERT relayer: gas low')))
  await until(() => !c.relayer.stats().topUp.running)
  assert.equal(c.log.sent.length, 0)
  const alert = logs.find((l) => l.startsWith('ALERT relayer: gas low'))!
  assert.match(alert, /0\.1 HYPE < 0\.3 minimum and only 0\.005 WHYPE above the 0\.05 reserve/)

  // 0.1 above the reserve on 0.1 HYPE: partial unwrap AND alert (0.1 + 0.1 < 0.3)
  logs.length = 0
  const d = setup({ hype: E('0.1'), whype: E('0.15') })
  d.relayer.checkGas()
  await until(() => d.relayer.stats().topUp.ok === 1)
  assert.deepEqual(unwraps(d.log.sent), [E('0.1')])
  assert.ok(logs.some((l) => l.startsWith('ALERT relayer: gas low')))
})

test('rate limit: one evaluation below the minimum per interval; checked again right after a send once it has passed', async (t) => {
  captureLogs(t)
  const { relayer, log, st } = setup({ hype: E('0.2'), whype: E('5') }, { topUpIntervalMs: 400 })
  relayer.checkGas()
  await until(() => relayer.stats().topUp.ok === 1)
  const t0 = Date.now()
  st.hype = E('0.1') // gas spent again
  // a user send (its post-send check) and direct checks within the interval: no second unwrap
  assert.ok((await relayer.vaultTransact(body())).hash)
  for (let i = 0; i < 5; i++) relayer.checkGas()
  await sleep(100)
  assert.equal(unwraps(log.sent).length, 1)
  assert.ok(Date.now() - t0 < 400)
  await sleep(400 - (Date.now() - t0) + 20)
  // after the interval: the check right after a send tops up again
  assert.ok((await relayer.vaultTransact(body())).hash)
  await until(() => relayer.stats().topUp.ok === 2)
  assert.deepEqual(unwraps(log.sent), [E('0.6'), E('0.7')])
  await relayer.idle()
})

test('shared sender: the unwrap waits in the normal lane of `serial`; nonces interleaved with user sends stay strictly increasing', async (t) => {
  captureLogs(t)
  const { relayer, log, st } = setup({ hype: E('0.2'), whype: E('5') })
  const s = await serve(relayer.handle)
  let release!: () => void
  st.gate = new Promise<void>((ok) => { release = ok })
  const a = relayer.vaultTransact(body()) // user tx A holds the queue in eth_sendRawTransaction
  await until(() => st.gate === null)
  relayer.checkGas()
  for (let i = 0; ; i++) {
    const m = await fetch(`${s.base}/v1/metrics`).then((x) => x.json() as any)
    if (m.queue.normal === 1) {
      assert.equal(m.queue.fast, 0)
      assert.equal(m.gas.lastTopUp.status, 'pending')
      break
    }
    assert.ok(i < 200, 'the unwrap is queued')
    await sleep(5)
  }
  const more = [relayer.vaultTransact(body()), relayer.vaultTransact(body())]
  release()
  await Promise.all([a, ...more])
  await until(() => relayer.stats().topUp.ok === 1)
  await relayer.idle()
  await s.close()
  const nonces = log.sent.map((x) => Number(x.nonce))
  assert.equal(log.sent.length, 4)
  assert.deepEqual(nonces, [0, 1, 2, 3], 'strictly increasing, no gap, no duplicate')
  assert.equal(new Set(nonces).size, nonces.length)
  assert.equal(log.sent[1].to, WHYPE, 'the unwrap went right after A (queued before the later user sends)')
  assert.equal(unwraps(log.sent).length, 1)
  assert.equal(relayer.stats().sender.sent, 4)
})

test('failure: a failing simulation sends nothing, is logged without user data and retried only after the interval; a revert is reported', async (t) => {
  const logs = captureLogs(t)
  const { relayer, log, st } = setup({ hype: E('0.2'), whype: E('5'), callFails: true }, { topUpIntervalMs: 300 })
  const s = await serve(relayer.handle)
  relayer.checkGas()
  await until(() => relayer.stats().topUp.failed === 1)
  assert.equal(log.sent.length, 0)
  const line = logs.find((l) => l.startsWith('gas top-up: unwrapping'))!
  assert.match(line, /^gas top-up: unwrapping 0\.6 WHYPE failed: .*execution reverted.*; next check in 0\.3 s$/)
  let m = await fetch(`${s.base}/v1/metrics`).then((x) => x.json() as any)
  assert.equal(m.gas.lastTopUp.status, 'failed')
  assert.equal(m.gas.lastTopUp.hash, null)
  assert.equal(m.gas.low, true)
  for (let i = 0; i < 5; i++) relayer.checkGas()
  await sleep(50)
  assert.equal(log.unwrapCalls, 1, 'no retry within the interval')

  // after the interval: simulation passes, the tx reverts on-chain
  st.callFails = false
  st.unwrapStatus = 'reverted'
  await sleep(300)
  relayer.checkGas()
  await until(() => relayer.stats().topUp.failed === 2)
  assert.equal(unwraps(log.sent).length, 1)
  m = await fetch(`${s.base}/v1/metrics`).then((x) => x.json() as any)
  assert.equal(m.gas.lastTopUp.status, 'reverted')
  assert.match(m.gas.lastTopUp.hash, /^0x[0-9a-f]{64}$/)
  assert.ok(logs.some((l) => /^gas top-up: the unwrap of 0\.6 WHYPE reverted on-chain \(tx 0x[0-9a-f]{64}\); next check in 0\.3 s$/.test(l)))
  await s.close()
})

test('/v1/metrics gas object and /health gasLow', async (t) => {
  captureLogs(t)
  // no WHYPE at all: stays low
  const { relayer } = setup({ hype: E('0.1'), whype: 0n })
  const s = await serve(relayer.handle)
  await relayer.start()
  await until(() => relayer.stats().topUp.alerts === 1)
  relayer.stop()
  let m = await fetch(`${s.base}/v1/metrics`).then((x) => x.json() as any)
  assert.deepEqual(Object.keys(m.gas).sort(), ['hype', 'lastTopUp', 'low', 'whype'])
  assert.deepEqual(m.gas, { hype: '0.1', whype: '0', lastTopUp: null, low: true })
  let h = await fetch(`${s.base}/health`).then((x) => x.json() as any)
  assert.equal(h.gasLow, true)
  assert.equal((await fetch(`${s.base}/v1/info`).then((x) => x.json() as any)).gasLow, true)

  // with WHYPE to unwrap the top-up runs and low clears
  const r2 = setup({ hype: E('0.1'), whype: E('2') })
  const s2 = await serve(r2.relayer.handle)
  await r2.relayer.start()
  await until(() => r2.relayer.stats().topUp.ok === 1)
  r2.relayer.stop()
  m = await fetch(`${s2.base}/v1/metrics`).then((x) => x.json() as any)
  assert.equal(m.gas.low, false)
  assert.equal(m.gas.hype, '0.8')
  assert.equal(m.gas.whype, '1.3')
  assert.deepEqual(Object.keys(m.gas.lastTopUp).sort(), ['amount', 'at', 'hash', 'status'])
  assert.equal(m.gas.lastTopUp.amount, '0.7')
  assert.equal(m.gas.lastTopUp.status, 'success')
  assert.ok(Number.isFinite(Date.parse(m.gas.lastTopUp.at)))
  h = await fetch(`${s2.base}/health`).then((x) => x.json() as any)
  assert.equal(h.gasLow, false)
  await s.close()
  await s2.close()
})

test('RELAYER_MIN_GAS_HYPE=0 turns the top-up off', async () => {
  const { relayer, log } = setup({ hype: E('0.01'), whype: E('5') }, {}, { RELAYER_MIN_GAS_HYPE: '0' })
  const s = await serve(relayer.handle)
  await relayer.start()
  relayer.checkGas()
  await sleep(50)
  relayer.stop()
  assert.equal(log.sent.length, 0)
  assert.equal(log.balanceOf, 0)
  assert.equal((await fetch(`${s.base}/health`).then((x) => x.json() as any)).gasLow, false)
  assert.equal((await fetch(`${s.base}/v1/metrics`).then((x) => x.json() as any)).gas.low, false)
  await s.close()
})
