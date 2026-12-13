/**
 * Private swaps of the tokenized stocks the wallet lists (Elysium "stock" group: wNVDAx, wQQQx, wSPYx, EQNVDA, EQTSLA,
 * EQSPCX) on a LOCAL anvil fork of Elysium mainnet, against the REAL deployment (vault, swap adapters, allow-lists,
 * verifier) and real routes (KyberSwap API calldata, Ramses / Uniswap v4 pools at the fork block). The wallet is the
 * one the extension and the site run (wallet-core VaultWalletAdapter), driven like the Swap screen: a quote with the
 * popup slippage (its `limit`), then the swap with that limit. The price guard is on (quotes through a second client,
 * as through the keeper's quote RPC in the wallets).
 *
 *   anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 28545 --chain-id 99901 && cast rpc evm_mine -r :28545
 *   indexer + relayer on the fork with RPC_FALLBACK_URLS = the fork (never a real network) and a deployment copy whose
 *   `relayer` is the local relayer's address, then:
 *   node --import tsx test/stocks-fork.e2e.ts --rpc http://127.0.0.1:28545 --deployment <copy.json> \
 *     --indexer http://localhost:28081 --relayer http://localhost:28082 [--only S1,S2] [--stock wNVDAx]
 * PRIVATE_KEY: a funded anvil test key (default anvil account 7). Sends nothing to a real network (F0 refuses).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  createPublicClient, createWalletClient, http, parseAbi, parseEther, parseUnits, encodeAbiParameters, keccak256, toHex, pad,
  defineChain, getAddress, decodeEventLog, formatUnits, type Address, type Hex,
} from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { SottoKeys, MemoryStore, encodeAddress, vaultArtifactFiles } from '@sotto/client'
import { VaultWalletAdapter } from '../src/privateWallet'

const args = process.argv.slice(2)
const arg = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d }
const RPC = arg('rpc', 'http://127.0.0.1:28545')!
const dep = JSON.parse(readFileSync(resolve(arg('deployment')!), 'utf8'))
const INDEXER = arg('indexer', 'http://localhost:28081')!
const RELAYER = arg('relayer', 'http://localhost:28082')!
const ONLY = arg('only')?.split(',').map((s) => s.trim().toUpperCase())
const SLIP = Number(arg('slippage-bps', '300'))
/** --no-guard: the independent price check off (to see what else a pair hits once past it) */
const NO_GUARD = args.includes('--no-guard')
const KEY = (process.env.PRIVATE_KEY ?? '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356') as Hex

// ---------------------------------------------------------------- F0: never anything but a local fork
const host = new URL(RPC).hostname
if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error(`refusing a non-local RPC (${host})`)
for (const u of [INDEXER, RELAYER]) if (!['127.0.0.1', 'localhost', '::1'].includes(new URL(u).hostname)) throw new Error(`refusing a non-local service ${u}`)

const STOCKS: Record<string, { address: Address; decimals: number }> = {
  wNVDAx: { address: '0x11265018bF2d5a99fb71EFaE73aD670203C1dF44', decimals: 18 },
  wQQQx: { address: '0x9039Ebd84eE2a0e198EB265E692390762995872C', decimals: 18 },
  wSPYx: { address: '0x437c847644ff22Cbcf0eA56896aA25504Aad93b4', decimals: 18 },
  EQNVDA: { address: '0x5CeFf5C7316067b81B537a9aE011d6882f0A558A', decimals: 8 },
  EQTSLA: { address: '0x7559191F12413d122493Fe43dE6d0B4544C6579F', decimals: 8 },
  EQSPCX: { address: '0x8264c91CedFE6CC078116083d5a3e198c16B1898', decimals: 8 },
}
const STOCK = arg('stock', 'wNVDAx')!
const S = STOCKS[STOCK]
if (!S) throw new Error(`--stock one of ${Object.keys(STOCKS).join(', ')}`)

