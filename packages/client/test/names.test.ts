// Product-name constants (domains.ts <-> ProductNames.sol of the contracts). These strings feed key derivation, note
// encryption, signed messages, EIP-712 domains, CREATE2 salts and the private-address format, so they are permanent
// after launch: this test fails if the TypeScript and Solidity sides drift apart, if a constant stops coming from the
// product tag, or if the pre-launch working name reappears in such a string.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative } from 'node:path'
import {
  PRODUCT_TAG, PRODUCT_NAME, LEGACY_PRODUCT_TAGS, KEY_DOMAINS, DOMAINS, TICKET_EIP712, ADDRESS_PREFIX, INTEGRATOR_ID,
  SEED_MESSAGE, SEED_SIG_LABEL, WITHDRAW_LABEL, LOCAL_STORE_LABEL, LOCAL_NS_LABEL, LOCAL_KEY_PREFIX,
  BRIDGE_DOMAIN, BRIDGE_PRODUCT, PERPS_DOMAINS, KYBER, SOTTO_SEED_MESSAGE, SottoKeys, encodeAddress, decodeAddress,
  isAddressString,
} from '../src'

const here = dirname(fileURLToPath(import.meta.url))
// a sotto-contracts checkout (https://github.com/SottoPrivacy-xyz/sotto-contracts) when SOTTO_CONTRACTS_DIR is set,
// else the copies of its two constants files in test/fixtures/contracts
const contracts = process.env.SOTTO_CONTRACTS_DIR ? join(process.env.SOTTO_CONTRACTS_DIR, 'contracts') : join(here, 'fixtures/contracts')
const LEGACY = LEGACY_PRODUCT_TAGS as readonly string[]

