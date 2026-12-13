/**
 * The unlocked wallet, laid out like a regular mobile wallet:
 *
 *   top bar      wallet / account switcher, public + private address (copy), menu (☰)
 *   Home         total balance (USD, 24 h change), Send / Swap / Receive / Make private, the coin list
 *   Onchain      new launches, graduating and graduated tokens; one-tap private buys and sells (onchain.ts)
 *   Perps        Long / Short on Hyperliquid from a one-time account funded from the private balance
 *   Orders       limit / TP-SL / DCA / TWAP / snipe / withdraw-in-waves orders run by this device (orders.ts)
 *   Activity     what this wallet did, newest first
 *   bottom bar   Home · Onchain · Perps · Orders · Activity
 *
 * Everything else (networks, services, auto-lock, recovery phrase, connected sites, about) is in Settings (menu).
 * Sub-pages (Send, Swap, Receive, Make private, Settings) replace the screen and hide the bottom bar.
 * A finished action (send, withdraw, swap, make private, unwrap) returns to Home (`ctx.done`), with what happened in a
 * notice on top (its hash, an Activity link, a "Save to contacts" form) and the balances refreshed.
 */
import { BRAND, logoDataUri } from '../brand'
import { h, call, errorBlock, type Child } from './dom'
import { icon, tokenAvatar, usd, pct, dir, amount, shortAddr, segmented, copyButton, overlay, listRow, setIconBase } from './ui'
import { swapPage } from './swap'
import { perpsHome } from './perpsTab'
import { ordersHome } from './orders'
import { settingsPage, walletAddPage } from './settings'
import { sendPage, receivePage, shieldPage } from './flows'
import { cancelAllPrepared } from './speed'
import { rewardsHome } from './rewards'
import { onchainHome } from './onchain'
import { unwrapBanner } from './unwrap'

/** the rewards tab (build.ts `--rewards`, default off: then it is not in the bundle) */
declare const __REWARDS__: boolean

export type Tab = 'home' | 'onchain' | 'perps' | 'orders' | 'activity' | 'rewards'
export interface Ctx {
  s: any
  app: HTMLElement
  /** full re-render from a fresh status (after switching wallet, network, lock…) */
  refresh: () => void
  /** a sub-page in place of the tabs; `back()` returns to the tab */
  page: (build: (back: () => void) => Node[]) => void
  tab: (t: Tab) => void
  /** an action finished: back to Home, with `n` in a notice on top and the balances synced */
  done: (n: DoneNotice) => void
}

/** what a finished action shows on Home: the line (its testid stays the page's, e.g. send-done) and optional parts */
export interface DoneNotice {
  text: string
  testid: string
  /** a link to the Activity tab (for what is still on its way: a bridge, a Hyperliquid buy) */
  activity?: boolean
  /** e.g. the "Save to contacts?" form after a send to a new address */
  extra?: HTMLElement | null
}

let current: Tab = 'home'
/** the notice of the last finished action: shown on Home until dismissed or the user moves on (another tab / page) */
let notice: DoneNotice | null = null
/** Home's next load syncs the private balance (after an action, so the new balances show at once) */
let syncNext = false
/** Home's coin filter survives re-renders */
let coinFilter: 'all' | 'private' | 'public' = 'all'

export function renderWallet(app: HTMLElement, s: any, refresh: () => void, initial?: Tab | 'swap' | 'settings') {
  document.body.classList.add('shell')
  setIconBase(s.private?.indexerUrl)
  const ctx: Ctx = {
    s, app,
    // a full re-render after a switch of wallet / account / network, a lock…: the last action's notice is not theirs
    refresh: () => { notice = null; refresh() },
    page(build) {
      cancelAllPrepared() // a proof made for the page being left frees its notes
      notice = null
      document.body.classList.add('subpage')
      app.replaceChildren(h('div', { class: 'page' }, ...build(() => { document.body.classList.remove('subpage'); draw() })))
    },
    tab(t) {
      if (t !== current) notice = null
      current = t
      draw()
    },
    done(n) {
      notice = n
      syncNext = true
      current = 'home'
      draw()
      app.scrollTop = 0
      window.scrollTo(0, 0)
    },
  }
  const draw = () => {
    cancelAllPrepared()
    document.body.classList.remove('subpage')
    const body = h('div', { class: 'tabbody', 'data-testid': `tab-${current}-body` })
    app.replaceChildren(topBar(ctx), body, bottomBar(ctx))
    if (current === 'home' && notice) body.append(doneNotice(ctx, notice))
    if (current === 'home') home(ctx, body)
    if (current === 'onchain') onchainHome(ctx, body)
    if (current === 'perps') perpsHome(ctx, body)
    if (current === 'orders') void ordersHome(ctx, body)
    if (current === 'activity') activity(ctx, body)
    if (__REWARDS__ && current === 'rewards') void rewardsHome(ctx, body)
  }
  if (initial === 'home' || initial === 'onchain' || initial === 'perps' || initial === 'orders' || initial === 'activity') current = initial
  draw()
  if (initial === 'swap') swapPage(ctx)
  if (initial === 'settings') settingsPage(ctx)
}

