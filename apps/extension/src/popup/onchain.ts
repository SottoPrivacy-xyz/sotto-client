/**
 * The Onchain tab: new Elysium launches, tokens close to graduating and graduated ones, bought and sold from the
 * private balance in one tap.
 *
 *   lists       New / Graduating / Graduated (the indexer's public market lists, refreshed every few seconds while the
 *               tab is open) and search
 *   quick buy   one amount (0.1 / 0.5 / 1 / 5 HYPE) for the ⚡ buttons; with a ready ticket of that size a buy is one
 *               signature and a relay (well under a second plus the network), else the wallet proves it at the click
 *   token page  price, a 1-minute chart, market numbers, our safety check, Buy (preset amounts) and Sell (a share of
 *               what this wallet holds privately). While it is open the wallet keeps the chosen buy and sell proved
 *               ahead (quickPrepare), so the tap only relays them.
 *
 * Market data comes from the background (background/onchain.ts), which asks our indexer; the private balance and the
 * trades never leave the wallet. The result shows as soon as the trade is included.
 */
import { parseUnits } from 'viem'
import { h, call, errBox, setErr, type Child } from './dom'
import { icon, tokenAvatar, usd, price, amount, shortAddr, segmented, copyButton, pageHead } from './ui'
import { timed, untilIncluded } from './speed'
import { stageBox, PRIVATE_STEPS } from './stage'
import type { Ctx } from './wallet'

type Stage = 'new' | 'almost' | 'graduated'
const STAGES = [['new', 'New'], ['almost', 'Graduating'], ['graduated', 'Graduated']] as const
/** the WHYPE ticket sizes: a quick buy of one of these can use a ticket proved in the background */
const BUY_SIZES = ['0.1', '0.5', '1', '5'] as const
const SELL_SHARES = [[2500, '25%'], [5000, '50%'], [10_000, '100%']] as const
const BOARD_EVERY_MS = 5_000
const TOKEN_EVERY_MS = 6_000
const PREPARE_EVERY_MS = 1_500
const QUICK_KEY = 'sotto.onchain.quick'

let listStage: Stage = 'new'
/** tokens with a quick buy from the list in flight (a list refresh redraws the rows: never a second tap meanwhile) */
const buying = new Set<string>()
let query = ''

const quickAmount = (): string => {
  try {
    const v = localStorage.getItem(QUICK_KEY)
    return v && (BUY_SIZES as readonly string[]).includes(v) ? v : '0.1'
  } catch {
    return '0.1'
  }
}
const setQuickAmount = (v: string) => { try { localStorage.setItem(QUICK_KEY, v) } catch {} }

const E18 = 10n ** 18n
const compact = (n: number | null | undefined) => {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const a = Math.abs(n)
  return a >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : a >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : usd(n, { dp: a < 1 ? 4 : 0 })
}
const age = (t: number | null) => {
  if (!t) return ''
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86_400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86_400)}d`
}
const secs = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`

/** WHYPE in the private balance (what buys spend) and the held amount of `token` */
async function privateHoldings(token?: string): Promise<{ whype: bigint; held: bigint; decimals: number }> {
  const rows: any[] = await call('privateBalances').catch(() => [])
  const w = rows.find((r) => r.symbol === 'WHYPE')
  const t = token ? rows.find((r) => String(r.token).toLowerCase() === token.toLowerCase()) : null
  return { whype: w ? BigInt(w.balance) : 0n, held: t ? BigInt(t.balance) : 0n, decimals: t ? Number(t.decimals) : 18 }
}

/** ready buy tickets by size (WHYPE base units as strings) */
async function readyTickets(): Promise<Set<string>> {
  const list: any[] = await call('ticketStock').catch(() => [])
  return new Set(list.filter((t) => t.kind === 'buy' && t.health === 'ok' && !(t.coolingUntil > Date.now())).map((t) => BigInt(t.amount).toString()))
}

// ------------------------------------------------------------------ the tab

