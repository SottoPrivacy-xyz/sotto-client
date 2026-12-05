/**
 * Final mainnet run 2026-12-02: a quick "sell all" kept on the device (6d16a07: ready quick swaps survive a restart)
 * was taken back after a restart although a buy of the same token had landed since: the position check compared the
 * kept proof's position with the wallet's LOCAL notes, and the leaves synced since the restart were not decrypted yet
 * (sync() downloads, the scan runs on the next notes() call). The click sold only the old position (on chain: a "sell
 * all" of 632,000 of a 1,263,680 position, and before that one of 1,650 of 634,342), and the remainder was then
 * recorded as a rounding leftover, so the next "sell all" was refused as LEFTOVER_ONLY.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Address } from 'viem'
import { MemoryStore, Note, SottoKeys, assetOf, type Route } from '../src'
import { mockVault, seed, WHYPE, MEME, E18, LAUNCHPAD } from './mockVault'

const until = async (f: () => boolean, n = 400) => {
  for (let i = 0; i < n && !f(); i++) await new Promise((r) => setTimeout(r, 2))
}
const hex32 = (x: bigint) => `0x${x.toString(16).padStart(64, '0')}` as `0x${string}`

test('quick sell kept across a restart is not used when a buy landed since (leaves synced but not decrypted yet)', async () => {
  const fees = { swap: { [WHYPE]: 10n ** 16n }, transfer: { [WHYPE]: 10n ** 16n } }
  const store = new MemoryStore()
  const route = (tokenIn: Address, tokenOut: Address, amountIn: bigint): Route[] => [{
    venue: 'montra', description: 'test launchpad', tokenIn, tokenOut, amountIn, amountOut: E18 / 100n,
    build: () => ({ target: LAUNCHPAD, callData: '0x12345678', nativeIn: false, nativeOut: true, usePermit2: false }),
  } as Route]
  const mk = (rows?: any[]) => {
    const m = mockVault({
      notes: rows ? [] : [{ amount: E18, token: WHYPE }, { amount: E18 / 10n, token: WHYPE }, { amount: 1000n * E18, token: MEME }],
      deployment: { launchpad: LAUNCHPAD }, env: { fees, stream: 'included', ...(rows ? { rows } : {}) },
      options: { store, quick: { tickMs: 0 }, quoteBook: { refreshMs: 0 } },
    })
    const w = m.w as any
    w.quoteRoutes = async (i: Address, o: Address, a: bigint) => route(i, o, a)
    w.routeExecution = async (r: Route, minOut: bigint, adapter: Address, deadline: bigint) => r.build(minOut, adapter, deadline)
    return m
  }
  // first run: "sell all" of the 1,000 MEME position is prepared and kept on the device
  const a = mk()
  assert.equal(await a.w.balance(MEME), 1000n * E18)
  a.w.quick.set(MEME, { sellBps: 10_000 })
  await until(() => a.w.quick.status(MEME).sell?.state === 'ready')
  assert.equal(a.w.quick.status(MEME).sell?.state, 'ready')
  await new Promise((r) => setTimeout(r, 20)) // the store write
  await (a.w as any).saveSync() // the synced state on the device (the restart reads it back: its notes are known at once)
  // a buy of 500 MEME lands (another tab / the previous session), then the wallet restarts
  const keys = new SottoKeys(seed('alice'))
  const bought = new Note({ owner: keys, keyIndex: 77, amount: 500n * E18, asset: assetOf(MEME) })
  const rows = [...a.env.rows, { index: a.env.rows.length, commitment: hex32(bought.commitment), encryptedOutput: bought.encrypt() as `0x${string}` }]
  const b = mk(rows)
  await b.w.sync() // downloads the new leaf; nothing has decrypted it yet
  b.w.quick.set(MEME, { sellBps: 10_000 })
  await until(() => b.w.quick.status(MEME).sell?.state === 'ready')
  const r = await b.w.sellFast(MEME, 10_000)
  assert.equal(r.amountIn, 1500n * E18, 'the whole position is sold, not the one the kept proof was made for')
})