/** `string internal constant NAME = "value";` of a Solidity file */
function solStrings(file: string): Record<string, string> {
  const src = readFileSync(file, 'utf8')
  return Object.fromEntries([...src.matchAll(/string internal constant (\w+) = "([^"]*)";/g)].map((m) => [m[1], m[2]]))
}

test('product tag and name agree', () => {
  assert.equal(PRODUCT_TAG, PRODUCT_NAME.toLowerCase())
  assert.equal(BRIDGE_PRODUCT, PRODUCT_NAME)
  for (const t of LEGACY) assert.notEqual(PRODUCT_TAG, t)
})

test('ProductNames.sol matches the client constants', () => {
  const sol = solStrings(join(contracts, 'ProductNames.sol'))
  assert.equal(sol.BRIDGE_EIP712_NAME, BRIDGE_DOMAIN.eip712Name)
  assert.equal(sol.BRIDGE_OUT_TAG, BRIDGE_DOMAIN.outTag)
  assert.equal(sol.BRIDGE_IN_TAG, BRIDGE_DOMAIN.inTag)
  assert.equal(sol.TICKET_EIP712_NAME, TICKET_EIP712.name)
  for (const [k, v] of Object.entries(sol)) assert.ok(v.toLowerCase().startsWith(PRODUCT_TAG), `${k} = ${v}`)
  // the bridge module takes its name-bearing strings from ProductNames, not from its own literals
  const bridge = solStrings(join(contracts, 'bridge/BridgeConstants.sol'))
  assert.deepEqual(Object.keys(bridge), ['EIP712_VERSION'])
})

test('every name-bearing client constant comes from the product tag', () => {
  const tagged: Record<string, string> = {
    ...Object.fromEntries(Object.entries(KEY_DOMAINS).map(([k, v]) => [`KEY_DOMAINS.${k}`, v])),
    ...Object.fromEntries(Object.entries(DOMAINS).map(([k, v]) => [`DOMAINS.${k}`, v])),
    ...Object.fromEntries(Object.entries(PERPS_DOMAINS).map(([k, v]) => [`PERPS_DOMAINS.${k}`, v])),
    'BRIDGE_DOMAIN.eip712Name': BRIDGE_DOMAIN.eip712Name,
    'BRIDGE_DOMAIN.outTag': BRIDGE_DOMAIN.outTag,
    'BRIDGE_DOMAIN.inTag': BRIDGE_DOMAIN.inTag,
    'BRIDGE_DOMAIN.keyTag': BRIDGE_DOMAIN.keyTag,
    'TICKET_EIP712.name': TICKET_EIP712.name,
    SEED_SIG_LABEL, WITHDRAW_LABEL, LOCAL_STORE_LABEL, LOCAL_NS_LABEL, LOCAL_KEY_PREFIX, ADDRESS_PREFIX, INTEGRATOR_ID,
    'KYBER.clientId': KYBER.clientId,
  }
  for (const [k, v] of Object.entries(tagged)) assert.ok(v.toLowerCase().startsWith(PRODUCT_TAG), `${k} = ${v}`)
  assert.equal(SOTTO_SEED_MESSAGE, SEED_MESSAGE)
  assert.ok(SEED_MESSAGE.startsWith(`${PRODUCT_NAME} private account v1`))
  // the extension's dapp guard (apps/extension/src/background/security.ts) matches this wording independently of the name
  assert.match(SEED_MESSAGE, /private account v1[\s\S]*signature is your private key/i)
  for (const v of [...Object.values(tagged), SEED_MESSAGE]) for (const t of LEGACY) assert.ok(!v.toLowerCase().includes(t), v)
})

test('private addresses: sotto1 prefix + 192 hex (with the ML-KEM key hash), round trip, old forms refused clearly', () => {
  const k = new SottoKeys(new TextEncoder().encode('alice'.padEnd(32, '_')))
  const s = encodeAddress(k.address)
  assert.equal(ADDRESS_PREFIX, `${PRODUCT_TAG}1`)
  assert.match(s, new RegExp(`^${ADDRESS_PREFIX}[0-9a-f]{192}$`))
  assert.ok(isAddressString(s))
  const d = decodeAddress(s)
  assert.equal(d.notePubkey, k.notePubkey)
  assert.deepEqual(d.encryptionPubkey, k.encryptionPubkey)
  assert.deepEqual(d.pqKeyHash, k.pq.keyHash)
  // the pre-PQ form (no key hash) and the pre-launch prefix: recognised (not resolved as an @name), refused clearly
  const pre = s.slice(0, ADDRESS_PREFIX.length + 128)
  assert.ok(isAddressString(pre))
  assert.throws(() => decodeAddress(pre), /old Sotto address format, ask the recipient for their current address/)
  const old = LEGACY[0] + s.slice(ADDRESS_PREFIX.length, ADDRESS_PREFIX.length + 128)
  assert.ok(isAddressString(old), 'an old-format address is recognised (not resolved as an @name)')
  assert.throws(() => decodeAddress(old), /old Sotto address format/)
  assert.throws(() => decodeAddress(s.slice(0, -2)), /invalid Sotto private address/)
  assert.throws(() => decodeAddress(ADDRESS_PREFIX + 'zz'.repeat(96)), /invalid Sotto private address/)
  assert.ok(!isAddressString('alice'))
})

/** quoted literals on non-comment lines of the given source files that contain a legacy tag */
function legacyLiterals(dir: string, exts: string[]): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f)
      if (statSync(p).isDirectory()) walk(p)
      else if (exts.some((e) => p.endsWith(e))) {
        readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
          const t = line.trim()
          if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return
          // imports and operator console output of the scripts
          if (t.startsWith('import ') || t.startsWith('} from ') || /console2?\.log\(/.test(t)) return
          for (const m of t.matchAll(/(["'`])((?:(?!\1).)*)\1/g)) {
            if (LEGACY.some((x) => m[2].toLowerCase().includes(x))) out.push(`${relative(join(here, '../..'), p)}:${i + 1}: ${m[0]}`)
          }
        })
      }
    }
  }
  walk(dir)
  return out
}

test('no string literal in the client or the contracts still carries the pre-launch name', () => {
  const allowed = [
    'client/src/domains.ts', // LEGACY_PRODUCT_TAGS itself
    'client/src/memes.ts', // HolderLabel: an internal enum value (kept for compatibility), not shown as text
  ]
  const found = [
    ...legacyLiterals(join(here, '../src'), ['.ts']),
    ...legacyLiterals(contracts, ['.sol']),
  ].map((s) => s.replaceAll('\\', '/')).filter((s) => !allowed.some((a) => s.startsWith(a) || s.endsWith(a)))
  assert.deepEqual(found, [])
})
