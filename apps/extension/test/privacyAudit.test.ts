/**
 * Privacy audit 2026-12-01 regressions that live in the extension's sources:
 *  #2 the withdrawal recipient is never looked up on the public RPC (getCode / getBalance / getTransactionCount of
 *     the typed address, twice per withdrawal, from the user's IP): the gas drop is the user's checkbox.
 *  #3 a withdrawal shows its rounded public amount before it is signed (Send page, popup/flows.ts).
 *  #6 the perps screens (tab and terminal) say plainly what is public.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const src = (p: string) => readFileSync(resolve(import.meta.dirname, '..', p), 'utf8')
const core = (p: string) => readFileSync(resolve(import.meta.dirname, '../../../packages/wallet-core/src', p), 'utf8')

test('#2: no address probe before a withdrawal (background, popup, shared site wallet code)', () => {
  const bg = src('src/background/index.ts')
  for (const probe of ['getCode(', 'getTransactionCount(', 'isEmptyAddress', 'needsGasDrop']) {
    assert.ok(!bg.includes(probe), `background still has ${probe}`)
  }
  // the gas drop comes only from the request (the user's checkbox), never from a chain read
  assert.match(bg, /const gasDrop = a\.gasDrop === true/)
  const popup = src('src/popup/flows.ts') // the Send page withdraws to 0x addresses
  assert.ok(!popup.includes('needsGasDrop'))
  assert.match(popup, /'data-testid': 'unshield-gasdrop'/)
  assert.match(popup, /gasDrop: drop/)
  for (const f of ['siteConnect.ts', 'siteWallet.ts', 'connect.ts', 'privateWallet.ts']) {
    const s = core(f)
    assert.ok(!s.includes('getCode(') && !s.includes('getTransactionCount('), `${f} probes an address`)
  }
})

test('#3: the withdrawal form shows the rounded public amount and exact-amount warnings before it is signed', () => {
  const popup = src('src/popup/flows.ts')
  assert.match(popup, /call\('exitPreview'/)
  assert.match(popup, /amount: sent\.amount/, 'the previewed (rounded) amount is what is withdrawn')
  assert.match(popup, /'data-testid': 'unshield-preview'/)
  assert.match(src('src/background/index.ts'), /async exitPreview\(a\)/)
})

test('#6: the perps screen carries the honest note', () => {
  assert.match(src('src/popup/perpsTab.ts'), /This account and its trades are public on Hyperliquid and visibly funded from the Sotto pool\. It isn't linked to your wallet\./)
  assert.match(src('src/popup/perps.ts'), /This account and its trades are public on Hyperliquid and visibly funded from the Sotto pool\. It isn't linked to your wallet\./)
})
