/**
 * The Rewards tab (only with `--rewards`, build.ts `__REWARDS__`): points for using the wallet privately, counted on
 * this device (wallet-core rewards.ts, the background's encrypted keyring state); three stations at point thresholds;
 * each station's HYPE can be claimed once per address (V3), and each station shows its own state (locked, claimable,
 * queued, paid, owed, claimed with the earlier pool). The claim itself is made on sottoprivacy.xyz/app/rewards (the
 * pool pays only with the site's attestation: a human check there, the station's USD amount held in the private
 * balance and the tasks checked on chain, from what this wallet discloses for the claim); this tab opens it and says
 * what the claim shows (DISCLOSURE_WARNING). Only the tasks the site can check are listed (COUNTED_TASKS). A failed
 * payout is still withdrawn from here (`rewardsWithdrawOwed`).
 *
 * "Check before you claim" (`rewardsCheck`): after CHECK_WARNING (confirmed once on this device), the background sends
 * this account's disclosure in check mode to the site, which answers what a claim would get now: the next step, each
 * station's verdict, verified points and held USD, and each task verified or not yet (shown in the tasks list).
 */
import {
  CHECK_WARNING, COUNTED_TASKS, DISCLOSURE_WARNING, REWARDS_CONFIG, checkNextStep, checkRequiredCents, checkStationLabel, notCountedMessage, parseRewardCheck,
  taskHintMessage, usdWhole, type CheckedTask, type RewardCheck, type RewardStatus, type StationClaimPhase,
} from '@sotto/wallet-core/rewards'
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
  /** each station's claim for this address (background StationClaimRow) */
  claims?: { level: number; phase: StationClaimPhase; position: string }[]
  /** the live pool counts stations per address (V3); false = a V2 pool, one claim per address */
  perStation?: boolean
  gas?: string
  /** USD cents each station needs held in the private balance (`minDepositsCents`); null / absent on the old pool */
  minDepositsCents?: number[] | null
}

/** where claims are made (the official site; its page connects this extension's account as the wallet) */
export const CLAIM_PAGE = 'https://sottoprivacy.xyz/app/rewards'

/** the tasks that give points (the site checks them on chain at claim time); the rest give 0 and are not listed */
const TASK = new Map(COUNTED_TASKS.map((t) => [t.id, t]))
const TOP = REWARDS_CONFIG.stations[2]
const pts = (n: number) => `${n.toLocaleString('en-US')} pts`
const hype = (wei: string | undefined) => (wei === undefined ? '— HYPE' : `${fmt(BigInt(wei), 18, 4)} HYPE`)
const usd = (n: number) => `$${Math.floor(n).toLocaleString('en-US')}`
/** the station is done for this address (claimed here or with the earlier pool): the bar shows a tick */
const done = (p: StationClaimPhase | undefined) => p === 'queued' || p === 'paid' || p === 'owed' || p === 'earlier'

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
  let tasks = tasksCard(status, null)
  const showChecked = (r: RewardCheck | null) => {
    const next = tasksCard(status, r ? new Map(r.tasks.map((t) => [t.id, t])) : null)
    tasks.replaceWith(next)
    tasks = next
  }
  box.replaceChildren(
    pointsCard(status, chain),
    claimCard(status, chain, redraw),
    ...(chain.pool ? [checkCard(chain, showChecked)] : []),
    tasks,
    h('p', { class: 'fineprint', 'data-testid': 'rewards-privacy' }, 'Points are counted on your device and are not a token. Claiming is a public transaction from your public address. To check or claim, this wallet shows sottoprivacy.xyz the private funds and actions it counts.'),
  )
}

