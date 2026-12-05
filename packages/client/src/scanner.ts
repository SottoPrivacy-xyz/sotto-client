import { getAddress, parseAbi, toFunctionSelector, type Address, type Hex, type PublicClient } from 'viem'
import { MONTRA } from './montra'
import { PRODUCT_TAG } from './domains'

/**
 * Sotto Scanner: free safety checks for tokens, sites, approvals and transactions (the traffic entry point).
 * Everything runs from public chain data; nothing here needs or reveals the user's private notes.
 */

export type Verdict = 'safe' | 'caution' | 'danger'
export interface Finding {
  level: Verdict
  code: string
  message: string
}

const worst = (fs: Finding[]): Verdict =>
  fs.some((f) => f.level === 'danger') ? 'danger' : fs.some((f) => f.level === 'caution') ? 'caution' : 'safe'

// ------------------------------------------------------------------ canonical assets (Elysium mainnet)
export const CANONICAL: Record<string, Address> = {
  WHYPE: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81',
  HYPE: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81',
  USDC: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65',
}

// ------------------------------------------------------------------ bytecode heuristics
/** 4-byte selectors that matter for scam detection, found as PUSH4 operands in runtime code */
const RISKY: { sig: string; level: Verdict; code: string; message: string }[] = [
  { sig: 'mint(address,uint256)', level: 'caution', code: 'MINT', message: 'Owner-style mint function: supply can be inflated' },
  { sig: 'mint(uint256)', level: 'caution', code: 'MINT', message: 'Mint function present' },
  { sig: 'blacklist(address)', level: 'danger', code: 'BLACKLIST', message: 'Blacklist function: your address can be blocked from selling' },
  { sig: 'addToBlacklist(address)', level: 'danger', code: 'BLACKLIST', message: 'Blacklist function: your address can be blocked from selling' },
  { sig: 'setBlacklist(address,bool)', level: 'danger', code: 'BLACKLIST', message: 'Blacklist function: your address can be blocked from selling' },
  { sig: 'blockBots(address[])', level: 'danger', code: 'BLACKLIST', message: 'Bot-block list: addresses can be blocked' },
  { sig: 'pause()', level: 'caution', code: 'PAUSE', message: 'Transfers can be paused by the owner' },
  { sig: 'setTaxes(uint256,uint256)', level: 'caution', code: 'TAX_SETTER', message: 'Owner can change buy/sell taxes' },
  { sig: 'setFees(uint256,uint256)', level: 'caution', code: 'TAX_SETTER', message: 'Owner can change fees' },
  { sig: 'setSellFee(uint256)', level: 'caution', code: 'TAX_SETTER', message: 'Owner can change the sell fee' },
  { sig: 'setMaxTxAmount(uint256)', level: 'caution', code: 'MAX_TX', message: 'Owner can limit transaction size (can block sells)' },
  { sig: 'enableTrading()', level: 'caution', code: 'TRADING_SWITCH', message: 'Trading can be switched on/off by the owner' },
  { sig: 'upgradeTo(address)', level: 'caution', code: 'UPGRADEABLE', message: 'Upgradeable: code can be replaced' },
  { sig: 'upgradeToAndCall(address,bytes)', level: 'caution', code: 'UPGRADEABLE', message: 'Upgradeable: code can be replaced' },
]

export function pushedSelectors(code: Hex): Set<string> {
  const out = new Set<string>()
  const b = code.slice(2)
  // walk opcodes so PUSH data is not misread as instructions
  for (let i = 0; i < b.length; ) {
    const op = parseInt(b.slice(i, i + 2), 16)
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f
      if (n === 4) out.add('0x' + b.slice(i + 2, i + 10))
      i += 2 + n * 2
    } else i += 2
  }
  return out
}

