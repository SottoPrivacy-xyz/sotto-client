/**
 * The extension's side of third-party sites: src/background/dapps.ts (phishing list, token facts, Activity) and the content
 * script's answer when the worker goes away in the middle of a payment.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, type Address } from 'viem'
import type { DappSpend } from '@sotto/wallet-core/connect'
import { Keyring } from '@sotto/wallet-core/keyring'
import { generateMnemonic } from '@sotto/client'
import { MemoryKV } from '../src/background/storage'
import { Approvals } from '../src/background/approvals'
import { activityView, addActivity, dappBook, dappsBackend, type DappsDeps } from '../src/background/dapps'
import { emptyLists } from '../src/background/security'
import { ELYSIUM } from '../src/shared/networks'
import { BOB, FEES, U, W, err, leaves, setup } from '../../../packages/wallet-core/test/dappVault'
import { MEME, USDC as MOCK_USDC, WHYPE } from '../../../packages/client/test/mockVault'

const SHOP = 'https://shop.example'
const FAKE = getAddress(`0x${'11'.repeat(20)}`)
const USDC = getAddress(String(ELYSIUM.private!.deployment!.USDC))

const make = (o: Partial<DappsDeps> = {}) => {
  const reads: string[] = []
  const d = dappsBackend({
    lists: async () => ({ ...emptyLists(), blocked: new Set(['phish.example']), loadedAt: 1 }),
    network: (id) => (id === ELYSIUM.chainId ? ELYSIUM : undefined),
    erc20: async (_c, t) => { reads.push(t); return { symbol: 'USDC', decimals: 6 } },
    address: () => ({ address: 'sotto1x', link: 'sotto:sotto1x' }), seesAccount: () => false, book: () => ({ list: () => [], save: async () => {} }), ...o,
  })
  return { d, reads }
}

test('phishing list: the domain and its subdomains; a lookalike or an unknown site is not blocked (the window warns)', async () => {
  const { d } = make()
  for (const o of ['https://phish.example', 'https://pay.phish.example', 'https://phish.example:8443']) assert.equal(await d.blocked(o), true, o)
  for (const o of [SHOP, 'https://sotto-privacy.example', 'https://notphish.example']) assert.equal(await d.blocked(o), false, o)
})

test('a token is verified by address only; the contract is asked for others, and a failure is not remembered', async () => {
  const { d, reads } = make()
  assert.deepEqual(await d.token(ELYSIUM.chainId, USDC), { symbol: 'USDC', decimals: 6, verified: true })
  assert.deepEqual(await d.token(ELYSIUM.chainId, USDC.toLowerCase() as Address), { symbol: 'USDC', decimals: 6, verified: true })
  assert.deepEqual(reads, [])
  assert.deepEqual(await d.token(ELYSIUM.chainId, FAKE), { symbol: 'USDC', decimals: 6, verified: false })
  // a network a site added has no known tokens, not even at our addresses
  assert.equal((await d.token(4242, USDC)).verified, false)
  assert.ok(d.knownSymbols(ELYSIUM.chainId).includes('USDC') && d.knownSymbols(ELYSIUM.chainId).includes('HYPE'))
  let fail = true
  const x = make({ erc20: async () => { if (fail) throw new Error('rpc'); return { symbol: 'A', decimals: 9 } } })
  await assert.rejects(() => x.d.token(ELYSIUM.chainId, FAKE))
  fail = false
  assert.equal((await x.d.token(ELYSIUM.chainId, FAKE)).decimals, 9)
})

// ------------------------------------------------------------------ the record of a spend, in the encrypted Activity

const kdf = { N: 2 ** 10, r: 8, p: 1 } // fast scrypt for tests
const spend = (o: Partial<DappSpend> = {}): DappSpend => ({
  id: 'a', at: 5, origin: SHOP, what: 'payment', chainId: 1, amount: '5 USDC', key: 'payment|shop.example|1|bob|usdc|5', status: 'pending', txs: [{ nullifiers: ['0xfeed01'], commitments: ['0xfeed02'] }], ...o,
})

test('record: encrypted on disk before save() resolves, there after a restart and an unlock, finished in place', async () => {
  const kv = new MemoryKV()
  const ring = new Keyring(kv, { kdf })
  await ring.create(generateMnemonic(), 'correct horse battery')
  await dappBook(ring).save(spend())
  assert.doesNotMatch(JSON.stringify([...kv.data]), /shop\.example|feed01|USDC/)
  const again = new Keyring(kv, { kdf })
  assert.throws(() => dappBook(again).list(), /locked/)
  await again.unlock('correct horse battery')
  const book = dappBook(again)
  assert.deepEqual(book.list(), [{ ...spend(), mine: true }])
  const item = () => activityView(again.state)[0] as any
  assert.deepEqual({ ...item(), detail: '' }, { at: 5, kind: 'send', title: 'Payment on shop.example', detail: '', amount: '-5 USDC', status: 'pending', private: true, account: 0 })
  assert.match(item().detail, /^Outcome not known yet: it may still go through\. Check your private balance$/)
  await book.save(spend({ status: 'confirmed', hash: '0x1' }))
  assert.deepEqual([again.state.activity!.length, item().status, item().hash, item().detail], [1, 'confirmed', '0x1', undefined])
  assert.equal((activityView(again.state)[0] as any).dapp, undefined, 'the fingerprints do not go to the page')
})

test('record: it stays with the account that paid and with its wallet; a locked wallet fails the save', async () => {
  const ring = new Keyring(new MemoryKV(), { kdf })
  await ring.create(generateMnemonic(), 'correct horse battery')
  const first = dappBook(ring)
  await first.save(spend())
  await ring.addAccount('two')
  // the payment that was running finishes after the switch
  await first.save(spend({ status: 'confirmed' }))
  assert.equal((ring.state.activity as any[])[0].account, 0)
  assert.deepEqual(activityView(ring.state), [])
  // the other account sees that it happened (a repeat is pointed out), but cannot look it up
  assert.deepEqual(dappBook(ring).list().map((x) => [x.id, x.mine]), [['a', false]])
  ring.lock()
  await assert.rejects(() => first.save(spend({ status: 'failed' })), /locked/)
})

test('record: an open one is not pushed out by later activity', async () => {
  const ring = new Keyring(new MemoryKV(), { kdf })
  await ring.create(generateMnemonic(), 'correct horse battery')
  await dappBook(ring).save(spend())
  await dappBook(ring).save(spend({ id: 'b', status: 'confirmed' }))
  for (let i = 0; i < 250; i++) ring.state.activity = addActivity(ring.state.activity, { at: i, kind: 'send', title: 'x', status: 'confirmed', account: 0 })
  assert.equal(ring.state.activity!.length, 201)
  assert.deepEqual(dappBook(ring).list().map((x) => x.id), ['a'])
})

// ------------------------------------------------------------------ windows of a page that is gone

test('approval windows: the page goes away -> its window closes and the request fails; two that wait for one unlock are two', async () => {
  const closed: number[] = []
  let n = 0
  const a = new Approvals({ open: async () => ++n, close: async (w) => { closed.push(w) } }, async () => ({}))
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.code)
  const page = new AbortController()
  const one = code(a.request(SHOP, 'dappConnect', {}, page.signal))
  const other = a.request('https://b.example', 'dappConnect', {})
  await new Promise((r) => setTimeout(r, 1))
  page.abort()
  assert.equal(await one, 4001)
  assert.deepEqual([closed, a.list().length], [[1], 1])
  a.resolve(a.list()[0].id, true)
  assert.equal(await other, true)
  // the window is still being opened when the page goes: it closes as soon as it is there
  let opened!: (w: number) => void
  const slow = new Approvals({ open: () => new Promise<number>((r) => { opened = r }), close: async (w) => { closed.push(w) } }, async () => ({}))
  const early = new AbortController()
  const p = code(slow.request(SHOP, 'dappConnect', {}, early.signal))
  early.abort()
  assert.equal(await p, 4001)
  opened(77)
  await new Promise((r) => setTimeout(r, 1))
  assert.equal(closed.at(-1), 77)
  // two tabs, one unlock window
  const [t1, t2] = [new AbortController(), new AbortController()]
  const w1 = code(a.request(SHOP, 'unlock', {}, t1.signal))
  const w2 = code(a.request(SHOP, 'unlock', {}, t2.signal))
  assert.equal(a.list().length, 1)
  t1.abort()
  assert.equal(await w1, 4001)
  assert.equal(a.list().length, 1)
  a.unlocked()
  assert.equal(await w2, 'ok')
  t2.abort() // nothing left to do
})

/** the dApp tier over the real wallet with the real approvals; the windows are opened by hand */
async function tier() {
  const x = setup({ notes: [{ amount: 500n * U, token: MOCK_USDC }, { amount: 100n * W, token: WHYPE }], env: { fees: FEES } })
  await x.req('sotto_connect')
  let open = () => {}
  let closed = 0
  const a = new Approvals({ open: () => new Promise<number>((ok) => { open = () => ok(1) }), close: async () => { closed++ } }, async () => ({}))
  x.b.approve = ((...p: Parameters<Approvals['request']>) => a.request(...p)) as any
  const ask = async (what: 'swap' | 'payment', gone?: AbortSignal) => {
    const p = { token: 'USDC', to: BOB, amount: String(100n * U) }
    const q = what === 'swap' && (await x.req('sotto_quote', { tokenIn: 'USDC', tokenOut: MEME, amountIn: p.amount }))
    const end = x.c.handle(SHOP, q ? { method: 'sotto_swap', params: { quoteId: q.quoteId } } : { method: 'sotto_requestPayment', params: p }, gone)
    end.catch(() => {})
    while (!a.list().length) await new Promise((r) => setTimeout(r, 1))
    return { end, p: a.list()[0] }
  }
  return { x, a, ask, open: () => open(), closed: () => closed }
}
const tick = () => new Promise((r) => setTimeout(r, 20))