const chain = defineChain({ id: 99901, name: 'elysium-fork', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } })
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }) })
const account = privateKeyToAccount(KEY)
const eoa = createWalletClient({ account, chain, transport: http(RPC, { timeout: 120_000 }) })
const erc = parseAbi(['function balanceOf(address) view returns (uint256)', 'function deposit() payable', 'function approve(address,uint256) returns (bool)'])
const swapEvent = parseAbi(['event PrivateSwap(address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 fee)'])
const WH = getAddress(dep.WHYPE) as Address
const USDC = getAddress(dep.USDC) as Address
const rpc = (method: string, params: unknown[]) => pub.request({ method: method as any, params: params as any })
const artifacts = vaultArtifactFiles(resolve(import.meta.dirname, '../../circuits/artifacts/noir'))

const network = {
  chainId: 99901, name: 'Elysium (fork)', rpcUrl: RPC, currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, tokens: [], builtin: true,
  private: { deployment: dep, indexerUrl: INDEXER, relayerUrl: RELAYER },
} as any
const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const mk = (name: string) => {
  const keys = new SottoKeys(seed(`stocks-${name}-${Date.now()}`))
  // quoteRpcUrl: a second client for route quotes, so the independent price guard runs as in the wallets
  const w = new VaultWalletAdapter({ network, indexerUrl: INDEXER, relayerUrl: RELAYER, artifacts, store: new MemoryStore(), quoteRpcUrl: RPC }, keys, encodeAddress(keys.address))
  ;(w.core as any).autoPublishPqKey = false
  if (NO_GUARD) (w.core as any).priceGuard = undefined
  return { w, keys }
}
const alice = mk('alice')
const bob = mk('bob')

const bal = (t: Address, a: Address) => pub.readContract({ address: t, abi: erc, functionName: 'balanceOf', args: [a] }) as Promise<bigint>
const fmt = (v: bigint, d: number) => formatUnits(v, d)

let fails = 0
const results: string[] = []
async function check(name: string, fn: () => Promise<string | void>) {
  if (ONLY && !ONLY.includes(name.split(' ')[0])) return
  const t0 = performance.now()
  try {
    const r = await fn()
    const line = `PASS  ${name}${r ? `  (${r})` : ''}  [${((performance.now() - t0) / 1000).toFixed(1)} s]`
    console.log(line)
    results.push(line)
  } catch (e) {
    fails++
    const err = e as Error & { code?: string }
    const line = `FAIL  ${name}\n      ${err.code ? `[${err.code}] ` : ''}${String(err.message).split('\n')[0].slice(0, 500)}`
    console.log(line)
    results.push(line)
  }
}
const assert = (c: unknown, m: string) => { if (!c) throw new Error(m) }

async function fundErc20(token: Address, to: Address, amount: bigint) {
  const target = (await bal(token, to)) + amount
  for (let slot = 0n; slot < 200n; slot++) {
    const key = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [to, slot]))
    const old = (await rpc('eth_getStorageAt', [token, key, 'latest'])) as Hex
    await rpc('anvil_setStorageAt', [token, key, pad(toHex(target), { size: 32 })])
    if ((await bal(token, to)) === target) return
    await rpc('anvil_setStorageAt', [token, key, old])
  }
  throw new Error(`no balance slot found for ${token}`)
}

/** what the swap did on chain: the adapter's PrivateSwap event */
async function swapTrace(hash: Hex) {
  const r = await pub.waitForTransactionReceipt({ hash })
  assert(r.status === 'success', `tx ${hash} reverted`)
  for (const l of r.logs) {
    try {
      const e = decodeEventLog({ abi: swapEvent, data: l.data, topics: l.topics }) as any
      return { gas: r.gasUsed, block: r.blockNumber, adapter: l.address, ...e.args }
    } catch {}
  }
  throw new Error(`no PrivateSwap event in ${hash}`)
}

