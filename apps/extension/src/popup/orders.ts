/**
 * The Orders tab: client-side orders (wallet-core orders.ts) that this wallet runs in the background while it is
 * unlocked: limit buys, take-profit / stop-loss (+ trailing), DCA, TWAP, snipes on first liquidity and withdrawals in
 * waves. Levels and schedules stay encrypted on this device; each fire is one ordinary private swap / withdrawal.
 *
 *   list    open orders (line, status, last price, next part, fills with tx links, pause / resume / cancel) + recent
 *   create  kind chips -> token -> the kind's fields -> Place order (the worker parses and validates, orderForm.ts)
 *
 * Prices are "WHYPE per token"; the current price is fetched once for reference (a fixed-size quote, never the order).
 */
import { isAddress } from 'viem'
import { ORDERS_RUN_NOTE } from '@sotto/wallet-core/orders'
import { h, call, errBox, setErr, action, errorBlock, type Child } from './dom'
import { icon, tokenAvatar, amount, pageHead, segmented, overlay, shortAddr, tag } from './ui'
import { tokenPicker } from './swap'
import type { Ctx } from './wallet'
import type { OrderForm, OrderFormKind, DurationUnit } from '../shared/orderForm'

const KINDS: readonly (readonly [OrderFormKind, string])[] = [
  ['limit-buy', 'Limit buy'], ['exit', 'TP / SL'], ['dca', 'DCA'], ['twap', 'TWAP'], ['snipe', 'Snipe'], ['withdraw-waves', 'Withdraw in waves'],
]
const KIND_LABEL: Record<string, string> = {
  'limit-buy': 'Limit buy', exit: 'Take-profit / stop-loss', dca: 'DCA', twap: 'TWAP', snipe: 'Snipe', 'withdraw-waves': 'Withdraw in waves',
}
const KIND_HINT: Record<OrderFormKind, string> = {
  'limit-buy': 'Buys once when the price is at or below your price.',
  exit: 'Sells when the price reaches the take-profit or the stop-loss, or falls by the trailing % from its high. The first one to hit cancels the others.',
  dca: 'Buys the same amount at regular times. A buy above the max price is skipped.',
  twap: 'Splits a buy or a sell into parts of slightly different sizes at slightly random times over the period.',
  snipe: 'Buys as soon as the token can be traded (first liquidity), if the price is acceptable.',
  'withdraw-waves': 'Withdraws in parts over the period, each part to its own new one-time address.',
}
const STATUS: Record<string, [string, string]> = {
  active: ['Active', 'long'], paused: ['Paused', ''], done: ['Done', 'private'], cancelled: ['Cancelled', ''], expired: ['Expired', ''], failed: ['Failed', 'short'],
}
const REASON: Record<string, string> = {
  limit: 'Limit', 'take-profit': 'Take-profit', 'stop-loss': 'Stop-loss', trailing: 'Trailing stop', slot: 'Part', 'first-liquidity': 'First liquidity', wave: 'Wave', trigger: 'Trigger',
}

/** a price for the screens: 4 significant digits, never in exponent notation */
export const fmtPrice = (p: number | null | undefined) =>
  p === null || p === undefined || !Number.isFinite(p) ? '—' : p.toLocaleString('en-US', { maximumSignificantDigits: 4, useGrouping: p >= 10_000 })
const when = (t: number) => {
  const d = new Date(t)
  const today = d.toDateString() === new Date().toDateString()
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 10 ? 'just now' : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}

/** the run note + the auto-lock that pauses orders (shown on the list and the form) */
function runNote(st: any) {
  const lock = st?.autoLockMinutes ? ` Auto-lock (${st.autoLockMinutes >= 60 ? `${st.autoLockMinutes / 60} h` : `${st.autoLockMinutes} min`}, Settings) pauses them until you unlock.` : ''
  const run = h('p', { class: 'note public small', 'data-testid': 'orders-run-note' }, icon('clock', 14), h('span', null, (st?.note ?? ORDERS_RUN_NOTE) + lock))
  const n = Number(st?.pausedElsewhere) || 0
  if (!n) return run
  // orders of another account / network wait until it is selected again: say so instead of pausing silently
  return h('div', null, run, h('p', { class: 'note public small', 'data-testid': 'orders-paused-elsewhere' }, icon('info', 14),
    h('span', null, `${n} order${n === 1 ? '' : 's'} of another account or network ${n === 1 ? 'is' : 'are'} paused until you switch back to it.`)))
}