// ------------------------------------------------------------------ top bar

const selectedAccount = (s: any) => s.accounts.find((a: any) => a.index === s.selected) ?? s.accounts[0]

function topBar(ctx: Ctx) {
  const s = ctx.s
  const me = selectedAccount(s)
  const multi = s.accounts.length > 1
  const title = h('button', { class: 'switcher', 'data-testid': 'wallet-switcher', 'aria-haspopup': 'true', onclick: () => switcher(ctx) },
    h('span', { class: 'switcher-name' }, s.walletName ?? 'Main wallet', multi ? h('span', { class: 'switcher-acc' }, ` · ${me.name}`) : null),
    icon('down', 16))
  const addresses = h('div', { class: 'addrs' },
    h('span', { class: 'addr', title: 'Public address: anyone can see its balance and history' },
      h('span', { class: 'addr-label' }, 'Public'), h('span', { class: 'mono', 'data-testid': 'address' }, shortAddr(me.address)),
      copyButton(() => me.address, 'Copy public address', 'copy-public')),
    h('span', { class: 'addr private', title: 'Private address: share it to receive privately' },
      h('span', { class: 'addr-label' }, icon('shield', 12, 2.4), 'Private'), h('span', { class: 'mono', 'data-testid': 'private-address' }, `sotto1…${s.privateAddress.slice(-4)}`),
      copyButton(() => s.privateAddress, 'Copy private address', 'copy-private')))
  return h('header', { class: 'topbar' },
    h('div', { class: 'topbar-row' },
      h('img', { class: 'logo', alt: BRAND.name, src: logoDataUri() }),
      title,
      h('button', { class: 'icon-btn', 'aria-label': 'Menu', 'data-testid': 'menu', onclick: (e: Event) => menu(ctx, e.currentTarget as HTMLElement) }, icon('menu'))),
    current === 'home' ? addresses : null)
}

/** wallets (seed phrases) and the accounts of the open one; add an account, create or import a wallet */
async function switcher(ctx: Ctx) {
  const s = ctx.s
  const box = h('div', { class: 'dropdown switcher-menu', 'data-testid': 'switcher-menu' }, h('p', { class: 'muted loading' }, 'Loading…'))
  const close = overlay(box, { kind: 'menu' })
  let wallets: any[] = []
  try {
    wallets = await call('walletsList')
  } catch {}
  if (!wallets.length) wallets = [{ id: 'main', name: s.walletName ?? 'Main wallet', selected: true }]
  const rows: Child[] = []
  for (const w of wallets) {
    rows.push(h('div', { class: 'sw-wallet' }, h('span', null, w.name ?? 'Wallet'), w.selected ? null : h('span', { class: 'muted' }, w.address ? shortAddr(w.address) : '')))
    if (w.selected) {
      for (const a of s.accounts) {
        rows.push(h('button', {
          class: `sw-acc${a.index === s.selected ? ' on' : ''}`, 'data-testid': `account-${a.index}`,
          onclick: async () => { close(); if (a.index !== s.selected) { await call('select', { index: a.index }); ctx.refresh() } },
        },
          h('span', { class: 'sw-dot' }, a.index === s.selected ? icon('check', 14, 3) : null),
          h('span', { class: 'sw-text' }, h('b', null, a.name),
            h('span', { class: 'mono muted' }, `${shortAddr(a.address)} · ${a.privateAddress ? shortAddr(a.privateAddress) : ''}`))))
      }
    } else {
      rows.push(h('button', { class: 'sw-acc', 'data-testid': `wallet-use-${w.id}`, onclick: async () => { close(); await call('walletSelect', { id: w.id }); ctx.refresh() } },
        h('span', { class: 'sw-dot' }), h('span', { class: 'sw-text' }, h('b', null, 'Switch to this wallet'))))
    }
  }
  box.replaceChildren(
    h('div', { class: 'dropdown-title' }, 'Wallets'),
    h('div', { class: 'sw-list' }, ...rows),
    h('div', { class: 'dropdown-sep' }),
    listRow({ icon: 'plus', title: 'Add account', sub: 'Same recovery phrase, new public and private address', testid: 'add-account',
      onclick: async () => { close(); await call('addAccount'); ctx.refresh() } }),
    listRow({ icon: 'wallet', title: 'Create a new wallet', sub: 'A new recovery phrase', testid: 'wallet-new', onclick: () => { close(); walletAddPage(ctx, 'new') } }),
    listRow({ icon: 'key', title: 'Import a recovery phrase', testid: 'wallet-import', onclick: () => { close(); walletAddPage(ctx, 'import') } }),
  )
}

