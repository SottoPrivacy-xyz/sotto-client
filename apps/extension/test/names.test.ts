/**
 * Settings → @name: the popup page and the worker actions (status, register = 2 txs, set the post-quantum key = 1 tx)
 * use wallet-core names.ts with the selected account, and the registries come from the network's deployment
 * (registryV2 absent: the names report "unavailable"; never an x25519-only fallback). Logic tests: wallet-core
 * test/names.test.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8')

test('worker: nameStatus / nameRegister / nameSetPqKey use the selected account and the deployment registries', () => {
  const bg = src('src/background/index.ts')
  for (const m of ['nameStatus', 'nameRegister', 'nameSetPqKey']) assert.ok(bg.includes(`async ${m}(a) {`), m)
  assert.ok(bg.includes('nameStatus(clientFor(n.chainId), nameRegistriesOf(n), String(a.name), keyring.sottoKeys(), keyring.selected.address)'))
  assert.ok(bg.includes('registerName({ client: clientFor(n.chainId), wallet, account: from'))
  assert.ok(bg.includes('d.registryV2 ? { registryV2: getAddress(d.registryV2) } : {}'))
})

test('popup: Settings → @name with check, register (2 transactions) and set post-quantum key (1 transaction)', () => {
  const s = src('src/popup/settings.ts')
  assert.match(s, /testid: 'set-name'/)
  assert.match(s, /call\('nameStatus'/)
  assert.match(s, /'nameRegister' : 'nameSetPqKey'/)
  assert.match(s, /\(2 transactions\)/)
  assert.match(s, /Set post-quantum key \(1 transaction\)/)
  assert.match(s, /linked to the name for everyone to see/)
})
