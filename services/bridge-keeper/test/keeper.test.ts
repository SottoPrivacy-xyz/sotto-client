import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, keccak256, parseAbi, toHex, type Address, type Hex } from 'viem'
import {
  SottoKeys, planFunding, planReturn, signForward, keeperOutJob, keeperInJob, RELAY, aliasIdOf,
  type BridgeOut, type BridgeIn, type CheckedQuote, type PlannedTransfer,
} from '@sotto/client'
import { Keeper, DEFAULT_CONFIG, DryRunSkip, safeErr, type ChainOps } from '../src/keeper'

const keys = new SottoKeys(new TextEncoder().encode('keeper-test'.padEnd(32, '_')))
const a = (n: number) => ('0x' + n.toString(16).padStart(40, '0')) as Address
const ends = { elysiumBridge: a(0xe1), elysiumCodeHash: keccak256('0x01'), hyperBridge: a(0x41), hyperCodeHash: keccak256('0x02') }
const ALIAS = aliasIdOf(a(0xa11a5))
const NOW = 1_800_000_000

/** In-memory chain: balances per (token, holder), records calls, mimics the contract's rules loosely */
class FakeChain implements ChainOps {
  balances = new Map<string, bigint>()
  calls: string[] = []
  forwardedSet = new Set<string>()
  constructor(public chainId: number, public bridge: Address, public codeHash: Hex) {}
  key = (t: Address, h: Address) => `${t.toLowerCase()}:${h.toLowerCase()}`
  set(t: Address, h: Address, v: bigint) { this.balances.set(this.key(t, h), v) }
  async balanceOf(t: Address, h: Address) { return this.balances.get(this.key(t, h)) ?? 0n }
  async isTarget(t: Address) { return t.toLowerCase() === RELAY.depository }
  async isForwarded(f: Address) { return this.forwardedSet.has(f.toLowerCase()) }
  async forward(o: BridgeOut) {
    const fwd = [...this.balances.keys()].find((k) => k.startsWith(o.token.toLowerCase()) && (this.balances.get(k) ?? 0n) >= o.amount + o.keeperFee)!
    this.balances.set(fwd, (this.balances.get(fwd) ?? 0n) - o.amount - o.keeperFee)
    this.forwardedSet.add(fwd.split(':')[1])
    this.calls.push('forward')
    return '0x01' as Hex
  }
  async refund(o: BridgeOut) { this.drain(o.token); this.calls.push('refund'); return '0x02' as Hex }
  async complete(i: BridgeIn) { this.drain(i.token); this.calls.push('complete'); return '0x03' as Hex }
  async rescueIn(i: BridgeIn) { this.drain(i.token); this.calls.push('rescueIn'); return '0x04' as Hex }
  private drain(token: Address) { for (const k of this.balances.keys()) if (k.startsWith(token.toLowerCase())) this.balances.set(k, 0n) }
}

function quoteFor(t: PlannedTransfer): CheckedQuote {
  const data = encodeFunctionData({
    abi: parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']),
    args: [t.outAddress, t.out.token, t.out.amount, keccak256(toHex('order'))],
  })
  return { target: RELAY.depository, data, requestId: keccak256(toHex('req')), orderId: keccak256(toHex('order')), minOut: 0n, expectedOut: 0n }
}

async function setup(relay: { status: string; refundFailReason?: string } | null = { status: 'pending' }) {
  const ely = new FakeChain(99901, ends.elysiumBridge, ends.elysiumCodeHash)
  const hyp = new FakeChain(999, ends.hyperBridge, ends.hyperCodeHash)
  const events: string[] = []
  const state = { relay }
  const keeper = new Keeper([ely, hyp], async () => state.relay, DEFAULT_CONFIG, (e) => events.push(e))
  const t = planFunding(keys, 1, ends, { amount: 100_000_000n, aliasId: ALIAS, minArrival: 95_000_000n, now: NOW })
  const q = quoteFor(t)
  const sig = await signForward(t.keys.signer, ends.elysiumBridge, 99901, t.outAddress, q.target, q.data)
  return { ely, hyp, keeper, t, q, sig, events, state }
}

const json = (x: unknown) => JSON.parse(JSON.stringify(x))