test('payment and swap windows: the wallet works only once the window is open, Confirm is refused until then, and what was shown is what runs', async () => {
  for (const what of ['payment', 'swap'] as const) {
    const { x, a, ask, open } = await tier()
    let go!: () => void
    let previews = 0
    const held = new Promise<void>((r) => { go = r })
    const preview = x.a.spendPreview.bind(x.a)
    x.a.spendPreview = async (...v: unknown[]) => { previews++; await held; return preview(...v) }
    const { end, p } = await ask(what)
    await tick()
    assert.equal(previews, 0, `${what}: nothing before the window is open`)
    open()
    await tick()
    assert.equal(previews, 1)
    assert.deepEqual([p.loading, 'fee' in (p.payload as any), 'pay' in (p.payload as any)], [true, false, false])
    assert.throws(() => a.resolve(p.id, true), /still preparing/)
    assert.equal(x.env.submitted.length, 0)
    go()
    await p.ready
    const shown = structuredClone(p.payload) as any
    assert.deepEqual([p.loading, shown.blocked, shown.fee.symbol], [false, undefined, 'WHYPE'])
    a.resolve(p.id, true)
    assert.equal(((await end) as any).status, 'included')
    assert.equal(x.env.submitted.length, 1)
    if (what === 'swap') {
      assert.equal(shown.pay, String(Number(leaves(x.env.submitted[0])) / 1e6))
      assert.equal(x.floors.length > 0 && x.floors.every((f) => f >= BigInt(Math.round(Number(shown.atLeast) * 1e18))), true)
    }
  }
})