export function onchainHome(ctx: Ctx, body: HTMLElement) {
  const search = h('input', { type: 'search', class: 'oc-search-input', placeholder: 'Search a token or paste its address', value: query, 'data-testid': 'onchain-search', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  const quick = h('div', { class: 'oc-quick', 'data-testid': 'onchain-quick' })
  const lists: Record<Stage, HTMLElement> = {
    new: h('div', { class: 'oc-list', 'data-testid': 'onchain-list-new' }),
    almost: h('div', { class: 'oc-list', 'data-testid': 'onchain-list-almost' }),
    graduated: h('div', { class: 'oc-list', 'data-testid': 'onchain-list-graduated' }),
  }
  const cols = h('div', { class: 'oc-cols', 'data-stage': listStage },
    ...STAGES.map(([k]) => h('section', { class: 'oc-col', 'data-col': k }, lists[k])))
  const tabs = segmented<Stage>(STAGES, listStage, (v) => { listStage = v; cols.dataset.stage = v }, 'onchain-stage')
  const results = h('div', { class: 'oc-list oc-results', 'data-testid': 'onchain-results', hidden: true })
  const box = errBox()
  const status = h('div', { class: 'oc-status', 'data-testid': 'onchain-status' })
  const stage = stageBox(PRIVATE_STEPS)

  body.classList.add('oc-body')
  body.append(
    h('div', { class: 'oc-top' },
      h('label', { class: 'oc-search' }, icon('search', 16), search),
      quick),
    tabs,
    status, box, results, cols,
    h('p', { class: 'hint oc-foot' }, 'Market data: Sotto indexer. Trades run inside the vault from your private balance; no public address is used.'))

  let tickets = new Set<string>()
  const drawQuick = () => {
    const v = quickAmount()
    const ready = tickets.has(parseUnits(v, 18).toString())
    quick.replaceChildren(
      h('span', { class: 'oc-quick-label', title: 'Amount of the ⚡ buttons, from your private balance' }, icon('lightning', 14, 'fill'), 'Quick buy'),
      ...BUY_SIZES.map((s) => h('button', { class: `chip small${s === v ? ' on' : ''}`, 'data-testid': `quick-${s}`, onclick: () => { setQuickAmount(s); drawQuick(); drawAll() } }, s)),
      h('span', { class: `oc-ready ${ready ? 'on' : ''}`, 'data-testid': 'quick-ready', title: ready ? 'A ticket of this size is ready: a buy only needs a signature and a relay' : 'No ready ticket of this size: the wallet proves the buy at the tap (a few seconds)' },
        ready ? 'ticket ready' : 'HYPE'))
  }

  let board: any = null
  // rows in view: the wallet reads their price check in the background, so a ⚡ tap does not wait for it
  const inView = new Set<string>()
  let shownTimer: ReturnType<typeof setTimeout> | undefined
  const shown = () => { if (inView.size) void call('pricesShown', { tokens: [...inView].slice(0, 8) }).catch(() => {}) }
  const shownSoon = () => { clearTimeout(shownTimer); shownTimer = setTimeout(shown, 400) }
  const seen = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((es) => {
      for (const e of es) {
        const a = (e.target as HTMLElement).dataset.token
        if (!a) continue
        if (e.isIntersecting) inView.add(a)
        else inView.delete(a)
      }
      shownSoon()
    }, { threshold: 0.5 })
    : null
  const row = (r: any) => {
    const v = quickAmount()
    // false: our check found no private route; null: not checked yet (the tap checks first)
    const tradable = r.privateBuy !== false
    const el = h('div', { class: 'oc-row', role: 'button', tabindex: '0', 'data-testid': `oc-row-${r.address}`, 'data-token': r.address, onclick: () => tokenPage(ctx, r.address, r), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') tokenPage(ctx, r.address, r) } },
      tokenAvatar(r.symbol, 32, { address: r.address, fetch: true }),
      h('div', { class: 'oc-main' },
        h('div', { class: 'oc-line' }, h('b', null, r.symbol), h('span', { class: 'oc-age' }, age(r.createdAt))),
        h('div', { class: 'oc-sub' },
          r.name && r.name !== r.symbol ? h('span', { class: 'oc-name' }, r.name) : null,
          r.holders !== null ? h('span', null, `${r.holders} holders`) : null),
        r.stage === 'almost' && r.progressPct !== null
          ? h('div', { class: 'oc-progress', title: `${Math.round(r.progressPct)}% of the way to graduating` }, h('span', { style: `width:${Math.round(r.progressPct)}%` }))
          : null),
      h('div', { class: 'oc-right' },
        h('div', { class: 'oc-mc' }, compact(r.marketCapUsd)),
        h('div', { class: 'oc-vol' }, `V ${compact(r.volume24hUsd)}`)),
      tradable
        ? h('button', { class: `oc-zap${buying.has(r.address) ? ' busy' : ''}`, disabled: buying.has(r.address), 'aria-label': `Buy ${v} HYPE of ${r.symbol}`, title: `Buy ${v} HYPE of ${r.symbol} from your private balance`, 'data-testid': `oc-zap-${r.address}`,
          onclick: (e: Event) => { e.stopPropagation(); void quickBuy(e.currentTarget as HTMLButtonElement, r) } }, icon('lightning', 14, 'fill'), v)
        : null)
    if (tradable) seen?.observe(el)
    return el
  }
  const empty = (text: string) => h('div', { class: 'empty-line' }, text)
  const drawAll = () => {
    if (!board) return
    seen?.disconnect()
    inView.clear()
    for (const [k] of STAGES) {
      const list: any[] = board[k] ?? []
      lists[k].replaceChildren(...(list.length ? list.map(row) : [empty(k === 'new' ? 'No new launches right now.' : k === 'almost' ? 'Nothing close to graduating right now.' : 'No graduated tokens yet.')]))
    }
  }
  const skeleton = () => {
    for (const [k] of STAGES) lists[k].replaceChildren(...[0, 1, 2, 3, 4].map(() => h('div', { class: 'oc-row' }, h('span', { class: 'skeleton circle' }), h('div', { class: 'oc-main' }, h('span', { class: 'skeleton w90' }), h('span', { class: 'skeleton w60' })))))
  }

  async function quickBuy(btn: HTMLButtonElement, r: any) {
    if (buying.has(r.address)) return
    buying.add(r.address)
    const v = quickAmount()
    btn.disabled = true
    btn.classList.add('busy')
    setErr(box, null)
    status.replaceChildren(stage.el)
    const t0 = performance.now()
    try {
      if (r.privateBuy !== true) {
        // not checked by the list yet: our check first (cached by the indexer), never a blind buy
        const page = await call('onchainToken', { token: r.address })
        if (page.tradable !== true) {
          status.replaceChildren()
          if (page.tradable === false) throw new Error(`${r.symbol} is not tradable privately: ${page.warnings?.[0] ?? 'our check found no route.'}`)
          return tokenPage(ctx, r.address, r)
        }
      }
      const res = await timed('onchain-quick-buy', stage, `Buying ${r.symbol} with ${v} HYPE…`, () => call('buyFast', { token: r.address, amount: v, symbol: r.symbol }))
      const ms = untilIncluded(stage, t0)
      if (!body.isConnected) return
      status.replaceChildren(stage.el, h('span', { class: 'ok', 'data-testid': 'onchain-done' }, `Bought ${r.symbol} privately in ${secs(ms)}`), viaLine(res))
      void refreshTickets()
    } catch (e) {
      status.replaceChildren(stage.el)
      setErr(box, e)
    } finally {
      buying.delete(r.address)
      btn.disabled = false
      btn.classList.remove('busy')
      drawAll()
    }
  }

  const refreshTickets = async () => {
    tickets = await readyTickets()
    if (body.isConnected) drawQuick()
  }

  // search: the indexer's token search (a pasted address opens the token page)
  let searchSeq = 0
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  search.oninput = () => {
    query = search.value
    clearTimeout(searchTimer)
    const q = query.trim()
    if (/^0x[0-9a-fA-F]{40}$/.test(q)) return tokenPage(ctx, q, null)
    if (!q) { results.hidden = true; cols.hidden = false; tabs.hidden = false; return }
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq
      try {
        const items: any[] = await call('onchainSearch', { query: q })
        if (seq !== searchSeq || !body.isConnected) return
        results.hidden = false
        cols.hidden = true
        tabs.hidden = true
        results.replaceChildren(...(items.length ? items.map(row) : [empty('No token found.')]))
      } catch (e) {
        if (seq === searchSeq) setErr(box, e)
      }
    }, 300)
  }

  drawQuick()
  skeleton()
  const load = async () => {
    try {
      const b = await call('onchainBoard')
      if (!body.isConnected) return
      if (!b.enabled) {
        cols.replaceChildren(h('div', { class: 'empty-state' }, icon('lightning', 28), h('b', null, 'Market lists are off'), h('span', null, 'The market lists are not available right now. Search still opens a token by its address.')))
        return
      }
      board = b
      drawAll()
      setErr(box, null)
    } catch (e) {
      if (!board) setErr(box, e)
    }
  }
  void load()
  void refreshTickets()
  if (query.trim()) search.dispatchEvent(new Event('input'))
  // refresh while the tab is on screen (the popup closing ends it)
  const timer = setInterval(() => {
    if (!body.isConnected) { seen?.disconnect(); return clearInterval(timer) }
    if (document.visibilityState === 'visible') { void load(); void refreshTickets(); shown() }
  }, BOARD_EVERY_MS)
  void call('warm').catch(() => {})
}

const PATH_TEXT: Record<string, string> = { ticket: 'ready ticket', prepared: 'proved ahead', fallback: 'proved at the tap', normal: 'proved at the tap' }
function viaLine(res: any): HTMLElement {
  const how = res?.viaTicket ? PATH_TEXT.ticket : PATH_TEXT[String(res?.path)] ?? null
  return h('span', { class: 'oc-via muted' }, [how, res?.hash ? shortAddr(String(res.hash)) : null].filter(Boolean).join(' · '))
}

// ------------------------------------------------------------------ the token page

/** a small candle chart of the last 1-minute candles (SVG, themed by tokens) */
export function miniChart(candles: { time: number; open: number; high: number; low: number; close: number }[], w = 328, hgt = 120): Element {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`)
  svg.setAttribute('width', '100%')
  svg.setAttribute('height', String(hgt))
  svg.setAttribute('class', 'oc-chart')
  svg.setAttribute('role', 'img')
  const list = candles.slice(-60)
  if (list.length < 2) {
    svg.setAttribute('aria-label', 'No chart yet')
    const t = document.createElementNS(NS, 'text')
    t.setAttribute('x', String(w / 2))
    t.setAttribute('y', String(hgt / 2))
    t.setAttribute('text-anchor', 'middle')
    t.setAttribute('class', 'oc-chart-empty')
    t.textContent = 'No trades to chart yet'
    svg.append(t)
    return svg
  }
  const hi = Math.max(...list.map((c) => c.high))
  const lo = Math.min(...list.map((c) => c.low))
  const span = hi - lo || hi || 1
  const pad = 6
  const y = (v: number) => pad + (1 - (v - lo) / span) * (hgt - 2 * pad)
  const step = w / list.length
  const bw = Math.max(1, Math.min(6, Math.floor(step * 0.6)))
  const first = list[0].open
  const last = list[list.length - 1].close
  svg.setAttribute('aria-label', `Last ${list.length} minutes: ${last >= first ? 'up' : 'down'} ${Math.abs(((last - first) / (first || 1)) * 100).toFixed(1)}%`)
  list.forEach((c, i) => {
    const x = Math.round(i * step + step / 2)
    const up = c.close >= c.open
    const wick = document.createElementNS(NS, 'line')
    wick.setAttribute('x1', String(x)); wick.setAttribute('x2', String(x))
    wick.setAttribute('y1', y(c.high).toFixed(1)); wick.setAttribute('y2', y(c.low).toFixed(1))
    wick.setAttribute('class', up ? 'up' : 'down')
    const body = document.createElementNS(NS, 'rect')
    const top = y(Math.max(c.open, c.close))
    body.setAttribute('x', String(x - bw / 2)); body.setAttribute('width', String(bw))
    body.setAttribute('y', top.toFixed(1)); body.setAttribute('height', Math.max(1, y(Math.min(c.open, c.close)) - top).toFixed(1))
    body.setAttribute('class', up ? 'up' : 'down')
    svg.append(wick, body)
  })
  const ln = document.createElementNS(NS, 'line')
  ln.setAttribute('x1', '0'); ln.setAttribute('x2', String(w))
  ln.setAttribute('y1', y(last).toFixed(1)); ln.setAttribute('y2', y(last).toFixed(1))
  ln.setAttribute('class', 'last')
  svg.append(ln)
  return svg
}

export function tokenPage(ctx: Ctx, address: string, row: any | null) {
  ctx.page((back) => {
    let alive = true
    const leave = () => { alive = false; void call('quickStop', { token: address }).catch(() => {}); void call('unwatch').catch(() => {}); back() }
    const symbol = row?.symbol ?? shortAddr(address)
    const head = pageHead(symbol, leave)
    const title = h('div', { class: 'oc-head' })
    const chart = h('div', { class: 'oc-chart-box', 'data-testid': 'onchain-chart' }, h('span', { class: 'skeleton', style: 'width:100%;height:120px' }))
    const stats = h('div', { class: 'oc-stats', 'data-testid': 'onchain-stats' })
    const check = h('div', { 'data-testid': 'onchain-check' })
    const trade = h('section', { class: 'oc-trade', 'data-testid': 'onchain-trade' })
    const box = errBox()
    const status = h('div', { class: 'oc-status', 'data-testid': 'onchain-token-status' })
    const stage = stageBox(PRIVATE_STEPS)
    const pageBody = h('div', { class: 'pagebody' }, title, chart, check, trade, status, box, stats,
      h('p', { class: 'note private small' }, icon('shieldCheck', 14), h('span', null, 'Runs inside the vault: no public address is used and the tokens stay in your private balance. The swap itself (token and amount) is visible on chain.')))

    let page: any = null
    let side: 'buy' | 'sell' = 'buy'
    let buyAmt = quickAmount()
    let sellBps = 10_000
    let hold = { whype: 0n, held: 0n, decimals: 18 }
    let tickets = new Set<string>()
    let quickState: any = null
    let busy = false

    const drawHead = () => {
      const r = page?.row ?? row
      const sym = page?.symbol ?? symbol
      head.querySelector('h1')!.textContent = sym
      title.replaceChildren(
        tokenAvatar(sym, 40, { address, fetch: true }),
        h('div', { class: 'oc-head-main' },
          h('div', { class: 'oc-head-name' }, h('b', null, page?.name || r?.name || sym), r?.launchpad ? h('span', { class: 'tag g-meme' }, r.launchpad) : null),
          h('div', { class: 'oc-head-addr mono muted' }, shortAddr(address), copyButton(() => address, 'Copy token address', 'onchain-copy'))),
        h('div', { class: 'oc-head-px' }, h('b', { 'data-testid': 'onchain-price' }, price(r?.priceUsd ?? page?.candles?.at(-1)?.close ?? null)), h('span', { class: 'muted' }, `MC ${compact(r?.marketCapUsd)}`)))
    }
    const drawStats = () => {
      const r = page?.row ?? row
      if (!r) return void stats.replaceChildren()
      const cell = (k: string, v: string) => h('div', { class: 'oc-stat' }, h('span', { class: 'muted' }, k), h('b', null, v))
      stats.replaceChildren(
        cell('Liquidity', compact(r.liquidityUsd)), cell('Volume 24h', compact(r.volume24hUsd)), cell('Holders', r.holders === null ? '—' : String(r.holders)),
        cell('Top 10', r.top10HoldPct === null ? '—' : `${r.top10HoldPct.toFixed(1)}%`), cell('Dev holds', r.devHoldPct === null ? '—' : `${r.devHoldPct.toFixed(1)}%`),
        cell('Buys / sells', r.buys24h === null ? '—' : `${r.buys24h} / ${r.sells24h ?? 0}`),
        r.stage === 'almost' && r.progressPct !== null ? cell('Bonding curve', `${Math.round(r.progressPct)}%`) : cell('Age', age(r.createdAt) || '—'))
    }
    const drawCheck = () => {
      const t = page?.tradable
      if (t === true && !page.warnings.length) return void check.replaceChildren()
      check.replaceChildren(h('p', { class: `note small ${t === false ? 'bad' : 'public'}`, 'data-testid': t === false ? 'onchain-not-tradable' : 'onchain-checking' },
        icon(t === false ? 'alert' : 'info', 14),
        h('span', null, t === null || t === undefined
          ? 'Checking that it can be bought and sold privately…'
          : t === false ? `Not tradable privately: ${page.warnings[0] ?? 'our check found no route.'}` : `Careful: ${page.warnings.join(' ')}`)))
    }
    const canTrade = () => page?.tradable === true

    const drawTrade = () => {
      const sym = page?.symbol ?? symbol
      const ready = tickets.has(parseUnits(buyAmt, 18).toString())
      const qBuy = quickState?.buy
      const qSell = quickState?.sell
      const sides = segmented([['buy', 'Buy'], ['sell', 'Sell']] as const, side, (v) => { side = v; drawTrade(); void prepare() }, 'onchain-side')
      let chips: HTMLElement[]
      let line: Child
      if (side === 'buy') {
        chips = BUY_SIZES.map((s) => {
          const need = parseUnits(s, 18)
          const b = h('button', { class: `oc-amt buy${s === buyAmt ? ' on' : ''}`, 'data-testid': `buy-${s}`, disabled: busy || !canTrade() || hold.whype < need,
            title: hold.whype < need ? 'More than your private HYPE' : `Buy ${sym} with ${s} HYPE from your private balance` },
            h('b', null, s), h('small', null, 'HYPE')) as HTMLButtonElement
          // the tap itself buys: no new preparation is started beside it (the next one starts after the trade)
          b.onclick = () => { if (s !== buyAmt) { buyAmt = s; setQuickAmount(s) } void run(b, 'buy', s) }
          return b
        })
        const out = qBuy?.state === 'ready' && qBuy.amountOut !== undefined ? `≈ ${amount(BigInt(qBuy.amountOut), page?.decimals ?? 18, 4)} ${sym}` : null
        line = h('div', { class: 'oc-trade-line' },
          h('span', null, `Private HYPE ${amount(hold.whype, 18, 4)}`),
          !canTrade() ? null : h('span', { class: `oc-ready ${ready || qBuy?.state === 'ready' ? 'on' : ''}`, 'data-testid': 'onchain-buy-ready' },
            icon('lightning', 12, 'fill'), ready ? `${buyAmt} ready` : qBuy?.state === 'ready' ? `${buyAmt} proved ahead` : qBuy?.state === 'preparing' ? 'preparing…' : 'proved at the tap'),
          out ? h('span', { class: 'muted' }, out) : null)
      } else {
        chips = SELL_SHARES.map(([bps, label]) => {
          const b = h('button', { class: `oc-amt sell${bps === sellBps ? ' on' : ''}`, 'data-testid': `sell-${bps}`, disabled: busy || !canTrade() || hold.held === 0n,
            title: hold.held === 0n ? `No ${sym} in your private balance` : `Sell ${label} of your ${sym} for HYPE` }, h('b', null, label)) as HTMLButtonElement
          b.onclick = () => { if (bps !== sellBps) sellBps = bps; void run(b, 'sell', String(bps)) }
          return b
        })
        line = h('div', { class: 'oc-trade-line' },
          h('span', null, hold.held > 0n ? `You hold ${amount(hold.held, hold.decimals, 4)} ${sym}` : `No ${sym} in your private balance`),
          hold.held > 0n && canTrade() ? h('span', { class: `oc-ready ${qSell?.state === 'ready' ? 'on' : ''}`, 'data-testid': 'onchain-sell-ready' }, icon('lightning', 12, 'fill'), qSell?.state === 'ready' ? 'proved ahead' : qSell?.state === 'preparing' ? 'preparing…' : 'proved at the tap') : null)
      }
      trade.replaceChildren(sides, h('div', { class: `oc-amts ${side}` }, ...chips), line)
    }

    async function run(btn: HTMLButtonElement, kind: 'buy' | 'sell', v: string) {
      if (busy || !canTrade()) return
      busy = true
      const sym = page?.symbol ?? symbol
      btn.classList.add('busy')
      drawTrade()
      setErr(box, null)
      status.replaceChildren(stage.el)
      const t0 = performance.now()
      try {
        const res = await timed(kind === 'buy' ? 'onchain-buy' : 'onchain-sell', stage, kind === 'buy' ? `Buying ${sym} with ${v} HYPE…` : `Selling ${Number(v) / 100}% of your ${sym}…`, () => kind === 'buy'
          ? call('buyFast', { token: address, amount: v, symbol: sym })
          : call('sellFast', { token: address, fractionBps: Number(v), symbol: sym }))
        const ms = untilIncluded(stage, t0)
        if (!alive) return
        status.replaceChildren(stage.el, h('span', { class: 'ok', 'data-testid': 'onchain-done' }, kind === 'buy' ? `Bought ${sym} privately in ${secs(ms)}` : `Sold ${sym} privately in ${secs(ms)}`), viaLine(res))
      } catch (e) {
        status.replaceChildren(stage.el)
        setErr(box, e)
      } finally {
        busy = false
        if (alive) {
          await Promise.all([loadHoldings(), loadTickets()])
          drawTrade()
          void prepare()
        }
      }
    }

    const loadHoldings = async () => { hold = await privateHoldings(address) }
    const loadTickets = async () => { tickets = await readyTickets() }
    const loadPage = async () => {
      try {
        page = await call('onchainToken', { token: address })
        if (!alive) return
        chart.replaceChildren(miniChart(page.candles))
        drawHead(); drawStats(); drawCheck(); drawTrade()
        setErr(box, null)
      } catch (e) {
        if (!page) { chart.replaceChildren(); setErr(box, e) }
      }
    }
    /** keep the chosen buy / sell proved ahead while the page is open (the wallet drops them ~15 s after the last call) */
    const prepare = async () => {
      if (!alive || busy || !canTrade()) return
      try {
        quickState = await call('quickPrepare', {
          token: address,
          buyAmount: hold.whype >= parseUnits(buyAmt, 18) ? buyAmt : null,
          sellBps: hold.held > 0n ? sellBps : null,
        })
        if (alive && !busy) drawTrade()
      } catch {
        // no private side on this network / not tradable: the tap proves the trade itself
      }
    }

    drawHead()
    drawStats()
    drawTrade()
    void (async () => {
      await Promise.all([loadPage(), loadHoldings(), loadTickets()])
      if (!alive) return
      drawTrade()
      void prepare()
    })()
    void call('warm', { token: address }).catch(() => {})
    // the token's price check (buy and sell) is read now, in the background, before any tap
    void call('pricesShown', { tokens: [address], sell: true }).catch(() => {})
    let n = 0
    const timer = setInterval(() => {
      if (!alive || !pageBody.isConnected) { clearInterval(timer); return }
      n++
      void prepare()
      if (n % 2 === 0) {
        void call('warm', { token: address }).catch(() => {})
        void call('pricesShown', { tokens: [address], sell: true }).catch(() => {})
      }
      // the check is often still running for a fresh launch: ask again sooner
      if (n % Math.round((page?.tradable === null ? 3_000 : TOKEN_EVERY_MS) / PREPARE_EVERY_MS) === 0) void loadPage().then(loadTickets)
    }, PREPARE_EVERY_MS)
    return [head, pageBody]
  })
}

export const _test = { compact, age, E18 }
