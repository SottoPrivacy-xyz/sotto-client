import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { privateKeyToAccount } from 'viem/accounts'
import { Permissions, normalizeOrigin, type PermissionsData } from '../src/background/permissions'
import { handleRequest, parseAddChain, type ProviderBackend, type ApprovalKind } from '../src/background/provider'
import { BUILTIN_NETWORKS, type NetworkConfig } from '../src/shared/networks'
import { ERR } from '../src/shared/errors'

// anvil test keys (public)
const A = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const B = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9c86dae88c7a8412f4603b6b78690d')
const DAPP = 'https://app.example'
const EVIL = 'https://evil.example'

interface Fake extends ProviderBackend {
  data: PermissionsData
  locked: boolean
  approvals: { origin: string; kind: ApprovalKind | 'unlock'; payload: any }[]
  answer: (kind: string, payload: any) => any
  events: { origin: string; event: string; data: unknown }[]
  chains: Map<string, number>
  rpcCalls: { chainId: number; method: string }[]
}

function fake(): Fake {
  const nets: NetworkConfig[] = [...BUILTIN_NETWORKS]
  const f: Fake = {
    data: {}, locked: false, approvals: [], events: [], chains: new Map(), rpcCalls: [],
    answer: (kind) => (kind === 'connect' ? { accounts: [A.address] } : true),
    permissions: () => (f.locked ? null : new Permissions(f.data, async () => {})),
    async ensureUnlocked(origin) {
      if (!f.locked) return
      f.approvals.push({ origin, kind: 'unlock', payload: {} })
      const r = f.answer('unlock', {})
      if (r instanceof Error) throw r
      f.locked = false
    },
    async approve(origin, kind, payload) {
      f.approvals.push({ origin, kind, payload })
      const r = f.answer(kind, payload)
      if (r instanceof Error) throw r
      return r
    },
    chainIdFor: async (o) => f.chains.get(o) ?? 99901,
    setChainFor: async (o, id) => { f.chains.set(o, id) },
    network: (id) => nets.find((n) => n.chainId === id),
    addNetwork: async (n) => { nets.push(n) },
    rpc: async (chainId, method) => { f.rpcCalls.push({ chainId, method }); return '0x1' },
    signMessage: async (address, data) => (address === A.address ? A : B).signMessage({ message: { raw: data as `0x${string}` } }),
    signTypedData: async () => '0xsig',
    sendTransaction: async () => '0xhash',
    emit: (origin, event, data) => { f.events.push({ origin, event, data }) },
  }
  return f
}

const rejected = () => Object.assign(new Error('User rejected'), { code: ERR.userRejected })
let b: Fake
beforeEach(() => { b = fake() })
const req = (origin: string, method: string, params?: unknown) => handleRequest(b, origin, { method, params })
const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return (e as any).code
  }
  return 'resolved'
}

// ------------------------------------------------------------------ origins

test('origin policy: https and loopback http only', () => {
  assert.equal(normalizeOrigin('https://app.example'), 'https://app.example')
  assert.equal(normalizeOrigin('https://app.example:8443'), 'https://app.example:8443')
  assert.equal(normalizeOrigin('http://localhost:3000'), 'http://localhost:3000')
  assert.equal(normalizeOrigin('http://127.0.0.1:5173'), 'http://127.0.0.1:5173')
  for (const bad of ['http://app.example', 'null', '', undefined, 'file:///C:/x.html', 'chrome-extension://abc', 'data:text/html,hi', 'about:blank', 'ftp://x.y']) {
    assert.equal(normalizeOrigin(bad as any), null, String(bad))
  }
})

// ------------------------------------------------------------------ permissions

test('not connected: eth_accounts is empty and nothing is signed', async () => {
  assert.deepEqual(await req(DAPP, 'eth_accounts'), [])
  assert.equal(await req(DAPP, 'eth_coinbase'), null)
  assert.equal(await code(req(DAPP, 'personal_sign', ['0x68656c6c6f', A.address])), ERR.unauthorized)
  assert.equal(await code(req(DAPP, 'eth_sendTransaction', [{ from: A.address, to: B.address }])), ERR.unauthorized)
  assert.equal(b.approvals.length, 0)
})

test('eth_requestAccounts asks once, then remembers the origin', async () => {
  assert.deepEqual(await req(DAPP, 'eth_requestAccounts'), [A.address])
  assert.deepEqual(await req(DAPP, 'eth_requestAccounts'), [A.address])
  assert.deepEqual(await req(DAPP, 'eth_accounts'), [A.address])
  assert.equal(b.approvals.filter((a) => a.kind === 'connect').length, 1)
  assert.ok(b.events.some((e) => e.origin === DAPP && e.event === 'accountsChanged'))
})