export function bytecodeFindings(code: Hex): Finding[] {
  const sels = pushedSelectors(code)
  const seen = new Set<string>()
  const fs: Finding[] = []
  for (const r of RISKY) {
    if (sels.has(toFunctionSelector(r.sig)) && !seen.has(r.code)) {
      seen.add(r.code)
      fs.push({ level: r.level, code: r.code, message: r.message })
    }
  }
  return fs
}

const EIP1967_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const erc20 = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function owner() view returns (address)',
])

export interface TokenReport {
  address: Address
  verdict: Verdict
  name?: string
  symbol?: string
  decimals?: number
  totalSupply?: string
  owner?: Address | null
  montraLaunch: boolean
  findings: Finding[]
}

/** Token check: canonical vs fake, owner powers, proxy, risky functions, Montra launch info */
export async function checkToken(client: PublicClient, token: Address): Promise<TokenReport> {
  const address = getAddress(token)
  const findings: Finding[] = []
  const code = (await client.getCode({ address })) ?? '0x'
  if (code === '0x') {
    return { address, verdict: 'danger', montraLaunch: false, findings: [{ level: 'danger', code: 'NOT_CONTRACT', message: 'No contract at this address' }] }
  }
  const read = async <T>(fn: 'name' | 'symbol' | 'decimals' | 'totalSupply' | 'owner'): Promise<T | undefined> => {
    try {
      return (await client.readContract({ address, abi: erc20, functionName: fn })) as T
    } catch {
      return undefined
    }
  }
  const [name, symbol, decimals, totalSupply, owner] = await Promise.all([
    read<string>('name'), read<string>('symbol'), read<number>('decimals'), read<bigint>('totalSupply'), read<Address>('owner'),
  ])
  if (symbol === undefined || decimals === undefined) findings.push({ level: 'danger', code: 'NOT_ERC20', message: 'Not a standard ERC-20' })

  // impersonation: a canonical symbol at a non-canonical address
  const sym = (symbol ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  for (const [canonSym, canonAddr] of Object.entries(CANONICAL)) {
    if (sym === canonSym || sym === `W${canonSym}` || (sym.includes(canonSym) && sym.length <= canonSym.length + 2)) {
      if (getAddress(canonAddr) !== address) {
        findings.push({ level: 'danger', code: 'FAKE_CANONICAL', message: `Uses the ${canonSym} name but is NOT the official ${canonSym} (${canonAddr})` })
      }
      break
    }
  }
  if (Object.values(CANONICAL).some((a) => getAddress(a) === address)) {
    findings.push({ level: 'safe', code: 'CANONICAL', message: 'Official bridged token on Elysium' })
  }

  // Montra launch (EIP-1167 clone of Montra's token master)
  const montraLaunch = code.toLowerCase() === `0x363d3d373d3d3d363d73${MONTRA.tokenMaster.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`
  if (montraLaunch) {
    findings.push({ level: 'safe', code: 'MONTRA_LAUNCH', message: 'Genuine Montra launch (clone of the Montra token master, fixed supply, no owner)' })
  } else {
    findings.push(...bytecodeFindings(code))
    try {
      const impl = await client.getStorageAt({ address, slot: EIP1967_IMPL })
      if (impl && BigInt(impl) !== 0n) findings.push({ level: 'caution', code: 'PROXY', message: 'Proxy contract: the owner can change its code' })
    } catch {}
  }

  if (owner && BigInt(owner) !== 0n && !montraLaunch) {
    findings.push({ level: 'caution', code: 'OWNED', message: `Has an owner (${owner}) who may control the functions above` })
  } else if (owner && BigInt(owner) === 0n) {
    findings.push({ level: 'safe', code: 'RENOUNCED', message: 'Ownership renounced' })
  }

  return {
    address, verdict: worst(findings), name, symbol, decimals: decimals === undefined ? undefined : Number(decimals),
    totalSupply: totalSupply?.toString(), owner: owner ?? null, montraLaunch, findings,
  }
}

/** Montra holder data for the terminal (top holders share = bundle / bubble-map input) */
export async function montraHolderStats(token: Address, fetchImpl: typeof fetch = fetch) {
  const r = await fetchImpl(`${MONTRA.api}/api/tokens/${token.toLowerCase()}`)
  if (!r.ok) return null
  const t = (await r.json()) as any
  return { holders: t.holders, creator: t.creator, liquiditySealed: t.liquiditySealed, stats: t.stats, firstBuy: t.firstBuy }
}

// ------------------------------------------------------------------ sites
export const OFFICIAL_DOMAINS = [
  // ours (the owner's registered domain)
  'sottoprivacy.xyz',
  'kinetiq.xyz', 'elysium.kinetiq.xyz', 'hyperliquid.xyz', 'app.hyperliquid.xyz', 'montramarkets.xyz',
  'uniswap.org', 'app.uniswap.org', 'kyberswap.com', 'metamask.io', 'rabby.io',
]
const BRANDS = ['kinetiq', 'elysium', 'hyperliquid', 'montra', 'uniswap', 'kyberswap', 'metamask', 'rabby', PRODUCT_TAG]

function levenshtein(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

const HOMOGLYPHS: [RegExp, string][] = [[/0/g, 'o'], [/1/g, 'l'], [/rn/g, 'm'], [/vv/g, 'w'], [/3/g, 'e'], [/5/g, 's']]

export interface DomainReport {
  host: string
  verdict: Verdict
  findings: Finding[]
}

/** Site check: official domains, lookalikes (typos, homoglyphs, brand words on foreign domains), punycode */
export function checkDomain(input: string, extraBlocklist: string[] | Set<string> = [], extraOfficial: string[] = [], allowlist?: Set<string>): DomainReport {
  let host = input.trim().toLowerCase()
  try {
    host = new URL(host.includes('://') ? host : `https://${host}`).hostname
  } catch {}
  host = host.replace(/^www\./, '')
  const findings: Finding[] = []
  const official = [...OFFICIAL_DOMAINS, ...extraOfficial]
  const isOfficial = official.some((d) => host === d || host.endsWith(`.${d}`))
  if (isOfficial) return { host, verdict: 'safe', findings: [{ level: 'safe', code: 'OFFICIAL', message: 'Official domain' }] }
  // the host and every parent domain (a.b.evil.com -> b.evil.com -> evil.com), unless allowlisted
  const suffixes = host.split('.').map((_, i, a) => a.slice(i).join('.')).slice(0, -1)
  const listed = extraBlocklist instanceof Set
    ? suffixes.some((d) => extraBlocklist.has(d))
    : extraBlocklist.some((d) => host === d || host.endsWith(`.${d}`))
  if (listed && !(allowlist && suffixes.some((d) => allowlist.has(d)))) {
    findings.push({ level: 'danger', code: 'BLOCKLIST', message: 'Known phishing domain (public phishing lists)' })
  }
  if (host.split('.').some((l) => l.startsWith('xn--'))) {
    findings.push({ level: 'danger', code: 'PUNYCODE', message: 'Internationalised (punycode) domain: often used to fake real sites' })
  }
  const labels = host.split('.').slice(0, -1).join('.')
  let norm = labels
  for (const [re, to] of HOMOGLYPHS) norm = norm.replace(re, to)
  const words = norm.split(/[.\-_]/).filter(Boolean)
  for (const brand of BRANDS) {
    const contains = norm.replace(/[.\-_]/g, '').includes(brand)
    const typo = words.some((w) => w !== brand && w.length >= 4 && levenshtein(w, brand) <= (brand.length > 6 ? 2 : 1))
    if (contains || typo) {
      findings.push({
        level: 'danger',
        code: typo ? 'TYPOSQUAT' : 'BRAND_IMPERSONATION',
        message: `Looks like "${brand}" but is not an official ${brand} domain`,
      })
      break
    }
  }
  if (findings.length === 0) findings.push({ level: 'caution', code: 'UNKNOWN', message: 'Unknown site: not in our official list' })
  return { host, verdict: worst(findings), findings }
}

/** Public phishing lists: MetaMask eth-phishing-detect (blacklist + whitelist) and ScamSniffer's domain list */
export const PHISHING_LIST_URLS = {
  metamask: 'https://raw.githubusercontent.com/MetaMask/eth-phishing-detect/main/src/config.json',
  scamsniffer: 'https://raw.githubusercontent.com/scamsniffer/scam-database/main/blacklist/domains.json',
} as const

export async function loadPhishingLists(fetchImpl: typeof fetch = fetch) {
  const blocked = new Set<string>()
  const allowed = new Set<string>()
  const sources: Record<string, number | string> = {}
  const clean = (d: string) => d.trim().toLowerCase().replace(/^\*\./, '').replace(/^www\./, '')
  try {
    const r = await fetchImpl(PHISHING_LIST_URLS.metamask)
    const j = (await r.json()) as { blacklist?: string[]; whitelist?: string[] }
    for (const d of j.blacklist ?? []) blocked.add(clean(d))
    for (const d of j.whitelist ?? []) allowed.add(clean(d))
    sources.metamask = j.blacklist?.length ?? 0
  } catch (e) {
    sources.metamask = `failed: ${(e as Error).message}`
  }
  try {
    const r = await fetchImpl(PHISHING_LIST_URLS.scamsniffer)
    const j = (await r.json()) as string[]
    for (const d of j) blocked.add(clean(d))
    sources.scamsniffer = j.length
  } catch (e) {
    sources.scamsniffer = `failed: ${(e as Error).message}`
  }
  return { blocked, allowed, sources, loadedAt: Date.now() }
}

// ------------------------------------------------------------------ approvals
const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3' as Address
const allowanceAbi = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function symbol() view returns (string)',
])