// ------------------------------------------------------------------ list (the tab)

export async function ordersHome(ctx: Ctx, body: HTMLElement) {
  const head = h('div', { class: 'coins-head' }, h('h2', null, 'Orders'),
    h('button', { class: 'pill-btn primary small', 'data-testid': 'orders-new', onclick: () => orderCreatePage(ctx) }, icon('plus', 14), 'New order'))
  const note = h('div')
  const list = h('div', { class: 'orders', 'data-testid': 'orders-list' }, h('p', { class: 'muted loading' }, 'Loading…'))
  body.append(head, note, list)

  let st: any
  try {
    st = await call('ordersStatus')
  } catch (e) {
    list.replaceChildren(errorBlock(e, () => ctx.tab('orders')))
    return
  }
  note.replaceChildren(runNote(st))
  if (!st.available) {
    head.lastElementChild?.remove()
    list.replaceChildren(h('div', { class: 'empty-state', 'data-testid': 'orders-unavailable' }, icon('clock', 28, 1.6), h('b', null, 'Orders unavailable'), h('span', null, st.reason)))
    return
  }

  const explorer = String(ctx.s.network?.explorer ?? '').replace(/\/+$/, '')
  let seq = 0
  const load = async () => {
    const my = ++seq
    try {
      const r = await call('ordersList')
      if (my !== seq || !list.isConnected) return
      draw(r)
    } catch (e) {
      if (my === seq && list.isConnected) list.replaceChildren(errorBlock(e, () => void load()))
    }
  }
  const draw = (r: { open: any[]; closed: any[] }) => {
    const rows: Child[] = []
    if (!r.open.length) {
      rows.push(h('div', { class: 'empty-state', 'data-testid': 'orders-empty' }, icon('clock', 28, 1.6), h('b', null, 'No open orders'),
        h('span', null, 'Limit buys, take-profit / stop-loss, DCA, TWAP, snipes and withdrawals in waves. Levels and schedules stay encrypted on this device.')))
    } else rows.push(...r.open.map((o) => orderRow(o, explorer, load)))
    if (r.closed.length) {
      const clear = h('button', { class: 'link-btn', 'data-testid': 'orders-clear' }, 'Clear') as HTMLButtonElement
      const box = errBox()
      clear.onclick = action(clear, box, async () => { await call('ordersClear'); await load() })
      rows.push(h('div', { class: 'coins-head' }, h('h2', null, 'Recent'), clear), box, ...r.closed.map((o) => orderRow(o, explorer, load)))
    }
    list.replaceChildren(...(rows as Node[]))
  }

  // the worker says when an order changed (no levels in the message): re-read the list, at most every second
  let t: ReturnType<typeof setTimeout> | undefined
  const onMsg = (m: any) => {
    if (!list.isConnected) return chrome.runtime.onMessage.removeListener(onMsg)
    if (m?.type !== 'orders') return
    clearTimeout(t)
    t = setTimeout(() => void load(), m.event === 'price' ? 1_000 : 150)
  }
  chrome.runtime.onMessage.addListener(onMsg)
  // "checked 12 s ago" and the next part stay current even when nothing changes
  const tick = setInterval(() => { if (!list.isConnected) clearInterval(tick); else void load() }, 15_000)
  await load()
}