test('funding: waits for money and notBefore, forwards, then completes on HyperEVM', async () => {
  const { ely, hyp, keeper, t, q, sig, state } = await setup()
  const r = await keeper.submit(json(keeperOutJob(t, q, sig, NOW + 60)), NOW)
  assert.equal(r.id, t.outAddress)
  assert.equal(r.state, 'waiting')
  await keeper.submit(json(keeperInJob(t)), NOW)

  await keeper.tick(NOW + 1)
  assert.deepEqual(ely.calls, [], 'not funded yet')
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  await keeper.tick(NOW + 30)
  assert.deepEqual(ely.calls, [], 'random delay (notBefore) not reached')
  await keeper.tick(NOW + 61)
  assert.deepEqual(ely.calls, ['forward'])
  assert.equal(keeper.status(t.outAddress)?.state, 'forwarded')

  hyp.set(t.in.token, t.inAddress, 99_800_000n) // Relay solver paid the In address
  await keeper.tick(NOW + 90)
  assert.deepEqual(hyp.calls, ['complete'])
  assert.equal(keeper.status(t.inAddress)?.state, 'done')
  state.relay = { status: 'success' }
  await keeper.tick(NOW + 100)
  assert.equal(keeper.status(t.outAddress)?.state, 'done')
})

test('expired without forwarding: refunds into the note', async () => {
  const { ely, keeper, t, q, sig, events } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig, NOW + 5000)), NOW) // delay past the deadline
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  await keeper.tick(NOW + 1300)
  assert.deepEqual(ely.calls, ['refund'])
  assert.ok(events.includes('refund.expired'))
})

test('Relay refund comes back to the Out forwarder and is shielded again', async () => {
  const { ely, keeper, t, q, sig, state } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  await keeper.tick(NOW + 1)
  state.relay = { status: 'refund' }
  await keeper.tick(NOW + 60)
  assert.equal(keeper.status(t.outAddress)?.state, 'refunding')
  ely.set(t.out.token, t.outAddress, 99_900_000n)
  await keeper.tick(NOW + 120)
  assert.deepEqual(ely.calls, ['forward', 'refund'])
  assert.equal(keeper.status(t.outAddress)?.state, 'done')
})

test('stuck at Relay (failure + refundFailReason): waits, then refunds what the ERC-1271 withdrawal brings back', async () => {
  const { ely, keeper, t, q, sig, state, events } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  await keeper.tick(NOW + 1)
  state.relay = { status: 'failure', refundFailReason: 'AMOUNT_TOO_LOW_TO_REFUND' }
  await keeper.tick(NOW + 60)
  assert.equal(keeper.status(t.outAddress)?.state, 'failed')
  await keeper.tick(NOW + 3600)
  assert.deepEqual(ely.calls, ['forward'], 'nothing to do until the withdrawal lands')
  ely.set(t.out.token, t.outAddress, 99_000_000n) // the wallet withdrew it via Relay, recipient = the forwarder
  await keeper.tick(NOW + 7200)
  assert.deepEqual(ely.calls, ['forward', 'refund'])
  assert.equal(keeper.status(t.outAddress)?.state, 'done')
  assert.ok(events.includes('refund.withdrawn'))
})

test('a call that keeps failing (a reverting refund) backs off instead of being re-sent every tick', async () => {
  const { ely, keeper, t, q, sig, events } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  await keeper.tick(NOW + 1)
  assert.equal(keeper.status(t.outAddress)?.state, 'forwarded')
  ely.set(t.out.token, t.outAddress, 99_900_000n) // money back on the Out forwarder, but the refund reverts
  let attempts = 0
  ely.refund = async () => { attempts++; throw new Error('The contract function "refund" reverted') }
  for (let s = 2; s <= 300; s++) await keeper.tick(NOW + s) // one tick per second for ~5 min
  assert.ok(attempts >= 5 && attempts <= 10, `refund attempted ${attempts} times in 300 s (exponential backoff)`)
  assert.equal(events.filter((e) => e.startsWith('error.out')).length, attempts)
  // capped: still retried every maxRetryDelay, and a success clears the backoff
  ely.refund = async () => { ely.set(t.out.token, t.outAddress, 0n); ely.calls.push('refund'); return '0x02' as Hex }
  for (let s = 301; s <= 301 + DEFAULT_CONFIG.maxRetryDelay; s += 10) await keeper.tick(NOW + s)
  assert.deepEqual(ely.calls, ['forward', 'refund'])
  const job = keeper.jobs.get(t.outAddress.toLowerCase())!
  assert.equal(job.errors, undefined)
  assert.equal(job.retryAt, undefined)
})

