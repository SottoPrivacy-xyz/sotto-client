/**
 * Perps screens: the popup's "Perps" tab (account, funding, return, transfers, positions) and the full-page trading
 * terminal (popup.html#perps: markets, order ticket, positions / orders / fills). Everything is rendered with h()
 * (textContent only); keys never reach this page, the background signs.
 */
import { BRAND, logoDataUri } from '../brand'
import { h, call, short, field, hint, errBox, errorBlock, setErr, action } from './dom'
import { humanText } from './humanize'
import { stageBox, PRIVATE_STEPS } from './stage'

// ------------------------------------------------------------------ formatting

const usd = (n: number | null | undefined, d = 2) =>
  n === null || n === undefined || !Number.isFinite(n) ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`
const num = (n: number | null | undefined, d = 4) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: d }))
/** prices: 5 significant figures like Hyperliquid, at least 2 decimals above 1 */
const px = (n: number | null | undefined) => {
  if (n === null || n === undefined || !Number.isFinite(n) || n === 0) return '—'
  const a = Math.abs(n)
  return a >= 1 ? n.toLocaleString('en-US', { minimumFractionDigits: a >= 10_000 ? 0 : 2, maximumFractionDigits: Math.max(2, 5 - Math.floor(Math.log10(a)) - 1) }) : Number(n.toPrecision(5)).toString()
}
const pct = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`)
const compact = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}K` : `$${n.toFixed(0)}`)
/** periodic redraws wait while a cost quote is on screen (until it expires or is confirmed) */
let holdUntil = 0
const held = () => Date.now() < holdUntil
/** last "Find my accounts" result (survives redraws) */
let restoreMsg = ''

/** replaceChildren that skips null / false entries */
const put = (el: HTMLElement, ...nodes: (Node | null | false | undefined)[]) => el.replaceChildren(...(nodes.filter(Boolean) as Node[]))
const sign = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : '')
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}

const FUND_STEPS = ['Private payment', 'On its way (bridge)', 'Credited on Hyperliquid', 'Account ready']
const FUND_STEP: Record<string, number> = { submitting: 0, 'vault-error': 0, 'vault-sent': 1, relaying: 2, credited: 3, ready: 4 }
const RETURN_STEPS = ['Waiting (private timing)', 'Sent to Relay', 'Arrived on Elysium', 'Back in your private balance']
const RETURN_STEP: Record<string, number> = { scheduled: 0, sending: 1, retry: 1, sent: 2, arrived: 3, done: 4, rescued: 4 }
const STAGE_TEXT: Record<string, string> = {
  submitting: 'Preparing the private payment…', 'vault-error': 'The private payment failed or is still pending. The wallet keeps watching it.',
  'vault-sent': 'Paid from your private balance. The bridge picks it up within a few minutes.', relaying: 'The bridge (Relay) is delivering it to Hyperliquid…',
  credited: 'Arrived on Hyperliquid. Setting the account up for trading…', ready: 'Ready to trade', refunded: 'Refunded into your private balance',
  failed: 'Failed: nothing left your private balance', scheduled: 'Waiting for its private send time (harder to link)', sending: 'Sending…',
  sent: 'Sent. The bridge delivers it to Elysium…', arrived: 'Arrived on Elysium. Moving it into your private balance…', done: 'Back in your private balance',
  retry: 'Not through yet: use Retry below.', rescued: 'Sent to this transfer\'s backup address (derived from your seed phrase)',
}
/** stuck transfers: what happened and which button fixes it (the helper is the transfer's own seed-derived address) */
const REASON_TEXT: Record<string, string> = {
  'not-forwarded': 'The bridge did not pick the payment up in time. To get it back into your private balance: Add gas, then Refund.',
  'relay-failed': 'The bridge (Relay) could not deliver and holds the deposit. Getting it back needs Relay\'s own withdrawal flow, which the extension does not have yet. The money stays tied to this transfer.',
  'relay-slow': 'The bridge has not delivered after 30 minutes. If it refunds, the money goes back into your private balance by itself.',
  'not-completed': 'The return arrived but is not in your private balance yet. To finish it: Add gas, then Complete.',
  late: 'The return arrived after its time window. Rescue sends it to this transfer\'s backup address (derived from your seed phrase).',
  'nothing-arrived': 'Nothing arrived after 30 minutes. If the bridge refunded, the USDC is back on the account: press Retry.',
}
const ACTION_TEXT: Record<string, string> = {
  sendNow: 'Send now', cancel: 'Cancel', retry: 'Retry', refund: 'Refund', complete: 'Complete', rescueIn: 'Rescue',
  gasDropVault: 'Add gas (from private balance)', gasDropAccount: 'Add gas (from the account)', dismiss: 'Remove',
}

// ------------------------------------------------------------------ shared pieces

/** what is and is not private about perps, said plainly (privacy audit 2026-12-01 #6) */
const PERPS_PUBLIC_NOTE = "This account and its trades are public on Hyperliquid and visibly funded from the Sotto pool. It isn't linked to your wallet."

/** active one-time account, balances and the notional cap */
function accountCard(st: any) {
  if (!st.active) {
    return h('div', { class: 'card', 'data-testid': 'perps-account' },
      h('div', { class: 'muted' }, 'Hyperliquid trading account'),
      h('div', null, h('b', null, 'No active session.')),
      h('ol', { class: 'kinds' },
        h('li', null, 'Fund it from your private balance (below).'),
        h('li', null, 'Open the trading terminal and trade.'),
        h('li', null, 'When done, return the money to your private balance.')),
      hint(`Each session uses a fresh one-time account (#${st.nextIndex}): made from your seed phrase, funded from the vault instead of your public address. Every trade is signed on this device.`),
      h('p', { class: 'hint', 'data-testid': 'perps-public-note' }, PERPS_PUBLIC_NOTE))
  }
  const s = st.summary
  const main = s?.perps?.find((p: any) => p.dex === '')
  const spotUsdc = s?.spot?.find((b: any) => b.coin === 'USDC')
  const exp = s?.exposureUsd ?? 0
  const capPct = Math.min(100, (exp / st.notionalCapUsd) * 100)
  return h('div', { class: 'card', 'data-testid': 'perps-account' },
    h('div', { class: 'row between' }, h('span', { class: 'muted' }, `Session account #${st.active.index}`), h('span', { class: 'pill' }, 'active')),
    h('div', { class: 'mono', 'data-testid': 'perps-address' }, st.active.address),
    s ? h('div', { class: 'kv' },
      h('div', null, h('span', null, 'Account value'), h('b', { 'data-testid': 'perps-value' }, usd(s.accountValueUsd))),
      h('div', null, h('span', null, 'Withdrawable'), h('b', null, usd(main?.withdrawable))),
      h('div', null, h('span', null, 'Unrealized PnL'), h('b', { class: sign(s.unrealizedPnl) }, usd(s.unrealizedPnl))),
      h('div', null, h('span', null, 'Spot USDC'), h('b', null, usd(spotUsdc ? spotUsdc.total - spotUsdc.hold : 0))),
    ) : h('div', { class: st.summaryError ? 'muted' : 'muted loading' }, st.summaryError ? `Balances not available right now: ${humanText(st.summaryError)}` : 'Loading balances…'),
    h('div', { class: 'muted', style: 'margin-top:6px' }, `Exposure ${usd(exp, 0)} of ${usd(st.notionalCapUsd, 0)} cap · funded from the vault ${Number(st.active.funded).toLocaleString('en-US')} of ${Number(st.accountCap).toLocaleString('en-US')} USDC`),
    h('div', { class: 'bar' }, h('i', { style: `width:${capPct.toFixed(1)}%` })),
    h('div', { class: 'muted' }, st.builder ? `Sotto fee: ${st.builderFeePct}% of each trade's size, on top of Hyperliquid's own fees.` : 'No Sotto fee is set on this network.'))
}

