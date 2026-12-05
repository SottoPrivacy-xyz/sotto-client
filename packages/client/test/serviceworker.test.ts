import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

// The extension's background (MV3 service worker) has no DOM: the client library parts it uses must import and run without
// window / document / localStorage / sessionStorage / XMLHttpRequest / EventSource (touching one throws there).
test('client runs in a service-worker-like environment (no DOM globals)', { timeout: 120_000 }, async () => {
  const script = fileURLToPath(new URL('./worker/sw-env.ts', import.meta.url))
  const out: string = await new Promise((ok, fail) =>
    execFile(process.execPath, ['--import', 'tsx', script], { timeout: 110_000 }, (e, stdout, stderr) => (e ? fail(new Error(stderr || e.message)) : ok(stdout))),
  )
  const line = out.split(String.fromCharCode(10)).find((l) => l.startsWith('RESULT '))
  assert.ok(line, out)
  const msg = JSON.parse(line!.slice(7))
  assert.ok(msg.ok, msg.error)
  assert.equal(msg.ran, 1)
  assert.deepEqual(msg.spent, [false])
  assert.match(msg.fresh, /^0x[0-9a-fA-F]{40}$/)
  assert.ok(msg.parts > 0)
  assert.equal(msg.domain, 'danger')
})

// files the extension background imports (the prover stays out: proving runs in an extension page / offscreen doc)
const BACKGROUND = ['clients', 'vaultWallet', 'wallet', 'scanner', 'history', 'privacy', 'scheduler', 'mnemonic', 'keys', 'encryption', 'abi', 'utils']
test('background client files reference no DOM-only globals', () => {
  for (const f of BACKGROUND) {
    // code only: comments may mention these names
    const src = readFileSync(new URL('../src/' + f + '.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    for (const g of ['window', 'document', 'localStorage', 'sessionStorage', 'XMLHttpRequest', 'EventSource']) {
      assert.ok(!new RegExp('\\b' + g + '\\b').test(src), f + '.ts uses ' + g)
    }
  }
})