test('dry run: a simulated-only call leaves the job in its state (no pretend forward, no refund loop after it)', async () => {
  const { ely, keeper, t, q, sig, events } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  let dry = 0
  ely.forward = async () => { dry++; throw new DryRunSkip('forward') }
  for (let s = 1; s <= 60; s++) await keeper.tick(NOW + s)
  assert.equal(keeper.status(t.outAddress)?.state, 'waiting')
  assert.ok(dry >= 3 && dry <= 7, `forward simulated ${dry} times in 60 s`)
  assert.deepEqual(ely.calls, [])
  assert.ok(!events.some((e) => e.startsWith('error.') || e === 'forward'), events.join(','))
})

test('return: late arrival goes to the fallback, nothing before minAmount', async () => {
  const { ely, keeper } = await setup()
  const r = planReturn(keys, 2, ends, { amount: 50_000_000n, aliasId: ALIAS, aliasFallback: a(0xa1), minArrival: 48_000_000n, now: NOW })
  await keeper.submit(json(keeperInJob(r)), NOW)
  ely.set(r.in.token, r.inAddress, 1_000_000n)
  await keeper.tick(NOW + 10)
  assert.deepEqual(ely.calls, [], 'below minAmount')
  await keeper.tick(NOW + 7201)
  assert.deepEqual(ely.calls, ['rescueIn'])
})

test('refuses jobs it could not execute or that are tampered with', async () => {
  const { keeper, t, q, sig } = await setup()
  const job = json(keeperOutJob(t, q, sig))
  await assert.rejects(keeper.submit({ ...job, data: q.data.replace(/.$/, '0') }, NOW), /one-time signer/)
  await assert.rejects(keeper.submit({ ...job, target: a(0xbad) }, NOW), /one-time signer|target/)
  await assert.rejects(keeper.submit({ ...job, sinkData: '0x00' }, NOW), /sinkHash/)
  await assert.rejects(keeper.submit({ ...job, out: { ...job.out, chainId: '1' } }, NOW), /unsupported chain/)
  await assert.rejects(keeper.submit(job, NOW + 99_999), /expired/)
  const strict = new Keeper([new FakeChain(99901, ends.elysiumBridge, ends.elysiumCodeHash)], async () => null,
    { ...DEFAULT_CONFIG, minKeeperFee: { [t.out.token.toLowerCase()]: 10n ** 9n } })
  await assert.rejects(strict.submit(job, NOW), /keeper fee too low/)
  // same job twice is idempotent
  assert.equal((await keeper.submit(job, NOW)).state, 'waiting')
  assert.equal((await keeper.submit(job, NOW)).state, 'waiting')
  assert.equal(keeper.jobs.size, 1)
})

test('persistence round-trip and log hygiene', async () => {
  const { keeper, t, q, sig, events } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  const rows = json(keeper.toJSON())
  const k2 = new Keeper([], async () => null)
  k2.load(rows)
  assert.equal(k2.status(t.outAddress)?.state, 'waiting')
  assert.ok(events.every((e) => !/0x[0-9a-f]{6,}/i.test(e)), 'no addresses or hashes in logs')
  assert.equal(safeErr(new Error(`execution reverted at ${t.outAddress} data 0xdeadbeefcafe\nmore`)), 'execution reverted at 0x… data 0x…')
})

// ------------------------------------------------------------------ status booleans, tombstones, minimal persistence

const PARAMS = ['out', 'in', 'sinkData', 'target', 'data', 'signature', 'relayRequestId', 'notBefore']