/** the Swap screen: a quote with the popup slippage (its limit), then the swap within that limit */
async function popupSwap(w: VaultWalletAdapter, tokenIn: Address, tokenOut: Address, amount: bigint) {
  const q = await w.quote(tokenIn, tokenOut, amount, { slippageBps: SLIP })
  assert(q.amountOut > 0n && q.limit, `no quote (route '${q.route}')`)
  const r = await w.swap(tokenIn, tokenOut, amount, { slippageBps: SLIP, limit: q.limit })
  const t = await swapTrace(r.hash as Hex)
  return { q, r, t }
}
const dec = (t: Address) => (t === USDC ? 6 : t === WH ? 18 : S.decimals)
const sym = (t: Address) => (t === USDC ? 'USDC' : t === WH ? 'WHYPE' : STOCK)
const line = (x: Awaited<ReturnType<typeof popupSwap>>, tin: Address, tout: Address) =>
  `${x.q.route}; in ${fmt(x.t.amountIn + x.t.fee, dec(tin))} ${sym(tin)} -> out ${fmt(x.t.amountOut, dec(tout))} ${sym(tout)} (quoted ${fmt(x.q.amountOut, dec(tout))}, min ${fmt(x.q.minOut ?? 0n, dec(tout))}), fee ${x.q.limit?.cap.fee} ${x.q.limit?.cap.feeToken === WH ? 'WHYPE' : x.q.limit?.cap.feeToken}, gas ${x.t.gas}, tx ${x.r.hash}`

console.log(`\nstock swaps on a mainnet fork: ${STOCK} ${S.address}, vault ${dep.vault}, adapter ${dep.vaultSwapAdapter}\n`)

await check('F0 the RPC is a local fork of Elysium mainnet with the real deployment', async () => {
  assert((await pub.getChainId()) === 99901, 'not chain 99901')
  assert(((await pub.getCode({ address: dep.vault })) ?? '0x').length > 2, 'no vault code')
  const allowed = await pub.readContract({ address: dep.vault, abi: parseAbi(['function isTokenAllowed(address) view returns (bool)']), functionName: 'isTokenAllowed', args: [S.address] })
  assert(allowed, `${STOCK} is not allowed in the vault`)
  return `block ${await pub.getBlockNumber()}, ${STOCK} allowed`
})

await check('F1 fund the test address: HYPE, 30 WHYPE, 2,000 USDC', async () => {
  await rpc('anvil_setBalance', [account.address, toHex(parseEther('1000'))])
  const h = await eoa.writeContract({ address: WH, abi: erc, functionName: 'deposit', value: parseEther('30') })
  await pub.waitForTransactionReceipt({ hash: h })
  await fundErc20(USDC, account.address, 2_000n * 10n ** 6n)
})

await check('D1 make private: 5 WHYPE and 100 USDC into the vault', async () => {
  await pub.waitForTransactionReceipt({ hash: await alice.w.core.deposit(eoa as any, WH, parseEther('5')) })
  await pub.waitForTransactionReceipt({ hash: await alice.w.core.deposit(eoa as any, USDC, 100n * 10n ** 6n) })
  const b = await alice.w.core.balances()
  return b.map((x) => `${x.symbol ?? x.token} ${x.balance}`).join(', ')
})

await check(`S1 private swap USDC -> ${STOCK} (Swap screen: quote limit, then swap)`, async () => {
  const x = await popupSwap(alice.w, USDC, S.address, 20n * 10n ** 6n)
  assert((await alice.w.core.balance(S.address)) > 0n, `no private ${STOCK} after the swap`)
  return line(x, USDC, S.address)
})

await check(`S2 private swap ${STOCK} -> USDC (half; fee from a private WHYPE note)`, async () => {
  const held = await alice.w.core.balance(S.address)
  assert(held > 0n, `no private ${STOCK} to sell`)
  const x = await popupSwap(alice.w, S.address, USDC, held / 2n)
  return line(x, S.address, USDC)
})

await check(`S3 private swap WHYPE -> ${STOCK} (Swap screen: buy path)`, async () => {
  const x = await popupSwap(alice.w, WH, S.address, parseEther('0.5'))
  return line(x, WH, S.address)
})