export const KNOWN_SPENDERS: Record<string, string> = {
  [PERMIT2.toLowerCase()]: 'Uniswap Permit2',
  '0xa13f7611115752deb2b13813bdde16a5073e4b45': 'Uniswap Universal Router 2.1.2',
  '0x1b341fdd55d56f8e08409a2c25ddfad93eb03c1a': 'Uniswap Universal Router 2.2.0',
  '0x6131b5fae19ea4f9d964eac0408e4408b66337b5': 'KyberSwap router',
  '0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157': 'Montra LaunchRouter',
}

export interface ApprovalItem {
  token: Address
  symbol?: string
  spender: Address
  spenderLabel?: string
  allowance: string
  unlimited: boolean
  revoke: { to: Address; data: Hex }
}

/**
 * Lists live ERC-20 approvals of `owner` by scanning Approval logs (owner = topic1) and re-reading allowance().
 * Use a private RPC: the public Elysium RPC caps eth_getLogs at 2,000 blocks.
 */
export async function scanApprovals(client: PublicClient, owner: Address, fromBlock: bigint, step = 1900n): Promise<ApprovalItem[]> {
  const head = await client.getBlockNumber()
  const ownerTopic = ('0x' + owner.slice(2).toLowerCase().padStart(64, '0')) as Hex
  const pairs = new Map<string, { token: Address; spender: Address }>()
  for (let b = fromBlock; b <= head; b += step + 1n) {
    const logs = await client.request({
      method: 'eth_getLogs',
      params: [{ fromBlock: `0x${b.toString(16)}`, toBlock: `0x${(b + step > head ? head : b + step).toString(16)}`, topics: [APPROVAL_TOPIC, ownerTopic] }],
    } as any) as any[]
    for (const l of logs) {
      if (l.topics.length !== 3) continue // ERC-721 approvals have 4 topics
      const spender = getAddress('0x' + l.topics[2].slice(26))
      pairs.set(`${l.address}:${spender}`, { token: getAddress(l.address), spender })
    }
  }
  const out: ApprovalItem[] = []
  for (const { token, spender } of pairs.values()) {
    try {
      const a = (await client.readContract({ address: token, abi: allowanceAbi, functionName: 'allowance', args: [owner, spender] })) as bigint
      if (a === 0n) continue
      let symbol: string | undefined
      try { symbol = (await client.readContract({ address: token, abi: allowanceAbi, functionName: 'symbol' })) as string } catch {}
      out.push({
        token, symbol, spender, spenderLabel: KNOWN_SPENDERS[spender.toLowerCase()], allowance: a.toString(),
        unlimited: a >= 2n ** 255n,
        revoke: { to: token, data: ('0x095ea7b3' + spender.slice(2).toLowerCase().padStart(64, '0') + '0'.repeat(64)) as Hex },
      })
    } catch {}
  }
  return out
}