test('permissions are per origin', async () => {
  await req(DAPP, 'eth_requestAccounts')
  assert.deepEqual(await req(EVIL, 'eth_accounts'), [])
  assert.equal(await code(req(EVIL, 'personal_sign', ['0x68656c6c6f', A.address])), ERR.unauthorized)
})

test('only granted accounts can sign for a site', async () => {
  await req(DAPP, 'eth_requestAccounts')
  assert.equal(await code(req(DAPP, 'personal_sign', ['0x68656c6c6f', B.address])), ERR.unauthorized)
  const sig = await req(DAPP, 'personal_sign', ['0x68656c6c6f', A.address])
  assert.match(String(sig), /^0x[0-9a-f]{130}$/)
  // reversed parameter order is accepted (some dapps send [address, message])
  assert.equal(await req(DAPP, 'personal_sign', [A.address, '0x68656c6c6f']), sig)
})

test('user rejection propagates as 4001 and grants nothing', async () => {
  b.answer = () => rejected()
  assert.equal(await code(req(DAPP, 'eth_requestAccounts')), ERR.userRejected)
  assert.deepEqual(await req(DAPP, 'eth_accounts'), [])
})

test('a second connect while one is pending is refused (-32002)', async () => {
  let release!: () => void
  b.approve = async () => { await new Promise<void>((r) => { release = r }); return { accounts: [A.address] } as any }
  const first = req(DAPP, 'eth_requestAccounts')
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(await code(req(DAPP, 'eth_requestAccounts')), ERR.resourceUnavailable)
  release()
  assert.deepEqual(await first, [A.address])
})

test('revoke: wallet_revokePermissions and Permissions.revoke', async () => {
  await req(DAPP, 'eth_requestAccounts')
  assert.equal((await req(DAPP, 'wallet_getPermissions') as any[])[0].parentCapability, 'eth_accounts')
  await req(DAPP, 'wallet_revokePermissions', [{ eth_accounts: {} }])
  assert.deepEqual(await req(DAPP, 'eth_accounts'), [])
  assert.deepEqual(b.events.at(-1), { origin: DAPP, event: 'accountsChanged', data: [] })
})

test('locked: eth_accounts is empty; signing first unlocks, then checks the permission', async () => {
  await req(DAPP, 'eth_requestAccounts')
  b.locked = true
  assert.deepEqual(await req(DAPP, 'eth_accounts'), [])
  await req(DAPP, 'personal_sign', ['0x68656c6c6f', A.address])
  assert.deepEqual(b.approvals.slice(-2).map((a) => a.kind), ['unlock', 'personalSign'])
  // locked + previously connected: unlocking is enough, no second connect prompt
  b.locked = true
  b.approvals = []
  assert.deepEqual(await req(DAPP, 'eth_requestAccounts'), [A.address])
  assert.deepEqual(b.approvals.map((a) => a.kind), ['unlock'])
})

test('promote moves the active account to the front for sites that see it', async () => {
  const p = new Permissions(b.data, async () => {})
  await p.grant(DAPP, [A.address, B.address])
  await p.grant(EVIL, [A.address])
  assert.deepEqual(await p.promote(B.address), [DAPP])
  assert.deepEqual(p.accounts(DAPP), [B.address, A.address])
  assert.deepEqual(p.accounts(EVIL), [A.address])
  await assert.rejects(p.grant(DAPP, []), /at least one/)
})

// ------------------------------------------------------------------ methods

test('dangerous and unknown methods are refused', async () => {
  await req(DAPP, 'eth_requestAccounts')
  for (const m of ['eth_sign', 'eth_signTransaction', 'eth_signTypedData_v3']) assert.equal(await code(req(DAPP, m, [A.address, '0x00'])), ERR.unsupportedMethod, m)
  assert.equal(await code(req(DAPP, 'debug_traceTransaction', [])), ERR.unsupportedMethod)
  assert.equal(await code(req(DAPP, 'eth_sendRawTransaction', ['0x00'])), ERR.unsupportedMethod)
  assert.equal(await code(handleRequest(b, DAPP, { method: 42 })), ERR.invalidParams)
})