/** standard nominal -> quote with the full cost breakdown -> confirm */
function fundPanel(st: any, refresh: () => void) {
  const body = h('div', { 'data-testid': 'fund-panel' })
  if (!st.funding.ok) {
    body.append(h('div', { class: 'verdict caution', 'data-testid': 'fund-unavailable' }, h('strong', null, 'Funding unavailable'), st.funding.reason))
    return body
  }
  const head = Number(st.active?.headroom ?? st.accountCap)
  const box = errBox()
  const quoteBox = h('div')
  let timer: ReturnType<typeof setInterval> | undefined
  const quote = (amount: string) => async () => {
    clearInterval(timer)
    setErr(box, null)
    quoteBox.replaceChildren(h('div', { class: 'muted loading' }, 'Getting a quote for the transfer…'))
    try {
      const q = await call('perpsFundQuote', { amount })
      const c = q.costs
      const left = h('span', { class: 'muted' })
      const confirm = h('button', { class: 'primary full', 'data-testid': 'fund-confirm' }, `Confirm: pay ${c.vaultOutflow} USDC privately`) as HTMLButtonElement
      const stage = stageBox(PRIVATE_STEPS)
      const tick = () => {
        const s = Math.round((q.expiresAt - Date.now()) / 1000)
        left.textContent = s > 0 ? `Quote valid for ${s} s` : 'Quote expired: pick the amount again for a new one.'
        if (s <= 0) { confirm.disabled = true; clearInterval(timer); holdUntil = 0 }
      }
      timer = setInterval(tick, 1000)
      tick()
      holdUntil = q.expiresAt
      confirm.onclick = action(confirm, box, async () => {
        clearInterval(timer)
        try {
          await stage.run('Preparing the private payment…', () => call('perpsFund', { quoteId: q.id }))
        } finally {
          holdUntil = 0
        }
        quoteBox.replaceChildren(h('div', { class: 'ok' }, 'Funding sent ✓ Follow it under Transfers below (usually a few minutes).'))
        refresh()
      }, 'Paying privately…')
      quoteBox.replaceChildren(h('div', { class: 'card inner', 'data-testid': 'fund-costs' },
        h('div', { class: 'muted' }, q.newAccount ? `To a NEW one-time account #${q.accountIndex}` : `To your session account #${q.accountIndex}`),
        h('div', { class: 'mono' }, q.account),
        h('div', { class: 'kv' },
          h('div', null, h('span', null, 'Amount'), h('b', null, `${c.amount} USDC`)),
          h('div', null, h('span', null, `Bridge fee (${c.bridgeFeePct}%)`), h('b', { 'data-testid': 'cost-bridge' }, `${c.bridgeFee} USDC`)),
          h('div', { title: 'Paid to the service that forwards the transfer to the bridge' }, h('span', null, 'Keeper fee'), h('b', { 'data-testid': 'cost-keeper' }, `${c.keeperFee} USDC`)),
          h('div', null, h('span', null, 'Leaves your private balance'), h('b', { 'data-testid': 'cost-total' }, `${c.vaultOutflow} USDC`)),
          h('div', { title: 'Relay is the bridge that carries the USDC to Hyperliquid' }, h('span', null, 'Relay bridge fee (live)'), h('b', { 'data-testid': 'cost-relay' }, `${c.relayFee} USDC`)),
          h('div', null, h('span', null, 'Credited on Hyperliquid'), h('b', { 'data-testid': 'cost-credit' }, `≈ ${c.expectedCredit} USDC`)),
          h('div', null, h('span', null, 'Guaranteed at least'), h('b', null, `${c.minCredit} USDC`)),
          c.relayerGasWhype ? h('div', { title: 'Paid from your private HYPE to the relay that submits the private payment' }, h('span', null, 'Network fee (private HYPE)'), h('b', null, `≈ ${c.relayerGasWhype} WHYPE`)) : null),
        h('p', { class: 'muted' }, 'Paid from the shared vault, not from your public address. The deposit to the session account is public on Hyperliquid. A new Hyperliquid account may pay a one-time 1 USDC activation fee.'),
        left, stage.el, confirm))
    } catch (e) {
      quoteBox.replaceChildren()
      setErr(box, e)
    }
  }
  const btns = (st.nominals as string[]).map((n) => h('button', { class: 'small', 'data-testid': `fund-${n}`, disabled: Number(n) > head, onclick: quote(n) }, `${Number(n).toLocaleString('en-US')} USDC`))
  body.append(
    h('p', { class: 'muted' }, `Pick an amount (USDC from your private balance). Everyone funds with the same few amounts, so yours does not stand out. Up to ${Number(st.accountCap).toLocaleString('en-US')} USDC per session account${st.active ? ` (${Number(st.active.headroom).toLocaleString('en-US')} left)` : ''}.`),
    h('div', { class: 'row wrap' }, btns), h('p', { class: 'hint', 'data-testid': 'perps-fund-note' }, PERPS_PUBLIC_NOTE), box, quoteBox)
  return body
}

/** the account on screen: the wallet refuses when another one is in use by then (another window switched) */
export const shownAccount = (st: any) => (st.active ? { account: st.active.address } : {})

