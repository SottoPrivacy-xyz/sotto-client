/**
 * Universal Router 2.1.x input layout of the Uniswap v2 / v3 venues (uniswap.ts). The router on Elysium
 * (0xA13f...4b45, UR 2.1.2) decodes V2_SWAP_EXACT_IN / V3_SWAP_EXACT_IN as
 *   (address recipient, uint256 amountIn, uint256 amountOutMin, address[] | bytes path, bool payerIsUser, uint256[] minHopPriceX36)
 * and reverts with SliceOutOfBounds() on the 5-field layout of UR 1.x / 2.0 (mainnet fork, 2026-12-10). The byte layout
 * is pinned word by word here; scripts/uniswap-fork.ts runs the same calldata through a real VaultSwapAdapter on a fork.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodePacked, parseAbi, parseAbiParameters, type Address, type Hex } from 'viem'
import { assertRouteRecipient, findBestRoute, UNISWAP, type Route } from '../src'
import { WHYPE, MEME, ADAPTER, EVIL, E18 } from './mockVault'

const urAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])
const QUOTER = '0x00000000000000000000000000000000000Ab0Ab' as Address
const word = (x: bigint | number | string) => (typeof x === 'string' ? x.slice(2).toLowerCase().padStart(64, '0') : BigInt(x).toString(16).padStart(64, '0'))

/** quotes: v2 getAmountsOut -> 5e18 out, v3 quoteAllTiers -> best tier 3000 (0.3%) */
const client = {
  getCode: async () => '0x',
  readContract: async ({ args }: any) => [args[0], 5n * E18],
  simulateContract: async ({ args }: any) => ({ result: [[100, 500, 3000, 10000], [1n, 2n, args[2] * 3n, 3n]] }),
}

async function routes(): Promise<Route[]> {
  return findBestRoute({ client: client as any, tokenIn: WHYPE, tokenOut: MEME, amountIn: E18, whype: WHYPE, v3Quoter: QUOTER, montraTwoHop: false })
}

function urInput(r: Route, minOut: bigint, deadline: bigint): { command: Hex; input: Hex; deadline: bigint } {
  const ex = r.build(minOut, ADAPTER, deadline)
  assert.equal(ex.target, UNISWAP.universalRouter)
  assert.equal(ex.usePermit2, true)
  assert.equal(ex.nativeIn, false)
  assert.equal(ex.nativeOut, false)
  const d = decodeFunctionData({ abi: urAbi, data: ex.callData })
  assert.equal(d.functionName, 'execute')
  const [command, inputs, dl] = d.args
  assert.equal(inputs.length, 1)
  return { command, input: inputs[0], deadline: dl }
}

test('V2_SWAP_EXACT_IN: UR 2.1.x layout, 6 fields, word by word', async () => {
  const r = (await routes()).find((x) => x.venue === 'uniswap-v2')!
  const { command, input, deadline } = urInput(r, 123n, 777n)
  assert.equal(command, '0x08')
  assert.equal(deadline, 777n)
  const expected =
    '0x' +
    word(ADAPTER) + // recipient
    word(E18) + // amountIn
    word(123n) + // amountOutMin
    word(0xc0) + // offset of path (6 head words)
    word(1) + // payerIsUser = true (Permit2 from the adapter)
    word(0x120) + // offset of minHopPriceX36 = 0xc0 + 32 (length) + 2 * 32 (path)
    word(2) + word(WHYPE) + word(MEME) + // path
    word(0) // minHopPriceX36 = [] (no per-hop floor)
  assert.equal(input, expected)
  assert.equal((input.length - 2) / 2, 10 * 32)
})

test('V3_SWAP_EXACT_IN: UR 2.1.x layout, 6 fields, word by word', async () => {
  const r = (await routes()).find((x) => x.venue === 'uniswap-v3')!
  assert.equal(r.description, 'Uniswap v3 0.3%')
  const { command, input } = urInput(r, 456n, 888n)
  assert.equal(command, '0x00')
  const path = encodePacked(['address', 'uint24', 'address'], [WHYPE, 3000, MEME]) // 43 bytes
  const expected =
    '0x' +
    word(ADAPTER) +
    word(E18) +
    word(456n) +
    word(0xc0) + // offset of path
    word(1) + // payerIsUser
    word(0x120) + // offset of minHopPriceX36 = 0xc0 + 32 (length) + 64 (43 bytes padded)
    word(43) + path.slice(2).toLowerCase().padEnd(128, '0') + // path
    word(0) // minHopPriceX36 = []
  assert.equal(input, expected)
})

