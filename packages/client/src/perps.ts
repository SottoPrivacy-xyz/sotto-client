import { encodeAbiParameters, keccak256, concat, toHex, parseSignature, type Address, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { secp256k1 } from '@noble/curves/secp256k1'
import { SottoKeys } from './keys'
import { Note } from './note'
import { bigIntToBytes } from './utils'
import { KEY_DOMAINS, PRODUCT_NAME } from './domains'

/**
 * Private Hyperliquid accounts (PerpEscrow v0).
 * Each private perp account is a fresh EVM key derived from the Sotto spending key, so it is recoverable from the
 * seed but unlinkable to the user's public wallet. It is funded by a solver on HyperCore, never by the user.
 */
export const HL = {
  api: 'https://api.hyperliquid.xyz',
  signatureChainId: '0xa4b1', // signing domain chain id (Arbitrum), as in Hyperliquid's own SDK
  nominalsUsdc: [100, 500, 1000, 5000],
} as const

/** Stealth Hyperliquid account #i (deterministic from the Sotto seed) */
export function stealthAccount(keys: SottoKeys, index: number): PrivateKeyAccount {
  const n = secp256k1.CURVE.n
  const h = BigInt(keccak256(concat([toHex(KEY_DOMAINS.hlStealth), toHex(bigIntToBytes(keys.spendingKey, 32)), toHex(index, { size: 4 })])))
  const pk = (h % (n - 1n)) + 1n
  return privateKeyToAccount(toHex(pk, { size: 32 }))
}

/** adapterData for PerpEscrow.onUnshield + the refund note the user keeps */
export function perpFundData(stealth: Address, nominalUsdc: number, refundNote: Note): Hex {
  return encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }],
    [stealth, BigInt(nominalUsdc) * 10n ** 6n, refundNote.pubkey, refundNote.blinding, refundNote.encrypt()],
  )
}

export const fundingFee = (nominal6: bigint, feeBps = 15n) => (nominal6 * feeBps) / 10_000n

const fmtUsd = (amount6: bigint) => {
  const s = (Number(amount6) / 1e6).toFixed(6)
  return s.replace(/\.?0+$/, '')
}

/** Signs a HyperCore USDC transfer (usdSend) from `account` and returns the /exchange request body */
export async function signUsdSend(account: PrivateKeyAccount, destination: Address, amount6: bigint, mainnet = true) {
  const time = Date.now()
  const action = {
    type: 'usdSend',
    signatureChainId: HL.signatureChainId,
    hyperliquidChain: mainnet ? 'Mainnet' : 'Testnet',
    destination: destination.toLowerCase(),
    amount: fmtUsd(amount6),
    time,
  }
  const sig = await account.signTypedData({
    domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: parseInt(HL.signatureChainId, 16), verifyingContract: '0x0000000000000000000000000000000000000000' },
    types: {
      'HyperliquidTransaction:UsdSend': [
        { name: 'hyperliquidChain', type: 'string' },
        { name: 'destination', type: 'string' },
        { name: 'amount', type: 'string' },
        { name: 'time', type: 'uint64' },
      ],
    },
    primaryType: 'HyperliquidTransaction:UsdSend',
    message: { hyperliquidChain: action.hyperliquidChain, destination: action.destination, amount: action.amount, time: BigInt(time) },
  })
  const { r, s, v } = parseSignature(sig)
  return { action, nonce: time, signature: { r, s, v: Number(v) } }
}

export async function hlExchange(body: unknown, api: string = HL.api) {
  const r = await fetch(`${api}/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const j = (await r.json()) as any
  if (j.status !== 'ok') throw new Error(`hyperliquid: ${JSON.stringify(j)}`)
  return j
}

export async function hlInfo<T = any>(body: unknown, api: string = HL.api): Promise<T> {
  const r = await fetch(`${api}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return r.json() as Promise<T>
}

/** USDC transfers into `user` from `from` since `startTime` (ms), from Hyperliquid's ledger */
export async function hlIncomingUsd(user: Address, from: Address, startTime: number, api: string = HL.api): Promise<bigint> {
  const updates = await hlInfo<any[]>({ type: 'userNonFundingLedgerUpdates', user: user.toLowerCase(), startTime }, api)
  let total = 0n
  for (const u of updates ?? []) {
    const d = u.delta
    if (d?.type === 'send' && d.user?.toLowerCase() === from.toLowerCase() && d.destination?.toLowerCase() === user.toLowerCase() && (d.token ?? 'USDC') === 'USDC') {
      total += BigInt(Math.round(Number(d.usdcValue ?? d.amount) * 1e6))
    } else if (d?.type === 'internalTransfer' && d.user?.toLowerCase() === from.toLowerCase() && d.destination?.toLowerCase() === user.toLowerCase()) {
      total += BigInt(Math.round(Number(d.usdc) * 1e6))
    }
  }
  return total
}

/** Return ticket the stealth account signs for the solver: "shield `amount` into this note" */
export interface ReturnTicket {
  stealth: Address
  amount6: string
  notePubkey: string
  blinding: string
  encryptedOutput: Hex
  createdAt: number
  signature?: Hex
}

export const ticketMessage = (t: Omit<ReturnTicket, 'signature'>) =>
  `${PRODUCT_NAME} return\nstealth:${t.stealth.toLowerCase()}\namount:${t.amount6}\nnote:${t.notePubkey}\nblinding:${t.blinding}\nenc:${keccak256(t.encryptedOutput)}\nat:${t.createdAt}`

export async function makeReturnTicket(stealth: PrivateKeyAccount, keys: SottoKeys, amount6: bigint, keyIndex: number) {
  const note = new Note({ owner: keys, keyIndex, amount: amount6 })
  const t: Omit<ReturnTicket, 'signature'> = {
    stealth: stealth.address,
    amount6: amount6.toString(),
    notePubkey: note.pubkey.toString(),
    blinding: note.blinding.toString(),
    encryptedOutput: note.encrypt(),
    createdAt: Date.now(),
  }
  return { ...t, signature: await stealth.signMessage({ message: ticketMessage(t) }) } as ReturnTicket
}