test('status of an Out job: funded, forwarded, then done through Relay success (not refunded); In: arrived, completed', async () => {
  const { ely, hyp, keeper, t, q, sig, state } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig, NOW + 60)), NOW)
  await keeper.submit(json(keeperInJob(t)), NOW)
  assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'waiting', funded: false, forwarded: false, refunded: false })
  assert.deepEqual(keeper.status(t.inAddress), { id: t.inAddress, state: 'waiting', arrived: false, completed: false, rescued: false })
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  await keeper.tick(NOW + 30) // before notBefore: seen, not forwarded
  assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'waiting', funded: true, forwarded: false, refunded: false })
  await keeper.tick(NOW + 61)
  assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'forwarded', funded: true, forwarded: true, refunded: false })
  hyp.set(t.in.token, t.inAddress, 99_800_000n)
  state.relay = { status: 'success' }
  await keeper.tick(NOW + 90)
  assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'done', funded: true, forwarded: true, refunded: false })
  assert.deepEqual(keeper.status(t.inAddress), { id: t.inAddress, state: 'done', arrived: true, completed: true, rescued: false })
})

test('status: an In job whose completion fails still reports arrived; forwarded on submit reports funded + forwarded', async () => {
  const { ely, hyp, keeper, t, q, sig } = await setup()
  hyp.set(t.in.token, t.inAddress, 99_800_000n)
  hyp.complete = async () => { throw new Error('reverted') }
  await keeper.submit(json(keeperInJob(t)), NOW)
  await keeper.tick(NOW + 1)
  assert.deepEqual(keeper.status(t.inAddress), { id: t.inAddress, state: 'waiting', arrived: true, completed: false, rescued: false })
  ely.forwardedSet.add(t.outAddress.toLowerCase())
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'forwarded', funded: true, forwarded: true, refunded: false })
})

test('status: refunded for an expired job, a Relay refund and a withdrawal after a Relay failure', async () => {
  { // expired without forwarding
    const { ely, keeper, t, q, sig } = await setup()
    await keeper.submit(json(keeperOutJob(t, q, sig, NOW + 5000)), NOW)
    ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
    await keeper.tick(NOW + 1300)
    assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'done', funded: true, forwarded: false, refunded: true })
  }
  { // Relay refund
    const { ely, keeper, t, q, sig, state } = await setup()
    await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
    ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
    await keeper.tick(NOW + 1)
    state.relay = { status: 'refund' }
    await keeper.tick(NOW + 60)
    assert.equal(keeper.status(t.outAddress)?.state, 'refunding')
    ely.set(t.out.token, t.outAddress, 99_900_000n)
    await keeper.tick(NOW + 120)
    assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'done', funded: true, forwarded: true, refunded: true })
  }
  { // stuck at Relay, withdrawn by the wallet, refunded by the keeper
    const { ely, keeper, t, q, sig, state } = await setup()
    await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
    ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
    await keeper.tick(NOW + 1)
    state.relay = { status: 'failure', refundFailReason: 'AMOUNT_TOO_LOW_TO_REFUND' }
    await keeper.tick(NOW + 60)
    assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'failed', funded: true, forwarded: true, refunded: false })
    ely.set(t.out.token, t.outAddress, 99_000_000n)
    await keeper.tick(NOW + 7200)
    assert.deepEqual(keeper.status(t.outAddress), { id: t.outAddress, state: 'done', funded: true, forwarded: true, refunded: true })
  }
})

test('status: late arrival rescued to the fallback', async () => {
  const { ely, keeper } = await setup()
  const r = planReturn(keys, 2, ends, { amount: 50_000_000n, aliasId: ALIAS, aliasFallback: a(0xa1), minArrival: 48_000_000n, now: NOW })
  await keeper.submit(json(keeperInJob(r)), NOW)
  ely.set(r.in.token, r.inAddress, 1_000_000n)
  await keeper.tick(NOW + 7201)
  assert.deepEqual(keeper.status(r.inAddress), { id: r.inAddress, state: 'done', arrived: false, completed: false, rescued: true })
})

