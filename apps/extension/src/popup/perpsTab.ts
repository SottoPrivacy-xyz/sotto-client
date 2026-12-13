/**
 * The Perps tab: simple Long / Short on Hyperliquid, like a mobile wallet's perps screen.
 *
 *   market    BTC, ETH, HYPE, SOL chips + every liquid market in a searchable sheet
 *   order     size in USD, leverage slider, Long / Short -> confirmation (price, size, liquidation estimate) -> sign
 *   positions PnL and Close
 *   account   the one-time trading account: Add funds (standard 100 / 500 / 1,000 / 5,000 USDC from the private
 *             balance, in stages) and Withdraw (back to the private balance at a private time)
 *
 * The same wallet-core PerpsService as the terminal page (popup.html#perps) does the work; keys stay in the worker.
 */
import { h, call, errBox, setErr, action, errorBlock, type Child } from './dom'
import { icon, tokenAvatar, usd, pct, dir, price, overlay, segmented } from './ui'
import { stageBox, PRIVATE_STEPS } from './stage'
import type { Ctx } from './wallet'
import { BRAND } from '../brand'

const PUBLIC_NOTE = "This account and its trades are public on Hyperliquid and visibly funded from the Sotto pool. It isn't linked to your wallet."
const FAVORITES = ['BTC', 'ETH', 'HYPE', 'SOL']
const PREDICT_URL = `${BRAND.links.find((l) => l.id === 'website')?.url ?? 'https://sottoprivacy.xyz'}/app/predict`
const FUND_STEPS = ['Private payment', 'Bridge', 'Credited on Hyperliquid', 'Ready']
const FUND_STEP: Record<string, number> = { submitting: 0, 'vault-error': 0, 'vault-sent': 1, relaying: 2, credited: 3, ready: 4 }

let coin = 'BTC'
let side: 'buy' | 'sell' = 'buy'
let leverage = 5

