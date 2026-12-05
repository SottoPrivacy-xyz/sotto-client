/**
 * Sotto solver + oracle (v0) for private Hyperliquid accounts.
 *  FUND:   PerpEscrow.FundRequested -> random delay -> usdSend(nominal) on HyperCore to the stealth account
 *          -> confirm the transfer in Hyperliquid's ledger -> PerpEscrow.confirm(id) (solver is repaid on Elysium)
 *  RETURN: user posts a ticket signed by the stealth key + sends USDC to the solver on HyperCore
 *          -> solver sees it in the ledger -> PerpEscrow.returnFunds() shields it into the user's note
 * Trusted in v0 (documented): this operator. Elysium's HyperCore hooks remove it in v1.
 */
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPublicClient, createWalletClient, http, getAddress, parseAbi, verifyMessage, formatUnits, type Address, type Hex } from 'viem'
import { privateKeyToAccount, nonceManager } from 'viem/accounts'
import { signUsdSend, hlExchange, hlIncomingUsd, ticketMessage, type ReturnTicket, erc20Abi } from '@sotto/client'

function loadEnv() {
  const p = resolve(process.cwd(), '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
}
loadEnv()
const env = (k: string, d?: string) => process.env[k] || d
const RPC_URL = env('RPC_URL', 'https://rpc.elysium.kinetiq.xyz')!
const dep = JSON.parse(readFileSync(resolve(env('DEPLOYMENT', '../../packages/client/deployments/99901.json')!), 'utf8'))
if (!dep.perpEscrow) throw new Error('deployment has no perpEscrow (run script/DeployPerps.s.sol first)')
if (!env('SOLVER_PRIVATE_KEY')) throw new Error('SOLVER_PRIVATE_KEY is not set')
const ESCROW = getAddress(dep.perpEscrow)
const USDC = getAddress(dep.USDC)
const HL_API = env('HL_API', 'https://api.hyperliquid.xyz')!
const HL_MAINNET = env('HL_MAINNET', 'true') === 'true'
const DRY = !!env('DRY_RUN')
const DMIN = Number(env('DELAY_MIN_S', '15'))
const DMAX = Number(env('DELAY_MAX_S', '120'))
const STATE_FILE = resolve(env('STATE_FILE', './solver-state.json')!)
const PORT = Number(env('PORT', '8083'))

const solver = privateKeyToAccount(env('SOLVER_PRIVATE_KEY') as Hex, { nonceManager })
const oracle = env('ORACLE_PRIVATE_KEY') ? privateKeyToAccount(env('ORACLE_PRIVATE_KEY') as Hex, { nonceManager }) : solver
const transport = http(RPC_URL, { retryCount: 3 })
const pub = createPublicClient({ transport })
const chainId = await pub.getChainId()
const chain = { id: chainId, name: `elysium-${chainId}`, nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } } as const
const solverWallet = createWalletClient({ account: solver, chain, transport })
const oracleWallet = createWalletClient({ account: oracle, chain, transport })

const escrowAbi = parseAbi([
  'event FundRequested(uint256 indexed id, address indexed stealth, uint256 nominal, uint256 fee)',
  'function getRequest(uint256 id) view returns ((address stealth, uint64 createdAt, uint8 status, uint128 nominal, uint128 fee, uint256 refundPubkey, uint256 refundBlinding, bytes32 refundEncHash))',
  'function confirm(uint256 id)',
  'function returnFunds(uint256 amount, uint256 notePubkey, uint256 blinding, bytes encryptedOutput)',
  'function solver() view returns (address)',
  'function oracle() view returns (address)',
  'function fundingFeeBps() view returns (uint16)',
])

// ---------------------------------------------------------------- state (survives restarts: never fund twice)
interface State {
  cursor: string
  funds: Record<string, { stealth: Address; nominal: string; sent?: boolean; confirmed?: boolean; requestedAt: number }>
  tickets: Record<string, ReturnTicket & { done?: boolean; tx?: Hex }>
  consumed: Record<string, string> // stealth -> amount6 already matched to tickets
}
const state: State = existsSync(STATE_FILE)
  ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  : { cursor: String(dep.deployBlock ?? 0), funds: {}, tickets: {}, consumed: {} }
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------- funding
async function scanRequests() {
  const head = await pub.getBlockNumber({ cacheTime: 0 })
  let c = BigInt(state.cursor)
  while (c < head) {
    const to = c + 1900n < head ? c + 1900n : head
    const logs = await pub.getContractEvents({ address: ESCROW, abi: escrowAbi, eventName: 'FundRequested', fromBlock: c + 1n, toBlock: to })
    for (const l of logs) {
      const { id, stealth, nominal } = l.args as { id: bigint; stealth: Address; nominal: bigint }
      if (!state.funds[id.toString()]) {
        state.funds[id.toString()] = { stealth, nominal: nominal.toString(), requestedAt: Date.now() }
        console.log(`request #${id}: ${formatUnits(nominal, 6)} USDC -> ${stealth}`)
        void fund(id)
      }
    }
    c = to
    state.cursor = c.toString()
    save()
  }
}