/** partial return, close everything + end session */
function returnPanel(st: any, refresh: () => void) {
  const body = h('div', { 'data-testid': 'return-panel' })
  if (!st.active && !st.others?.length) {
    body.append(h('p', { class: 'empty' }, 'Nothing to return: no session account holds funds.'))
    return body
  }
  const timing = h('select', { 'data-testid': 'return-timing' },
    h('option', { value: 'private' }, 'Private timing: a random moment in 5–60 min'),
    h('option', { value: 'now' }, 'Now (faster, easier to link)')) as HTMLSelectElement
  const box = errBox()
  const done = h('div', { class: 'ok' })
  const amt = h('input', { inputmode: 'decimal', placeholder: 'USDC', 'data-testid': 'return-amount' }) as HTMLInputElement
  const main = st.summary?.perps?.find((p: any) => p.dex === '')
  const max = h('button', { class: 'small', type: 'button', title: 'Everything that is not used as margin', onclick: () => { amt.value = String(Math.floor((main?.withdrawable ?? 0) * 100) / 100) } }, 'Max')
  const ret = h('button', { class: 'full', 'data-testid': 'return-submit' }, 'Return to private balance') as HTMLButtonElement
  ret.onclick = action(ret, box, async () => {
    const j = await call('perpsReturn', { amount: amt.value, timing: timing.value, ...shownAccount(st) })
    done.textContent = j.stage === 'scheduled' ? `Return of ${Number(j.amount) / 1e6} USDC scheduled (${new Date(j.notBefore).toLocaleTimeString()})` : `Return of ${Number(j.amount) / 1e6} USDC: ${STAGE_TEXT[j.stage] ?? j.stage}`
    refresh()
  }, 'Returning…')
  const next = st.others?.some((o: any) => o.state === 'open') ? 'Your other open account is used next.' : 'The next funding uses a new account.'
  const ack = h('input', { type: 'checkbox', 'data-testid': 'end-ack' }) as HTMLInputElement
  const end = h('button', { class: 'danger full', 'data-testid': 'end-session', disabled: true }, 'Close everything and end the session') as HTMLButtonElement
  ack.onchange = () => { end.disabled = !ack.checked }
  end.onclick = action(end, box, async () => {
    const r = await call('perpsEndSession', { timing: timing.value, ...shownAccount(st) })
    done.textContent = `Closed ${r.closed} position(s), sold ${r.sold} spot balance(s); ${r.job ? `returning ${Number(r.job.amount) / 1e6} USDC` : 'nothing to return'}. ${next}`
    refresh()
  }, 'Closing positions…')
  if (st.active) {
    body.append(
      field('Return part of the balance', h('div', { class: 'row' }, amt, max)), ret,
      h('label', { class: 'check' }, ack, 'Cancel all orders, close all positions at market, sell spot tokens and return everything. ' + next),
      end)
  }
  for (const o of st.others ?? []) {
    const a = h('input', { inputmode: 'decimal', placeholder: 'USDC' }) as HTMLInputElement
    const b = h('button', { class: 'small' }, 'Return') as HTMLButtonElement
    b.onclick = action(b, box, async () => { await call('perpsReturn', { amount: a.value, timing: timing.value, index: o.index }); refresh() })
    const use = h('button', { class: 'small', 'data-testid': `use-${o.index}` }, 'Switch to it') as HTMLButtonElement
    use.onclick = action(use, box, async () => { await call('perpsSelect', { index: o.index }); refresh() })
    body.append(h('div', { class: 'card inner' }, h('div', { class: 'muted' }, `Account #${o.index} (${o.state}) · ${short(o.address)}${o.worth ? ` · ${usd(o.worth.usd)}, seen ${ago(o.worth.at)}` : ''}`), h('div', { class: 'row' }, a, b, o.state === 'open' ? use : null)))
  }
  body.append(field('When', timing, 'A random delay makes the return harder to link to your trading.'), box, done)
  return body
}

/** funding / return transfers with progress and recovery buttons */
function transfersList(st: any, refresh: () => void) {
  const jobs: any[] = st.jobs ?? []
  if (!jobs.length) return h('p', { class: 'empty' }, 'No transfers yet. Fundings and returns show up here with their progress.')
  return h('div', { class: 'jobs', 'data-testid': 'perps-jobs' }, jobs.map((j) => {
    const steps = j.kind === 'fund' ? FUND_STEPS : RETURN_STEPS
    const at = (j.kind === 'fund' ? FUND_STEP : RETURN_STEP)[j.stage] ?? -1
    const bad = ['stuck', 'failed', 'vault-error', 'retry'].includes(j.stage)
    const box = errBox()
    const btns = (j.actions as string[]).map((a) => {
      const b = h('button', { class: 'small', 'data-testid': `job-${a}` }, ACTION_TEXT[a] ?? a) as HTMLButtonElement
      b.onclick = action(b, box, async () => { await call('perpsJob', { id: j.id, action: a }); refresh() })
      return b
    })
    return h('div', { class: `job${bad ? ' bad' : ''}`, 'data-testid': 'perps-job', 'data-stage': j.stage },
      h('div', { class: 'row between' }, h('b', null, `${j.kind === 'fund' ? 'Funding' : 'Return'} ${(Number(j.amount) / 1e6).toLocaleString('en-US')} USDC`), h('span', { class: 'muted' }, `#${j.accountIndex} · ${ago(j.createdAt)}`)),
      h('div', { class: 'steps' }, steps.map((t, i) => h('span', { class: i < at ? 'on' : i === at && !bad ? 'now' : '', title: t }, t))),
      h('div', { class: 'muted' }, j.auto ? 'Not sent yet. The wallet tries again by itself; Retry sends it now.' : j.kind === 'return' && j.stage === 'failed' ? 'Nothing was sent' : STAGE_TEXT[j.stage] ?? j.stage, j.stage === 'scheduled' && j.notBefore ? ` (${new Date(j.notBefore).toLocaleTimeString()})` : ''),
      j.reason ? h('div', { class: 'muted warn' }, REASON_TEXT[j.reason] ?? j.reason) : null,
      j.supersededBy ? h('div', { class: 'muted', 'data-testid': 'job-superseded' }, j.retired || (j.actions as string[]).includes('dismiss')
        ? 'Retried, and the retry went through (or this attempt sent nothing): this record can be removed.'
        : 'Retried. This attempt is kept and watched until the retry is through: if its USDC still arrives, it is completed (or rescued) from this record.') : null,
      j.error ? h('div', { class: 'err' }, j.error) : null,
      j.helper && bad ? h('div', { class: 'muted mono' }, `helper ${short(j.helper)}${j.fallback ? ` · fallback ${short(j.fallback)}` : ''}`) : null,
      btns.length ? h('div', { class: 'row wrap' }, btns) : null, box)
  }))
}