test('payment and swap windows: the page or the user ends the request at once while the wallet still works; the late numbers do nothing', async () => {
  for (const what of ['payment', 'swap'] as const) {
    for (const how of ['page', 'window', 'page, before the window is there'] as const) {
      const { x, a, ask, open, closed } = await tier()
      let go!: () => void
      let previews = 0
      const held = new Promise<void>((r) => { go = r })
      const preview = x.a.spendPreview.bind(x.a)
      x.a.spendPreview = async (...v: unknown[]) => { previews++; await held; return preview(...v) }
      const page = new AbortController()
      const { end, p } = await ask(what, page.signal)
      if (how !== 'page, before the window is there') open()
      await tick()
      const quotes = x.quoted.length
      if (how === 'window') a.windowClosed(1)
      else page.abort()
      assert.equal((await err(end)).code, 4001)
      assert.equal((await err(x.req('sotto_swap', { quoteId: 'none' }))).data.reason, 'QUOTE_EXPIRED', 'the place is free')
      open()
      go()
      await tick()
      assert.deepEqual([previews, x.quoted.length - quotes, a.list().length, closed(), x.env.submitted.length], [how.startsWith('page, before') ? 0 : 1, 0, 0, 1, 0], `${what}: ${how}`)
      assert.throws(() => a.resolve(p.id, true), /still preparing|no longer|unknown/)
    }
  }
})

test('content script: the worker goes away -> every site hears 5004 for what can move money, never "please retry"', async () => {
  const g = globalThis as any
  const run = async (url: string, method: string) => {
    const toPage: any[] = []
    let onMessage!: (e: any) => void
    let gone = () => {}
    let dead = false
    g.location = new URL(url)
    g.window = { postMessage: (m: any) => toPage.push(m), addEventListener: (_t: string, fn: any) => { onMessage = fn } }
    g.chrome = {
      runtime: {
        id: undefined, // no automatic reconnect in this test
        connect: () => {
          if (dead) throw new Error('Extension context invalidated.')
          return { postMessage() {}, onMessage: { addListener() {} }, onDisconnect: { addListener: (fn: any) => { gone = fn } } }
        },
      },
    }
    await import(`../src/content/content?${encodeURIComponent(url + method)}`)
    const ask = (id: number, m: string) => onMessage({ source: g.window, data: { channel: 'wx-provider/v1', dir: 'req', id, method: m } })
    ask(1, method)
    gone()
    dead = true // the extension was reloaded: the next request never leaves the page
    ask(2, method)
    return [1, 2].map((id) => toPage.find((m) => m.id === id).error)
  }
  try {
    const retry = { code: 4900, message: 'Wallet disconnected, please retry' }
    for (const site of [SHOP, 'https://sottoprivacy.xyz', 'http://localhost:5173']) {
      for (const m of ['sotto_requestPayment', 'sotto_swap', 'sotto_submitPrepared', 'sotto_ticket', 'sotto_hyperEvmSend', 'sotto_perpsFund', 'sotto_perpsOrder']) {
        const [e, later] = await run(site, m)
        assert.deepEqual([e.code, e.data], [5004, { reason: 'OUTCOME_UNKNOWN', sent: 'unknown' }], `${site} ${m}`)
        assert.doesNotMatch(e.message, /retry/)
        assert.equal(later.data.sent, false)
      }
      for (const m of ['eth_chainId', 'sotto_quote', 'sotto_connect']) assert.deepEqual((await run(site, m))[0], retry)
    }
  } finally {
    delete g.window
    delete g.location
    delete g.chrome
  }
})