async function fund(id: bigint) {
  const f = state.funds[id.toString()]
  try {
    const r = await pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'getRequest', args: [id] })
    if (r.status !== 1) return // not pending anymore (refunded/confirmed)
    if (!f.sent) {
      const delay = (DMIN + Math.random() * (DMAX - DMIN)) * 1000
      await sleep(delay)
      if (!DRY) await hlExchange(await signUsdSend(solver, f.stealth, BigInt(f.nominal), HL_MAINNET), HL_API)
      f.sent = true
      save()
      console.log(`request #${id}: sent ${formatUnits(BigInt(f.nominal), 6)} USDC on HyperCore${DRY ? ' (DRY RUN)' : ''}`)
    }
    // oracle: wait until Hyperliquid's ledger shows the transfer
    for (let i = 0; i < 60 && !DRY; i++) {
      const got = await hlIncomingUsd(f.stealth, solver.address, f.requestedAt - 60_000, HL_API)
      if (got >= BigInt(f.nominal)) break
      if (i === 59) throw new Error('transfer not visible in the Hyperliquid ledger')
      await sleep(2000)
    }
    const hash = await oracleWallet.writeContract({ address: ESCROW, abi: escrowAbi, functionName: 'confirm', args: [id] })
    await pub.waitForTransactionReceipt({ hash })
    f.confirmed = true
    save()
    console.log(`request #${id}: confirmed ${hash}`)
  } catch (e) {
    console.error(`request #${id}: ${(e as Error).message.split('\n')[0]} (will retry)`)
    setTimeout(() => void fund(id), 30_000)
  }
}

// ---------------------------------------------------------------- returns
async function processTickets() {
  for (const [key, t] of Object.entries(state.tickets)) {
    if (t.done) continue
    const stealth = t.stealth.toLowerCase()
    const need = BigInt(t.amount6)
    const received = DRY ? need + BigInt(state.consumed[stealth] ?? '0') : await hlIncomingUsd(solver.address, t.stealth, t.createdAt - 60_000, HL_API)
    const used = BigInt(state.consumed[stealth] ?? '0')
    if (received - used < need) continue
    try {
      const allowance = await pub.readContract({ address: USDC, abi: erc20Abi, functionName: 'allowance', args: [solver.address, ESCROW] })
      if (allowance < need) {
        const h = await solverWallet.writeContract({ address: USDC, abi: erc20Abi, functionName: 'approve', args: [ESCROW, 2n ** 255n] })
        await pub.waitForTransactionReceipt({ hash: h })
      }
      const hash = await solverWallet.writeContract({
        address: ESCROW, abi: escrowAbi, functionName: 'returnFunds', args: [need, BigInt(t.notePubkey), BigInt(t.blinding), t.encryptedOutput],
      })
      await pub.waitForTransactionReceipt({ hash })
      state.consumed[stealth] = (used + need).toString()
      t.done = true
      t.tx = hash
      save()
      console.log(`return ${key}: shielded ${formatUnits(need, 6)} USDC, ${hash}`)
    } catch (e) {
      console.error(`return ${key}: ${(e as Error).message.split('\n')[0]}`)
    }
  }
}

// ---------------------------------------------------------------- http
function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' })
  res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
}
async function body(req: IncomingMessage) {
  let s = ''
  for await (const c of req) {
    s += c
    if (s.length > 50_000) throw new Error('too large')
  }
  return JSON.parse(s || '{}')
}

createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/v1/info') {
      const [bal, feeBps] = await Promise.all([
        pub.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [solver.address] }),
        pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'fundingFeeBps' }),
      ])
      return send(res, 200, { solver: solver.address, oracle: oracle.address, escrow: ESCROW, fundingFeeBps: feeBps, nominals: [100, 500, 1000, 5000], elysiumUsdc: formatUnits(bal, 6), dryRun: DRY })
    }
    if (url.pathname === '/v1/return' && req.method === 'POST') {
      const t = (await body(req)) as ReturnTicket
      const { signature, ...rest } = t
      const ok = await verifyMessage({ address: getAddress(t.stealth), message: ticketMessage(rest), signature: signature! })
      if (!ok) return send(res, 400, { error: 'bad signature' })
      if (BigInt(t.amount6) <= 0n || BigInt(t.amount6) > 100_000n * 10n ** 6n) return send(res, 400, { error: 'bad amount' })
      if (Math.abs(Date.now() - t.createdAt) > 10 * 60_000) return send(res, 400, { error: 'stale ticket' })
      const key = `${t.stealth.toLowerCase()}:${t.createdAt}`
      state.tickets[key] = t
      save()
      return send(res, 200, { accepted: key, sendTo: solver.address, amount: formatUnits(BigInt(t.amount6), 6) })
    }
    if (url.pathname.startsWith('/v1/return/')) {
      const t = state.tickets[decodeURIComponent(url.pathname.split('/')[3])]
      return t ? send(res, 200, { done: !!t.done, tx: t.tx ?? null }) : send(res, 404, { error: 'unknown ticket' })
    }
    send(res, 404, { error: 'not found' })
  } catch (e) {
    send(res, 400, { error: (e as Error).message.split('\n')[0] })
  }
}).listen(PORT, () => console.log(`sotto solver ${solver.address} (oracle ${oracle.address}) on :${PORT}, escrow ${ESCROW}${DRY ? ', DRY RUN' : ''}`))

for (const [id, f] of Object.entries(state.funds)) if (!f.confirmed) void fund(BigInt(id))
for (;;) {
  try {
    await scanRequests()
    await processTickets()
  } catch (e) {
    console.error('loop:', (e as Error).message.split('\n')[0])
  }
  await sleep(3000)
}