function orderRow(o: any, explorer: string, reload: () => Promise<void>) {
  const [label, cls] = STATUS[o.status] ?? [o.status, '']
  const box = errBox()
  const btn = (text: string, fn: string, testid: string, danger = false) => {
    const b = h('button', { class: `pill-btn small${danger ? ' danger' : ''}`, 'data-testid': testid }, text) as HTMLButtonElement
    b.onclick = action(b, box, async () => { await call(fn, { id: o.id }); await reload() })
    return b
  }
  const unit = `${o.paySymbol ?? 'WHYPE'} per ${o.symbol}`
  const meta: Child[] = []
  if (o.lastPrice !== null && o.kind !== 'withdraw-waves') meta.push(h('span', null, `Price ${fmtPrice(o.lastPrice)} ${unit}${o.lastCheckedAt ? ` · ${ago(o.lastCheckedAt)}` : ''}`))
  if (o.kind === 'exit' && o.peak !== null && o.canCancel) meta.push(h('span', null, `High since placed ${fmtPrice(o.peak)}`))
  if (o.status === 'active' && o.armed) meta.push(h('span', { class: 'warn' }, 'Triggered: sending in a moment'))
  else if (o.status === 'active' && o.next && o.partsLeft) meta.push(h('span', null, `Next part ${when(o.next)} · ${o.partsLeft} left`))
  if (o.canCancel && o.expiresAt) meta.push(h('span', null, `Expires ${when(o.expiresAt)}`))
  if (o.note) meta.push(h('span', { class: 'warn', 'data-testid': 'order-note' }, o.note))
  if (o.lastError && (o.status === 'active' || o.status === 'failed')) meta.push(h('span', { class: o.status === 'failed' ? 'err' : 'warn' }, `${o.status === 'failed' ? 'Failed' : 'Last try failed, retrying'}: ${o.lastError}`))
  const fills = (o.fills as any[]).map((f) => h('div', { class: 'order-fill' },
    icon('check', 12), h('span', null, [when(f.at), f.amount, f.reason === 'slot' || f.reason === 'wave' ? '' : REASON[f.reason] ?? f.reason].filter(Boolean).join(' · ')),
    explorer && /^0x[0-9a-fA-F]{64}$/.test(f.hash)
      ? h('a', { href: `${explorer}/tx/${f.hash}`, target: '_blank', rel: 'noopener noreferrer', class: 'mono' }, shortAddr(f.hash))
      : h('span', { class: 'mono' }, shortAddr(String(f.hash)))))
  return h('div', { class: 'order', 'data-testid': `order-${o.id}`, 'data-status': o.status, 'data-kind': o.kind },
    h('div', { class: 'order-head' },
      tokenAvatar(o.symbol, 32, { address: o.token }),
      h('div', { class: 'coin-main' },
        h('div', { class: 'coin-top' }, h('b', null, o.label ?? KIND_LABEL[o.kind] ?? o.kind), tag(label, cls), h('span', { class: 'muted small' }, o.symbol)),
        h('div', { class: 'order-line', 'data-testid': 'order-line' }, o.line))),
    meta.length ? h('div', { class: 'order-meta' }, ...meta) : null,
    fills.length ? h('div', { class: 'order-fills' }, ...fills) : null,
    o.canCancel ? h('div', { class: 'order-btns' },
      o.canPause ? btn('Pause', 'ordersPause', 'order-pause') : null,
      o.canResume ? btn('Resume', 'ordersResume', 'order-resume') : null,
      btn('Cancel', 'ordersCancel', 'order-cancel', true)) : null,
    box)
}

// ------------------------------------------------------------------ create

interface PickedToken { address: string; symbol: string; decimals?: number }

/** a number + minutes / hours / days */
function durationInput(value: string, unit: DurationUnit, testid: string) {
  const v = h('input', { inputmode: 'decimal', autocomplete: 'off', value, 'data-testid': testid }) as HTMLInputElement
  const u = h('select', { 'data-testid': `${testid}-unit` }, h('option', { value: 'm' }, 'minutes'), h('option', { value: 'h' }, 'hours'), h('option', { value: 'd' }, 'days')) as HTMLSelectElement
  u.value = unit
  return { el: h('div', { class: 'order-dur' }, v, u), get: () => ({ value: v.value, unit: u.value as DurationUnit }) }
}