/**
 * UR 2.1.2 BytesLib.toLengthOffset(inputs, 5) for minHopPriceX36: lengthPtr = word 5, length = the word at lengthPtr,
 * SliceOutOfBounds() unless 32 * length + lengthPtr + 32 <= inputs.length. (Bytes past the input are read as 0 here; on
 * chain they are the rest of the calldata, which only makes the old layout fail harder.)
 */
function hopArrayOk(input: Hex): { ok: boolean; length: bigint } {
  const bytes = (input.length - 2) / 2
  const at = (o: bigint) => BigInt('0x' + (input.slice(2 + Number(o) * 2, 2 + Number(o) * 2 + 64) || '0').padEnd(64, '0'))
  const lengthPtr = at(160n)
  if (lengthPtr > BigInt(bytes)) return { ok: false, length: 0n }
  const length = at(lengthPtr)
  return { ok: 32n * length + lengthPtr + 32n <= BigInt(bytes), length }
}

test('UR 2.1.2 decoding model: the old 5-field layout hits SliceOutOfBounds, the client library input reads an empty per-hop array', async () => {
  const p = encodePacked(['address', 'uint24', 'address'], [WHYPE, 3000, MEME])
  const oldV3 = encodeAbiParameters(parseAbiParameters('address, uint256, uint256, bytes, bool'), [ADAPTER, E18, 1n, p, true])
  const oldV2 = encodeAbiParameters(parseAbiParameters('address, uint256, uint256, address[], bool'), [ADAPTER, E18, 1n, [WHYPE, MEME], true])
  assert.equal(hopArrayOk(oldV3).ok, false)
  assert.equal(hopArrayOk(oldV2).ok, false)
  const rs = (await routes()).filter((x) => x.venue === 'uniswap-v2' || x.venue === 'uniswap-v3')
  assert.equal(rs.length, 2)
  for (const r of rs) {
    const { input } = urInput(r, 1n, 1n)
    assert.deepEqual(hopArrayOk(input), { ok: true, length: 0n }, r.description)
    const full = decodeAbiParameters(
      parseAbiParameters(r.venue === 'uniswap-v2' ? 'address, uint256, uint256, address[], bool, uint256[]' : 'address, uint256, uint256, bytes, bool, uint256[]'),
      input,
    )
    assert.equal(full[0], ADAPTER)
    assert.equal(full[4], true)
    assert.deepEqual(full[5], [])
  }
})

test('via-WHYPE v2 and v3 paths keep the layout; the route check reads the 6-field input', async () => {
  const MID = getAddress('0x00000000000000000000000000000000000c0ffe')
  const rs = await findBestRoute({ client: client as any, tokenIn: MID, tokenOut: MEME, amountIn: E18, whype: WHYPE, v3Quoter: QUOTER, montraTwoHop: false })
  const v2via = rs.find((r) => r.venue === 'uniswap-v2' && r.description.includes('via'))!
  const v3via = rs.find((r) => r.venue === 'uniswap-v3' && r.description.includes('via'))!
  const a = decodeAbiParameters(parseAbiParameters('address, uint256, uint256, address[], bool, uint256[]'), urInput(v2via, 1n, 1n).input)
  assert.deepEqual(a[3], [MID, WHYPE, MEME])
  assert.deepEqual(a[5], [])
  const b = decodeAbiParameters(parseAbiParameters('address, uint256, uint256, bytes, bool, uint256[]'), urInput(v3via, 1n, 1n).input)
  assert.equal(b[3], encodePacked(['address', 'uint24', 'address', 'uint24', 'address'], [MID, 3000, WHYPE, 3000, MEME]))
  assert.deepEqual(b[5], [])
  const c = { adapter: ADAPTER, tokenIn: MID, tokenOut: MEME }
  for (const r of rs.filter((x) => x.venue === 'uniswap-v2' || x.venue === 'uniswap-v3')) {
    assertRouteRecipient(r.build(1n, ADAPTER, 1n), c)
    assert.throws(() => assertRouteRecipient(r.build(1n, EVIL, 1n), c), /pays 0x000000000000000000000000000000000000dEaD/)
  }
  // a 5-field input (older routers) is still read by the route check: the recipient is word 0 in both layouts
  const old = encodeAbiParameters(parseAbiParameters('address, uint256, uint256, address[], bool'), [EVIL, 1n, 1n, [MID, MEME], true])
  const data = encodeFunctionData({ abi: urAbi, functionName: 'execute', args: ['0x08', [old], 1n] })
  assert.throws(() => assertRouteRecipient({ target: UNISWAP.universalRouter, callData: data }, c), /pays/)
})
