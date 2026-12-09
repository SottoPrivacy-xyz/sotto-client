/**
 * WHYPE on a public account -> the same amount of native HYPE: `WHYPE.withdraw(amount)` sent from that account. The
 * vault pays withdrawals out as WHYPE (wrapped HYPE, 1:1), and wallets such as MetaMask show only native HYPE.
 *
 * One implementation for both Sotto wallets: the site wallet (SiteConnect.unwrapWhype, in its wallet worker) and the
 * extension (background/unwrap.ts, in the service worker). The signer never leaves the caller's key-holding context.
 *
 * Two steps, so a wallet can show a confirm screen with the network fee before anything is signed:
 *  - planUnwrap: read-only checks (amount, WHYPE held, native HYPE for gas, gas estimate) -> the exact transaction;
 *  - sendUnwrap: signs and sends that transaction, waits for the receipt.
 */
import { createWalletClient, defineChain, encodeFunctionData, erc20Abi, formatUnits, getAddress, http, isAddress, parseUnits, type Address, type Hex, type LocalAccount } from 'viem'

import type { NetworkConfig } from './networkTypes'

/** gas of WHYPE.withdraw for the "needs HYPE for gas" message when it cannot be estimated (~35k + L1 data) */
export const UNWRAP_GAS_GUESS = 60_000n

/** WETH9-style wrapped HYPE: withdraw(wad) burns WHYPE and pays the same amount of native HYPE to the caller */
export const whypeWithdrawAbi = [
  { type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] },
] as const

/** a refusal of an unwrap the wallet shows as it is (`data.reason`) */
export class UnwrapError extends Error {
  readonly code = -32602
  constructor(message: string, readonly data: { reason: 'NO_GAS' | 'AMOUNT' | 'NO_WHYPE'; needWei?: string }) {
    super(message)
    this.name = 'UnwrapError'
  }
}

/** WHYPE of the network: the deployment's, else the listed token named WHYPE */
export function whypeOf(n: NetworkConfig): Address | null {
  const dep = n.private?.deployment?.WHYPE
  if (typeof dep === 'string' && isAddress(dep)) return getAddress(dep)
  const t = n.tokens.find((x) => x.symbol === 'WHYPE')
  return t ? getAddress(t.address) : null
}

/**
 * A typed WHYPE amount (18 decimals) -> wei. A decimal comma is read as a point; anything that is not a plain positive
 * number, or has more than 18 decimals, is refused with a sentence the wallet shows as it is (UnwrapError AMOUNT).
 */
export function parseUnwrapAmount(v: unknown): bigint {
  const s = String(v ?? '').trim().replace(',', '.')
  if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) throw new UnwrapError('Enter the amount as a number, for example 0.5.', { reason: 'AMOUNT' })
  if ((s.split('.')[1] ?? '').length > 18) throw new UnwrapError('WHYPE has at most 18 decimals.', { reason: 'AMOUNT' })
  const wei = parseUnits(s.endsWith('.') ? s.slice(0, -1) : s, 18)
  if (wei <= 0n) throw new UnwrapError('Enter an amount above 0.', { reason: 'AMOUNT' })
  return wei
}

/** the calldata of the unwrap: WHYPE.withdraw(amount) */
export const unwrapCalldata = (amount: bigint): Hex => encodeFunctionData({ abi: whypeWithdrawAbi, functionName: 'withdraw', args: [amount] })

