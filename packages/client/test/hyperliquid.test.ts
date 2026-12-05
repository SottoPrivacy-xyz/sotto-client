// Hyperliquid signing must match the official hyperliquid-python-sdk byte for byte.
// Vectors in fixtures-hyperliquid.json were produced by that SDK.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { privateKeyToAccount } from 'viem/accounts'
import { toHex } from 'viem'
import { msgpackEncode, actionHash, signL1Action, signUserAction, floatToWire, roundPrice, agentAccount, stealthAccount, SottoKeys } from '../src'

const V = JSON.parse(readFileSync(new URL('./fixtures-hyperliquid.json', import.meta.url), 'utf8'))
const w = privateKeyToAccount('0x0123456789012345678901234567890123456789012345678901234567890123')
const norm = (s: { r: string; s: string; v: number }) => ({ r: BigInt(s.r), s: BigInt(s.s), v: s.v })

test('test key matches the vectors', () => assert.equal(w.address, V.address))

test('msgpack encoding = python msgpack.packb', () => {
  for (const m of V.msgpack) assert.equal(toHex(msgpackEncode(m.action)).slice(2), m.hex, JSON.stringify(m.action))
})

test('L1 action hash + signature (orders, cancel, leverage) mainnet and testnet', async () => {
  for (const c of V.l1) {
    assert.equal(actionHash(c.action, c.nonce), c.hash)
    assert.deepEqual(norm(await signL1Action(w, c.action, c.nonce, c.mainnet)), norm(c.sig), `${c.action.type} mainnet=${c.mainnet}`)
  }
})

test('user-signed actions (approveAgent, usdSend, usdClassTransfer)', async () => {
  const types: Record<string, [{ name: string; type: string }[], string]> = {
    approveAgent: [[{ name: 'hyperliquidChain', type: 'string' }, { name: 'agentAddress', type: 'address' }, { name: 'agentName', type: 'string' }, { name: 'nonce', type: 'uint64' }], 'HyperliquidTransaction:ApproveAgent'],
    usdClassTransfer: [[{ name: 'hyperliquidChain', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'toPerp', type: 'bool' }, { name: 'nonce', type: 'uint64' }], 'HyperliquidTransaction:UsdClassTransfer'],
    usdSend: [[{ name: 'hyperliquidChain', type: 'string' }, { name: 'destination', type: 'string' }, { name: 'amount', type: 'string' }, { name: 'time', type: 'uint64' }], 'HyperliquidTransaction:UsdSend'],
  }
  for (const c of V.user) {
    const [t, primary] = types[c.kind]
    assert.deepEqual(norm(await signUserAction(w, { ...c.input }, t, primary, c.mainnet)), norm(c.sig), c.kind)
  }
})

test('floatToWire = python float_to_wire', () => {
  for (const [k, v] of Object.entries(V.wire) as [string, string][]) {
    if (v === 'ERR') assert.throws(() => floatToWire(Number(k)))
    else assert.equal(floatToWire(Number(k)), v, k)
  }
})

test('price rounding: 5 significant figures, 6 - szDecimals decimals', () => {
  assert.equal(roundPrice(3141.5926, 4), 3141.6) // ETH szDecimals 4 -> max 2 decimals, 5 sig figs
  assert.equal(roundPrice(97123.456, 5), 97123) // BTC
  assert.equal(roundPrice(0.123456789, 0), 0.12346)
  assert.equal(roundPrice(0.0001234567, 2), 0.0001) // 4 decimals max
})

test('agent and stealth keys are deterministic and distinct', () => {
  const k = new SottoKeys(new Uint8Array(32).fill(7))
  assert.equal(agentAccount(k, 0).address, agentAccount(k, 0).address)
  assert.notEqual(agentAccount(k, 0).address, agentAccount(k, 1).address)
  assert.notEqual(agentAccount(k, 0).address, stealthAccount(k, 0).address)
})

// ---- trader against a mock Hyperliquid API: actions are built and signed by the agent, responses parsed
import { recoverTypedDataAddress } from 'viem'
import { HyperliquidClient, HyperliquidTrader, actionHash as ah } from '../src'

function mockHl(onExchange: (body: any) => any) {
  const calls: any[] = []
  const f = (async (url: string, init: any) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body })
    let res: any
    if (url.endsWith('/info')) {
      res = {
        meta: { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }] },
        allMids: { BTC: '97000.5', ETH: '3050.25' },
        clearinghouseState: {
          assetPositions: [{ position: { coin: 'ETH', entryPx: '3050.1', leverage: { type: 'cross', value: 2 }, liquidationPx: '1600.5', marginUsed: '5.5', positionValue: '11.0', returnOnEquity: '0.01', szi: '0.0036', unrealizedPnl: '0.02', cumFunding: { sinceOpen: '-0.001' } }, type: 'oneWay' }],
          marginSummary: { accountValue: '13.0', totalMarginUsed: '5.5', totalNtlPos: '11.0' }, withdrawable: '7.5',
        },
        openOrders: [],
      }[body.type as string]
    } else res = onExchange(body)
    return new Response(JSON.stringify(res), { status: 200 })
  }) as unknown as typeof fetch
  return { hl: new HyperliquidClient({ fetch: f }), calls }
}

test('trader: market open is an IOC limit at mid+5%, signed by the agent', async () => {
  const agent = privateKeyToAccount('0x' + '11'.repeat(32) as `0x${string}`)
  const { hl, calls } = mockHl(() => ({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.0036', avgPx: '3050.1', oid: 77 } }] } } }))
  const t = new HyperliquidTrader(hl, '0x00000000000000000000000000000000000000aa', agent)
  const r = await t.marketOpen('ETH', true, 0.0036)
  assert.deepEqual(r, { oid: 77, status: 'filled', filledSize: '0.0036', avgPx: '3050.1' })
  const ex = calls.find((c) => c.url.endsWith('/exchange')).body
  assert.deepEqual(ex.action, { type: 'order', orders: [{ a: 1, b: true, p: '3202.8', s: '0.0036', r: false, t: { limit: { tif: 'Ioc' } } }], grouping: 'na' })
  const signer = await recoverTypedDataAddress({
    domain: { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' },
    types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
    primaryType: 'Agent', message: { source: 'a', connectionId: ah(ex.action, ex.nonce) },
    signature: (ex.signature.r + ex.signature.s.slice(2) + ex.signature.v.toString(16)) as `0x${string}`,
  })
  assert.equal(signer, agent.address)
})

test('trader: rejected orders throw with the exchange message; positions are parsed', async () => {
  const agent = privateKeyToAccount('0x' + '22'.repeat(32) as `0x${string}`)
  const { hl } = mockHl(() => ({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order must have minimum value of $10.' }] } } }))
  const t = new HyperliquidTrader(hl, '0x00000000000000000000000000000000000000aa', agent)
  await assert.rejects(t.marketOpen('ETH', true, 0.001), /minimum value of \$10/)
  const [p] = await t.positions()
  assert.equal(p.coin, 'ETH'); assert.equal(p.side, 'long'); assert.equal(p.liquidationPx, 1600.5); assert.equal(p.fundingSinceOpen, 0.001)
  const [risk] = await t.liquidationRisk()
  assert.ok(risk.distancePct! > 40 && !risk.warn)
  assert.deepEqual(await t.account(), { equity: 13, withdrawable: 7.5, marginUsed: 5.5, positionValue: 11 })
})
