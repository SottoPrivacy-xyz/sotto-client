// Runs in a separate process that looks like an MV3 extension service worker: window, document, localStorage,
// sessionStorage, XMLHttpRequest and EventSource do not exist (as in a service worker). Imports the client library parts the
// extension background needs and exercises them. A static check of the source (serviceworker.test.ts) makes sure
// the client library files never reference those globals.
const DOM = ['window', 'document', 'localStorage', 'sessionStorage', 'XMLHttpRequest', 'EventSource']
for (const k of DOM) delete (globalThis as any)[k]
const report = (m: unknown) => process.stdout.write('RESULT ' + JSON.stringify(m) + String.fromCharCode(10))

try {
  const sdk = await import('../../src/index')
  const keys = sdk.accountsFromMnemonic(sdk.generateMnemonic()).keys
  // queue + encrypted device storage (chrome.storage.local shape)
  const area = new Map<string, unknown>()
  const chromeLike = {
    get: async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).map((x) => [x, area.get(x)])),
    set: async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) area.set(k, v) },
    remove: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) area.delete(x) },
  }
  const q = new sdk.PrivacyQueue(new sdk.EncryptedStore(sdk.chromeStorageStore(chromeLike), keys))
  await q.add([{ kind: 'withdraw', token: '0x0000000000000000000000000000000000000001', amount: '1', notBefore: 0 }])
  const ran = await q.runDue({ withdraw: async () => '0x01' })
  // clients with a custom transport (fetch only)
  const ix = new sdk.IndexerClient('http://x', { fetch: (async () => new Response(JSON.stringify({ from: 0, page: 1000, complete: false, nullifiers: [] }))) as typeof fetch })
  const spent = await ix.spent('0xv', ['0x01'])
  // wallet object (no network on construction), fresh withdrawal address, privacy plan pieces
  const w = new sdk.SottoVaultWallet({
    keys, publicClient: {} as any, indexerUrl: 'http://x', relayerUrl: 'http://y', artifacts: { wasm: 'a', zkey: 'b' } as any,
    deployment: { chainId: 1, hub: '0x01', registry: '0x02', vault: '0x03', vaultSwapAdapter: '0x04', WHYPE: '0x05', USDC: '0x06' } as any,
    store: sdk.chromeStorageStore(chromeLike),
  })
  const fresh = await w.freshAddress()
  const split = sdk.splitStandard(w.privacy, '0x06', 1234_000000n)
  const domain = sdk.checkDomain('https://sotto.xyz.evil.example', ['evil.example'])
  report({ ok: true, ran: ran.length, spent, fresh: fresh.address, parts: split.parts.length, domain: domain.verdict })
} catch (e) {
  report({ ok: false, error: String((e as Error)?.stack ?? e) })
}

process.exit(0)
export {}