/** the read calls an unwrap needs (a viem PublicClient) */
export interface UnwrapClient {
  readContract(a: { address: Address; abi: typeof erc20Abi; functionName: 'balanceOf'; args: readonly [Address] }): Promise<bigint>
  getBalance(a: { address: Address }): Promise<bigint>
  getGasPrice(): Promise<bigint>
  estimateGas(a: { account: Address; to: Address; data: Hex; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Promise<bigint>
  waitForTransactionReceipt(a: { hash: Hex; pollingInterval?: number }): Promise<{ status: 'success' | 'reverted' }>
}

/** the transaction an unwrap sends, and what the account holds */
export interface UnwrapPlan {
  whype: Address
  from: Address
  amount: bigint
  /** WHYPE on the account */
  held: bigint
  /** native HYPE on the account (pays the gas) */
  native: bigint
  data: Hex
  gas: bigint
  maxFeePerGas: bigint
  /** the most the network fee can be: gas * maxFeePerGas (wei of native HYPE) */
  maxFee: bigint
}

/**
 * The checks before anything is signed: an amount above 0 and not above the WHYPE held; native HYPE for the gas
 * (UnwrapError NO_GAS with the amount needed). On Nitro the gas also pays the L1 data cost, so the limit is the
 * estimate (made with the fee the transaction carries) + 25%; the fee cap is 2x eth_gasPrice (the relayer's headroom),
 * no priority fee.
 */
export async function planUnwrap(client: UnwrapClient, n: NetworkConfig, from: Address, amount: bigint): Promise<UnwrapPlan> {
  const whype = whypeOf(n)
  if (!whype) throw new UnwrapError(`No WHYPE on ${n.name}`, { reason: 'NO_WHYPE' })
  if (amount <= 0n) throw new UnwrapError('Enter an amount above 0.', { reason: 'AMOUNT' })
  const [held, native, gasPrice] = await Promise.all([
    client.readContract({ address: whype, abi: erc20Abi, functionName: 'balanceOf', args: [from] }),
    client.getBalance({ address: from }),
    client.getGasPrice(),
  ])
  if (amount > held) throw new UnwrapError(`More than the ${formatUnits(held, 18)} WHYPE this public address holds.`, { reason: 'AMOUNT' })
  const maxFeePerGas = gasPrice * 2n
  const noGas = (need: bigint) =>
    new UnwrapError(
      `Unwrapping needs a little HYPE for gas on this public address (about ${formatUnits(need, 18)} HYPE, it has ${formatUnits(native, 18)}). Send some HYPE to it first.`,
      { reason: 'NO_GAS', needWei: need.toString() },
    )
  // a rough need before the estimate (an account without HYPE cannot even be estimated on Nitro)
  if (native === 0n) throw noGas(UNWRAP_GAS_GUESS * maxFeePerGas)
  const data = unwrapCalldata(amount)
  let est: bigint
  try {
    est = await client.estimateGas({ account: from, to: whype, data, maxFeePerGas, maxPriorityFeePerGas: 0n })
  } catch (e) {
    if (/insufficient funds/i.test(String((e as { details?: string })?.details ?? (e as Error)?.message ?? e))) throw noGas(UNWRAP_GAS_GUESS * maxFeePerGas)
    throw e
  }
  const gas = est + est / 4n
  if (native < gas * maxFeePerGas) throw noGas(gas * maxFeePerGas)
  return { whype, from, amount, held, native, data, gas, maxFeePerGas, maxFee: gas * maxFeePerGas }
}

/** signs and sends a planned unwrap from `account` (the plan's `from`), then waits for it; a revert throws */
export async function sendUnwrap(client: UnwrapClient, n: NetworkConfig, account: LocalAccount, plan: UnwrapPlan): Promise<Hex> {
  if (getAddress(account.address) !== getAddress(plan.from)) throw new Error('the unwrap was planned for another account')
  const chain = defineChain({ id: n.chainId, name: n.name, nativeCurrency: n.currency, rpcUrls: { default: { http: [n.rpcUrl] } } })
  const wallet = createWalletClient({ account, chain, transport: http(n.rpcUrl) })
  const hash = await wallet.sendTransaction({ account, chain, to: plan.whype, data: plan.data, gas: plan.gas, maxFeePerGas: plan.maxFeePerGas, maxPriorityFeePerGas: 0n })
  const r = await client.waitForTransactionReceipt({ hash, pollingInterval: 500 })
  if (r.status !== 'success') throw new Error('The unwrap reverted: nothing was unwrapped.')
  return hash
}

/** plan + send in one go (the checks are made again right before signing) */
export async function unwrapWhype(client: UnwrapClient, n: NetworkConfig, account: LocalAccount, amount: bigint): Promise<Hex> {
  return sendUnwrap(client, n, account, await planUnwrap(client, n, account.address, amount))
}
