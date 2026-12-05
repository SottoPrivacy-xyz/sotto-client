/** mainnet launch check (2026-12-01): the built-in Elysium network carries the real deployment and our builder code */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ELYSIUM } from '../src/shared/networks'

const dep = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../packages/client/deployments/99901.json'), 'utf8'))

test('Elysium mainnet: the vault deployment (not the vault-less canary) and the builder address', () => {
  const d = ELYSIUM.private?.deployment as Record<string, unknown>
  assert.equal(ELYSIUM.chainId, 99901)
  assert.ok(d?.vault, 'no vault on the built-in mainnet network: the private balance would never be available')
  assert.equal(d.vault, dep.vault)
  assert.equal(d.hub, dep.hub)
  assert.equal(d.perpsBridge, dep.perpsBridge)
  assert.equal(d.ticketSwapAdapter, dep.ticketSwapAdapter)
  assert.match(String(ELYSIUM.perps?.builder), /^0x[0-9a-fA-F]{40}$/, 'no builder code: hl-proxy refuses every order without it')
  assert.deepEqual(ELYSIUM.tokens.map((t) => t.address), [dep.WHYPE, dep.USDC])
})