function pointsCard(s: RewardStatus, c: ChainView) {
  const next = s.stations.find((x) => !x.reached)
  const fill = h('span', { class: 'pts-fill' })
  fill.style.width = `${Math.min(1, s.points / TOP) * 100}%`
  const stops = s.stations.map((st) => {
    const el = h('span', { class: `pts-stop${st.reached ? ' on' : ''}`, 'data-testid': `station-${st.level}` }, done(c.claims?.[st.level]?.phase) ? '✓' : String(st.level + 1))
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
    const mine = c.claims?.[st.level]
    if (mine) {
      if (mine.phase === 'queued') return row('queued', h('p', { class: 'small' }, `Queued, position ${mine.position}: paid as soon as the pool is funded.`))
      if (mine.phase === 'paid') return row('paid', h('p', { class: 'small up' }, 'Claimed and paid ✓'))
      if (mine.phase === 'owed') {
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
      if (mine.phase === 'earlier') return row('earlier', h('p', { class: 'small muted' }, 'Claimed with the earlier rewards pool. Each station is paid once per address.'))
      if (mine.phase === 'closed') {
        const at = c.claims?.find((x) => x.phase !== 'closed' && x.phase !== 'none')
        return row('locked', h('p', { class: 'small muted' }, `This address claimed ${at ? `at station ${at.level + 1}` : 'already'} in this pool.`))
      }
    }
    const need = c.minDepositsCents?.[st.level]
    const needLine = need ? h('p', { class: 'small muted', 'data-testid': `claim-${st.level}-needs` }, `Needs ${usdWhole(need)} held in your private balance when you claim.`) : null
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
    h('p', { class: 'small muted', 'data-testid': 'claim-rule' }, c.perStation === false
      ? 'This pool pays one station per address. Claiming each station opens with the new pool.'
      : 'Each station can be claimed once per address, at its full amount: claim each one as you reach it.'),
    h('p', { class: 'small muted', 'data-testid': 'claim-on-site' }, 'Claims are made on sottoprivacy.xyz: a quick human check there, then this wallet proves what you hold privately and which private actions are yours, the site checks them on chain, and this extension signs the claim (connect it on that page).'),
    h('p', { class: 'note public small', 'data-testid': 'claim-disclosure-warning' }, icon('info', 14), h('span', null, DISCLOSURE_WARNING)),
    lowGas ? h('p', { class: 'note public small' }, icon('info', 14), h('span', null, 'Your public account has almost no HYPE: a claim needs a little for gas.')) : null,
    err,
  )
}

/** this device confirmed CHECK_WARNING once */
const CHECK_ACK = 'sotto.rewards.checkAck.v1'
const acked = () => {
  try {
    return localStorage.getItem(CHECK_ACK) === '1'
  } catch {
    return false
  }
}

function checkCard(c: ChainView, onResult: (r: RewardCheck | null) => void) {
  const out = h('div', { class: 'stack', 'data-testid': 'rewards-check-out' },
    h('p', { class: 'small muted' }, 'See what Sotto can verify on chain right now: which tasks count, your points and the private funds you hold, against every station. Nothing is claimed.'))
  const btn = h('button', { class: 'small', 'data-testid': 'rewards-check-button' }, 'Check') as HTMLButtonElement
  const run = async () => {
    try {
      localStorage.setItem(CHECK_ACK, '1')
    } catch {}
    btn.hidden = false
    btn.disabled = true
    btn.textContent = 'Checking…'
    out.replaceChildren(h('p', { class: 'small muted loading', role: 'status' }, 'This wallet is proving what it holds privately, then the site checks it on chain…'))
    try {
      const raw = await call<unknown>('rewardsCheck', { requiredCents: checkRequiredCents(c.minDepositsCents, c.claims?.map((x) => x.phase)) })
      const r = parseRewardCheck(raw)
      if (!r) throw new Error('The check answered something unexpected.')
      out.replaceChildren(checkResult(r))
      onResult(r)
      btn.textContent = 'Check again'
    } catch (e) {
      const box = errBox()
      setErr(box, e)
      out.replaceChildren(box)
      btn.textContent = 'Check'
    } finally {
      btn.disabled = false
    }
  }
  const confirm = () => {
    const yes = h('button', { class: 'small primary', 'data-testid': 'rewards-check-confirm' }, 'Yes, check') as HTMLButtonElement
    const no = h('button', { class: 'small' }, 'Not now') as HTMLButtonElement
    yes.onclick = () => void run()
    no.onclick = () => {
      btn.hidden = false
      out.replaceChildren()
    }
    btn.hidden = true
    out.replaceChildren(
      h('p', { class: 'note public small', 'data-testid': 'rewards-check-warning' }, icon('info', 14), h('span', null, CHECK_WARNING)),
      h('div', { class: 'row' }, yes, no),
    )
  }
  btn.onclick = () => {
    if (acked()) void run()
    else confirm()
  }
  return h('div', { class: 'card', 'data-testid': 'rewards-check' },
    h('div', { class: 'row between' }, h('b', null, 'Check before you claim'), btn),
    out)
}

function checkResult(r: RewardCheck) {
  const bound = r.bound.notes + r.bound.txs
  const skipped = r.notCounted.reduce((n, x) => n + x.n, 0)
  const tag = { ok: 'dapp-tag ok', warn: 'dapp-tag warn', bad: 'dapp-tag bad', plain: 'small muted' } as const
  return h('div', { class: 'stack', 'data-testid': 'rewards-check-result' },
    h('p', { class: 'note private small', 'data-testid': 'rewards-check-next' }, icon('info', 14), h('span', null, checkNextStep(r))),
    h('div', null,
      h('div', { class: 'row between' }, h('span', { class: 'muted' }, 'Verified points'), h('b', { 'data-testid': 'rewards-check-points' }, pts(r.points))),
      h('div', { class: 'row between' }, h('span', { class: 'muted' }, 'Held privately'), h('b', { 'data-testid': 'rewards-check-held' }, usdWhole(r.heldCents)))),
    h('div', null, ...r.stations.map((st) => {
      const l = checkStationLabel(st, r)
      return h('div', { class: 'pts-verdict', 'data-testid': `rewards-check-station-${st.level}`, 'data-ok': st.ok ? 'yes' : 'no', 'data-reason': st.reason ?? '' },
        h('span', null, `Station ${st.level + 1} `, h('span', { class: 'muted' }, `· ${pts(st.requiredPoints)}${st.requiredCents > 0 ? ` · ${usdWhole(st.requiredCents)} held` : ''}`)),
        h('span', { class: tag[l.tone] }, l.text))
    })),
    bound > 0 ? h('p', { class: 'note bad small', 'data-testid': 'rewards-check-bound' }, icon('info', 14),
      h('span', null, `${bound === 1 ? 'One of the funds or actions' : `${bound} of the funds or actions`} this wallet showed already backed a claim to another address. Each can back one address only, so a claim from this address is refused.`)) : null,
    r.detail ? h('p', { class: 'note bad small', 'data-testid': 'rewards-check-detail' }, icon('info', 14), h('span', null, `This wallet's proof did not check out: ${r.detail}.`)) : null,
    skipped > 0 ? h('div', { class: 'small muted', 'data-testid': 'rewards-check-not-counted' }, h('span', null, `Not counted (${skipped}):`), ...r.notCounted.map((x) => h('div', null, notCountedMessage(x)))) : null,
    h('p', { class: 'small muted' }, `Checked at ${new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })} for ${shortAddr(r.address)}. The tasks below show what was verified. Your balance and actions can change before you claim.`),
  )
}

function tasksCard(s: RewardStatus, checked: Map<string, CheckedTask> | null) {
  const counted = s.tasks.filter((t) => TASK.has(t.id))
  const open = counted.filter((t) => !t.done)
  const done = counted.filter((t) => t.done)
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
        checked?.get(t.id) ? checkLine(checked.get(t.id)!) : null,
        t.unit === 'usd' ? h('span', { class: 'pts-track thin' }, fill) : null))
  }
  return h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('b', null, 'Tasks'), h('span', { class: 'muted small' }, `${done.length} / ${counted.length} done`)),
    ...open.map(row), ...done.map(row))
}

const checkLine = (c: CheckedTask) =>
  h('span', { class: `small ${c.verified ? 'up' : 'muted'}`, 'data-testid': `task-${c.id}-check`, 'data-verified': c.verified ? 'yes' : 'no' }, `${c.verified ? '✓ ' : ''}${taskHintMessage(c)}`)