test('a finished job drops its parameters at once; the tombstone answers status / re-submission and ages out', async () => {
  const { ely, keeper, t, q, sig } = await setup()
  const job = json(keeperOutJob(t, q, sig, NOW + 5000))
  await keeper.submit(job, NOW)
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  await keeper.tick(NOW + 1300) // expired -> refund -> done
  assert.equal(keeper.jobs.size, 0, 'no parameters left')
  const tomb = keeper.done.get(t.outAddress.toLowerCase())!
  assert.deepEqual(Object.keys(tomb).sort(), ['forwarded', 'funded', 'id', 'kind', 'refunded', 'state', 'touched'])
  assert.ok(PARAMS.every((k) => !(k in tomb)))
  assert.deepEqual(keeper.toJSON(), [], 'tombstones are never persisted')
  // re-submitting the same job is answered from the tombstone, not re-created
  assert.deepEqual(await keeper.submit(job, NOW + 1301), { id: t.outAddress, state: 'done' })
  assert.equal(keeper.jobs.size, 0)
  // ticks leave it alone until dropAfter, then it is gone
  await keeper.tick(NOW + 1300 + DEFAULT_CONFIG.dropAfter)
  assert.equal(keeper.status(t.outAddress)?.state, 'done')
  await keeper.tick(NOW + 1301 + DEFAULT_CONFIG.dropAfter)
  assert.equal(keeper.status(t.outAddress), null)
  assert.deepEqual(ely.calls, ['refund'])
})

test('persistence: only unfinished jobs, only the fields their next steps use, no transient fields', async () => {
  const { ely, hyp, keeper, t, q, sig, state } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  await keeper.submit(json(keeperInJob(t)), NOW)
  let rows = json(keeper.toJSON()) as any[]
  const waitingOut = rows.find((r) => r.kind === 'out')
  assert.deepEqual(Object.keys(waitingOut).sort(), ['data', 'id', 'kind', 'notBefore', 'out', 'relayRequestId', 'signature', 'sinkData', 'state', 'target', 'touched'])
  assert.deepEqual(Object.keys(rows.find((r) => r.kind === 'in')).sort(), ['id', 'in', 'kind', 'sinkData', 'state', 'touched'])

  // forwarded: the signed call is no longer needed; a failing In completion: errors / retryAt stay in memory only
  ely.set(t.out.token, t.outAddress, t.out.amount + t.out.keeperFee)
  hyp.set(t.in.token, t.inAddress, 99_800_000n)
  hyp.complete = async () => { throw new Error('reverted') }
  await keeper.tick(NOW + 1)
  assert.ok(keeper.jobs.get(t.inAddress.toLowerCase())!.errors)
  rows = json(keeper.toJSON())
  assert.deepEqual(Object.keys(rows.find((r) => r.kind === 'out')).sort(), ['id', 'kind', 'out', 'relayRequestId', 'sinkData', 'state', 'touched'])
  assert.ok(rows.every((r) => !('errors' in r) && !('retryAt' in r) && !('arrived' in r) && !('funded' in r)))

  // reloaded: the observations follow from the state
  const k2 = new Keeper([ely, hyp], async () => state.relay)
  k2.load(rows)
  assert.deepEqual(k2.status(t.outAddress), { id: t.outAddress, state: 'forwarded', funded: true, forwarded: true, refunded: false })
  state.relay = { status: 'failure', refundFailReason: 'X' }
  await k2.tick(NOW + 60)
  const failed = (json(k2.toJSON()) as any[]).find((r) => r.kind === 'out')
  assert.deepEqual(Object.keys(failed).sort(), ['id', 'kind', 'out', 'sinkData', 'state', 'touched'], 'failed: no Relay id')

  // finished jobs vanish from the file
  hyp.complete = async () => { hyp.calls.push('complete'); return '0x03' as Hex }
  await keeper.tick(NOW + 100)
  assert.equal(keeper.status(t.inAddress)?.state, 'done')
  assert.ok(!(json(keeper.toJSON()) as any[]).some((r) => r.kind === 'in'))
})

test('load ignores finished jobs and transient fields from an old plaintext file', async () => {
  const { keeper, t, q, sig } = await setup()
  await keeper.submit(json(keeperOutJob(t, q, sig)), NOW)
  await keeper.submit(json(keeperInJob(t)), NOW)
  const old = (json(keeper.toJSON()) as any[]).map((r) => (r.kind === 'in' ? { ...r, state: 'done' } : { ...r, errors: 3, retryAt: NOW + 99 }))
  const k2 = new Keeper([], async () => null)
  k2.load(old)
  assert.equal(k2.jobs.size, 1)
  const j = k2.jobs.get(t.outAddress.toLowerCase())!
  assert.equal(j.errors, undefined)
  assert.equal(j.retryAt, undefined)
  assert.equal(k2.status(t.inAddress), null)
})