export async function perpsHome(ctx: Ctx, body: HTMLElement) {
  const acct = h('section', { class: 'pacct', 'data-testid': 'perps-account' }, h('span', { class: 'skeleton w160' }))
  const market = h('section', { class: 'pmarket' })
  const order = h('section', { class: 'porder' })
  const positions = h('section', { class: 'ppos', 'data-testid': 'perps-positions' })
  const predictions = h('section', { class: 'ppos', 'data-testid': 'predictions' })
  const note = h('p', { class: 'note public small', 'data-testid': 'perps-public-note' }, icon('info', 14), h('span', null, PUBLIC_NOTE))
  body.append(acct, market, order, positions, predictions, note)

  let st: any
  let rows: any[] = []
  try {
    ;[st, rows] = await Promise.all([call('perpsStatus', { balances: true }), call('perpsMarkets').catch(() => [])])
  } catch (e) {
    acct.replaceChildren(errorBlock(e, () => ctx.tab('perps')))
    return
  }
  if (!st.available) {
    acct.replaceChildren(h('div', { class: 'empty-state' }, icon('perps', 28, 1.6), h('b', null, 'Perps unavailable on this network'), h('span', null, st.reason)))
    return
  }
  const perp = rows.filter((r) => r.kind === 'perp')
  const m = () => perp.find((r) => r.coin === coin) ?? perp[0]
  const s = st.summary
  const main = s?.perps?.find((p: any) => p.dex === '')
  const fundingJob = (st.jobs ?? []).find((j: any) => j.kind === 'fund' && !['ready', 'refunded', 'failed'].includes(j.stage))

  // ---- account strip
  acct.replaceChildren(
    h('div', { class: 'pacct-main' },
      h('span', { class: 'muted' }, 'Trading balance'),
      h('div', { class: 'pacct-value', 'data-testid': 'perps-value' }, st.active ? usd(s?.accountValueUsd ?? 0) : '$0.00'),
      s?.unrealizedPnl ? h('span', { class: `coin-chg ${dir(s.unrealizedPnl)}` }, `${usd(s.unrealizedPnl, { sign: true })} unrealized`) : null,
      st.active
        ? h('span', { class: 'muted small mono', 'data-testid': 'perps-address', 'data-address': st.active.address, title: 'One-time Hyperliquid account (public on Hyperliquid)' }, `Account #${st.active.index} · ${st.active.address.slice(0, 6)}…${st.active.address.slice(-4)}`)
        : null),
    h('div', { class: 'pacct-btns' },
      h('button', { class: 'pill-btn primary small', 'data-testid': 'perps-add-funds', onclick: () => fundSheet(ctx, st) }, icon('plus', 14), 'Add funds'),
      st.active ? h('button', { class: 'pill-btn small', 'data-testid': 'perps-withdraw', onclick: () => withdrawSheet(ctx, st) }, 'Withdraw') : null),
    ...(fundingJob ? [fundProgress(fundingJob)] : []),
    ...(st.active ? [] : [recoverLink(ctx)]))

  // ---- market
  const drawMarket = () => {
    const r = m()
    if (!r) { market.replaceChildren(h('p', { class: 'muted' }, 'Markets are loading…')); return }
    const chips = FAVORITES.filter((c) => perp.some((x) => x.coin === c)).map((c) =>
      h('button', { class: `mchip${c === coin ? ' on' : ''}`, 'data-testid': `market-${c}`, onclick: () => { coin = c; drawMarket(); drawOrder() } }, c))
    market.replaceChildren(
      h('div', { class: 'mchips' }, ...chips, h('button', { class: 'mchip more', 'data-testid': 'market-more', onclick: () => marketSheet(perp, (c) => { coin = c; drawMarket(); drawOrder() }) }, FAVORITES.includes(coin) ? 'More' : coin, icon('down', 14))),
      h('div', { class: 'mhead' },
        tokenAvatar(r.coin.split(':').pop()!, 36, { hl: r.coin, fetch: true }),
        h('div', null, h('div', { class: 'mname' }, `${r.name.split(':').pop()}-USD`, h('span', { class: 'tag' }, `${r.maxLeverage}x`)),
          h('div', { class: 'muted small' }, `Vol ${compact(r.dayVolumeUsd)} · Funding ${(r.funding * 100).toFixed(4)}%`)),
        h('div', { class: 'mprice' }, h('b', { 'data-testid': 'market-price' }, price(r.midPx ?? r.markPx)), h('span', { class: `coin-chg ${dir(r.changePct)}` }, pct(r.changePct)))))
  }

  // ---- order ticket
  const size = h('input', { class: 'amount-input sm', inputmode: 'decimal', placeholder: '0', 'data-testid': 'perps-size' }) as HTMLInputElement
  const box = errBox()
  const drawOrder = () => {
    const r = m()
    if (!r) return order.replaceChildren()
    leverage = Math.min(leverage, r.maxLeverage)
    const free = main?.withdrawable ?? 0
    const levLabel = h('b', { 'data-testid': 'perps-leverage-value' }, `${leverage}x`)
    const slider = h('input', { type: 'range', min: 1, max: r.maxLeverage, step: 1, value: leverage, class: 'slider', 'data-testid': 'perps-leverage', 'aria-label': 'Leverage' }) as HTMLInputElement
    const info = h('div', { class: 'oinfo' })
    const drawInfo = () => {
      const n = Number(size.value) || 0
      const px = r.midPx ?? r.markPx
      const margin = n / leverage
      const liq = px && n ? (side === 'buy' ? px * (1 - 1 / leverage * 0.9) : px * (1 + 1 / leverage * 0.9)) : null
      info.replaceChildren(
        h('div', null, h('span', null, 'Margin'), h('b', null, usd(margin))),
        h('div', null, h('span', null, 'Liquidation ≈'), h('b', null, liq ? price(liq) : '—')),
        h('div', null, h('span', null, 'Available'), h('b', null, usd(free))))
    }
    const paint = () => slider.style.setProperty('--fill', `${Math.round(((leverage - 1) / Math.max(1, r.maxLeverage - 1)) * 100)}%`)
    slider.oninput = () => { leverage = Number(slider.value); levLabel.textContent = `${leverage}x`; paint(); drawInfo() }
    paint()
    size.oninput = drawInfo
    const quick = [10, 25, 50, 100].map((p) => h('button', { class: 'chip', onclick: () => { size.value = String(Math.floor(free * leverage * p / 100)); drawInfo() } }, p === 100 ? 'Max' : `${p}%`))
    const long = h('button', { class: 'trade-btn long', 'data-testid': 'perps-long' }, 'Long') as HTMLButtonElement
    const short = h('button', { class: 'trade-btn short', 'data-testid': 'perps-short' }, 'Short') as HTMLButtonElement
    const place = (sd: 'buy' | 'sell', b: HTMLButtonElement) => action(b, box, async () => {
      side = sd
      if (!st.active) throw new Error('Add funds to your trading account first.')
      const req = { coin: r.coin, side: sd, type: 'market', size: size.value.trim(), sizeIn: 'usd', leverage, marginMode: 'cross', account: st.active.address }
      const p = await call('perpsOrderPreview', req)
      confirmSheet(p, async () => { await call('perpsOrderConfirm', { id: p.id }); ctx.tab('perps') })
    })
    long.onclick = place('buy', long)
    short.onclick = place('sell', short)
    drawInfo()
    order.replaceChildren(
      h('div', { class: 'orow' }, h('span', { class: 'field-label' }, 'Size (USD)'), h('div', { class: 'amount-row' }, size, h('span', { class: 'unit' }, 'USD'))),
      h('div', { class: 'chips' }, ...quick),
      h('div', { class: 'orow lev' }, h('span', { class: 'field-label' }, 'Leverage'), levLabel),
      slider,
      h('div', { class: 'lev-marks' }, ...[1, Math.round(r.maxLeverage / 4), Math.round(r.maxLeverage / 2), r.maxLeverage].map((x) => h('span', null, `${x}x`))),
      info, box,
      h('div', { class: 'trade-row' }, long, short))
  }

  // ---- positions
  const ps: any[] = (s?.perps ?? []).flatMap((p: any) => p.positions)
  positions.replaceChildren(
    h('div', { class: 'coins-head' }, h('h2', null, 'Positions'), ps.length ? h('span', { class: 'muted' }, String(ps.length)) : null),
    ...(ps.length ? ps.map((p) => {
      const close = h('button', { class: 'pill-btn small', 'data-testid': `close-${p.coin}` }, 'Close') as HTMLButtonElement
      const pbox = errBox()
      close.onclick = action(close, pbox, async () => { await call('perpsClose', { coin: p.coin, account: s.address }); ctx.tab('perps') }, 'Closing…')
      return h('div', { class: 'pos', 'data-testid': 'position', 'data-coin': p.coin },
        tokenAvatar(p.coin.split(':').pop(), 32, { hl: p.coin, fetch: true }),
        h('div', { class: 'coin-main' },
          h('div', { class: 'coin-top' }, h('b', null, p.name.split(':').pop()), h('span', { class: `tag ${p.side === 'long' ? 'long' : 'short'}` }, `${p.side === 'long' ? 'Long' : 'Short'} ${p.leverage}x`)),
          h('div', { class: 'coin-sub' }, `${usd(p.positionValue)} · entry ${price(p.entryPx)}${p.liquidationPx ? ` · liq ${price(p.liquidationPx)}` : ''}`), pbox),
        h('div', { class: 'coin-right' }, h('div', { class: `coin-usd ${dir(p.unrealizedPnl)}` }, usd(p.unrealizedPnl, { sign: true })),
          h('div', { class: `coin-chg ${dir(p.returnOnEquity)}` }, pct(p.returnOnEquity * 100)), close))
    }) : [h('div', { class: 'empty-line', 'data-testid': 'no-positions' }, st.active ? 'No open positions.' : 'Add funds, then go Long or Short.')]),
    h('button', { class: 'link-btn', onclick: () => { void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#perps') }) } }, icon('external', 14), 'Transfers, orders and history in the full terminal'))

  drawMarket()
  drawOrder()
  drawPredictions(predictions, !!st.active)
}

/**
 * Prediction shares (HIP-4 outcome markets) of the same one-time account: bought on the site's Predict page, which asks
 * this wallet to check and sign each order (Sotto Connect 'hlOutcomes'); Withdraw sells them at market first.
 */
function drawPredictions(box: HTMLElement, active: boolean) {
  const open = h('button', { class: 'link-btn', 'data-testid': 'open-predict', onclick: () => void chrome.tabs.create({ url: PREDICT_URL }) }, icon('external', 14), 'Prediction markets on sottoprivacy.xyz')
  const head = h('div', { class: 'coins-head' }, h('h2', null, 'Predictions'))
  const list = h('div', { 'data-testid': 'predictions-list' })
  box.replaceChildren(head, list, open)
  if (!active) { list.replaceChildren(h('div', { class: 'empty-line', 'data-testid': 'predictions-empty' }, 'Add funds, then pick a market on the Predict page.')); return }
  list.replaceChildren(h('span', { class: 'skeleton w160' }))
  void call('perpsOutcomes').then((ps: any[]) => {
    if (!ps.length) return void list.replaceChildren(h('div', { class: 'empty-line', 'data-testid': 'predictions-empty' }, 'No prediction shares. Winning shares pay 1 USDC each.'))
    head.append(h('span', { class: 'muted' }, String(ps.length)))
    list.replaceChildren(...ps.map((p) => h('div', { class: 'pos', 'data-testid': 'prediction-row', 'data-coin': p.coin },
      h('div', { class: 'coin-main' },
        h('div', { class: 'coin-top' }, h('b', null, p.title ?? `Market ${p.outcome}`), h('span', { class: 'tag long' }, p.sideName ?? `Side ${p.side}`)),
        h('div', { class: 'coin-sub' }, `${p.shares.toLocaleString('en-US')} shares${p.avgPx === null ? '' : ` · paid ${(p.avgPx * 100).toFixed(1).replace(/\.0$/, '')}¢`} · ${p.payout === 'scalar' ? 'pays at most' : 'if it wins'} ${usd(p.payoutIfWin)}`)),
      h('div', { class: 'coin-right' }, h('div', { class: 'coin-usd' }, usd(p.value)), h('div', { class: 'muted small' }, 'now')))))
  }, () => list.replaceChildren(h('div', { class: 'empty-line' }, 'Predictions are not available right now.')))
}

/** "Find my accounts": one-time accounts of this seed that hold funds (another install, a lost store) */
function recoverLink(ctx: Ctx) {
  const box = errBox()
  const b = h('button', { class: 'link-btn', 'data-testid': 'perps-recover' }, icon('refresh', 14), 'Find my accounts') as HTMLButtonElement
  b.onclick = action(b, box, async () => {
    const r = await call('perpsRecover')
    const found = [...(r?.added ?? []).filter((a: any) => a.state === 'open'), ...(r?.reopened ?? [])] as any[]
    if (found.length) ctx.tab('perps')
    else box.textContent = r?.returning?.length ? 'Your last account is being returned: see Transfers in the full terminal.' : 'No funded accounts found for this wallet.'
  }, 'Searching…')
  return h('div', { class: 'recover' }, b, h('span', { class: 'muted small' }, 'A search shows the Sotto proxy for Hyperliquid all your one-time accounts together.'), box)
}

const compact = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${Math.round(n)}`)

function fundProgress(j: any) {
  const step = FUND_STEP[j.stage] ?? 0
  return h('div', { class: 'fundprog', 'data-testid': 'fund-progress' },
    h('div', { class: 'steps' }, ...FUND_STEPS.map((_, i) => h('span', { class: i < step ? 'on' : i === step ? 'now' : '' }))),
    h('div', { class: 'muted small' }, `Adding ${Number(j.amount) / 1e6} USDC: ${FUND_STEPS[Math.min(step, FUND_STEPS.length - 1)]}…`))
}

function marketSheet(rows: any[], pick: (c: string) => void) {
  const q = h('input', { class: 'search', placeholder: 'Search markets', autocomplete: 'off' }) as HTMLInputElement
  const list = h('div', { class: 'picker-list' })
  const draw = () => {
    const v = q.value.trim().toLowerCase()
    list.replaceChildren(...rows.filter((r) => !v || r.coin.toLowerCase().includes(v) || r.name.toLowerCase().includes(v)).slice(0, 80).map((r) =>
      h('button', { class: 'pick-row', onclick: () => { close(); pick(r.coin) } }, tokenAvatar(r.coin.split(':').pop(), 28, { hl: r.coin, fetch: true }),
        h('span', { class: 'pick-main' }, h('span', { class: 'pick-top' }, h('b', null, r.name.split(':').pop()), r.category === 'hip3' ? h('span', { class: 'tag g-hlStock' }, r.dex) : null),
          h('span', { class: 'muted' }, `${r.maxLeverage}x · Vol ${compact(r.dayVolumeUsd)}`)),
        h('span', { class: 'pick-right' }, h('span', null, price(r.midPx ?? r.markPx)), h('span', { class: `coin-chg ${dir(r.changePct)}` }, pct(r.changePct))))))
  }
  q.oninput = draw
  draw()
  const close = overlay(h('div', { class: 'sheet-box tall' }, h('div', { class: 'sheet-head' }, h('b', null, 'Markets'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    h('div', { class: 'search-wrap' }, icon('search', 16), q), list))
}

function confirmSheet(p: any, confirm: () => Promise<void>) {
  const box = errBox()
  const btn = h('button', { class: `primary full ${p.side === 'buy' ? 'long' : 'short'}`, 'data-testid': 'perps-confirm' }, `Confirm ${p.side === 'buy' ? 'Long' : 'Short'}`) as HTMLButtonElement
  btn.onclick = action(btn, box, async () => { await confirm(); close() }, 'Signing…')
  const row = (k: string, v: Child) => h('div', null, h('span', null, k), h('b', null, v))
  const close = overlay(h('div', { class: 'sheet-box' },
    h('div', { class: 'sheet-head' }, h('b', null, `${p.side === 'buy' ? 'Long' : 'Short'} ${p.name}`), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    h('div', { class: 'kvlist' },
      row('Size', `${p.size} ${p.name.split(':').pop()} · ${usd(p.notional)}`),
      row('Price (mid)', price(p.price)),
      row('Worst fill', price(p.worstPrice)),
      p.leverage ? row('Leverage', `${p.leverage}x ${p.marginMode}`) : null,
      row('Mark', price(p.markPx))),
    h('p', { class: 'note public small' }, icon('info', 14), h('span', null, PUBLIC_NOTE)),
    box, btn))
}

/** Add funds: standard amount -> quote with costs -> pay privately; then the stages under the balance */
function fundSheet(ctx: Ctx, st: any) {
  const box = errBox()
  const quoteBox = h('div')
  const stage = stageBox(PRIVATE_STEPS)
  let picked = ''
  const chips = h('div', { class: 'chips big' })
  const drawChips = () => chips.replaceChildren(...st.nominals.map((n: string) => h('button', { class: `chip${n === picked ? ' on' : ''}`, 'data-testid': `fund-${n}`, onclick: () => { picked = n; drawChips(); void quote() } }, `${Number(n).toLocaleString('en-US')} USDC`)))
  const quote = async () => {
    setErr(box, null)
    quoteBox.replaceChildren(h('p', { class: 'muted loading' }, 'Getting a quote…'))
    try {
      const q = await call('perpsFundQuote', { amount: picked })
      const c = q.costs
      const btn = h('button', { class: 'primary full', 'data-testid': 'fund-confirm' }, `Pay ${c.vaultOutflow} USDC privately`) as HTMLButtonElement
      btn.onclick = action(btn, box, async () => {
        await stage.run('Preparing the private payment…', () => call('perpsFund', { quoteId: q.id }))
        close()
        ctx.tab('perps')
      }, 'Paying privately…')
      quoteBox.replaceChildren(
        h('ol', { class: 'steps-list' },
          h('li', null, h('b', null, '1. Private payment'), h('span', null, `${c.vaultOutflow} USDC leaves your private balance`)),
          h('li', null, h('b', null, '2. Bridge (Relay)'), h('span', null, `fees ${c.bridgeFee} + ${c.keeperFee} + ${c.relayFee} USDC`)),
          h('li', null, h('b', null, '3. Credited on Hyperliquid'), h('span', null, `≈ ${c.expectedCredit} USDC (at least ${c.minCredit})`)),
          h('li', null, h('b', null, '4. Ready to trade'), h('span', null, q.newAccount ? `new one-time account #${q.accountIndex}` : `account #${q.accountIndex}`))),
        btn)
    } catch (e) {
      quoteBox.replaceChildren()
      setErr(box, e)
    }
  }
  drawChips()
  const close = overlay(h('div', { class: 'sheet-box' },
    h('div', { class: 'sheet-head' }, h('b', null, 'Add funds to trading'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    h('p', { class: 'hint' }, 'From your private balance (USDC). Standard amounts only, so a funding does not stand out.'),
    st.funding.ok ? chips : h('div', { class: 'warnline', 'data-testid': 'fund-unavailable' }, icon('alert', 16), st.funding.reason),
    quoteBox, box, stage.el,
    h('p', { class: 'note public small' }, icon('info', 14), h('span', null, PUBLIC_NOTE))))
}

function withdrawSheet(ctx: Ctx, st: any) {
  const main = st.summary?.perps?.find((p: any) => p.dex === '')
  const spot = st.summary?.spot?.find((b: any) => b.coin === 'USDC')
  const free = (main?.withdrawable ?? 0) + (spot ? spot.total - spot.hold : 0)
  const amt = h('input', { class: 'amount-input sm', inputmode: 'decimal', placeholder: '0', value: free ? Math.floor(free).toString() : '' }) as HTMLInputElement
  let timing: 'private' | 'now' = 'private'
  const box = errBox()
  const btn = h('button', { class: 'primary full', 'data-testid': 'perps-return' }, 'Withdraw to private balance') as HTMLButtonElement
  btn.onclick = action(btn, box, async () => { await call('perpsReturn', { amount: amt.value.trim(), timing }); close(); ctx.tab('perps') }, 'Scheduling…')
  const close = overlay(h('div', { class: 'sheet-box' },
    h('div', { class: 'sheet-head' }, h('b', null, 'Withdraw'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    h('span', { class: 'field-label' }, `Amount (USDC) · ${usd(free)} free`), h('div', { class: 'amount-row' }, amt, h('span', { class: 'unit' }, 'USDC')),
    h('span', { class: 'field-label' }, 'When'),
    segmented([['private', 'Private timing (5–60 min)'], ['now', 'Now']] as const, timing, (v) => { timing = v }),
    h('p', { class: 'hint' }, 'A random delay makes the return harder to match with this account. Open positions keep their margin.'),
    box, btn))
}

