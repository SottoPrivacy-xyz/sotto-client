import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateMnemonic, validateMnemonic, accountsFromMnemonic, encryptVault, decryptVault, encodeAddress } from '../src'

const TEST = 'test test test test test test test test test test test junk' // the standard dev mnemonic

test('same words = same EVM address as MetaMask / Hardhat / Anvil', () => {
  const { evm } = accountsFromMnemonic(TEST)
  assert.equal(evm.address, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266')
  assert.equal(accountsFromMnemonic(TEST, { accountIndex: 1 }).evm.address, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8')
})

test('Sotto keys are deterministic, independent of the EVM key, and change with the passphrase', () => {
  const a = accountsFromMnemonic(TEST).keys
  const b = accountsFromMnemonic('  TEST test test test test test test test test test test junk ').keys // case/space insensitive
  assert.equal(encodeAddress(a.address), encodeAddress(b.address))
  assert.notEqual(encodeAddress(accountsFromMnemonic(TEST, { passphrase: 'x' }).keys.address), encodeAddress(a.address))
})

test('each account index is its own private identity; account 0 keeps the first release derivation', () => {
  const a0 = encodeAddress(accountsFromMnemonic(TEST).keys.address)
  // pinned: existing private balances live at this note key / x25519 key (the first 134 characters, unchanged since the
  // first release); the last 64 are the SHA3-256 of the seed's ML-KEM key. It must never change.
  assert.equal(a0, 'sotto117e84a24004bcb017c3ebd9198eb89a0ddff5a0cf312e2030dac8ed3bea80e570cb9475c7881ccbe42f82eb17252f2dca190be597e14e9638792e8cd35b2096b375993f4107791a5b945c46d55acca977125e912a211b867bd7c732156f4b60a')
  assert.equal(encodeAddress(accountsFromMnemonic(TEST, { accountIndex: 0 }).keys.address), a0)
  const a1 = encodeAddress(accountsFromMnemonic(TEST, { accountIndex: 1 }).keys.address)
  const a2 = encodeAddress(accountsFromMnemonic(TEST, { accountIndex: 2 }).keys.address)
  assert.notEqual(a1, a0, 'a second account must not share the first private address')
  assert.notEqual(a2, a1)
  assert.equal(encodeAddress(accountsFromMnemonic(TEST, { accountIndex: 1 }).keys.address), a1, 'deterministic')
  assert.throws(() => accountsFromMnemonic(TEST, { accountIndex: -1 }))
})

test('generate / validate', () => {
  const m = generateMnemonic()
  assert.equal(m.split(' ').length, 12)
  assert.ok(validateMnemonic(m))
  assert.equal(generateMnemonic(256).split(' ').length, 24)
  assert.ok(!validateMnemonic('test test test test test test test test test test test test'))
  assert.throws(() => accountsFromMnemonic('not a seed phrase'))
})

test('vault round trip; wrong password fails', async () => {
  const fast = { N: 2 ** 10, r: 8, p: 1 } // tests only; real vaults use N = 2^17
  const v = await encryptVault(TEST, 'correct horse battery', fast)
  assert.equal(await decryptVault(v, 'correct horse battery'), TEST)
  await assert.rejects(decryptVault(v, 'wrong password!'), /wrong password/)
  await assert.rejects(encryptVault(TEST, 'short'), /too short/)
  assert.ok(!JSON.stringify(v).includes('junk'), 'no plaintext in the vault')
})
