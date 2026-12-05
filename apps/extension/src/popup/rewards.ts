/**
 * The Rewards tab (only with `--rewards`, build.ts `__REWARDS__`): points for using the wallet privately, counted on
 * this device (wallet-core rewards.ts, the background's encrypted keyring state); three stations at point thresholds;
 * one claim of HYPE per address at a reached station. The claim itself is made on sottoprivacy.xyz/app/rewards (the
 * pool pays only with the site's attestation: a human check there and deposits from the claiming address); this tab
 * opens it. A failed payout is still withdrawn from here (`rewardsWithdrawOwed`).
 */
import { REWARDS_CONFIG, REWARD_TASKS, usdWhole, type RewardStatus } from '@sotto/wallet-core/rewards'
import { h, call, fmt, errBox, setErr, errorBlock, type Child } from './dom'
import { icon, shortAddr } from './ui'
import type { Ctx } from './wallet'

interface ChainView {
  pool: string | null
  address?: string
  amounts?: string[]
  paused?: boolean
  available?: string
  queued?: string
  queueLength?: string
  claim?: { level: number; state: number; position: string } | null
  gas?: string
  /** USD cents of own deposits per station (V2 pool); null / absent on the old pool */
  minDepositsCents?: number[] | null
}

/** where claims are made (the official site; its page connects this extension's account as the wallet) */
export const CLAIM_PAGE = 'https://sottoprivacy.xyz/app/rewards'

const TASK = new Map(REWARD_TASKS.map((t) => [t.id, t]))
const TOP = REWARDS_CONFIG.stations[2]
const pts = (n: number) => `${n.toLocaleString('en-US')} pts`
const hype = (wei: string | undefined) => (wei === undefined ? '— HYPE' : `${fmt(BigInt(wei), 18, 4)} HYPE`)
const usd = (n: number) => `$${Math.floor(n).toLocaleString('en-US')}`

export async function rewardsHome(ctx: Ctx, body: HTMLElement) {
  body.append(h('h2', { class: 'section-title' }, 'Rewards'))
  const box = h('div', { class: 'stack', 'data-testid': 'rewards' }, h('p', { class: 'muted loading' }, 'Loading…'))
  body.append(box)
  let status: RewardStatus
  let chain: ChainView
  try {
    ;[status, chain] = await Promise.all([call<RewardStatus>('rewardsStatus'), call<ChainView>('rewardsChain').catch(() => ({ pool: null }))])
  } catch (e) {
    box.replaceChildren(errorBlock(e, () => ctx.tab('rewards')))
    return
  }
  const redraw = () => {
    if (body.isConnected) ctx.tab('rewards')
  }
  box.replaceChildren(
    pointsCard(status, chain),
    claimCard(status, chain, redraw),
    tasksCard(status),
    h('p', { class: 'fineprint', 'data-testid': 'rewards-privacy' }, 'Claiming is a public transaction from your public address; the tasks you did stay on your device. Points are not a token.'),
  )
}

function pointsCard(s: RewardStatus, c: ChainView) {
  const next = s.stations.find((x) => !x.reached)
  const fill = h('span', { class: 'pts-fill' })
  fill.style.width = `${Math.min(1, s.points / TOP) * 100}%`
  const stops = s.stations.map((st) => {
    const el = h('span', { class: `pts-stop${st.reached ? ' on' : ''}`, 'data-testid': `station-${st.level}` }, c.claim?.level === st.level ? '✓' : String(st.level + 1))
    el.style.left = `${(st.threshold / TOP) * 100}%`
    return el
  })
  return h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('span', { class: 'muted' }, 'Your points'),
      h('b', { 'data-testid': 'rewards-points' }, next ? `${s.points} / ${pts(next.threshold)}` : pts(s.points))),
    h('div', { class: 'pts-track' }, fill, ...stops),
    h('div', { class: 'pts-legend' }, ...s.stations.map((st) => {
      const el = h('span', null, h('span', { class: 'muted' }, pts(st.threshold)), h('b', null, hype(c.amounts?.[st.level])))
      el.style.left = `${(st.threshold / TOP) * 100}%`
      return el
    })),
  )
}