// ------------------------------------------------------------------ transaction explainer (before signing)
const KNOWN_CALLS: Record<string, { name: string; risk?: (args: Hex) => Finding | null }> = {
  '0x095ea7b3': {
    name: 'approve(spender, amount)',
    risk: (a) => BigInt('0x' + a.slice(2 + 64, 2 + 128)) >= 2n ** 128n
      ? { level: 'caution', code: 'UNLIMITED_APPROVAL', message: 'Unlimited approval: the spender can take ALL of this token, now and later' }
      : null,
  },
  '0xa22cb465': {
    name: 'setApprovalForAll(operator, approved)',
    risk: (a) => BigInt('0x' + a.slice(2 + 64, 2 + 128)) === 1n
      ? { level: 'danger', code: 'APPROVAL_FOR_ALL', message: 'Gives the operator control over ALL your NFTs of this collection' }
      : null,
  },
  '0xa9059cbb': { name: 'transfer(to, amount)' },
  '0x23b872dd': { name: 'transferFrom(from, to, amount)' },
  '0x87517c45': { name: 'Permit2.approve(token, spender, amount, expiration)' },
  '0x2b67b570': {
    name: 'Permit2.permit(owner, permitSingle, signature)',
    risk: () => ({ level: 'caution', code: 'PERMIT2', message: 'Permit2 signature-based approval: check spender and expiry' }),
  },
  '0x39509351': { name: 'increaseAllowance(spender, added)' },
}

