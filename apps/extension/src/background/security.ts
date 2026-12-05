/**
 * Checks shown on every confirm screen. Everything runs locally (client scanner functions + local phishing lists +
 * the chain RPC for simulation): the origin you visit and the transaction you are about to sign are NOT sent to our
 * indexer. (The indexer's /v1/scan/* endpoints would see both; we deliberately do not call them from the wallet.)
 */
import { checkDomain, explainCall, simulateCall, checkToken, SOTTO_SEED_MESSAGE, type Finding, type Verdict, type DomainReport, type TokenReport } from '@sotto/client'
import { getAddress, hexToBytes, isHex, type Address, type Hex, type PublicClient } from 'viem'

export interface PhishingLists {
  blocked: Set<string>
  allowed: Set<string>
  /** known drainer / scam addresses (lowercase) */
  addresses: Set<string>
  loadedAt: number | null
}

export const emptyLists = (): PhishingLists => ({ blocked: new Set(), allowed: new Set(), addresses: new Set(), loadedAt: null })

export interface Report {
  verdict: Verdict
  findings: Finding[]
}

export const worst = (fs: Finding[]): Verdict =>
  fs.some((f) => f.level === 'danger') ? 'danger' : fs.some((f) => f.level === 'caution') ? 'caution' : 'safe'

const f = (level: Verdict, code: string, message: string): Finding => ({ level, code, message })

// ------------------------------------------------------------------ origin

export function assessOrigin(origin: string, lists: PhishingLists, official: readonly string[] = []): DomainReport {
  const r = checkDomain(origin, lists.blocked, [...official], lists.allowed)
  const findings = [...r.findings]
  const u = new URL(origin)
  if (u.protocol === 'http:') findings.push(f('caution', 'LOCAL_SITE', 'Local development site (http on this computer)'))
  if (lists.loadedAt === null) findings.push(f('caution', 'LISTS_UNAVAILABLE', 'Phishing lists are not loaded yet: the site could not be checked against them'))
  return { host: r.host, verdict: worst(findings), findings }
}

// ------------------------------------------------------------------ personal_sign

const SIWE = /^(?:(?<scheme>[a-z][a-z0-9+.-]*):\/\/)?(?<domain>[^\s]+) wants you to sign in with your Ethereum account:\n(?<address>0x[a-fA-F0-9]{40})/

/** decodes a personal_sign payload: readable text or raw bytes */
export function decodeMessage(data: string): { text: string | null; bytes: number } {
  if (!isHex(data)) return { text: data, bytes: new TextEncoder().encode(data).length }
  const b = hexToBytes(data as Hex)
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(b)
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0e-\x1f]/.test(text)) return { text: null, bytes: b.length }
    return { text, bytes: b.length }
  } catch {
    return { text: null, bytes: b.length }
  }
}

export function analyzeMessage(data: string, origin: string, address: string): Report & { text: string | null } {
  const { text, bytes } = decodeMessage(data)
  const findings: Finding[] = []
  if (text === null) {
    findings.push(bytes === 32
      ? f('danger', 'HASH_SIGNATURE', 'Signs a raw 32-byte hash: it can stand for a transaction or order you cannot read. Do not sign unless you know why.')
      : f('caution', 'BLIND_SIGNATURE', `Unreadable binary message (${bytes} bytes)`))
  } else {
    if (text.trim() === SOTTO_SEED_MESSAGE.trim() || /private account v1[\s\S]*signature is your private key/i.test(text)) {
      findings.push(f('danger', 'PRIVATE_KEY_MESSAGE', 'This signature would BE the key to a private balance. This wallet never needs it: a site asking for it is stealing.'))
    }
    const m = SIWE.exec(text)
    if (m?.groups) {
      const host = new URL(origin).host
      if (m.groups.domain !== host) findings.push(f('danger', 'SIWE_DOMAIN_MISMATCH', `Sign-in message is for "${m.groups.domain}" but the request comes from "${host}"`))
      else findings.push(f('safe', 'SIWE', 'Sign-in request for this site'))
      if (getAddress(m.groups.address) !== getAddress(address)) findings.push(f('danger', 'SIWE_ADDRESS_MISMATCH', 'Sign-in message names a different address'))
    }
  }
  return { text, verdict: worst(findings), findings }
}

// ------------------------------------------------------------------ eth_signTypedData_v4

export interface TypedData {
  types: Record<string, { name: string; type: string }[]>
  primaryType: string
  domain: { name?: string; version?: string; chainId?: number | string; verifyingContract?: string; salt?: string }
  message: Record<string, any>
}

export function parseTypedData(raw: unknown): TypedData {
  const td = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!td || typeof td !== 'object' || !td.types || !td.primaryType || !td.message || typeof td.domain !== 'object') throw new Error('invalid typed data')
  return td as TypedData
}

const big = (v: unknown) => {
  try {
    return BigInt(v as any)
  } catch {
    return 0n
  }
}
const YEAR = 365 * 24 * 3600