function claimCard(s: RewardStatus, c: ChainView, redraw: () => void) {
  const err = errBox()
  if (!c.pool) {
    return h('div', { class: 'card' }, h('p', { class: 'muted', 'data-testid': 'claim-not-deployed' }, 'The rewards pool is not live on this network yet. Your points are counted already.'))
  }
  const instant = c.queueLength === '0' && BigInt(c.available ?? '0') >= BigInt(c.amounts?.[0] ?? '0')
  const lowGas = c.gas !== undefined && BigInt(c.gas) < 200_000_000_000_000n
  const rows: Child[] = s.stations.map((st) => {
    const head = h('div', { class: 'row between' }, h('b', null, `Station ${st.level + 1}`), h('span', null, hype(c.amounts?.[st.level])))
    const row = (state: string, ...rest: Child[]) => h('div', { class: 'pts-claim', 'data-testid': `claim-${st.level}`, 'data-state': state }, head, ...rest)
    const mine = c.claim
    if (mine && mine.level === st.level) {
      if (mine.state === 1) return row('queued', h('p', { class: 'small' }, `Queued, position ${mine.position}: paid as soon as the pool is funded.`))
      if (mine.state === 2) return row('paid', h('p', { class: 'small up' }, 'Claimed and paid ✓'))
      if (mine.state === 3) {
        const b = h('button', { class: 'small' }, 'Withdraw') as HTMLButtonElement
        b.onclick = async () => {
          b.disabled = true
          try {
            await call('rewardsWithdrawOwed')
            redraw()
          } catch (e) {
            b.disabled = false
            setErr(err, e)
          }
        }
        return row('owed', h('p', { class: 'small' }, 'The payment could not be sent to this address. Withdraw it yourself.'), b)
      }
    }
    if (mine) return row('locked', h('p', { class: 'small muted' }, `This address claimed at station ${mine.level + 1}.`))
    const need = c.minDepositsCents?.[st.level]
    const needLine = need ? h('p', { class: 'small muted', 'data-testid': `claim-${st.level}-needs` }, `Needs ${usdWhole(need)} deposited into Sotto from the address you claim to.`) : null
    if (!st.reached) return row('not-reached', h('p', { class: 'small muted' }, `${pts(Math.max(0, st.threshold - s.points))} to go`), needLine)
    const amount = hype(c.amounts?.[st.level])
    const b = h('button', { class: `${c.paused ? '' : 'primary '}full`, 'data-testid': `claim-${st.level}-button` }, c.paused ? 'See claiming on sottoprivacy.xyz' : `Claim ${amount} on sottoprivacy.xyz`) as HTMLButtonElement
    b.onclick = () => void chrome.tabs.create({ url: CLAIM_PAGE })
    // paused here can mean this build still points at the old pool: the site always has the current one
    if (c.paused) return row('paused', h('p', { class: 'small muted' }, 'Claims are paused in this version. The site has the current state.'), b)
    return row('claimable', b, needLine)
  })
  return h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('span', { class: 'muted' }, 'Paid to'), h('span', { class: 'mono', 'data-testid': 'claim-address' }, c.address ? shortAddr(c.address) : '')),
    h('div', { class: 'row between' }, h('span', { class: 'muted' }, 'Claims'), h('span', { 'data-testid': 'pool-mode' }, c.paused ? 'Paused' : instant ? 'Paid instantly' : c.queueLength !== '0' ? `Queued (${c.queueLength} waiting)` : 'Queued until funded')),
    ...rows,
    h('p', { class: 'small muted' }, 'One claim per wallet: claim now, or keep going for more.'),
    h('p', { class: 'small muted', 'data-testid': 'claim-on-site' }, 'Claims are made on sottoprivacy.xyz: a quick human check and your deposits from the claiming address are checked there, then this extension signs the claim (connect it on that page).'),
    lowGas ? h('p', { class: 'note public small' }, icon('info', 14), h('span', null, 'Your public account has almost no HYPE: a claim needs a little for gas.')) : null,
    err,
  )
}

function tasksCard(s: RewardStatus) {
  const open = s.tasks.filter((t) => !t.done)
  const done = s.tasks.filter((t) => t.done)
  const row = (t: RewardStatus['tasks'][number]) => {
    const def = TASK.get(t.id)
    const right = t.unit === 'usd' ? `${usd(t.value)} / ${usd(t.target)} · ${t.points} / ${pts(t.maxPoints)}` : `+${pts(t.maxPoints)}`
    const fill = h('span', { class: 'pts-fill' })
    fill.style.width = `${t.target ? Math.min(1, t.value / t.target) * 100 : 0}%`
    return h('div', { class: `pts-task${t.done ? ' done' : ''}`, 'data-testid': `task-${t.id}`, 'data-done': t.done ? 'yes' : 'no' },
      h('span', { class: 'pts-check' }, t.done ? icon('check', 12, 3) : null),
      h('div', { class: 'pts-task-main' },
        h('div', { class: 'row between' }, h('b', null, def?.title ?? t.id), h('span', { class: t.done ? 'small up' : 'small muted' }, right)),
        !t.done && def ? h('span', { class: 'small muted' }, def.how) : null,
        t.unit === 'usd' ? h('span', { class: 'pts-track thin' }, fill) : null))
  }
  return h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('b', null, 'Tasks'), h('span', { class: 'muted small' }, `${done.length} / ${s.tasks.length} done`)),
    ...open.map(row), ...done.map(row))
}