/** `preset.amount`: the total of a withdrawal in waves (opened from the Send page's privacy hint) */
export function orderCreatePage(ctx: Ctx, preset?: { kind?: OrderFormKind; token?: PickedToken; amount?: string }) {
  ctx.page((back) => {
    let kind: OrderFormKind = preset?.kind ?? 'limit-buy'
    let token: PickedToken | null = preset?.kind === 'withdraw-waves' ? null : preset?.token ?? null
    let waveToken: PickedToken | null = preset?.kind === 'withdraw-waves' ? preset.token ?? null : null
    let ref: { price: number | null; symbol: string; paySymbol: string } | null = null
    /** the token `ref` is for */
    let refToken = ''
    let refSeq = 0
    let st: any = null
    let sellBy: 'pct' | 'amount' = 'pct'
    let side: 'buy' | 'sell' = 'buy'
    let to: 'fresh' | 'list' = 'fresh'

    const inp = (testid: string, placeholder = '', value = '') => h('input', { inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', placeholder, value, 'data-testid': testid }) as HTMLInputElement
    const amountIn = inp('order-amount', '0.0')
    const totalIn = inp('order-total', '0.0', preset?.kind === 'withdraw-waves' ? preset.amount ?? '' : '')
    const maxPriceIn = inp('order-max-price', 'price or -10%')
    const tpIn = inp('order-tp', 'price or +50%')
    const slIn = inp('order-sl', 'price or -20%')
    const trailIn = inp('order-trailing', 'optional, e.g. 15')
    const sellPctIn = inp('order-sell-pct', '100', '100')
    const sellAmtIn = inp('order-sell-amount', '0.0')
    const countIn = inp('order-count', '10', '10')
    const partsIn = inp('order-parts', '5', '5')
    const limitIn = inp('order-limit-price', 'optional')
    const slipIn = inp('order-slippage', '3')
    const snipeAddr = h('input', { placeholder: '0x… token address', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'order-snipe-token' }) as HTMLInputElement
    const recipients = h('textarea', { placeholder: 'One 0x address per line', spellcheck: 'false', 'data-testid': 'order-recipients' }) as HTMLTextAreaElement
    const gasDrop = h('input', { type: 'checkbox', checked: true, 'data-testid': 'order-gas-drop' }) as HTMLInputElement
    const every = durationInput('1', 'd', 'order-every')
    const over = durationInput('4', 'h', 'order-over')
    const expires = durationInput('', 'h', 'order-expires')
    const snipeExpires = durationInput('24', 'h', 'order-snipe-expires')
    const waveOver = durationInput('24', 'h', 'order-wave-over')

    const chips = h('div', { class: 'chips', role: 'tablist', 'data-testid': 'order-kind' })
    const kindHint = h('p', { class: 'hint' })
    const tokenBtn = h('button', { class: 'token-field', 'data-testid': 'order-token' }) as HTMLButtonElement
    const priceLine = h('div', { class: 'hint order-ref', 'data-testid': 'order-ref-price' })
    const fields = h('div', { class: 'order-fields' })
    const box = errBox()
    const go = h('button', { class: 'primary full', 'data-testid': 'order-place' }, 'Place order') as HTMLButtonElement

    const sym = () => (kind === 'withdraw-waves' ? waveToken?.symbol : token?.symbol) ?? 'token'
    const unit = () => `${ref?.paySymbol ?? 'WHYPE'} per ${sym()}`

    const drawChips = () => chips.replaceChildren(...KINDS.map(([k, label]) =>
      h('button', { class: `chip${k === kind ? ' on' : ''}`, role: 'tab', 'aria-selected': k === kind ? 'true' : 'false', 'data-value': k, onclick: () => { kind = k; draw(); refFor() } }, label)))

    /** the price on screen belongs to the token of the kind on screen */
    const refFor = () => {
      const t = kind === 'snipe' ? snipeAddr.value.trim() : kind === 'withdraw-waves' ? '' : token?.address ?? ''
      if (t.toLowerCase() === refToken) return
      ref = null
      refToken = ''
      refSeq++
      drawRef()
      if (t && isAddress(t)) void loadRef(t)
    }

    const drawToken = () => {
      const t = kind === 'withdraw-waves' ? waveToken : token
      tokenBtn.replaceChildren(...(t
        ? [tokenAvatar(t.symbol, 28, { address: t.address }), h('span', { class: 'tf-main' }, h('b', null, t.symbol), h('span', { class: 'muted' }, kind === 'withdraw-waves' ? 'From your private balance' : shortAddr(t.address)))]
        : [h('span', { class: 'tf-main' }, h('span', { class: 'muted' }, kind === 'withdraw-waves' ? 'Choose what to withdraw' : 'Choose a token'))]), icon('down', 16))
    }

    /** the current price, fetched once per token (a quote of a fixed reference size, not of this order) */
    const loadRef = async (address: string) => {
      const my = ++refSeq
      ref = null
      refToken = address.toLowerCase()
      priceLine.replaceChildren(h('span', { class: 'muted loading' }, 'Getting the current price…'))
      try {
        const r = await call('ordersPrice', { token: address })
        if (my !== refSeq) return
        ref = r
        if (token && token.address.toLowerCase() === address.toLowerCase()) { token.symbol = r.symbol; token.decimals = r.decimals }
        drawToken()
        drawRef()
        draw(false)
      } catch (e) {
        if (my === refSeq) priceLine.replaceChildren(h('span', { class: 'err' }, (e as Error).message))
      }
    }
    const drawRef = () => {
      if (!ref) return priceLine.replaceChildren()
      priceLine.replaceChildren(
        ref.price === null
          ? h('span', null, kind === 'snipe' ? `${ref.symbol} has no route yet: the snipe waits for first liquidity.` : `No route for ${ref.symbol} right now.`)
          : h('span', null, 'Now ', h('b', { 'data-testid': 'order-ref-value' }, fmtPrice(ref.price)), ` ${ref.paySymbol} per ${ref.symbol}`),
        h('button', { class: 'link-btn', onclick: () => { const t = kind === 'snipe' ? snipeAddr.value.trim() : token?.address; if (t) void loadRef(t) } }, icon('refresh', 14), 'Refresh'))
    }

    const pickToken = () => {
      if (kind === 'withdraw-waves') return pickWaveToken()
      tokenPicker('elysium', (t: any) => {
        setErr(box, null)
        if (!t.address || t.address === 'native' || !isAddress(t.address) || t.symbol === 'WHYPE' || t.symbol === 'HYPE') {
          setErr(box, new Error('Pick an Elysium token other than HYPE: orders trade it against WHYPE.'))
          return
        }
        token = { address: t.address, symbol: t.symbol, decimals: t.decimals }
        drawToken()
        void loadRef(t.address)
      })
    }
    const pickWaveToken = async () => {
      let p: any
      try {
        p = await call('portfolio', { sync: false })
      } catch (e) {
        return setErr(box, e)
      }
      const opts = (p.rows as any[]).filter((r) => BigInt(r.private) > 0n && r.token !== 'native')
      const close = overlay(h('div', { class: 'sheet-box' },
        h('div', { class: 'sheet-head' }, h('b', null, 'Withdraw'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
        h('div', { class: 'picker-list' }, ...(opts.length ? opts.map((r) => h('button', {
          class: 'pick-row', onclick: () => { close(); waveToken = { address: r.token, symbol: r.symbol, decimals: r.decimals }; drawToken(); draw(false) },
        }, tokenAvatar(r.symbol), h('span', { class: 'pick-main' }, h('b', null, r.symbol), h('span', { class: 'muted' }, 'Private balance')),
          h('span', { class: 'pick-right' }, amount(BigInt(r.private), r.decimals)))) : [h('p', { class: 'muted pad' }, 'Nothing in your private balance yet.')]))))
    }
    tokenBtn.onclick = () => void pickToken()

    let snipeT: ReturnType<typeof setTimeout> | undefined
    snipeAddr.oninput = () => {
      clearTimeout(snipeT)
      ref = null
      refToken = ''
      refSeq++
      priceLine.replaceChildren()
      const v = snipeAddr.value.trim()
      if (isAddress(v)) snipeT = setTimeout(() => void loadRef(v), 300)
    }

    const pair = (...els: HTMLElement[]) => h('div', { class: 'row fields' }, ...els)
    const f = (label: string, input: HTMLElement, hintText?: string) => h('div', null, h('label', null, label), input, hintText ? h('div', { class: 'hint' }, hintText) : null)

    /** the kind's fields (inputs keep their values when the kind changes) */
    const draw = (full = true) => {
      if (full) { drawChips(); drawToken() }
      kindHint.textContent = KIND_HINT[kind]
      const pay = ref?.paySymbol ?? 'WHYPE'
      const rows: Child[] = []
      switch (kind) {
        case 'limit-buy':
          rows.push(f(`Spend (${pay})`, amountIn), f(`Buy at or below (${unit()})`, maxPriceIn, 'A price, or a change from now like -10%.'), f('Expires after (optional)', expires.el))
          break
        case 'exit':
          rows.push(
            pair(f('Take-profit', tpIn), f('Stop-loss', slIn)),
            h('div', { class: 'hint' }, `In ${unit()}, or a change from now like +50% / -20%. Set one or both.`),
            f('Trailing stop, % below the high (optional)', trailIn),
            h('span', { class: 'field-label' }, 'Sell'),
            segmented([['pct', '% of position'], ['amount', 'Exact amount']] as const, sellBy, (v) => { sellBy = v; draw(false) }, 'order-sell-by'),
            sellBy === 'pct' ? f('Share to sell (%)', sellPctIn) : f(`Amount to sell (${sym()})`, sellAmtIn),
            f('Expires after (optional)', expires.el))
          break
        case 'dca':
          rows.push(f(`Each buy (${pay})`, amountIn), pair(f('Every', every.el), f('Number of buys', countIn)),
            f(`Max price (${unit()}, optional)`, maxPriceIn, 'Buys above it are skipped.'))
          break
        case 'twap':
          rows.push(
            h('span', { class: 'field-label' }, 'Side'),
            segmented([['buy', 'Buy'], ['sell', 'Sell']] as const, side, (v) => { side = v; draw(false) }, 'order-side'),
            f(side === 'buy' ? `Spend in total (${pay})` : `Sell in total (${sym()})`, totalIn),
            pair(f('Parts', partsIn), f('Over', over.el)),
            f(`${side === 'buy' ? 'Max' : 'Min'} price (${unit()}, optional)`, limitIn, side === 'buy' ? 'A due part waits while the price is above it.' : 'A due part waits while the price is below it.'))
          break
        case 'snipe':
          rows.push(f('Token address', snipeAddr, 'Paste the token\'s 0x address. It can be one with no liquidity yet.'),
            f(`Spend (${pay})`, amountIn), f(`Max price (${unit()}, optional)`, maxPriceIn), f('Stop watching after', snipeExpires.el))
          break
        case 'withdraw-waves':
          rows.push(f(`Total to withdraw (${sym()})`, totalIn), pair(f('Waves', partsIn), f('Over', waveOver.el)),
            h('span', { class: 'field-label' }, 'Send to'),
            segmented([['fresh', 'New one-time addresses'], ['list', 'My addresses']] as const, to, (v) => { to = v; gasDrop.checked = v === 'fresh'; draw(false) }, 'order-to'),
            to === 'list' ? recipients : h('p', { class: 'hint' }, 'Each wave goes to a new address of this wallet (recoverable from your recovery phrase).'),
            h('label', { class: 'check' }, gasDrop, 'Send a little HYPE for gas with each wave (paid from the withdrawal)'),
            h('p', { class: 'note public small' }, icon('info', 14), h('span', null, 'Withdrawals are public on arrival: token, amount and address. Amounts are rounded so they do not repeat an exact one.')))
          break
      }
      if (kind !== 'withdraw-waves') rows.push(f('Max slippage per trade (%)', slipIn))
      fields.replaceChildren(...(rows.filter(Boolean) as Node[]))
      const needsToken = kind !== 'snipe'
      tokenBtn.hidden = !needsToken
      priceLine.hidden = kind === 'withdraw-waves'
      drawRef()
    }

    const form = (): OrderForm => {
      const t = kind === 'snipe' ? snipeAddr.value.trim() : kind === 'withdraw-waves' ? waveToken?.address ?? '' : token?.address ?? ''
      const base = { kind, token: t, slippagePct: kind === 'withdraw-waves' ? undefined : slipIn.value }
      switch (kind) {
        case 'limit-buy': return { ...base, amount: amountIn.value, maxPrice: maxPriceIn.value, expiresIn: expires.get() }
        case 'exit': return { ...base, takeProfit: tpIn.value, stopLoss: slIn.value, trailingPct: trailIn.value, sellBy, sellPct: sellPctIn.value, sellAmount: sellAmtIn.value, expiresIn: expires.get() }
        case 'dca': return { ...base, amount: amountIn.value, every: every.get(), count: countIn.value, maxPrice: maxPriceIn.value }
        case 'twap': return { ...base, side, total: totalIn.value, parts: partsIn.value, over: over.get(), limitPrice: limitIn.value }
        case 'snipe': return { ...base, amount: amountIn.value, maxPrice: maxPriceIn.value, expiresIn: snipeExpires.get() }
        case 'withdraw-waves': return { ...base, total: totalIn.value, parts: partsIn.value, over: waveOver.get(), to, recipients: recipients.value, gasDrop: gasDrop.checked }
      }
    }

    go.onclick = action(go, box, async () => {
      const x = form()
      if (!x.token) throw new Error(kind === 'snipe' ? 'Paste the token address.' : kind === 'withdraw-waves' ? 'Choose what to withdraw.' : 'Choose a token.')
      await call('ordersCreate', { form: x })
      ctx.tab('orders')
    }, 'Placing…')

    const runBox = h('div', null, runNote(st))
    draw()
    if (token) void loadRef(token.address)
    void call('ordersStatus').then((s) => {
      st = s
      runBox.replaceChildren(runNote(st))
      if (!s.available) { setErr(box, new Error(s.reason)); go.disabled = true }
    }).catch(() => {})

    return [
      pageHead('New order', back),
      h('div', { class: 'pagebody' },
        chips, kindHint, tokenBtn, priceLine, fields,
        h('p', { class: 'note private small' }, icon('shieldCheck', 14), h('span', null, 'Levels and schedules stay encrypted on this device and are never sent to a server. Each part is an ordinary private swap or withdrawal, sent at a slightly random moment.')),
        runBox, box,
        h('div', { class: 'sticky-cta' }, go)),
    ]
  })
}
