/**
 * Sotto Connect's third-party tier over the REAL wallet (VaultWalletAdapter over SottoVaultWallet) with a mocked relayer,
 * indexer, RPC and prover. `land` / `chain`: what the mocked chain took.
 */
import assert from 'node:assert/strict'
import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from 'viem'
import { SottoKeys, encodePaymentLink, vaultAbi, type Route } from '@sotto/client'
import { SottoConnect, type ConnectBackend, type ConnectGrants, type DappSpend } from '../src/connect'
import { VaultWalletAdapter } from '../src/privateWallet'
import { mockVault, seed, ADAPTER, MEME, TX_HASH, USDC, VAULT, WHYPE } from '../../client/test/mockVault'

export const SHOP = 'https://shop.example'
export const BOB = encodePaymentLink(new SottoKeys(seed('bob')).address, { withKey: true })
export const U = 10n ** 6n
export const W = 10n ** 15n
export const F = 50_000n
export const FEES = { swap: { [USDC]: F, [WHYPE]: W }, transfer: { [USDC]: F, [WHYPE]: W } }

export function setup(o: Parameters<typeof mockVault>[0] & { routes?: (amountIn: bigint) => { out: bigint; name?: string }[] }) {
  const m = mockVault(o)
  const inner = m.w as any
  const a = new VaultWalletAdapter({
    network: { chainId: 31337, name: 'Local', rpcUrl: 'http://rpc', currency: { name: 'H', symbol: 'H', decimals: 18 }, tokens: [], private: { deployment: m.w.dep } },
    indexerUrl: 'http://idx', relayerUrl: 'http://rel', artifacts: {},
  } as any, m.keys, 'x') as any
  a.w = m.w
  m.w.onProgress = (p) => a.progress(p)
  const floors: bigint[] = []
  const quoted: bigint[] = []
  inner.quoteRoutes = async (tokenIn: Address, tokenOut: Address, amountIn: bigint) => {
    quoted.push(amountIn)
    return (o.routes?.(amountIn) ?? [{ out: amountIn * 2n }]).map((r, i) => ({ venue: 'montra', description: r.name ?? `route ${i}`, tokenIn, tokenOut, amountIn, amountOut: r.out }) as unknown as Route)
  }
  inner.routeExecution = async (_r: Route, minOut: bigint) => {
    floors.push(minOut)
    return { target: ADAPTER, callData: '0x', nativeIn: false, nativeOut: false, usePermit2: false }
  }
  const grants: ConnectGrants = {}
  const windows: { kind: string; payload: any; first: any }[] = []
  const disk: DappSpend[] = []
  /** onOpen: the window is there, the wallet's part of it not yet; onWindow: the user looks at the whole of it */
  const s = { t: 1_000_000, onOpen: (_k: string): void => {}, onWindow: (_k: string, _p: any): unknown => true }
  const dapps = {
    blocked: async () => false, knownSymbols: () => ['USDC'], address: () => ({ address: 'x', link: 'x' }), seesAccount: () => false, wait: async (_ms: number) => {},
    book: () => ({
      list: () => structuredClone(disk).map((x) => ({ ...x, mine: true })),
      save: async (x: DappSpend) => {
        const i = disk.findIndex((y) => y.id === x.id)
        disk[i < 0 ? disk.length : i] = structuredClone(x)
      },
    }),
    token: async (_c: number, t: Address) => ({ symbol: t === USDC ? 'USDC' : t === WHYPE ? 'WHYPE' : 'MEME', decimals: t === USDC ? 6 : 18, verified: t !== MEME }),
  }
  const b = {
    unlocked: () => true, ensureUnlocked: async () => {}, grants: () => grants, saveGrants: async () => {},
    approve: async (_o: string, kind: string, payload: any, gone?: AbortSignal, rest?: () => Promise<any>) => {
      const w = { kind, payload, first: payload }
      windows.push(w)
      s.onOpen(kind)
      const left = new Promise((_, no) => gone?.addEventListener('abort', () => no(Object.assign(new Error('gone'), { code: 4001 })), { once: true }))
      const whole = (async () => {
        if (rest) w.payload = await rest()
        return s.onWindow(kind, w.payload)
      })()
      const r = await Promise.race([whole, left])
      if (r instanceof Error) throw r
      return r
    },
    publicAddress: () => '0x', network: async () => ({ chainId: 31337, name: 'Local', whype: WHYPE, usdc: USDC }), wallet: () => a,
    run: (fn: any) => fn(), emit() {}, now: () => s.t,
    dapps,
  } as unknown as ConnectBackend
  const c = new SottoConnect(b, { officialDomains: ['sottoprivacy.xyz'], dev: false })
  const req = (method: string, params?: unknown, origin = SHOP): Promise<any> => c.handle(origin, { method, params })
  /** the chain took submission `i`; with `other`, another transaction spent its notes */
  const land = (i: number, other = false) => {
    const { inputNullifiers, outputCommitments } = m.env.submitted[i].body.proof
    inner.indexer.spentBy = async (_p: string, nulls: string[]) => {
      const nullifier = nulls.find((n) => inputNullifiers.includes(n))
      return nullifier ? { nullifier, tx: TX_HASH } : null
    }
    m.env.receipt = { status: 'success', blockNumber: 9n, logs: [
      ...inputNullifiers.map((n: Hex) => event('NewNullifier', n)),
      ...(other ? [] : outputCommitments.map((x: Hex, k: number) => event('NewCommitment', x, k))),
    ] }
  }
  return { ...m, inner, dapps, a, b, c, req, windows, floors, quoted, s, grants, disk, land }
}
/** a vault log as the receipt has it (the indexed flags are those of the client library's ABI) */
function event(eventName: 'NewCommitment' | 'NewNullifier', value: Hex, index = 0, encryptedOutput: Hex = '0x') {
  const e = (vaultAbi as readonly any[]).find((x) => x.type === 'event' && x.name === eventName)
  const args: Record<string, unknown> = { nullifier: value, commitment: value, index: BigInt(index), encryptedOutput }
  return {
    address: VAULT, topics: encodeEventTopics({ abi: [e], eventName, args } as any) as string[],
    data: encodeAbiParameters(e.inputs.filter((x: any) => !x.indexed), e.inputs.filter((x: any) => !x.indexed).map((x: any) => args[x.name])),
  }
}
export const err = (p: Promise<unknown>) => p.then(() => assert.fail('expected an error'), (e) => e as { code: number; message: string; data: any })
/** what a submitted transaction takes out of the private balance of the traded token */
export const leaves = (x: { body: any }) => -BigInt(x.body.extData.extAmount) + BigInt(x.body.extData.fee)

/** every submission lands at once, `accept` says which: its notes are spent, its outputs are new notes */
export function chain(x: ReturnType<typeof setup>, accept: (i: number) => boolean = () => true) {
  const { env } = x
  const push = env.submitted.push.bind(env.submitted)
  env.submitted.push = (...a) => {
    const i = env.submitted.length
    const n = push(...a)
    if (!accept(i)) return n
    const { proof, extData } = a[0].body
    const encrypted = [extData.encryptedOutput1, extData.encryptedOutput2, extData.encryptedGasOutput]
    const logs = proof.inputNullifiers.map((v: Hex) => event('NewNullifier', v))
    proof.outputCommitments.forEach((c: Hex, k: number) => {
      const index = env.rows.length
      env.rows.push({ index, commitment: c, encryptedOutput: encrypted[k] ?? '0x' } as any)
      logs.push(event('NewCommitment', c, index, encrypted[k] ?? '0x'))
    })
    ;(env as any).spentNullifiers = [...((env as any).spentNullifiers ?? []), ...proof.inputNullifiers]
    env.receipt = { status: 'success', blockNumber: 10n + BigInt(i), logs } as any
    return n
  }
}
