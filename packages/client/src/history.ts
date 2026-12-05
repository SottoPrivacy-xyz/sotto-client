/**
 * Private history export for an exchange, a bank or an auditor ("show where my funds came from").
 *
 *   const report = await buildHistory(wallet)            // the user, with their keys
 *   const check = await verifyHistory(client, indexerUrl, report, exportAuditorKeys(keys))   // the auditor, without spending keys
 *
 * The report lists every note of the user: opening (amount, blinding, note public key), the transaction that created
 * it and, for spent notes, the transaction that spent it plus the "nullifier opening" Poseidon(key, commitment, index).
 * An auditor verifies everything against the chain:
 *  - each note's commitment = Poseidon(amount, pubkey, blinding) is emitted at that index in that transaction;
 *  - each spend: Poseidon(commitment, index, opening) is the nullifier published in that transaction. Only the
 *    holder of the note's key can produce the opening, so spent notes are proven to be the user's;
 *  - with the viewing key (optional), the auditor decrypts every note on chain addressed to the user and checks none
 *    is missing from the report.
 * The spending key never leaves the user. The report reveals the user's own history only.
 */
import { decodeFunctionData, decodeEventLog, getAddress, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import { Note } from './note'
import { SottoKeys, encodeAddress, pqKeySeedOf } from './keys'
import { decryptNoteAny } from './encryption'
import { pqKeyPairFromKeySeed } from './pq'
import { IndexerClient } from './clients'
import { poolAbi } from './abi'
import { poseidon, toHex, bytesToBigInt, bytesToHex, hexToBytes } from './utils'
import { ZERO_VALUE } from './constants'
import type { SottoWallet } from './wallet'

export type HistoryType = 'deposit' | 'receive' | 'send' | 'withdraw' | 'swap-out' | 'swap-in' | 'merge' | 'perp-fund' | 'perp-return'

export interface HistoryNote {
  pool: Address
  token: Address
  index: number
  commitment: Hex
  amount: string
  blinding: string
  pubkey: string
  createdTx: Hex | null
  createdBlock: number | null
  spentTx: Hex | null
  spentBlock: number | null
  /** Poseidon(noteKey, commitment, index): proves the spend without revealing the key (spent notes only) */
  nullifierOpening: string | null
}

export interface HistoryTx {
  tx: Hex
  block: number
  time: number // unix seconds
  pool: Address
  token: Address
  symbol: string
  decimals: number
  type: HistoryType
  amount: string // in token units
  fee: string // relayer fee paid by the user in this tx
  counterparty: Address | null // public address for deposits / withdrawals, adapter for swaps
}

export interface HistoryReport {
  version: 1
  chainId: number
  createdAt: string
  address: string // sotto… address of the user
  notes: HistoryNote[]
  transactions: HistoryTx[]
  totals: Record<string, { symbol: string; decimals: number; in: string; out: string; fees: string; balance: string }>
}

const txAbi = parseAbi([
  'function transact((uint256[2] a, uint256[2][2] b, uint256[2] c, bytes32 root, bytes32[] inputNullifiers, bytes32[2] outputCommitments, uint256 publicAmount, bytes32 extDataHash) proof, (address recipient, int256 extAmount, address relayer, uint256 fee, bytes encryptedOutput1, bytes encryptedOutput2, bytes adapterData) extData)',
  'function shield(uint256 amount, uint256 notePubkey, uint256 blinding, bytes encryptedOutput)',
])
const hubAdapterAbi = parseAbi(['function isAdapter(address) view returns (bool)'])

/** Build the user's full private history (needs the wallet's keys) */
export async function buildHistory(w: SottoWallet): Promise<HistoryReport> {
  const client = w.client
  const notes: HistoryNote[] = []
  const pools = await w.indexer.pools()
  const meta = new Map(pools.map((p) => [p.pool.toLowerCase(), p]))
  for (const p of pools) {
    const rows = await w.indexer.commitments(p.pool)
    const mine: { n: Note; row: (typeof rows)[number] }[] = []
    for (const r of rows) {
      if (r.encryptedOutput === '0x' || BigInt(r.commitment) === ZERO_VALUE) continue
      const n = Note.tryDecrypt(w.keys, r.encryptedOutput, BigInt(r.commitment), r.index, r.shieldAmount ? BigInt(r.shieldAmount) : undefined)
      if (n && n.amount > 0n) mine.push({ n, row: r })
    }
    const spends = mine.length ? await w.indexer.nullifierSpends(p.pool, mine.map(({ n }) => toHex(n.nullifier))) : []
    for (const [i, { n, row }] of mine.entries()) {
      const s = spends[i]
      notes.push({
        pool: getAddress(p.pool), token: getAddress(p.token), index: row.index, commitment: toHex(n.commitment),
        amount: n.amount.toString(), blinding: n.blinding.toString(), pubkey: n.pubkey.toString(),
        createdTx: (row.tx as Hex) ?? (await txOfLeaf(client, p.pool, row.index, row.block)), createdBlock: row.block ?? null,
        spentTx: (s?.tx as Hex) ?? null, spentBlock: s?.block ?? null,
        nullifierOpening: s ? poseidon([n.privkey, n.commitment, BigInt(row.index)]).toString() : null,
      })
    }
  }

  // group by transaction and classify from the transaction itself
  const byTx = new Map<string, { pool: string; created: bigint; spent: bigint }[]>()
  const add = (tx: Hex | null, pool: string, created: bigint, spent: bigint) => {
    if (!tx) return
    const k = tx.toLowerCase()
    const list = byTx.get(k) ?? []
    const e = list.find((x) => x.pool === pool.toLowerCase())
    if (e) { e.created += created; e.spent += spent } else list.push({ pool: pool.toLowerCase(), created, spent })
    byTx.set(k, list)
  }
  for (const n of notes) {
    add(n.createdTx, n.pool, BigInt(n.amount), 0n)
    add(n.spentTx, n.pool, 0n, BigInt(n.amount))
  }
  const blockTimes = new Map<bigint, number>()
  const adapterCache = new Map<string, boolean>()
  const isAdapter = async (a: Address) => {
    const k = a.toLowerCase()
    if (!adapterCache.has(k)) adapterCache.set(k, (await client.readContract({ address: w.dep.hub, abi: hubAdapterAbi, functionName: 'isAdapter', args: [a] })) as boolean)
    return adapterCache.get(k)!
  }
  const transactions: HistoryTx[] = []
  for (const [hash, legs] of byTx) {
    const tx = await client.getTransaction({ hash: hash as Hex })
    if (!blockTimes.has(tx.blockNumber!)) blockTimes.set(tx.blockNumber!, Number((await client.getBlock({ blockNumber: tx.blockNumber! })).timestamp))
    let call: { functionName: string; args: readonly unknown[] } | null = null
    try { call = decodeFunctionData({ abi: txAbi, data: tx.input }) as any } catch {}
    for (const leg of legs) {
      const m = meta.get(leg.pool)!
      const base = { tx: hash as Hex, block: Number(tx.blockNumber), time: blockTimes.get(tx.blockNumber!)!, pool: getAddress(leg.pool), token: getAddress(m.token), symbol: m.symbol, decimals: m.decimals }
      const direct = tx.to?.toLowerCase() === leg.pool
      let type: HistoryType = 'receive'
      let amount = leg.created
      let fee = 0n
      let counterparty: Address | null = null
      if (direct && call?.functionName === 'transact') {
        const e = call.args[1] as { recipient: Address; extAmount: bigint; fee: bigint }
        if (leg.spent > 0n) fee = e.fee
        if (e.extAmount > 0n) { type = 'deposit'; amount = e.extAmount; counterparty = tx.from }
        else if (e.extAmount < 0n) {
          amount = -e.extAmount
          counterparty = getAddress(e.recipient)
          if (w.dep.perpEscrow && counterparty === getAddress(w.dep.perpEscrow as string)) type = 'perp-fund'
          else type = (await isAdapter(counterparty)) ? 'swap-out' : 'withdraw'
        } else if (leg.spent > 0n) {
          const out = leg.spent - leg.created - e.fee
          type = out > 0n ? 'send' : 'merge'
          amount = out > 0n ? out : 0n
        }
      } else if (direct && call?.functionName === 'shield') {
        type = 'deposit'; counterparty = tx.from
      } else if (w.dep.perpEscrow && tx.to && getAddress(tx.to) === getAddress(w.dep.perpEscrow as string)) {
        type = 'perp-return'; counterparty = getAddress(tx.to)
      } else if (tx.to && meta.has(tx.to.toLowerCase())) {
        type = 'swap-in'; counterparty = null // output of a private swap from another pool, same transaction
      }
      transactions.push({ ...base, type, amount: amount.toString(), fee: fee.toString(), counterparty })
    }
  }
  transactions.sort((a, b) => a.block - b.block || a.tx.localeCompare(b.tx))

  const totals: HistoryReport['totals'] = {}
  for (const p of pools) {
    const k = getAddress(p.token)
    const t = transactions.filter((x) => x.token === k)
    const sum = (types: HistoryType[]) => t.filter((x) => types.includes(x.type)).reduce((s, x) => s + BigInt(x.amount), 0n)
    const balance = notes.filter((n) => n.token === k && !n.spentTx).reduce((s, n) => s + BigInt(n.amount), 0n)
    if (!t.length && balance === 0n) continue
    totals[k] = {
      symbol: p.symbol, decimals: p.decimals,
      in: sum(['deposit', 'receive', 'swap-in', 'perp-return']).toString(),
      out: sum(['send', 'withdraw', 'swap-out', 'perp-fund']).toString(),
      fees: t.reduce((s, x) => s + BigInt(x.fee), 0n).toString(),
      balance: balance.toString(),
    }
  }
  return {
    version: 1, chainId: await client.getChainId(), createdAt: new Date().toISOString(),
    address: encodeAddress(w.keys.address), notes, transactions, totals,
  }
}

/** fallback for leaves indexed before tx hashes were stored */
async function txOfLeaf(client: PublicClient, pool: Address, index: number, block?: number): Promise<Hex | null> {
  if (block === undefined) return null
  const logs = await client.getContractEvents({ address: pool, abi: poolAbi, eventName: 'NewCommitment', fromBlock: BigInt(block), toBlock: BigInt(block) })
  const l = logs.find((x) => Number((x.args as any).index) === index)
  return (l?.transactionHash as Hex) ?? null
}

/** CSV of the transactions (for spreadsheets) */
export function historyCsv(r: HistoryReport): string {
  const fmt = (v: string, d: number) => {
    const s = BigInt(v).toString().padStart(d + 1, '0')
    return d ? `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, '') : s
  }
  const rows = [['date_utc', 'type', 'token', 'amount', 'relayer_fee', 'counterparty', 'tx']]
  for (const t of r.transactions) {
    rows.push([new Date(t.time * 1000).toISOString(), t.type, t.symbol, fmt(t.amount, t.decimals), fmt(t.fee, t.decimals), t.counterparty ?? '', t.tx])
  }
  return rows.map((r) => r.join(',')).join('\n') + '\n'
}

/** Viewing key to hand to an auditor (lets them see incoming notes, never spend). Keep it as private as a statement. */
export const exportViewingKey = (keys: SottoKeys) => toHex(bytesToBigInt(keys.viewingKey))

/**
 * Self-note key to hand to an auditor together with the viewing key: the viewing key alone does not open the notes
 * the wallet made for itself once self-notes are written (encryption.ts). Same sensitivity as the viewing key.
 */
export const exportSelfNoteKey = (keys: SottoKeys) => bytesToHex(keys.selfNoteKey)

/**
 * ML-KEM KeyGen seed (64 bytes) to hand to an auditor as well: neither the viewing key nor the self-note key opens the
 * hybrid notes others sent to the `sotto2` address (x25519 + ML-KEM-768), nor the wallet's own outputs of a
 * transaction that paid a `sotto2` address. Same sensitivity as the viewing key.
 */
export const exportPqKeySeed = (keys: SottoKeys) => bytesToHex(pqKeySeedOf(keys))

/** everything an auditor needs to read every note of the wallet (none of it can spend) */
export const exportAuditorKeys = (keys: SottoKeys) => ({
  viewingKey: exportViewingKey(keys), selfNoteKey: exportSelfNoteKey(keys), pqKeySeed: exportPqKeySeed(keys),
})

export interface HistoryCheck {
  ok: boolean
  notesChecked: number
  spendsProven: number
  unspentClaimed: number
  missingFromReport: number | null // null when no viewing key was given
  problems: string[]
}

/** Auditor side: verify a report against the chain (and, with the viewing key, check nothing is missing) */
export async function verifyHistory(client: PublicClient, indexerUrl: string, r: HistoryReport, o: { viewingKey?: Hex; selfNoteKey?: Hex; pqKeySeed?: Hex } = {}): Promise<HistoryCheck> {
  const problems: string[] = []
  let spendsProven = 0
  const receipts = new Map<string, Awaited<ReturnType<PublicClient['getTransactionReceipt']>>>()
  const receipt = async (h: Hex) => {
    const k = h.toLowerCase()
    if (!receipts.has(k)) receipts.set(k, await client.getTransactionReceipt({ hash: h }))
    return receipts.get(k)!
  }
  const events = (rc: Awaited<ReturnType<typeof receipt>>, pool: Address) =>
    rc.logs.filter((l) => l.address.toLowerCase() === pool.toLowerCase()).flatMap((l) => {
      try { return [decodeEventLog({ abi: poolAbi, data: l.data, topics: l.topics })] } catch { return [] }
    })

  for (const n of r.notes) {
    const commitment = poseidon([BigInt(n.amount), BigInt(n.pubkey), BigInt(n.blinding)])
    if (toHex(commitment) !== n.commitment.toLowerCase()) { problems.push(`note ${n.pool}#${n.index}: opening does not match the commitment`); continue }
    if (!n.createdTx) { problems.push(`note ${n.pool}#${n.index}: no creating transaction`); continue }
    const created = events(await receipt(n.createdTx), n.pool).some((e) => e.eventName === 'NewCommitment' && BigInt((e.args as any).index) === BigInt(n.index) && (e.args as any).commitment.toLowerCase() === n.commitment.toLowerCase())
    if (!created) problems.push(`note ${n.pool}#${n.index}: not created in ${n.createdTx}`)
    if (n.spentTx) {
      if (!n.nullifierOpening) { problems.push(`note ${n.pool}#${n.index}: spent without an opening`); continue }
      const nullifier = toHex(poseidon([commitment, BigInt(n.index), BigInt(n.nullifierOpening)]))
      const spent = events(await receipt(n.spentTx), n.pool).some((e) => e.eventName === 'NewNullifier' && (e.args as any).nullifier.toLowerCase() === nullifier)
      if (spent) spendsProven++
      else problems.push(`note ${n.pool}#${n.index}: nullifier not published in ${n.spentTx}`)
    }
  }

  let missing: number | null = null
  if (o.viewingKey) {
    // every note on chain that decrypts with the viewing key must be in the report
    missing = 0
    const vk = hexToBytes(o.viewingKey.slice(2).padStart(64, '0'))
    const sk = o.selfNoteKey ? hexToBytes(o.selfNoteKey) : undefined
    const pq = o.pqKeySeed ? pqKeyPairFromKeySeed(hexToBytes(o.pqKeySeed)) : undefined
    const indexer = new IndexerClient(indexerUrl)
    const listed = new Set(r.notes.map((n) => `${n.pool.toLowerCase()}#${n.index}`))
    for (const p of await indexer.pools()) {
      for (const row of await indexer.commitments(p.pool)) {
        if (row.encryptedOutput === '0x') continue
        const plain = decryptNoteAny({ viewingKey: vk, selfKey: sk, pq }, row.encryptedOutput)
        if (!plain || plain.length !== 67) continue
        const amount = row.shieldAmount ? BigInt(row.shieldAmount) : bytesToBigInt(plain.slice(1, 32))
        if (amount === 0n) continue
        if (!listed.has(`${p.pool.toLowerCase()}#${row.index}`)) {
          missing++
          problems.push(`note ${p.pool}#${row.index} (${amount}) decrypts with the viewing key but is missing from the report`)
        }
      }
    }
  }
  return {
    ok: problems.length === 0, notesChecked: r.notes.length, spendsProven,
    unspentClaimed: r.notes.filter((n) => !n.spentTx).length, missingFromReport: missing, problems,
  }
}