function positionsTable(s: any, refresh: () => void, compactView = false) {
  const ps: any[] = (s?.perps ?? []).flatMap((p: any) => p.positions)
  if (!ps.length) return h('p', { class: 'empty', 'data-testid': 'no-positions' }, compactView ? 'No open positions. Trade in the terminal.' : 'No open positions.')
  const box = errBox()
  const rows = ps.map((p) => {
    const close = h('button', { class: 'small', 'data-testid': `close-${p.coin}` }, 'Close') as HTMLButtonElement
    close.onclick = action(close, box, async () => { await call('perpsClose', { coin: p.coin, account: s.address }); refresh() })
    const mark = p.size ? Math.abs(p.positionValue) / p.size : 0
    if (compactView) {
      return h('div', { 'data-testid': 'position', 'data-coin': p.coin },
        h('span', null, h('b', { class: p.side === 'long' ? 'up' : 'down' }, `${p.name} ${p.side}`), ` ${num(p.size)} · ${usd(Math.abs(p.positionValue))}`),
        h('span', null, h('span', { class: sign(p.unrealizedPnl) }, usd(p.unrealizedPnl)), ' ', close))
    }
    return h('tr', { 'data-testid': 'position', 'data-coin': p.coin },
      h('td', null, h('b', { class: p.side === 'long' ? 'up' : 'down' }, p.name), h('div', { class: 'muted' }, `${p.leverage}x ${p.leverageType}`)),
      h('td', null, `${p.side === 'long' ? '' : '-'}${num(p.size)}`), h('td', null, usd(Math.abs(p.positionValue))),
      h('td', null, px(p.entryPx)), h('td', null, px(mark)), h('td', { 'data-testid': 'liq' }, px(p.liquidationPx)),
      h('td', { class: sign(p.unrealizedPnl), 'data-testid': 'pnl' }, `${usd(p.unrealizedPnl)} (${pct(p.returnOnEquity * 100)})`),
      h('td', null, usd(p.marginUsed)), h('td', null, close))
  })
  if (compactView) return h('div', null, h('div', { class: 'list' }, rows), box)
  return h('div', null, h('table', { class: 'tbl' },
    h('thead', null, h('tr', null, ['Market', 'Size', 'Value', 'Entry', 'Mark', 'Liq. price', 'PnL (ROE)', 'Margin', ''].map((t) => h('th', null, t)))),
    h('tbody', null, rows)), box)
}

function ordersTable(s: any, refresh: () => void) {
  const os: any[] = s?.openOrders ?? []
  if (!os.length) return h('p', { class: 'empty' }, 'No open orders.')
  const box = errBox()
  return h('div', null, h('table', { class: 'tbl' },
    h('thead', null, h('tr', null, ['Market', 'Side', 'Type', 'Price', 'Size', 'Trigger', ''].map((t) => h('th', null, t)))),
    h('tbody', null, os.map((o) => {
      const b = h('button', { class: 'small', 'data-testid': `cancel-${o.oid}` }, 'Cancel') as HTMLButtonElement
      b.onclick = action(b, box, async () => { await call('perpsCancel', { coin: o.coin, oid: o.oid }); refresh() })
      return h('tr', { 'data-testid': 'open-order' }, h('td', null, o.coin), h('td', { class: o.side === 'buy' ? 'up' : 'down' }, o.side), h('td', null, `${o.orderType}${o.reduceOnly ? ' · reduce' : ''}`),
        h('td', null, px(o.limitPx)), h('td', null, num(o.size)), h('td', null, o.isTrigger ? px(o.triggerPx) : '—'), h('td', null, b))
    }))), box)
}

async function fillsTable(): Promise<HTMLElement> {
  const fs: any[] = await call('perpsFills')
  if (!fs.length) return h('p', { class: 'empty' }, 'No fills yet.')
  return h('table', { class: 'tbl', 'data-testid': 'fills' },
    h('thead', null, h('tr', null, ['Time', 'Market', 'Side', 'Price', 'Size', 'Fee', 'PnL'].map((t) => h('th', null, t)))),
    h('tbody', null, fs.map((f) => h('tr', null, h('td', null, new Date(f.time).toLocaleTimeString()), h('td', null, f.name),
      h('td', { class: f.side === 'buy' ? 'up' : 'down' }, f.dir || f.side), h('td', null, px(f.px)), h('td', null, num(f.sz)),
      h('td', null, usd(f.fee + f.builderFee, 4)), h('td', { class: sign(f.closedPnl) }, f.closedPnl ? usd(f.closedPnl) : '—')))))
}

function restorePanel(refresh: () => void) {
  const box = errBox()
  const out = h('div', { class: 'muted', 'data-testid': 'recover-result' }, restoreMsg)
  const b = h('button', { class: 'small', 'data-testid': 'perps-recover' }, 'Find my accounts') as HTMLButtonElement
  b.onclick = action(b, box, async () => {
    const r = await call('perpsRecover')
    const found = [...r.added, ...(r.reopened ?? []).map((a: any) => ({ ...a, state: 'open' }))]
    out.textContent = restoreMsg = found.length ? `Found ${found.map((a: any) => `#${a.index}${a.state === 'open' ? ' (has funds)' : ''}`).join(', ')}` : 'No other accounts found.'
    if (r.returning?.length) out.textContent = restoreMsg += ` Being returned: ${r.returning.map((a: any) => `#${a.index}`).join(', ')}.`
    refresh()
  }, 'Searching…')
  return h('div', null, h('p', { class: 'muted' }, 'On a new device: find the session accounts you used before (they come from your seed phrase) and add them back. A search shows the Sotto proxy for Hyperliquid all of them together.'), b, out, box)
}

// ------------------------------------------------------------------ predictions (HIP-4 outcome markets)

const PREDICT_URL = `${BRAND.links.find((l) => l.id === 'website')?.url ?? 'https://sottoprivacy.xyz'}/app/predict`
const cents = (px: number | null) => (px === null || !Number.isFinite(px) ? '—' : `${(px * 100).toFixed(1).replace(/\.0$/, '')}¢`)

/**
 * The active account's prediction shares (they are spot tokens of the same one-time account, so funding, the $5,000
 * cap and "Everything" are the perps ones). Orders are placed on the Predict page of the site, which asks this wallet
 * to sign each one (Sotto Connect, capability 'hlOutcomes'); "Return everything" sells the shares at market first.
 */
