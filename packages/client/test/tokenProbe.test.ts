import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TOKEN_PROBE_CODE } from '../src'

// compiled sotto-contracts (forge build) when SOTTO_CONTRACTS_DIR points at a checkout; skipped otherwise
const artifact = resolve(process.env.SOTTO_CONTRACTS_DIR ?? '/nonexistent', 'out/TokenProbe.sol/TokenProbe.json')

test('embedded TokenProbe bytecode matches the compiled contract', { skip: !existsSync(artifact) && 'contracts not built' }, () => {
  const a = JSON.parse(readFileSync(artifact, 'utf8'))
  // compare without the CBOR metadata tail: it hashes the source text, which differs with CRLF checkouts (Windows)
  const strip = (h: string) => h.slice(0, h.length - (parseInt(h.slice(-4), 16) * 2 + 4))
  assert.equal(strip(TOKEN_PROBE_CODE), strip(a.deployedBytecode.object), 'regenerate src/tokenProbeCode.ts (forge inspect TokenProbe deployedBytecode)')
})
