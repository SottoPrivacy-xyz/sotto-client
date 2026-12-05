/**
 * Real UltraHonk proofs for the trade-ticket test (packages/contracts/test/TicketSwapAdapter.t.sol), made with the
 * Noir vault circuit (packages/circuits/noir/vault). The ticket logic (adapterData, orders, signatures) does not
 * depend on the proof system.
 *
 * Tree built by the test, in this order:
 *   shields: n1 = 1.01 W (buy ticket A), g = 0.5 W (gas note), n2 = 1.01 W (open ticket B), n3 = 1.01 W (baseline
 *            VaultSwapAdapter swap), n4 = 1.01 W (session funding)                     -> leaves 0..9
 *   ticket A executes (1 W -> MEME through MockRouter 2x)                               -> leaves 10..13 + 14..15
 *   sell tickets (100% / 50%) of ticket A's output note, gas from g, proved on that tree
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { encodeFunctionData, getAddress, parseAbi } from 'viem'
import {
  SottoKeys, Note, buildVaultTree, buildVaultTransaction, vaultArtifactFiles, ZERO_VALUE, toHex, assetOf, encodeVaultOrder, afterAdapterFee,
  ticketKeys, encodeTicketData, ticketIdOf, buyTicketTx, sellTicketTx, planSellTickets, ticketOutputCiphertext,
  buildTicketOrder, ticketDomain, hashTicketOrder, signTicketOrder, sessionFundingAdapterData, ZERO_ADDRESS, TICKET_EIP712,
} from '../src'

const artifacts = vaultArtifactFiles(resolve(import.meta.dirname, '../../circuits/artifacts/noir'))
const raw = {
  ticketAdapter: '0x0000000000000000000000000000000000007ac0',
  swapAdapter: '0x000000000000000000000000000000000000ad02',
  fundingAdapter: '0x000000000000000000000000000000000000f0f0',
  router: '0x000000000000000000000000000000000000b001',
  meme: '0x000000000000000000000000000000000000b0b0',
  whype: '0x000000000000000000000000000000000000e3e3',
  relayer: '0x0000000000000000000000000000000000007e1a',
  session: '0x0000000000000000000000000000000000005e55',
} as const
const ADDR = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, getAddress(v)])) as Record<keyof typeof raw, `0x${string}`>

const E18 = 10n ** 18n
const SIZE = E18
const FEE = E18 / 100n
const GAS_FEE = (2n * E18) / 100n
const EXPIRY = 2_000_000_000n // 2033; the test warps past it
const CHAIN_ID = 31337
const W = assetOf(ADDR.whype)
const M = assetOf(ADDR.meme)
const seed = (s: string) => new TextEncoder().encode(s.padEnd(32, '_'))
const alice = new SottoKeys(seed('alice'))

const leaves: bigint[] = []
const out: Record<string, unknown> = {}
const ser = (x: unknown) => JSON.parse(JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
const shieldNote = (name: string, n: Note) => {
  out[name] = ser({ amount: n.amount, notePubkey: n.pubkey, blinding: n.blinding, encryptedOutput: n.encrypt(), commitment: toHex(n.commitment) })
  leaves.push(n.commitment, ZERO_VALUE)
}
const push = (tx: { args: { outputCommitments: string[] } }) => {
  for (const c of tx.args.outputCommitments) leaves.push(BigInt(c))
  leaves.push(ZERO_VALUE)
}

const n1 = new Note({ amount: SIZE + FEE, owner: alice, keyIndex: 11, asset: W })
const g = new Note({ amount: E18 / 2n, owner: alice, keyIndex: 12, asset: W })
const n2 = new Note({ amount: SIZE + FEE, owner: alice, keyIndex: 13, asset: W })
const n3 = new Note({ amount: SIZE + FEE, owner: alice, keyIndex: 14, asset: W })
const n4 = new Note({ amount: SIZE + FEE, owner: alice, keyIndex: 15, asset: W })
shieldNote('n1', n1)
shieldNote('g', g)
shieldNote('n2', n2)
shieldNote('n3', n3)
shieldNote('n4', n4)
const shieldLeaves = leaves.length

const ticketJson = (tx: Awaited<ReturnType<typeof buildVaultTransaction>>, k: ReturnType<typeof ticketKeys>, extra: object = {}) =>
  ser({ ...tx, orderKey: k.orderKey, orderSigner: k.orderSigner, notePubkey: k.notePubkey, blinding: k.blinding, keyIndex: k.keyIndex, ticketId: ticketIdOf(tx.extData.adapterData), ...extra })

// ---- buy ticket A: fixed relayer
const kA = ticketKeys(alice, 0)
const dataA = encodeTicketData({ orderSigner: kA.orderSigner, notePubkey: kA.notePubkey, blinding: kA.blinding, tokenOut: ZERO_ADDRESS, expiry: EXPIRY })
const txA = await buildVaultTransaction({
  tree: buildVaultTree(leaves), artifacts,
  ...buyTicketTx({ keys: alice, whype: ADDR.whype, adapter: ADDR.ticketAdapter, input: n1, size: SIZE, fee: FEE, relayer: ADDR.relayer, adapterData: dataA }),
})
out.ticketA = ticketJson(txA, kA)
console.log('buy ticket A proof ok')

// ---- buy ticket B: open (relayer = adapter, fee forwarded to whoever executes)
const kB = ticketKeys(alice, 1)
const dataB = encodeTicketData({ orderSigner: kB.orderSigner, notePubkey: kB.notePubkey, blinding: kB.blinding, tokenOut: ZERO_ADDRESS, expiry: EXPIRY })
const txB = await buildVaultTransaction({
  tree: buildVaultTree(leaves), artifacts,
  ...buyTicketTx({ keys: alice, whype: ADDR.whype, adapter: ADDR.ticketAdapter, input: n2, size: SIZE, fee: FEE, relayer: ADDR.ticketAdapter, adapterData: dataB }),
})
out.ticketB = ticketJson(txB, kB)
console.log('open buy ticket B proof ok')

// ---- baseline: the same 1 W buy through VaultSwapAdapter (proved at click time today)
const swapCall = encodeFunctionData({
  abi: parseAbi(['function swap(address tokenIn, address tokenOut, uint256 amountIn)']),
  functionName: 'swap', args: [ZERO_ADDRESS, ADDR.meme, 0n],
})
const baseOut = new Note({ owner: alice, keyIndex: 16, amount: 0n, asset: M })
const txBase = await buildVaultTransaction({
  tree: buildVaultTree(leaves), token: ADDR.whype, inputs: [n3], fee: FEE, recipient: ADDR.swapAdapter, relayer: ADDR.relayer, artifacts,
  adapterData: encodeVaultOrder({
    target: ADDR.router, callData: swapCall, nativeIn: false, nativeOut: false, usePermit2: false, tokenOut: ADDR.meme,
    minOut: 1n, notePubkey: baseOut.pubkey, blinding: baseOut.blinding, encryptedOutput: baseOut.encrypt(),
  }),
})
out.baseline = ser(txBase)
console.log('baseline swap proof ok')

// ---- session funding: 1 W withdrawn as native HYPE to the session address
const txF = await buildVaultTransaction({
  tree: buildVaultTree(leaves), token: ADDR.whype, inputs: [n4], fee: FEE, recipient: ADDR.fundingAdapter, relayer: ADDR.relayer, artifacts,
  adapterData: sessionFundingAdapterData(ADDR.session),
})
out.funding = ser(txF)
console.log('session funding proof ok')

// ---- ticket A executes in the test: its leaves, then the shielded output (MockRouter pays 2x)
if (leaves.length !== shieldLeaves) throw new Error('tree changed')
push(txA)
const memeOut = afterAdapterFee(SIZE) * 2n
const pos = new Note({ owner: alice, keyIndex: kA.keyIndex, blinding: kA.blinding, amount: memeOut, asset: M })
if (pos.pubkey !== kA.notePubkey) throw new Error('note key mismatch')
leaves.push(pos.commitment, ZERO_VALUE)
out.position = ser({ amount: memeOut, commitment: toHex(pos.commitment), index: leaves.length - 2 })

// ---- sell tickets of that position: 100% and 50% (rounded), tokenOut fixed to WHYPE, gas from g
const sells = planSellTickets(memeOut)
for (const [i, s] of sells.entries()) {
  const k = ticketKeys(alice, 2 + i)
  const data = encodeTicketData({ orderSigner: k.orderSigner, notePubkey: k.notePubkey, blinding: k.blinding, tokenOut: ADDR.whype, expiry: EXPIRY })
  const tx = await buildVaultTransaction({
    tree: buildVaultTree(leaves), artifacts,
    ...sellTicketTx({ keys: alice, token: ADDR.meme, adapter: ADDR.ticketAdapter, position: pos, amount: s.amount, gasNote: g, gasFee: GAS_FEE, relayer: ADDR.ticketAdapter, adapterData: data }),
  })
  out[`sell${s.fractionBps / 100}`] = ticketJson(tx, k, { amount: s.amount, change: s.change })
  console.log(`sell ticket ${s.fractionBps / 100}% proof ok`)
}

// ---- cross-check vector: an order signed by the client library must verify in the contract
const order = buildTicketOrder({
  ticket: ticketIdOf(dataA),
  exec: { target: ADDR.router, callData: swapCall, nativeIn: false, nativeOut: false, usePermit2: false },
  tokenOut: ADDR.meme, minOut: 19n * E18 / 10n, nowSec: 1_900_000_000, ttlSec: 10,
  encryptedOutput: ticketOutputCiphertext(alice, kA, ADDR.meme),
})
const domain = ticketDomain(CHAIN_ID, ADDR.ticketAdapter)
out.sdkOrder = ser({ order, digest: hashTicketOrder(domain, order), signature: await signTicketOrder(kA.orderKey, domain, order) })
// two-leg order (Montra via KNTQ shape): leg 2 fields must hash the same in the client library and in the contract
const order2 = buildTicketOrder({
  ticket: ticketIdOf(dataA),
  exec: {
    target: ADDR.router, callData: swapCall, nativeIn: false, nativeOut: false, usePermit2: false,
    mid: ADDR.whype, target2: ADDR.swapAdapter, callData2: '0x12345678' + '00'.repeat(64) as `0x${string}`, amountOffset2: 36n, usePermit2Leg2: true,
  },
  tokenOut: ADDR.meme, minOut: 19n * E18 / 10n, nowSec: 1_900_000_000, ttlSec: 10,
  encryptedOutput: ticketOutputCiphertext(alice, kA, ADDR.meme),
})
out.sdkOrder2 = ser({ order: order2, digest: hashTicketOrder(domain, order2), signature: await signTicketOrder(kA.orderKey, domain, order2) })

const outDir = resolve(import.meta.dirname, '../test/fixtures')
mkdirSync(outDir, { recursive: true })
writeFileSync(`${outDir}/tickets.json`, JSON.stringify(ser({ addresses: ADDR, chainId: CHAIN_ID, eip712: TICKET_EIP712, size: SIZE, fee: FEE, gasFee: GAS_FEE, expiry: EXPIRY, ...out }), null, 2))
console.log('fixtures written', `${outDir}/tickets.json`)
process.exit(0)