export function analyzeTypedData(td: TypedData, ctx: { chainId: number; drainers?: Set<string>; nowSec?: number }): Report {
  const findings: Finding[] = []
  const now = ctx.nowSec ?? Math.floor(Date.now() / 1000)
  const m = td.message ?? {}
  if (td.domain.chainId !== undefined && Number(big(td.domain.chainId)) !== ctx.chainId) {
    findings.push(f('danger', 'CHAIN_MISMATCH', `Signature is for chain ${big(td.domain.chainId)}, not the current chain ${ctx.chainId}`))
  }
  const farFuture = (t: unknown) => big(t) > BigInt(now + YEAR)
  switch (td.primaryType) {
    case 'Permit': {
      // EIP-2612: off-chain approval of an ERC-20
      const unlimited = big(m.value) >= 2n ** 128n
      findings.push(unlimited
        ? f('danger', 'UNLIMITED_PERMIT', `Gasless UNLIMITED approval: ${m.spender} could take all of this token (${td.domain.verifyingContract}) at any time`)
        : f('caution', 'PERMIT', `Gasless approval: ${m.spender} may move up to ${m.value} units of ${td.domain.name ?? td.domain.verifyingContract}`))
      if (farFuture(m.deadline)) findings.push(f('caution', 'LONG_DEADLINE', 'The permission stays valid for more than a year'))
      break
    }
    case 'PermitSingle':
    case 'PermitBatch': {
      // Uniswap Permit2 allowance
      const details = Array.isArray(m.details) ? m.details : [m.details ?? {}]
      const unlimited = details.some((d: any) => big(d?.amount) >= 2n ** 159n)
      findings.push(unlimited
        ? f('danger', 'UNLIMITED_PERMIT2', `Permit2 UNLIMITED allowance to ${m.spender}: it could take these tokens at any time`)
        : f('caution', 'PERMIT2', `Permit2 allowance to ${m.spender}: check the amount and expiry`))
      if (details.some((d: any) => farFuture(d?.expiration)) || farFuture(m.sigDeadline)) findings.push(f('caution', 'LONG_DEADLINE', 'The permission stays valid for more than a year'))
      break
    }
    case 'PermitTransferFrom':
    case 'PermitBatchTransferFrom':
    case 'PermitWitnessTransferFrom':
      findings.push(f('caution', 'PERMIT2_TRANSFER', `Permit2 transfer: ${m.spender} can move the listed tokens once`))
      break
    case 'OrderComponents':
    case 'Order':
      findings.push(f('danger', 'NFT_ORDER', 'Marketplace order: signing lists your assets for sale. Drainers use orders that sell everything for nothing.'))
      break
    default:
      findings.push(f('caution', 'TYPED_DATA', `Structured signature "${td.primaryType}" for ${td.domain.name ?? 'an unnamed app'}: read the fields`))
  }
  const parties = [m.spender, m.operator, m.to, m.taker, td.domain.verifyingContract].filter((x) => typeof x === 'string') as string[]
  if (ctx.drainers && parties.some((p) => ctx.drainers!.has(p.toLowerCase()))) {
    findings.push(f('danger', 'KNOWN_DRAINER', 'An address in this signature is on a public scam / drainer list'))
  }
  return { verdict: worst(findings), findings }
}

// ------------------------------------------------------------------ eth_sendTransaction

export interface TxRequest {
  from: Address
  to?: Address
  data?: Hex
  value?: bigint
}

export interface TxReport extends Report {
  function: string | null
  selector: string
  simulation: { ok: true } | { ok: false; reason: string } | null
  token?: TokenReport
}

/** addresses an approve / setApprovalForAll / transfer hands power or funds to */
export function counterparties(tx: TxRequest): string[] {
  const out: string[] = []
  if (tx.to) out.push(tx.to)
  const d = tx.data ?? '0x'
  const sel = d.slice(0, 10)
  if (['0x095ea7b3', '0xa22cb465', '0xa9059cbb', '0x39509351'].includes(sel) && d.length >= 74) out.push('0x' + d.slice(34, 74))
  return out.map((a) => a.toLowerCase())
}

export async function assessTransaction(client: PublicClient | null, tx: TxRequest, lists: PhishingLists): Promise<TxReport> {
  const findings: Finding[] = []
  if (!tx.to) {
    findings.push(f('caution', 'CONTRACT_DEPLOY', 'Deploys a new contract'))
    return { verdict: worst(findings), findings, function: null, selector: '0x', simulation: null }
  }
  const ex = explainCall({ to: tx.to, data: tx.data, value: tx.value })
  findings.push(...ex.findings)
  if (counterparties(tx).some((a) => lists.addresses.has(a))) {
    findings.push(f('danger', 'KNOWN_DRAINER', 'The receiver or spender is on a public scam / drainer list'))
  }
  let simulation: TxReport['simulation'] = null
  let token: TokenReport | undefined
  if (client) {
    const tokenCall = ['0x095ea7b3', '0xa9059cbb', '0x39509351'].includes(ex.selector)
    const [sim, tok] = await Promise.all([
      simulateCall(client, { from: tx.from, to: tx.to, data: tx.data, value: tx.value }),
      tokenCall ? checkToken(client, tx.to).catch(() => undefined) : Promise.resolve(undefined),
    ])
    simulation = sim
    token = tok
    if (!sim.ok) findings.push(f('danger', 'SIMULATION_FAILED', `The transaction would fail: ${sim.reason}`))
    if (tok) for (const x of tok.findings) if (x.level !== 'safe' || x.code === 'CANONICAL') findings.push({ ...x, message: `Token: ${x.message}` })
    if (!tx.data || tx.data === '0x') {
      const code = await client.getCode({ address: tx.to }).catch(() => undefined)
      if (code && code !== '0x') findings.push(f('caution', 'VALUE_TO_CONTRACT', 'Sends HYPE to a contract without calling a function'))
    }
  }
  return { verdict: worst(findings), findings, function: ex.function, selector: ex.selector, simulation, token }
}
