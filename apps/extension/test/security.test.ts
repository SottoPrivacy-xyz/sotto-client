import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toHex } from 'viem'
import { SOTTO_SEED_MESSAGE } from '@sotto/client'
import { analyzeMessage, analyzeTypedData, assessOrigin, assessTransaction, emptyLists, type PhishingLists } from '../src/background/security'

const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const SPENDER = '0x1111111111111111111111111111111111111111'
const codes = (r: { findings: { code: string }[] }) => r.findings.map((f) => f.code)
const lists = (o: Partial<PhishingLists> = {}): PhishingLists => ({ ...emptyLists(), loadedAt: 1, ...o })

test('phishing list hit and lookalikes are danger', () => {
  const l = lists({ blocked: new Set(['drainer-site.xyz']) })
  assert.equal(assessOrigin('https://app.drainer-site.xyz', l).verdict, 'danger')
  assert.ok(codes(assessOrigin('https://app.drainer-site.xyz', l)).includes('BLOCKLIST'))
  assert.ok(codes(assessOrigin('https://elysium-kinetiq.net', l)).includes('BRAND_IMPERSONATION'))
  assert.equal(assessOrigin('https://elysium.kinetiq.xyz', l).verdict, 'safe')
  assert.equal(assessOrigin('https://unknown-dapp.example', l).verdict, 'caution')
  assert.ok(codes(assessOrigin('https://a.example', emptyLists())).includes('LISTS_UNAVAILABLE'))
})

test('the private-key derivation message is blocked', () => {
  const r = analyzeMessage(toHex(new TextEncoder().encode(SOTTO_SEED_MESSAGE)), 'https://evil.example', ME)
  assert.equal(r.verdict, 'danger')
  assert.ok(codes(r).includes('PRIVATE_KEY_MESSAGE'))
})

test('SIWE domain mismatch and raw hashes are danger; plain text is fine', () => {
  const siwe = (d: string) => `${d} wants you to sign in with your Ethereum account:\n${ME}\n\nSign in\n\nURI: https://${d}\nVersion: 1\nChain ID: 99901\nNonce: abcdefgh\nIssued At: 2026-11-29T00:00:00Z`
  assert.ok(codes(analyzeMessage(siwe('real.example'), 'https://phish.example', ME)).includes('SIWE_DOMAIN_MISMATCH'))
  assert.ok(codes(analyzeMessage(siwe('real.example'), 'https://real.example', ME)).includes('SIWE'))
  assert.ok(codes(analyzeMessage(('0x' + 'ab'.repeat(32)) as string, 'https://x.example', ME)).includes('HASH_SIGNATURE'))
  const plain = analyzeMessage(toHex(new TextEncoder().encode('hello')), 'https://x.example', ME)
  assert.equal(plain.text, 'hello')
  assert.equal(plain.verdict, 'safe')
})

test('typed data: unlimited Permit / Permit2 / Seaport orders / drainers', () => {
  const permit = (value: bigint) => ({
    types: {}, primaryType: 'Permit', domain: { name: 'USDC', chainId: 99901, verifyingContract: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' },
    message: { owner: ME, spender: SPENDER, value: value.toString(), nonce: '0', deadline: '9999999999' },
  })
  const ctx = { chainId: 99901, nowSec: 1_800_000_000 }
  assert.ok(codes(analyzeTypedData(permit(2n ** 256n - 1n), ctx)).includes('UNLIMITED_PERMIT'))
  assert.equal(analyzeTypedData(permit(2n ** 256n - 1n), ctx).verdict, 'danger')
  const limited = analyzeTypedData(permit(1000n), ctx)
  assert.ok(codes(limited).includes('PERMIT') && codes(limited).includes('LONG_DEADLINE'))
  assert.equal(limited.verdict, 'caution')
  const p2 = { types: {}, primaryType: 'PermitSingle', domain: { name: 'Permit2', chainId: 99901 }, message: { details: { token: SPENDER, amount: (2n ** 160n - 1n).toString(), expiration: '0', nonce: '0' }, spender: SPENDER, sigDeadline: '0' } }
  assert.ok(codes(analyzeTypedData(p2, ctx)).includes('UNLIMITED_PERMIT2'))
  assert.ok(codes(analyzeTypedData({ types: {}, primaryType: 'OrderComponents', domain: { chainId: 99901 }, message: {} }, ctx)).includes('NFT_ORDER'))
  const drained = analyzeTypedData(permit(1n), { ...ctx, drainers: new Set([SPENDER.toLowerCase()]) })
  assert.ok(codes(drained).includes('KNOWN_DRAINER'))
  assert.ok(codes(analyzeTypedData({ ...permit(1n), domain: { chainId: 1 } }, ctx)).includes('CHAIN_MISMATCH'))
})

test('transactions: unlimited approval and drainer spender (no RPC)', async () => {
  const approve = ('0x095ea7b3' + SPENDER.slice(2).padStart(64, '0') + 'f'.repeat(64)) as `0x${string}`
  const r = await assessTransaction(null, { from: ME, to: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', data: approve }, lists())
  assert.ok(codes(r).includes('UNLIMITED_APPROVAL'))
  assert.equal(r.function, 'approve(spender, amount)')
  const d = await assessTransaction(null, { from: ME, to: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', data: approve }, lists({ addresses: new Set([SPENDER]) }))
  assert.equal(d.verdict, 'danger')
  assert.ok(codes(d).includes('KNOWN_DRAINER'))
  const deploy = await assessTransaction(null, { from: ME, data: '0x6000' }, lists())
  assert.ok(codes(deploy).includes('CONTRACT_DEPLOY'))
})
