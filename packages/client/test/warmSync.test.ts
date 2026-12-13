/**
 * Click-path speed (2026-12-11): while a trade / send screen is open (warm() within the last seconds) the wallet keeps
 * its leaves current in the background, and a click that comes right after a sync spends without syncing again.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockVault, WHYPE, E18 } from './mockVault'

/** sync() asks the vault's own RPC for its leaf count first: one read per sync */
function counted(m: ReturnType<typeof mockVault>) {
  let n = 0
  const f = m.client.readContract
  m.client.readContract = (async (a: any) => (a.functionName === 'nextIndex' && n++, f(a))) as any
  return () => n
}
const until = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 10)) }

test('warm(): a background sync; a click right after it reads the notes without another sync', async () => {
  const m = mockVault({ notes: [{ amount: E18, token: WHYPE }] })
  const { w } = m
  const syncs = counted(m)
  await w.sync()
  const before = syncs()
  await new Promise((r) => setTimeout(r, 2_050)) // past WARM_SYNC_EVERY_MS
  await w.warm()
  await until(() => syncs() > before && !(w as any).syncing)
  const afterWarm = syncs()
  assert.ok(afterWarm > before, 'warm() synced in the background')
  assert.equal((await w.notes(WHYPE)).notes.length, 1)
  assert.equal(syncs(), afterWarm, 'the click did not sync again')
})

test('no screen open: a click syncs first (as before)', async () => {
  const m = mockVault({ notes: [{ amount: E18, token: WHYPE }] })
  const syncs = counted(m)
  await m.w.sync()
  const before = syncs()
  await m.w.notes(WHYPE)
  assert.ok(syncs() > before)
})
