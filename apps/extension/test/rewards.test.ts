/**
 * The extension's rewards module (src/background/rewards.ts): progress per account in the encrypted keyring state,
 * popup actions counted after they succeeded (fresh-address rule, prepared send / withdrawal / swap, quick sells valued
 * from the position before them), every action counts toward "Use the extension", orders, sotto_rewards, and the
 * build flag (off: the module is not in the bundles at all).
 *
 *   cd apps/extension && node --import tsx --test test/rewards.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Address } from 'viem'

import { extensionRewards, rewardsPool } from '../src/background/rewards'
import type { NetworkConfig } from '../src/shared/networks'

const WHYPE = '0x5555555555555555555555555555555555555555' as Address
const USDC = '0xb88339CB7199b77E23DB6E890353E22632Ba630f' as Address
const MEME = '0x1111111111111111111111111111111111111111' as Address
const OWN = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const NET = { chainId: 31337, name: 'Local', rpcUrl: 'http://127.0.0.1:1', currency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, tokens: [], private: { deployment: { WHYPE, USDC } } } as unknown as NetworkConfig

function setup(o: { state?: { selected: number; rewards?: Record<string, string> }; net?: NetworkConfig } = {}) {
  const state: { selected: number; rewards?: Record<string, string> } = o.state ?? { selected: 0 }
  const keyring = {
    unlocked: true,
    state,
    selected: { address: OWN },
    owns: (a: string) => a.toLowerCase() === OWN.toLowerCase(),
    signer: () => undefined,
    update: async (fn: (s: { selected: number }) => void) => fn(state),
  }
  const r = extensionRewards({
    keyring,
    uiNetwork: async () => o.net ?? NET,
    // $40 per HYPE, $1 per USDC, MEME: 1/1000 HYPE
    usd: async (token, amount) => (token === USDC ? Number(amount) / 1e6 : token === WHYPE ? (Number(amount) / 1e18) * 40 : (Number(amount) / 1e18) * 0.04),
    tokenAddress: (_n, v) => (String(v).toUpperCase() === 'HYPE' || String(v).toUpperCase() === 'WHYPE' || v === 'native' ? WHYPE : (v as Address)),
    privateBalance: async (_n, token) => (token === MEME ? 1000n * 10n ** 18n : 0n),
    takeDepositPrepared: () => false,
  })
  const ui = async (action: string, a: Record<string, unknown>, result: unknown = { hash: '0x' }) => {
    const key = {}
    r.beforeUi(action, a, key)
    await r.afterUi(action, a, result, key)
  }
  return { r, state, keyring, ui }
}

const settle = () => new Promise((res) => setTimeout(res, 10))

test('popup actions count after success, with their USD value; every action counts toward "Use the extension"', async () => {
  const x = setup()
  await x.ui('shield', { token: 'USDC', amount: '5' })
  await x.ui('sendPrivate', { token: USDC, amount: '2', decimals: 6, to: 'sotto1abc' })
  await x.ui('swapPrivate', { tokenIn: 'HYPE', tokenOut: USDC, amount: '1.5', decimals: 18 })
  await x.ui('buyFast', { token: MEME, amount: '0.5' })
  await x.ui('sellFast', { token: MEME, fractionBps: 5000 })
  await settle()
  const s = await x.r.ui.rewardsStatus()
  const t = (id: string) => s.tasks.find((y) => y.id === id)!
  assert.equal(t('make-private').done, true)
  assert.equal(t('private-send').done, true)
  assert.equal(t('private-swap').done, true)
  assert.equal(t('swap-volume').value, 60) // 1.5 HYPE at $40
  assert.equal(t('meme-volume').value, 20 + 20) // a 0.5 HYPE buy + half of 1000 MEME at $0.04
  assert.equal(t('meme-round').done, true)
  assert.equal(t('use-extension').done, true)
  assert.equal(s.reached, 1) // 50+50+50+60+40+75+50 = 375
})

test('withdrawals count only to a fresh address; prepared ones count when submitted', async () => {
  const x = setup()
  await x.ui('unshield', { token: USDC, amount: '30', decimals: 6, to: OWN })
  await x.ui('prepareUnshield', { token: USDC, amount: '40', decimals: 6, to: '0x000000000000000000000000000000000000dEaD' }, { id: 'p1' })
  let s = await x.r.ui.rewardsStatus()
  assert.equal(s.tasks.find((t) => t.id === 'withdraw-fresh')!.done, false, 'own address, and not submitted yet')
  await x.ui('submitPrepared', { id: 'p1' })
  await x.ui('submitPrepared', { id: 'p1' }) // the same id again: counted once
  s = await x.r.ui.rewardsStatus()
  assert.equal(s.tasks.find((t) => t.id === 'withdraw-fresh')!.done, true)
  assert.equal(s.tasks.find((t) => t.id === 'withdraw-volume')!.value, 40)
})

test('orders, perps and HyperEVM', async () => {
  const x = setup()
  x.r.order('created')
  x.r.order('price')
  x.r.order('submitted')
  await x.ui('perpsFund', { quoteId: 'q' })
  await x.ui('perpsOrderConfirm', { id: 'o' })
  await x.ui('perpsClose', { coin: 'BTC' })
  await x.ui('bridgeSend', { quoteId: 'b' })
  await settle()
  const s = await x.r.ui.rewardsStatus()
  for (const id of ['order-placed', 'order-filled', 'perps-round', 'hyperevm-send']) assert.equal(s.tasks.find((t) => t.id === id)!.done, true, id)
})

test('progress is per account, inside the (encrypted) keyring state; locked = no record', async () => {
  const x = setup()
  await x.ui('shield', { token: 'USDC', amount: '5' })
  assert.ok(x.state.rewards?.['0'])
  x.state.selected = 1
  assert.equal((await x.r.ui.rewardsStatus()).points, 0)
  await x.ui('sendPrivate', { token: USDC, amount: '2', decimals: 6, to: 'sotto1abc' })
  assert.deepEqual(Object.keys(x.state.rewards ?? {}).sort(), ['0', '1'])
  ;(x.keyring as { unlocked: boolean }).unlocked = false
  await assert.rejects(() => x.r.ui.rewardsStatus())
})

test('points survive a pool-address change (V2 -> V3): rewards[account] is never keyed, reset or moved by the pool', async () => {
  const withPool = (rewards: string) => ({ ...NET, private: { deployment: { WHYPE, USDC, rewards } } }) as unknown as NetworkConfig
  const V2 = '0xd669388661Ff296DB558b1CE51f85D776AF95dbC'
  const V3 = '0x36C02dA8a0983159322a80FFE9F24b1acfF8B570'
  const before = setup({ net: withPool(V2) })
  await before.ui('shield', { token: 'USDC', amount: '5' })
  await before.ui('sendPrivate', { token: USDC, amount: '2', decimals: 6, to: 'sotto1abc' })
  await before.ui('swapPrivate', { tokenIn: 'HYPE', tokenOut: USDC, amount: '1.5', decimals: 18 })
  await settle()
  const s1 = await before.r.ui.rewardsStatus()
  assert.ok(s1.points > 100)
  assert.equal(rewardsPool(withPool(V2)), V2)
  const stored = JSON.stringify(before.state.rewards)
  // the extension updated to a build whose deployment names V3: same keyring state, new pool
  const after = setup({ state: before.state, net: withPool(V3) })
  assert.equal(rewardsPool(withPool(V3)), V3)
  assert.deepEqual(await after.r.ui.rewardsStatus(), s1, 'same points and tasks with the new pool')
  assert.equal(JSON.stringify(after.state.rewards), stored, 'nothing rewritten, moved or cleared')
  assert.deepEqual(Object.keys(after.state.rewards ?? {}), ['0'], 'keyed by account only')
  assert.ok(!stored.toLowerCase().includes(V2.slice(2).toLowerCase()), 'no pool address in the record')
  // and it keeps counting
  await after.ui('shield', { token: 'USDC', amount: '5' })
  await settle()
  assert.ok((await after.r.ui.rewardsStatus()).points >= s1.points)
  // the source: the record's key is the account; the pool is read only for the chain view and withdrawOwed
  const bg = readFileSync(join(import.meta.dirname, '../src/background/rewards.ts'), 'utf8')
  assert.match(bg, /x\.rewards = \{ \.\.\.\(x\.rewards \?\? \{\}\), \[account\]: v \}/)
  assert.doesNotMatch(bg, /rewards\s*=\s*\{\s*\}|delete [a-z.]*rewards/, 'no path clears the records')
})

test('the Rewards tab shows each station on its own (V3); no "one claim per wallet" copy left', () => {
  const tab = readFileSync(join(import.meta.dirname, '../src/popup/rewards.ts'), 'utf8')
  assert.doesNotMatch(tab, /One claim per wallet/)
  assert.match(tab, /Each station can be claimed once per address/)
  for (const state of ['queued', 'paid', 'owed', 'earlier', 'not-reached', 'claimable']) assert.match(tab, new RegExp(`row\\('${state}'`), state)
  const bg = readFileSync(join(import.meta.dirname, '../src/background/rewards.ts'), 'utf8')
  assert.match(bg, /r<readonly number\[\]>\('claims', \[who\]\)/, 'V3 per-station view')
  assert.match(bg, /stationClaimPhases\(/)
})

test('sotto_rewards is an add-on method of the Sotto Connect backend; the pool address comes from the deployment', async () => {
  const x = setup()
  assert.deepEqual(Object.keys(x.r.connectExtras.extraMethods), ['sotto_rewards'])
  x.r.connectExtras.onAction('https://sottoprivacy.xyz', { kind: 'connect' })
  await settle()
  const s = (await x.r.connectExtras.extraMethods.sotto_rewards('https://sottoprivacy.xyz', {})) as { tasks: { id: string; done: boolean }[] }
  assert.equal(s.tasks.find((t) => t.id === 'sotto-connect')!.done, true)
  assert.equal(rewardsPool(NET), null)
  assert.equal(rewardsPool({ ...NET, private: { deployment: { rewards: '0x5fbdb2315678afecb367f032d93f642f64180aa3' } } } as unknown as NetworkConfig), '0x5FbDB2315678afecb367f032d93F642f64180aa3')
  assert.equal((await x.r.ui.rewardsChain()).pool, null)
})

test('V2 / V3: the extension cannot claim by itself; the Rewards tab sends the user to the site (attestation + human check there)', () => {
  const x = setup()
  assert.deepEqual(Object.keys(x.r.ui).sort(), ['rewardsChain', 'rewardsStatus', 'rewardsWithdrawOwed'])
  const tab = readFileSync(join(import.meta.dirname, '../src/popup/rewards.ts'), 'utf8')
  assert.doesNotMatch(tab, /call\('rewardsClaim'/)
  assert.match(tab, /CLAIM_PAGE = 'https:\/\/sottoprivacy\.xyz\/app\/rewards'/)
  assert.match(tab, /chrome\.tabs\.create\(\{ url: CLAIM_PAGE \}\)/)
  const bg = readFileSync(join(import.meta.dirname, '../src/background/rewards.ts'), 'utf8')
  assert.doesNotMatch(bg, /claimCalldata/)
  assert.match(bg, /minDepositsCents/)
})

test('the build flag: on since the release (opt-out --no-rewards / SOTTO_REWARDS=off), the tab and the module only behind __REWARDS__', () => {
  const build = readFileSync(join(import.meta.dirname, '../build.ts'), 'utf8')
  assert.match(build, /const rewards = !process\.argv\.includes\('--no-rewards'\) && process\.env\.SOTTO_REWARDS !== 'off'/)
  assert.match(build, /__REWARDS__: JSON\.stringify\(rewards\)/)
  const bg = readFileSync(join(import.meta.dirname, '../src/background/index.ts'), 'utf8')
  assert.match(bg, /const rewards = __REWARDS__\s*\?/)
  const tabs = readFileSync(join(import.meta.dirname, '../src/popup/wallet.ts'), 'utf8')
  assert.match(tabs, /__REWARDS__ \? item\('rewards'/)
})
