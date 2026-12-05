import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { parseStoreKey, encryptRows, decryptRows, readStore, writeStore, dropPlaintextStore, createPersister } from '../src/store'

const KEY_HEX = 'ab'.repeat(32)
const KEY = Buffer.from(KEY_HEX, 'hex')
const SECRET = '0x' + 'c0ffee'.repeat(10) // stands for a sinkData with a note key
const ROWS = [{ kind: 'in', id: '0x' + '11'.repeat(20), sinkData: SECRET, state: 'waiting', touched: 1 }]

function tmpFile() {
  const dir = mkdtempSync(join(tmpdir(), 'keeper-store-'))
  return { dir, file: join(dir, 'jobs.json'), done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('KEEPER_STORE_KEY: unset / empty = none, 64 hex chars = the key, anything else throws without echoing it', () => {
  assert.equal(parseStoreKey(undefined), undefined)
  assert.equal(parseStoreKey(''), undefined)
  assert.equal(parseStoreKey('  '), undefined)
  assert.deepEqual(parseStoreKey(KEY_HEX), KEY)
  assert.deepEqual(parseStoreKey(KEY_HEX.toUpperCase()), KEY)
  for (const bad of ['ab'.repeat(31), 'ab'.repeat(33), '0x' + KEY_HEX, 'zz'.repeat(32), 'secret-passphrase']) {
    assert.throws(() => parseStoreKey(bad), (e: Error) => /64 hex/.test(e.message) && !e.message.includes(bad))
  }
})

test('encrypted round trip: versioned JSON, no plaintext on disk, atomic write, mode 600', () => {
  const t = tmpFile()
  try {
    writeStore(t.file, ROWS, KEY)
    assert.ok(!existsSync(t.file + '.tmp'))
    const text = readFileSync(t.file, 'utf8')
    const j = JSON.parse(text)
    assert.deepEqual(Object.keys(j).sort(), ['ct', 'iv', 'tag', 'v'])
    assert.equal(j.v, 2)
    assert.equal(Buffer.from(j.iv, 'base64').length, 12)
    assert.equal(Buffer.from(j.tag, 'base64').length, 16)
    assert.ok(!text.includes('c0ffee') && !text.includes('waiting') && !text.includes('sinkData'))
    if (process.platform !== 'win32') assert.equal(statSync(t.file).mode & 0o777, 0o600)
    assert.deepEqual(readStore(t.file, KEY), { rows: ROWS, legacy: false })
    // fresh IV per write
    assert.notEqual(encryptRows(ROWS, KEY), encryptRows(ROWS, KEY))
  } finally {
    t.done()
  }
})

test('a missing file is empty; a legacy plaintext array is accepted (to be migrated)', () => {
  const t = tmpFile()
  try {
    assert.deepEqual(readStore(t.file, KEY), { rows: [], legacy: false })
    writeFileSync(t.file, JSON.stringify(ROWS))
    assert.deepEqual(readStore(t.file, KEY), { rows: ROWS, legacy: true })
    // the migration is a plain encrypted write over it
    writeStore(t.file, readStore(t.file, KEY).rows, KEY)
    assert.ok(!readFileSync(t.file, 'utf8').includes('c0ffee'))
    assert.deepEqual(readStore(t.file, KEY), { rows: ROWS, legacy: false })
  } finally {
    t.done()
  }
})

test('wrong key, tampered or unknown file: refuses with a clear error that has no key or plaintext', () => {
  const enc = encryptRows(ROWS, KEY)
  const other = randomBytes(32)
  const clean = (e: Error) => !e.message.includes(KEY_HEX) && !e.message.includes(other.toString('hex')) && !e.message.includes('c0ffee')
  assert.throws(() => decryptRows(enc, other), (e: Error) => /does not decrypt/.test(e.message) && /refusing to start/.test(e.message) && clean(e))
  const j = JSON.parse(enc)
  const ct = Buffer.from(j.ct, 'base64')
  ct[0] ^= 1
  assert.throws(() => decryptRows(JSON.stringify({ ...j, ct: ct.toString('base64') }), KEY), /does not decrypt/)
  assert.throws(() => decryptRows(JSON.stringify({ ...j, v: 3 }), KEY), /unknown format/)
  assert.throws(() => decryptRows('not json', KEY), /unknown format/)
  assert.throws(() => decryptRows('{"a":1}', KEY), /unknown format/)
})

test('review-3 I-13: no key -> a leftover PLAINTEXT job file is deleted (rows handed back for memory); an encrypted one is kept', () => {
  const t = tmpFile()
  try {
    writeFileSync(t.file, JSON.stringify(ROWS))
    writeFileSync(t.file + '.tmp', JSON.stringify(ROWS))
    const r = dropPlaintextStore(t.file)
    assert.equal(r.deleted, true)
    assert.deepEqual(r.rows, ROWS)
    assert.equal(existsSync(t.file), false, 'no note keys left on disk')
    assert.equal(existsSync(t.file + '.tmp'), false)
    // an encrypted file (a run with the key) stays: a later start with the key resumes it
    writeStore(t.file, ROWS, KEY)
    assert.deepEqual(dropPlaintextStore(t.file), { rows: [], deleted: false })
    assert.equal(existsSync(t.file), true)
    assert.deepEqual(dropPlaintextStore(join(t.dir, 'missing.json')), { rows: [], deleted: false })
  } finally {
    t.done()
  }
})

test('review-3 M-9: the persister writes once per burst and flushes on demand', async () => {
  let writes = 0
  const p = createPersister(() => { writes++ }, 20)
  for (let i = 0; i < 100; i++) p.schedule()
  assert.equal(writes, 0)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(writes, 1)
  p.schedule()
  p.flush()
  p.flush()
  assert.equal(writes, 2)
  assert.equal(p.pending(), false)
})