export function explainCall(tx: { to: Address; data?: Hex; value?: bigint }) {
  const data = tx.data ?? '0x'
  const findings: Finding[] = []
  if ((tx.value ?? 0n) > 0n) findings.push({ level: 'caution', code: 'SENDS_VALUE', message: `Sends ${tx.value} wei of HYPE` })
  const sel = data.slice(0, 10)
  const known = KNOWN_CALLS[sel]
  if (known?.risk) {
    const f = known.risk(('0x' + data.slice(10)) as Hex)
    if (f) findings.push(f)
  }
  if (data.length > 2 && !known) findings.push({ level: 'caution', code: 'UNKNOWN_CALL', message: `Unknown function ${sel}: simulate before signing` })
  if (sel === '0x095ea7b3') {
    const spender = getAddress('0x' + data.slice(10 + 24, 10 + 64))
    const label = KNOWN_SPENDERS[spender.toLowerCase()]
    findings.push(label
      ? { level: 'safe', code: 'KNOWN_SPENDER', message: `Spender is ${label}` }
      : { level: 'caution', code: 'UNKNOWN_SPENDER', message: `Spender ${spender} is not a known protocol` })
  }
  return { selector: sel, function: known?.name ?? null, verdict: worst(findings), findings }
}

/** Simulation: what the transaction would do, via eth_call (reverts are reported; balance diffs need a tracing RPC) */
export async function simulateCall(client: PublicClient, tx: { from: Address; to: Address; data?: Hex; value?: bigint }) {
  try {
    await client.call({ account: tx.from, to: tx.to, data: tx.data, value: tx.value })
    return { ok: true as const }
  } catch (e) {
    return { ok: false as const, reason: ((e as any).shortMessage ?? (e as Error).message).split('\n')[0] }
  }
}