test('read-only RPC passes through on the site\'s chain without any permission', async () => {
  assert.equal(await req(EVIL, 'eth_blockNumber'), '0x1')
  assert.deepEqual(b.rpcCalls, [{ chainId: 99901, method: 'eth_blockNumber' }])
})

test('chains are per origin; unknown chain is 4902; added chains need approval', async () => {
  assert.equal(await req(DAPP, 'eth_chainId'), '0x1863d')
  await req(DAPP, 'wallet_switchEthereumChain', [{ chainId: '0x185d9' }]) // Elysium testnet 99801
  assert.equal(await req(DAPP, 'eth_chainId'), '0x185d9')
  assert.equal(await req(EVIL, 'eth_chainId'), '0x1863d')
  assert.ok(b.events.some((e) => e.event === 'chainChanged' && e.data === '0x185d9'))
  assert.equal(b.approvals.length, 0) // switching between known chains does not prompt
  assert.equal(await code(req(DAPP, 'wallet_switchEthereumChain', [{ chainId: '0x1' }])), ERR.unrecognizedChain)
  const add = { chainId: '0x1', chainName: 'Ethereum', rpcUrls: ['https://eth.example'], nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 } }
  await req(DAPP, 'wallet_addEthereumChain', [add])
  assert.equal(b.approvals.at(-1)!.kind, 'addChain')
  assert.equal(await req(DAPP, 'eth_chainId'), '0x1')
  // adding a known chain only switches
  b.approvals = []
  await req(EVIL, 'wallet_addEthereumChain', [{ ...add, chainId: '0x1863d' }])
  assert.equal(b.approvals.length, 0)
})

test('addEthereumChain validation', () => {
  const ok = { chainId: '0x2a', chainName: 'X', rpcUrls: ['http://insecure', 'https://rpc.x'], nativeCurrency: { name: 'X', symbol: 'X', decimals: 18 } }
  assert.equal(parseAddChain(ok).rpcUrl, 'https://rpc.x')
  assert.throws(() => parseAddChain({ ...ok, rpcUrls: ['http://insecure'] }), /https/)
  assert.throws(() => parseAddChain({ ...ok, chainId: 42 }), /hex/)
  // names are printed in windows: one line of visible characters
  for (const bad of ['Ely\u202esium', 'A\nAmount 1', 'x\u200by', '\u2066x']) {
    assert.throws(() => parseAddChain({ ...ok, chainName: bad }), /chainName must be one line/)
    assert.throws(() => parseAddChain({ ...ok, nativeCurrency: { ...ok.nativeCurrency, name: bad } }), /nativeCurrency.name must be one line/)
  }
  assert.equal(parseAddChain({ ...ok, chainName: 'é'.repeat(60) }).name, 'é'.repeat(40))
  assert.equal(parseAddChain({ ...ok, chainName: '  ' }).name, `Chain ${parseAddChain(ok).chainId}`)
  assert.throws(() => parseAddChain({ ...ok, nativeCurrency: { symbol: 'X', decimals: 6 } }), /decimals/)
})

test('typed data must match the active chain', async () => {
  await req(DAPP, 'eth_requestAccounts')
  const td = { types: { EIP712Domain: [], Mail: [{ name: 'x', type: 'uint256' }] }, primaryType: 'Mail', domain: { chainId: 1 }, message: { x: 1 } }
  assert.equal(await code(req(DAPP, 'eth_signTypedData_v4', [A.address, JSON.stringify(td)])), ERR.invalidParams)
  assert.equal(await req(DAPP, 'eth_signTypedData_v4', [A.address, JSON.stringify({ ...td, domain: { chainId: 99901 } })]), '0xsig')
  assert.equal(await code(req(DAPP, 'eth_signTypedData_v4', [A.address, '{not json'])), ERR.invalidParams)
})

test('eth_sendTransaction: validated, approved, sent on the site\'s chain', async () => {
  await req(DAPP, 'eth_requestAccounts')
  assert.equal(await code(req(DAPP, 'eth_sendTransaction', [{ from: A.address, to: 'nope' }])), ERR.invalidParams)
  assert.equal(await code(req(DAPP, 'eth_sendTransaction', [{ from: A.address, to: B.address, value: 100 }])), ERR.invalidParams)
  assert.equal(await req(DAPP, 'eth_sendTransaction', [{ from: A.address.toLowerCase(), to: B.address, value: '0x64' }]), '0xhash')
  const ap = b.approvals.at(-1)!
  assert.equal(ap.kind, 'transaction')
  assert.equal(ap.payload.tx.from, A.address)
  assert.equal(ap.payload.chainId, 99901)
})