await check(`S4 private swap ${STOCK} -> WHYPE (a part)`, async () => {
  const held = await alice.w.core.balance(S.address)
  assert(held > 0n, `no private ${STOCK} to sell`)
  const x = await popupSwap(alice.w, S.address, WH, held / 3n)
  return line(x, S.address, WH)
})

await check(`T1 private send of ${STOCK} to another private address (fee from WHYPE)`, async () => {
  const held = await alice.w.core.balance(S.address)
  assert(held > 0n, `no private ${STOCK} to send`)
  const amount = held / 4n
  await bob.w.ensurePqKeyPublished()
  const r = await alice.w.sendTimed(S.address, encodeAddress(bob.keys.address), amount)
  const rc = await pub.waitForTransactionReceipt({ hash: r.hash as Hex })
  assert(rc.status === 'success', 'send reverted')
  let got = 0n
  for (let i = 0; i < 30 && got === 0n; i++) {
    got = await bob.w.core.balance(S.address).catch(() => 0n)
    if (!got) await new Promise((res) => setTimeout(res, 500))
  }
  assert(got === amount, `bob got ${got}, expected ${amount}`)
  return `sent ${fmt(amount, S.decimals)} ${STOCK}, gas ${rc.gasUsed}, tx ${r.hash}`
})

await check(`W1 withdraw ${STOCK} to a public address (fee from WHYPE)`, async () => {
  const held = await alice.w.core.balance(S.address)
  assert(held > 0n, `no private ${STOCK} to withdraw`)
  const to = privateKeyToAccount(generatePrivateKey()).address
  const amount = held / 3n
  const r = await alice.w.unshieldTimed(S.address, amount, to)
  const rc = await pub.waitForTransactionReceipt({ hash: r.hash as Hex })
  assert(rc.status === 'success', 'withdraw reverted')
  const got = await bal(S.address, to)
  assert(got > 0n, 'recipient got nothing')
  return `asked ${fmt(amount, S.decimals)}, recipient got ${fmt(got, S.decimals)} ${STOCK}, gas ${rc.gasUsed}, tx ${r.hash}`
})

await check(`X1 sell all ${STOCK} -> USDC when the only private WHYPE is held by a ticket`, async () => {
  // a fresh wallet: its WHYPE note is reserved for a ready ticket (the quick-buy tickets of the extension), its stock
  // came from a swap. The fee of a stock spend can then only be paid from the ticket's note (a user's action takes it)
  const c = mk('carol')
  await pub.waitForTransactionReceipt({ hash: await c.w.core.deposit(eoa as any, USDC, 30n * 10n ** 6n) })
  await pub.waitForTransactionReceipt({ hash: await c.w.core.deposit(eoa as any, WH, parseEther('0.1')) })
  await popupSwap(c.w, USDC, S.address, 10n * 10n ** 6n)
  const core = c.w.core as any
  const whNotes = (await core.notes(WH)).notes
  assert(whNotes.length >= 1, 'carol has no WHYPE note')
  const reserved = new Set<string>(whNotes.map((n: any) => ('0x' + n.commitment.toString(16).padStart(64, '0')).toLowerCase()))
  core.tickets.reserved = () => reserved
  const held = await c.w.core.balance(S.address)
  const x = await popupSwap(c.w, S.address, USDC, held)
  return line(x, S.address, USDC)
})

