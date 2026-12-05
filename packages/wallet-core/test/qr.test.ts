import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SottoKeys, encodeAddress } from '@sotto/client'
import { qrSvgPath } from '../src/qr'

test('QR of a private address: a square path with a quiet zone, deterministic', () => {
  const a = encodeAddress(new SottoKeys(new TextEncoder().encode('qr'.padEnd(32, '_'))).address)
  assert.equal(a.length, 198)
  const q = qrSvgPath(a)
  assert.ok(q.size >= 41 + 8 && q.size <= 77 + 8, `size ${q.size}`) // version 6..15 at level M
  assert.match(q.d, /^(M\d+ \d+h1v1h-1z)+$/)
  assert.equal(qrSvgPath(a).d, q.d)
  assert.notEqual(qrSvgPath(a + 'x').d, q.d)
})