let lastOutcomes: any[] | null = null

export function predictionsCard(active: boolean) {
  const list = h('div', { 'data-testid': 'predictions-list' }, h('p', { class: 'muted loading' }, 'Loading predictions…'))
  const card = h('div', { class: 'card', 'data-testid': 'predictions' },
    h('div', { class: 'row between' }, h('span', { class: 'muted' }, 'Predictions'), h('span', { class: 'pill' }, 'Hyperliquid HIP-4')),
    list,
    h('button', { class: 'full', 'data-testid': 'open-predict', onclick: () => void chrome.tabs.create({ url: PREDICT_URL }) }, 'Open prediction markets'),
    hint('Pick a market on the Predict page; this wallet checks and signs every order. Shares that win pay 1 USDC each, automatically.'))
  if (!active) {
    list.replaceChildren(h('p', { class: 'muted' }, 'No active session. Fund an account below, then buy outcome shares on the Predict page.'))
    return card
  }
  const show = (ps: any[]) => {
    if (!ps.length) return void list.replaceChildren(h('p', { class: 'muted', 'data-testid': 'predictions-empty' }, 'No prediction shares on this account.'))
    list.replaceChildren(...ps.map((p) => h('div', { class: 'kv', 'data-testid': 'prediction-row' },
      h('div', null, h('span', null, p.title ?? `Market ${p.outcome} (settled or delisted)`), h('b', null, p.sideName ?? `Side ${p.side}`)),
      h('div', null, h('span', null, `${p.shares.toLocaleString('en-US')} shares · paid ${p.avgPx === null ? '—' : cents(p.avgPx)}`), h('b', null, `${usd(p.value)} now`)),
      h('div', null, h('span', null, p.payout === 'scalar' ? 'Pays at most' : 'If it wins'), h('b', null, usd(p.payoutIfWin))))))
  }
  // the tab redraws every 15 s: the last list stays on screen while the new one loads
  if (lastOutcomes) show(lastOutcomes)
  void call('perpsOutcomes').then((ps: any[]) => show((lastOutcomes = ps)),
    (e) => { if (!lastOutcomes) list.replaceChildren(h('p', { class: 'muted' }, `Predictions not available right now: ${humanText(e)}`)) })
  return card
}

// ------------------------------------------------------------------ popup tab

let popupTimer: ReturnType<typeof setInterval> | undefined

export function perpsTab(body: HTMLElement, _s: any) {
  const open = { fund: false, ret: false, restore: false }
  body.replaceChildren(h('p', { class: 'muted loading' }, 'Loading your perps account…'))
  const draw = async () => {
    let st: any
    try {
      st = await call('perpsStatus', { balances: true })
    } catch (e) {
      if (body.isConnected) body.replaceChildren(h('h2', null, 'Perps could not load'), errorBlock(e, () => void draw()))
      return
    }
    if (!body.isConnected) return clearInterval(popupTimer)
    if (!st.available) {
      body.replaceChildren(h('div', { class: 'verdict caution', 'data-testid': 'perps-unavailable' }, h('strong', null, 'Perps unavailable'), st.reason),
        hint('Perps trade on Hyperliquid from a fresh account per session, funded from your private balance. Your balances are not affected.'))
      return
    }
    // keep inputs the user is typing into: only redraw when nothing has focus in this tab
    if (held() || (body.contains(document.activeElement) && (document.activeElement as HTMLElement).tagName === 'INPUT')) return
    const fund = h('details', { class: 'card', open: open.fund }, h('summary', { 'data-testid': 'open-fund' }, 'Fund from private balance'), fundPanel(st, draw))
    fund.addEventListener('toggle', () => { open.fund = (fund as HTMLDetailsElement).open })
    const ret = h('details', { class: 'card', open: open.ret }, h('summary', { 'data-testid': 'open-return' }, 'Return to private balance'), returnPanel(st, draw))
    ret.addEventListener('toggle', () => { open.ret = (ret as HTMLDetailsElement).open })
    const restore = h('details', { class: 'card', open: open.restore }, h('summary', null, 'Restore accounts'), restorePanel(draw))
    restore.addEventListener('toggle', () => { open.restore = (restore as HTMLDetailsElement).open })
    put(body,
      accountCard(st),
      h('button', { class: 'primary full', 'data-testid': 'open-terminal', onclick: () => void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#perps') }) }, 'Open trading terminal'),
      st.summary ? h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Positions'), positionsTable(st.summary, draw, true)) : null,
      predictionsCard(!!st.active),
      fund, ret,
      h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Transfers'), transfersList(st, draw)),
      restore,
    )
  }
  void draw()
  clearInterval(popupTimer)
  popupTimer = setInterval(() => { if (body.isConnected) void draw(); else clearInterval(popupTimer) }, 15_000)
  chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'perps' && body.isConnected) void draw() })
}

// ------------------------------------------------------------------ terminal page (popup.html#perps)

interface TerminalState {
  markets: any[]
  showAll: boolean
  category: 'all' | 'perp' | 'hip3' | 'spot'
  search: string
  selected: any | null
  mids: Record<string, string>
  bottom: 'positions' | 'orders' | 'fills' | 'transfers'
  st: any
}