function menu(ctx: Ctx, _anchor: HTMLElement) {
  const inPanel = document.body.classList.contains('sidepanel')
  const full = document.body.classList.contains('wide')
  const box = h('div', { class: 'dropdown main-menu', 'data-testid': 'main-menu' })
  const close = overlay(box, { kind: 'menu' })
  const go = (fn: () => void) => () => { close(); fn() }
  const items: (Node | null)[] = [
    listRow({ icon: 'settings', title: 'Settings', testid: 'menu-settings', onclick: go(() => settingsPage(ctx)) }),
    listRow({ icon: 'link', title: 'Connected sites', testid: 'menu-sites', onclick: go(() => settingsPage(ctx, 'sites')) }),
    inPanel
      ? null
      : listRow({ icon: 'panel', title: 'Open in side panel', sub: 'Stays open next to the page', testid: 'menu-sidepanel', onclick: go(() => void openSidePanel()) }),
    full ? null : listRow({ icon: 'expand', title: 'Expand view', testid: 'menu-expand', onclick: go(() => { void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#home') }); window.close() }) }),
    listRow({ icon: 'perps', title: 'Trading terminal', sub: 'Full-page Hyperliquid terminal', onclick: go(() => { void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#perps') }); window.close() }) }),
    h('div', { class: 'dropdown-sep' }),
    listRow({ icon: 'lock', title: 'Lock wallet', testid: 'lock', onclick: go(async () => { await call('lock'); ctx.refresh() }) }),
  ]
  box.append(...(items.filter(Boolean) as Node[]))
}

/** Chrome's side panel (sidePanel API): opened from a user gesture in the popup, then the popup closes */
export async function openSidePanel() {
  try {
    const win = await chrome.windows.getCurrent()
    await (chrome as any).sidePanel.open({ windowId: win.id })
    window.close()
  } catch {
    // older Chrome without the side panel: open the full view instead
    void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#home') })
  }
}

function bottomBar(ctx: Ctx) {
  const item = (t: Tab, label: string, ic: string) =>
    h('button', { class: t === current ? 'on' : '', 'data-testid': `tab-${t}`, 'aria-current': t === current ? 'page' : null, onclick: () => ctx.tab(t) }, icon(ic, 24, t === current ? 'fill' : 'regular'), h('span', null, label))
  return h('nav', { class: 'bottombar' }, item('home', 'Home', 'home'), item('onchain', 'Onchain', 'lightning'), item('perps', 'Perps', 'perps'), item('orders', 'Orders', 'clock'), item('activity', 'Activity', 'activity'),
    __REWARDS__ ? item('rewards', 'Rewards', 'shieldCheck') : null)
}

// ------------------------------------------------------------------ Home

const actionBtn = (label: string, ic: string, onclick: () => void, testid: string) =>
  h('button', { class: 'act', 'data-testid': testid, onclick }, h('span', { class: 'act-circle' }, icon(ic, 22, 'bold')), h('span', { class: 'act-label' }, label))

let lastPortfolio: any = null

async function home(ctx: Ctx, body: HTMLElement) {
  const total = h('div', { class: 'total', 'data-testid': 'total-balance' }, lastPortfolio ? usd(lastPortfolio.totalUsd) : h('span', { class: 'skeleton w160' }))
  const change = h('div', { class: 'change' })
  const split = h('div', { class: 'split' })
  const list = h('div', { class: 'coins', 'data-testid': 'coins' })
  const foot = h('div', { class: 'coins-foot' })
  /** Unwrap to HYPE, while the public address holds WHYPE (unwrap.ts) */
  const unwrapSlot = h('div', { 'data-testid': 'unwrap-slot' })
  const filter = segmented([['all', 'All'], ['private', 'Private'], ['public', 'Public']] as const, coinFilter, (v) => { coinFilter = v; drawList() }, 'coin-filter')
  // review-3 L-11: once, for a wallet that had accounts > 0 before 1.0 (their private funds are in Account 1)
  const notice = ctx.s.notice ? h('div', { class: 'note public', 'data-testid': 'identity-notice' }, icon('info', 16), h('span', null, ctx.s.notice),
    h('button', { class: 'chip', onclick: () => { notice?.remove(); ctx.s.notice = null; void call('dismissNotice').catch(() => {}) } }, 'OK')) : null
  body.append(
    ...(notice ? [notice] : []),
    h('section', { class: 'balance' }, total, change, split),
    h('div', { class: 'actions-row' },
      actionBtn('Send', 'send', () => sendPage(ctx), 'action-send'),
      actionBtn('Swap', 'swap', () => swapPage(ctx), 'action-swap'),
      actionBtn('Receive', 'receive', () => receivePage(ctx), 'action-receive'),
      actionBtn('Make private', 'shield', () => shieldPage(ctx), 'action-shield')),
    unwrapSlot,
    h('div', { class: 'coins-head' }, h('h2', null, 'Tokens'), filter),
    list, foot)

  const drawTotals = (p: any) => {
    total.textContent = usd(p.totalUsd)
    change.className = `change ${dir(p.change24hUsd)}`
    change.textContent = p.change24hPct === null ? '' : `${usd(p.change24hUsd, { sign: true })} (${pct(p.change24hPct)}) today`
    split.replaceChildren(
      h('span', { class: 'split-item', title: 'Kept in the vault, readable only by this wallet' }, icon('shield', 13, 2.4), `Private ${usd(p.privateUsd)}`),
      h('span', { class: 'split-sep' }, '·'),
      h('span', { class: 'split-item', title: 'Visible on the public explorer' }, `Public ${usd(p.publicUsd)}`))
  }
  const drawList = () => {
    const p = lastPortfolio
    if (!p) return
    unwrapSlot.replaceChildren(...[unwrapBanner(ctx, p.rows)].filter((x): x is HTMLElement => !!x))
    const rows = p.rows.flatMap((r: any) => {
      const out: any[] = []
      const pub = BigInt(r.public)
      const prv = BigInt(r.private)
      if ((coinFilter === 'all' || coinFilter === 'private') && (prv > 0n || (coinFilter === 'private' && false))) out.push({ ...r, side: 'private', amt: prv, value: r.privateUsd })
      if ((coinFilter === 'all' || coinFilter === 'public') && (pub > 0n)) out.push({ ...r, side: 'public', amt: pub, value: r.publicUsd })
      if (coinFilter === 'all' && pub === 0n && prv === 0n) out.push({ ...r, side: 'none', amt: 0n, value: 0 })
      return out
    })
    list.replaceChildren(...(rows.length ? rows.map(coinRow) : [h('div', { class: 'empty-line' }, coinFilter === 'private' ? 'Nothing in your private balance yet. Use Make private to move tokens in.' : 'No public tokens.')]))
  }
  const coinRow = (r: any) =>
    h('div', { class: 'coin', 'data-symbol': r.symbol, 'data-side': r.side },
      tokenAvatar(r.symbol, 32, { address: r.token === 'native' ? undefined : r.token }),
      h('div', { class: 'coin-main' },
        h('div', { class: 'coin-top' }, h('b', null, r.symbol),
          r.side === 'private' ? h('span', { class: 'tag private' }, icon('shield', 10, 2.6), 'Private') : r.side === 'public' ? h('span', { class: 'tag' }, 'Public') : null),
        h('div', { class: 'coin-sub' }, `${amount(r.amt, r.decimals)} ${r.symbol}`)),
      h('div', { class: 'coin-right' },
        h('div', { class: 'coin-usd' }, r.priceUsd === null ? '—' : usd(r.value)),
        h('div', { class: `coin-chg ${dir(r.change24hPct)}` }, pct(r.change24hPct))))

  if (lastPortfolio) { drawTotals(lastPortfolio); drawList() }
  else list.replaceChildren(...[0, 1, 2].map(() => h('div', { class: 'coin' }, h('span', { class: 'skeleton circle' }), h('div', { class: 'coin-main' }, h('span', { class: 'skeleton w90' }), h('span', { class: 'skeleton w60' })))))

  const load = async (sync: boolean) => {
    try {
      const p = await call('portfolio', { sync })
      lastPortfolio = p
      if (!body.isConnected) return
      drawTotals(p)
      drawList()
      foot.replaceChildren(
        h('span', { class: 'muted' }, p.private?.ok === false ? `Private balance unavailable: ${p.private.reason}` : p.private?.syncing ? 'Syncing your private balance…' : p.private?.syncedAt ? `Private balance synced ${ago(p.private.syncedAt)}` : ''),
        h('button', { class: 'link-btn', 'data-testid': 'sync', onclick: () => void load(true) }, icon('refresh', 14), 'Refresh'))
      if (p.private?.syncing && !sync) void load(true)
    } catch (e) {
      if (!lastPortfolio) list.replaceChildren(errorBlock(e, () => void load(true), 'public-error'))
    }
  }
  const sync = syncNext
  syncNext = false
  void load(sync)
}

/** the finished action on top of Home: ✓ line, Activity link, its extra (Save to contacts), a close button */
function doneNotice(ctx: Ctx, n: DoneNotice) {
  const el = h('div', { class: 'done-notice', role: 'status', 'data-testid': 'home-notice' },
    h('div', { class: 'done-row' },
      h('div', { class: 'ok', 'data-testid': n.testid }, n.text),
      h('button', { class: 'icon-btn small', 'aria-label': 'Dismiss', 'data-testid': 'home-notice-close', onclick: () => { notice = null; el.remove() } }, icon('close', 16))),
    n.activity ? h('button', { class: 'link-btn', 'data-testid': 'home-notice-activity', onclick: () => ctx.tab('activity') }, icon('activity', 14), 'Open Activity') : null,
    n.extra ?? null)
  return el
}

const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 10 ? 'just now' : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}

// ------------------------------------------------------------------ Activity

const KIND_ICON: Record<string, string> = {
  send: 'send', receive: 'receive', swap: 'swap', shield: 'shield', unshield: 'receive', perpsFund: 'perps', perpsReturn: 'perps',
  perpsOrder: 'perps', bridge: 'bridge', hlSpot: 'swap', publicSend: 'send', order: 'clock', upkeep: 'refresh',
}

async function activity(ctx: Ctx, body: HTMLElement) {
  body.append(h('h2', { class: 'section-title' }, 'Activity'))
  const list = h('div', { class: 'activity', 'data-testid': 'activity' }, h('p', { class: 'muted loading' }, 'Loading…'))
  body.append(list)
  try {
    const items: any[] = await call('activity')
    if (!items.length) {
      list.replaceChildren(h('div', { class: 'empty-state' }, icon('activity', 28, 1.6), h('b', null, 'No activity yet'),
        h('span', null, 'Sends, swaps, deposits and perps transfers made from this wallet show up here. Only this device keeps the list, encrypted.')))
      return
    }
    let day = ''
    const rows: Child[] = []
    for (const it of items) {
      const d = new Date(it.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: new Date(it.at).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })
      if (d !== day) { day = d; rows.push(h('div', { class: 'day' }, d)) }
      rows.push(h('div', { class: 'act-row', 'data-kind': it.kind },
        h('span', { class: `act-ico ${it.status === 'failed' ? 'bad' : ''}` }, icon(KIND_ICON[it.kind] ?? 'activity', 18)),
        h('div', { class: 'act-main' }, h('b', null, it.title),
          h('span', { class: `act-sub ${it.status}` }, [it.status === 'pending' ? 'Pending' : it.status === 'failed' ? 'Failed' : 'Confirmed', it.detail].filter(Boolean).join(' · '))),
        h('div', { class: 'act-right' }, it.amount ? h('span', { class: it.amount.startsWith('+') ? 'up' : '' }, it.amount) : null,
          it.private ? h('span', { class: 'tag private' }, icon('shield', 10, 2.6), 'Private') : null)))
    }
    list.replaceChildren(...(rows as Node[]))
  } catch (e) {
    list.replaceChildren(errorBlock(e, () => ctx.tab('activity')))
  }
}