/** a fresh wallet that RECEIVED `parts` private notes of the stock from alice and holds `whype` private WHYPE */
async function receiver(name: string, parts: bigint[], whype: bigint) {
  const d = mk(name)
  await d.w.ensurePqKeyPublished()
  if (whype > 0n) await pub.waitForTransactionReceipt({ hash: await d.w.core.deposit(eoa as any, WH, whype) })
  for (const a of parts) {
    const r = await alice.w.sendTimed(S.address, encodeAddress(d.keys.address), a)
    await pub.waitForTransactionReceipt({ hash: r.hash as Hex })
  }
  const want = parts.reduce((x, y) => x + y, 0n)
  for (let i = 0; i < 40 && (await d.w.core.balance(S.address).catch(() => 0n)) < want; i++) await new Promise((res) => setTimeout(res, 500))
  return d
}
/** every WHYPE note of `d` held by a ready ticket (as the extension's quick-buy tickets hold them) */
async function allWhypeInTickets(d: ReturnType<typeof mk>) {
  const core = d.w.core as any
  const ns = (await core.notes(WH)).notes
  const reserved = new Set<string>(ns.map((n: any) => ('0x' + n.commitment.toString(16).padStart(64, '0')).toLowerCase()))
  core.tickets.reserved = () => reserved
  return ns.length
}
/** alice tops up her stock (the owner-like wallets below are paid from it) */
async function aliceStock(min: bigint) {
  if ((await alice.w.core.balance(S.address)) >= min) return
  await popupSwap(alice.w, USDC, S.address, 30n * 10n ** 6n)
}

await check(`R1 received ${STOCK} (one private note), WHYPE only in a ticket: swap all -> USDC`, async () => {
  await aliceStock(S.decimals === 18 ? parseUnits('0.05', 18) : parseUnits('0.05', S.decimals))
  const part = (await alice.w.core.balance(S.address)) / 6n
  const d = await receiver('dave', [part], parseEther('0.147'))
  await allWhypeInTickets(d)
  const x = await popupSwap(d.w, S.address, USDC, await d.w.core.balance(S.address))
  return line(x, S.address, USDC)
})

await check(`R2 received ${STOCK} in three notes, WHYPE only in a ticket: swap all -> WHYPE (merge first)`, async () => {
  await aliceStock(parseUnits('0.05', S.decimals))
  const part = (await alice.w.core.balance(S.address)) / 8n
  const d = await receiver('erin', [part, part, part], parseEther('0.147'))
  await allWhypeInTickets(d)
  const x = await popupSwap(d.w, S.address, WH, await d.w.core.balance(S.address))
  return line(x, S.address, WH)
})

await check(`R3 received ${STOCK}, WHYPE only in a ticket: private send + withdraw`, async () => {
  await aliceStock(parseUnits('0.05', S.decimals))
  const part = (await alice.w.core.balance(S.address)) / 6n
  const d = await receiver('fred', [part], parseEther('0.147'))
  await allWhypeInTickets(d)
  const r1 = await d.w.sendTimed(S.address, encodeAddress(bob.keys.address), part / 2n)
  assert((await pub.waitForTransactionReceipt({ hash: r1.hash as Hex })).status === 'success', 'send reverted')
  const to = privateKeyToAccount(generatePrivateKey()).address
  const r2 = await d.w.unshieldTimed(S.address, await d.w.core.balance(S.address), to)
  assert((await pub.waitForTransactionReceipt({ hash: r2.hash as Hex })).status === 'success', 'withdraw reverted')
  return `send ${r1.hash}, withdraw ${r2.hash}: recipient ${fmt(await bal(S.address, to), S.decimals)} ${STOCK}`
})

await check(`R4 received ${STOCK}, no private WHYPE at all: refused with the fee reason (nothing relayed)`, async () => {
  await aliceStock(parseUnits('0.05', S.decimals))
  const part = (await alice.w.core.balance(S.address)) / 6n
  const d = await receiver('gina', [part], 0n)
  const held = await d.w.core.balance(S.address)
  const q = await d.w.quote(S.address, USDC, held, { slippageBps: SLIP })
  try {
    await d.w.swap(S.address, USDC, held, { slippageBps: SLIP, limit: q.limit })
  } catch (e) {
    const err = e as Error & { code?: string }
    return `refused as expected: [${err.code ?? '-'}] ${err.message.slice(0, 200)} (quote cap ${q.limit?.cap.fee} ${q.limit?.cap.feeToken})`
  }
  throw new Error('a swap with nothing to pay the relayer went through?')
})

console.log(`\n${results.length - fails}/${results.length} passed${fails ? `, ${fails} FAILED` : ''}`)
process.exit(fails ? 1 : 0)