export function renderPerpsPage(app: HTMLElement, wallet: any) {
  document.title = 'Perps'
  const T: TerminalState = { markets: [], showAll: false, category: 'all', search: '', selected: null, mids: {}, bottom: 'positions', st: null }
  const header = h('div', { class: 'term-head' })
  const marketsBox = h('div', { class: 'term-markets card' })
  const marketHead = h('div', { class: 'term-market card', 'data-testid': 'market-head' })
  const ticket = h('div', { class: 'card', 'data-testid': 'ticket' })
  const side = h('div', { class: 'term-side' })
  const bottom = h('div', { class: 'card term-bottom' })
  const err = h('div', { class: 'err', role: 'alert' })
  app.replaceChildren(
    header, err,
    // markets | market + positions / orders / fills | order ticket + account
    h('div', { class: 'term-grid' }, marketsBox, h('div', { class: 'term-center' }, marketHead, bottom), h('div', { class: 'term-right' }, ticket, side)),
  )

  const midOf = (m: any) => Number(T.mids[m.coin] ?? m.midPx ?? m.markPx)

  // ---------------------------------------------------------------- markets
  const listBox = h('div', { class: 'mlist', 'data-testid': 'markets' })
  const search = h('input', { placeholder: 'Search BTC, TSLA, HYPE…', 'data-testid': 'market-search' }) as HTMLInputElement
  search.oninput = () => { T.search = search.value.trim().toLowerCase(); drawList() }
  const cats = h('div', { class: 'tabs small' }, (['all', 'perp', 'hip3', 'spot'] as const).map((c) =>
    h('button', { class: c === T.category ? 'on' : '', 'data-testid': `cat-${c}`, onclick: () => { T.category = c; drawMarkets() } }, c === 'all' ? 'All' : c === 'perp' ? 'Perps' : c === 'hip3' ? 'Stocks & HIP-3' : 'Spot')))
  const allBox = h('input', { type: 'checkbox', 'data-testid': 'show-all' }) as HTMLInputElement
  allBox.onchange = async () => { T.showAll = allBox.checked; await loadMarkets() }
  const drawList = () => {
    const rows = T.markets.filter((m) => (T.category === 'all' || m.category === T.category) && (!T.search || `${m.name} ${m.coin} ${m.dex}`.toLowerCase().includes(T.search)))
    listBox.replaceChildren(...rows.slice(0, 300).map((m) => h('button', {
      class: `mrow${T.selected?.coin === m.coin ? ' on' : ''}`, 'data-testid': 'market', 'data-coin': m.coin,
      onclick: () => { T.selected = m; drawMarkets(); drawMarketHead(); drawTicket(); void loadMids() },
    },
    h('span', null, h('b', null, m.name), h('small', null, m.category === 'hip3' ? ` ${m.dex}` : m.category === 'spot' ? ' spot' : ` ${m.maxLeverage}x`)),
    h('span', { class: 'r' }, px(midOf(m)), h('small', { class: sign(m.changePct ?? 0) }, ` ${pct(m.changePct)}`)),
    )))
    if (!rows.length) listBox.append(h('p', { class: 'empty' }, 'No market matches.'))
  }
  const drawMarkets = () => {
    for (const b of cats.querySelectorAll('button')) b.className = b.getAttribute('data-testid') === `cat-${T.category}` ? 'on' : ''
    drawList()
  }
  marketsBox.append(search, cats, h('label', { class: 'check' }, allBox, 'Show illiquid markets (24h volume below $1M)'), listBox)
  const loadMarkets = async () => {
    try {
      T.markets = await call('perpsMarkets', { all: T.showAll })
      if (!T.selected) T.selected = T.markets.find((m) => m.coin === 'BTC') ?? T.markets[0] ?? null
      else T.selected = T.markets.find((m) => m.coin === T.selected.coin) ?? T.selected
      drawMarkets()
      drawMarketHead()
      drawTicket()
    } catch (e) {
      setErr(err, e)
    }
  }

  // ---------------------------------------------------------------- prices (hl-proxy WebSocket, polling fallback)
  let ws: WebSocket | null = null
  let wsLive = false
  const wsDexes = new Set<string>()
  const subscribe = (dex: string) => {
    if (!ws || ws.readyState !== 1 || wsDexes.has(dex)) return
    ws.send(JSON.stringify({ method: 'subscribe', subscription: dex ? { type: 'allMids', dex } : { type: 'allMids' } }))
    wsDexes.add(dex)
  }
  const openWs = () => {
    const base = String(wallet.perps?.hlProxyUrl ?? '')
    if (!/^https?:\/\//.test(base)) return
    try {
      ws = new WebSocket(`${base.replace(/^http/, 'ws').replace(/\/+$/, '')}/ws`)
    } catch {
      return
    }
    ws.onopen = () => { wsLive = true; wsDexes.clear(); subscribe(''); if (T.selected?.dex) subscribe(T.selected.dex) }
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(String(ev.data))
        if (m.channel === 'allMids' && m.data?.mids && typeof m.data.mids === 'object') {
          for (const [k, v] of Object.entries(m.data.mids)) if (typeof v === 'string') T.mids[k] = v
          drawPrices()
        }
      } catch {}
    }
    ws.onclose = () => { wsLive = false; ws = null; setTimeout(openWs, 5000) }
    ws.onerror = () => ws?.close()
  }
  const loadMids = async () => {
    if (wsLive) { if (T.selected?.dex) subscribe(T.selected.dex); return }
    try {
      Object.assign(T.mids, await call('perpsMids', { dexes: T.selected?.dex ? [T.selected.dex] : [] }))
      drawPrices()
    } catch {}
  }
  const priceEl = h('span', { class: 'big', 'data-testid': 'market-price' })
  const drawPrices = () => {
    if (T.selected) priceEl.textContent = px(midOf(T.selected))
    for (const el of listBox.querySelectorAll<HTMLElement>('[data-coin]')) {
      const m = T.markets.find((x) => x.coin === el.dataset.coin)
      const r = el.querySelector('.r')
      if (m && r?.firstChild) r.firstChild.textContent = px(midOf(m))
    }
  }

  // ---------------------------------------------------------------- market header
  const drawMarketHead = () => {
    const m = T.selected
    if (!m) return marketHead.replaceChildren(h('p', { class: 'muted loading' }, 'Loading markets…'))
    marketHead.replaceChildren(
      h('div', { class: 'row between' },
        h('div', null, h('h2', { 'data-testid': 'market-name' }, m.name), h('div', { class: 'muted' }, m.category === 'hip3' ? `HIP-3 dex "${m.dex}" · ${m.collateral} collateral` : m.category === 'spot' ? `Spot · ${m.coin}${m.baseTokenId ? ` · token ${short(m.baseTokenId)}` : ''}` : `Perpetual · up to ${m.maxLeverage}x${m.isolatedOnly ? ' · isolated only' : ''}`)),
        h('div', { class: 'r' }, priceEl, h('div', { class: sign(m.changePct ?? 0) }, `${pct(m.changePct)} 24h`))),
      h('div', { class: 'kv four' },
        h('div', null, h('span', null, '24h volume'), h('b', null, compact(m.dayVolumeUsd))),
        m.kind === 'perp' ? h('div', null, h('span', null, 'Open interest'), h('b', null, compact(m.openInterestUsd))) : null,
        m.kind === 'perp' ? h('div', null, h('span', null, 'Funding / h'), h('b', null, `${(m.funding * 100).toFixed(4)}%`)) : null,
        h('div', null, h('span', null, 'Mark'), h('b', null, px(m.markPx)))))
    drawPrices()
  }

  // ---------------------------------------------------------------- order ticket
  const drawTicket = () => {
    const m = T.selected
    if (!m) return ticket.replaceChildren()
    const perp = m.kind === 'perp'
    let sideV: 'buy' | 'sell' = 'buy'
    const sideBtns = (['buy', 'sell'] as const).map((sd) => h('button', { class: `seg ${sd}${sd === sideV ? ' on' : ''}`, 'data-testid': `side-${sd}`, onclick: () => { sideV = sd; for (const b of sideBtns) b.classList.toggle('on', b.dataset.testid === `side-${sd}`); submit.textContent = label() } }, perp ? (sd === 'buy' ? 'Long' : 'Short') : sd === 'buy' ? 'Buy' : 'Sell'))
    const type = h('select', { 'data-testid': 'order-type' }, h('option', { value: 'market' }, 'Market'), h('option', { value: 'limit' }, 'Limit')) as HTMLSelectElement
    const price = h('input', { inputmode: 'decimal', placeholder: 'Limit price', 'data-testid': 'order-price' }) as HTMLInputElement
    const tif = h('select', { 'data-testid': 'order-tif' }, h('option', { value: 'Gtc' }, 'Good till cancel'), h('option', { value: 'Alo' }, 'Post only'), h('option', { value: 'Ioc' }, 'Immediate or cancel')) as HTMLSelectElement
    const limitRow = h('div', { class: 'row', style: 'display:none' }, price, tif)
    type.onchange = () => { limitRow.style.display = type.value === 'limit' ? '' : 'none'; if (type.value === 'limit' && !price.value) price.value = px(midOf(m)).replace(/,/g, '') }
    const size = h('input', { inputmode: 'decimal', placeholder: 'Size', 'data-testid': 'order-size' }) as HTMLInputElement
    const unit = h('select', { 'data-testid': 'order-unit', style: 'width:auto' }, h('option', { value: 'usd' }, 'USD'), h('option', { value: 'coin' }, m.kind === 'spot' ? m.base ?? m.name : m.name)) as HTMLSelectElement
    const lev = h('input', { type: 'number', min: 1, max: m.maxLeverage, step: 1, value: Math.min(5, m.maxLeverage), 'data-testid': 'order-leverage' }) as HTMLInputElement
    const mode = h('select', { 'data-testid': 'order-margin', disabled: m.isolatedOnly }, h('option', { value: 'cross' }, 'Cross'), h('option', { value: 'isolated', selected: m.isolatedOnly ? 'selected' : null }, 'Isolated')) as HTMLSelectElement
    const reduce = h('input', { type: 'checkbox', 'data-testid': 'order-reduce' }) as HTMLInputElement
    const tp = h('input', { inputmode: 'decimal', placeholder: 'Take profit price', 'data-testid': 'order-tp' }) as HTMLInputElement
    const sl = h('input', { inputmode: 'decimal', placeholder: 'Stop loss price', 'data-testid': 'order-sl' }) as HTMLInputElement
    const est = h('div', { class: 'muted', 'data-testid': 'order-estimate' })
    const capErr = h('div', { 'data-testid': 'cap-error' })
    /** the order confirmation: what will be signed (market, asset id, price, size) */
    const confirmBox = h('div', { 'data-testid': 'order-confirm-box' })
    const box = errBox()
    const ok = h('div', { class: 'ok', 'data-testid': 'order-done' })
    const label = () => `${perp ? (sideV === 'buy' ? 'Long' : 'Short') : sideV === 'buy' ? 'Buy' : 'Sell'} ${m.name}`
    const submit = h('button', { class: 'primary full', 'data-testid': 'order-submit' }, label()) as HTMLButtonElement
    const update = () => {
      const p = type.value === 'limit' ? Number(price.value.replace(/,/g, '')) : midOf(m)
      const v = Number(size.value.replace(/,/g, ''))
      if (!(v > 0) || !(p > 0)) return void (est.textContent = '')
      const notional = unit.value === 'usd' ? v : v * p
      const exp = T.st?.summary?.exposureUsd ?? 0
      est.textContent = `≈ ${usd(notional)} position size${perp ? ` · margin ≈ ${usd(notional / Math.max(1, Number(lev.value) || 1))}` : ''} · Sotto fee ${usd(notional * 0.00025, 4)} · exposure after ≈ ${usd(exp + (reduce.checked ? 0 : notional), 0)} of the ${usd(T.st?.notionalCapUsd ?? 5000, 0)} cap`
    }
    for (const el of [size, price, lev, unit, type, reduce]) el.addEventListener('input', update)
    const capError = (x: unknown) => {
      if (!/Notional cap/.test((x as Error).message)) return false
      capErr.replaceChildren(h('div', { class: 'verdict danger' }, h('strong', null, 'Above the $5,000 notional cap'), (x as Error).message))
      return true
    }
    // step 1: the background resolves and checks the order (pinned asset id, mid vs mark / oracle, cap) and returns
    // what it will sign; step 2: the user confirms market, price and size, then it is signed
    submit.onclick = action(submit, box, async () => {
      ok.textContent = ''
      capErr.replaceChildren()
      confirmBox.replaceChildren()
      let p: any
      try {
        p = await call('perpsOrderPreview', {
          coin: m.coin, side: sideV, type: type.value, size: size.value, sizeIn: unit.value, price: type.value === 'limit' ? price.value : undefined,
          tif: type.value === 'limit' ? tif.value : undefined, reduceOnly: reduce.checked,
          ...(perp ? { leverage: Number(lev.value), marginMode: mode.value, tp: tp.value || undefined, sl: sl.value || undefined } : {}),
          ...shownAccount(T.st ?? {}),
        })
      } catch (x) {
        if (capError(x)) return
        throw x
      }
      const sideText = p.kind === 'perp' ? (p.side === 'buy' ? 'Long' : 'Short') : p.side === 'buy' ? 'Buy' : 'Sell'
      const yes = h('button', { class: 'primary full', 'data-testid': 'order-confirm' }, `Confirm: ${sideText} ${p.name} ${p.type === 'market' ? `at ≈ ${px(p.price)}` : `limit ${px(p.price)}`}`) as HTMLButtonElement
      const no = h('button', { class: 'full', 'data-testid': 'order-cancel', onclick: () => { confirmBox.replaceChildren(); holdUntil = 0 } }, 'Cancel')
      holdUntil = p.expiresAt
      yes.onclick = action(yes, box, async () => {
        if (Date.now() > p.expiresAt) { confirmBox.replaceChildren(); holdUntil = 0; throw new Error('This confirmation expired. Review the order again.') }
        let r: any
        try {
          r = await call('perpsOrderConfirm', { id: p.id })
        } catch (x) {
          if (capError(x)) { confirmBox.replaceChildren(); return }
          throw x
        } finally {
          holdUntil = 0
        }
        confirmBox.replaceChildren()
        const e = r.entry
        ok.textContent = e.status === 'filled' ? `Filled ${e.totalSz} ${r.name} at ${px(Number(e.avgPx))}` : e.status === 'resting' ? `Order placed (resting, #${e.oid})` : `Order: ${e.status}`
        void refreshAccount()
      })
      confirmBox.replaceChildren(h('div', { class: 'card inner' },
        h('div', { class: 'muted' }, 'Confirm the order'),
        h('div', { class: 'kv' },
          h('div', null, h('span', null, 'Market'), h('b', { 'data-testid': 'confirm-market' }, `${p.name}${p.dex ? ` (${p.dex})` : ''} · ${p.kind === 'perp' ? 'perp' : 'spot'}`)),
          h('div', null, h('span', null, 'Hyperliquid asset'), h('b', { 'data-testid': 'confirm-asset' }, `${p.coin} · #${p.assetId}`)),
          h('div', null, h('span', null, 'Side'), h('b', { class: p.side === 'buy' ? 'up' : 'down' }, `${sideText}${p.reduceOnly ? ' · reduce only' : ''}`)),
          h('div', null, h('span', null, p.type === 'market' ? 'Price (mid)' : 'Limit price'), h('b', { 'data-testid': 'confirm-price' }, px(p.price))),
          p.type === 'market' ? h('div', null, h('span', null, `Worst fill (${((p.slippage ?? 0) * 100).toFixed(1)}% slippage)`), h('b', null, px(p.worstPrice))) : null,
          h('div', null, h('span', null, 'Mark / oracle'), h('b', null, `${px(p.markPx)}${p.oraclePx ? ` / ${px(p.oraclePx)}` : ''}`)),
          h('div', null, h('span', null, 'Size'), h('b', { 'data-testid': 'confirm-size' }, `${p.size} ${m.kind === 'spot' ? m.base ?? m.name : m.name}`)),
          h('div', null, h('span', null, 'Notional'), h('b', null, usd(p.notional))),
          p.leverage ? h('div', null, h('span', null, 'Leverage'), h('b', null, `${p.leverage}x ${p.marginMode}`)) : null,
          p.tp || p.sl ? h('div', null, h('span', null, 'TP / SL'), h('b', null, `${p.tp ?? '—'} / ${p.sl ?? '—'}`)) : null),
        h('div', { class: 'row' }, yes, no)))
    })
    put(ticket,
      h('div', { class: 'row' }, ...sideBtns),
      field('Order type', type), limitRow,
      field('Size', h('div', { class: 'row' }, size, unit)),
      perp ? h('div', { class: 'row fields' }, field(`Leverage (1-${m.maxLeverage}x)`, lev), field('Margin', mode)) : null,
      perp ? h('div', { class: 'row fields' }, field('Take profit (optional)', tp), field('Stop loss (optional)', sl)) : null,
      h('label', { class: 'check' }, reduce, 'Reduce only'),
      est, capErr, box, ok, submit, confirmBox,
      h('p', { class: 'muted' }, m.category === 'hip3' ? `Margin for the ${m.dex} dex is moved there from your main perps balance when needed.` : m.kind === 'spot' ? 'Spot buys use USDC moved from the perps balance; our fee applies to spot sells only.' : 'Market orders are limit orders at up to 5% from the mid (Hyperliquid has no pure market orders).'))
  }

  // ---------------------------------------------------------------- account, side panels, bottom tabs
  const refreshAccount = async () => {
    try {
      T.st = await call('perpsStatus', { balances: true })
    } catch (e) {
      return setErr(err, e)
    }
    const st = T.st
    if (!st.available) {
      header.replaceChildren(h('div', { class: 'verdict caution', 'data-testid': 'perps-unavailable' }, h('strong', null, 'Perps unavailable'), st.reason))
      return
    }
    header.replaceChildren(h('div', { class: 'row between' }, h('div', { class: 'row' }, h('img', { class: 'logo', alt: '', src: logoDataUri() }), h('h1', null, 'Perps')), h('span', { class: 'pill' }, wallet.network?.name ?? '')))
    if (held() || (side.contains(document.activeElement) && (document.activeElement as HTMLElement).tagName === 'INPUT')) {
      drawBottom()
      return
    }
    side.replaceChildren(
      accountCard(st),
      predictionsCard(!!st.active),
      h('details', { class: 'card', open: !st.active }, h('summary', { 'data-testid': 'open-fund' }, 'Fund from private balance'), fundPanel(st, () => void refreshAccount())),
      h('details', { class: 'card' }, h('summary', { 'data-testid': 'open-return' }, 'Return / end session'), returnPanel(st, () => void refreshAccount())),
      h('details', { class: 'card' }, h('summary', null, 'Restore accounts'), restorePanel(() => void refreshAccount())))
    drawBottom()
  }
  const drawBottom = async () => {
    const tabs = h('div', { class: 'tabs' }, (['positions', 'orders', 'fills', 'transfers'] as const).map((t) =>
      h('button', { class: t === T.bottom ? 'on' : '', 'data-testid': `bottom-${t}`, onclick: () => { T.bottom = t; void drawBottom() } },
        t === 'positions' ? `Positions (${(T.st?.summary?.perps ?? []).reduce((a: number, p: any) => a + p.positions.length, 0)})` : t === 'orders' ? `Open orders (${T.st?.summary?.openOrders?.length ?? 0})` : t === 'fills' ? 'Fills' : 'Transfers')))
    const refresh = () => void refreshAccount()
    let content: HTMLElement
    try {
      content = T.bottom === 'positions' ? positionsTable(T.st?.summary, refresh) : T.bottom === 'orders' ? ordersTable(T.st?.summary, refresh)
        : T.bottom === 'fills' ? (T.st?.active ? await fillsTable() : h('p', { class: 'empty' }, 'No session account yet: fund one first (Fund from private balance).')) : transfersList(T.st ?? {}, refresh)
    } catch (e) {
      content = errorBlock(e, () => void drawBottom())
    }
    bottom.replaceChildren(tabs, content)
  }

  void loadMarkets().then(() => loadMids())
  void refreshAccount()
  openWs()
  setInterval(() => void loadMids(), 3_000)
  // account data is polled (Hyperliquid user streams cannot go through a shared proxy IP, TRADING-A.md 7)
  setInterval(() => void refreshAccount(), 10_000)
  setInterval(() => void loadMarkets(), 5 * 60_000)
  chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'perps') void refreshAccount() })
}
