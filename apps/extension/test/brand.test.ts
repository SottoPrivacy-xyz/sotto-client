import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BRAND } from '../src/brand'
import { REGULAR } from '../src/popup/phosphor'

const ALLOWED_HOSTS = new Set([...BRAND.officialDomains, 'x.com', 'github.com'])

test('About links: launch destinations only (https, official domain or official accounts), each with a known icon', () => {
  const ids = BRAND.links.map((l) => l.id)
  assert.deepEqual(ids, ['website', 'docs', 'support', 'privacy', 'x', 'github'])
  for (const l of BRAND.links) {
    const u = new URL(l.url)
    assert.equal(u.protocol, 'https:', l.url)
    assert.ok(ALLOWED_HOSTS.has(u.host), `${l.url} is not an official destination`)
    assert.doesNotMatch(l.url, /workers\.dev|pages\.dev|localhost|127\.0\.0\.1|preview/i)
    assert.ok(REGULAR[l.icon]?.length, `icon ${l.icon} missing from phosphor.ts`)
  }
  assert.equal(BRAND.links.find((l) => l.id === 'x')!.url, 'https://x.com/Sotto_Privacy')
  assert.equal(BRAND.links.find((l) => l.id === 'github')!.url, 'https://github.com/SottoPrivacy-xyz')
})
