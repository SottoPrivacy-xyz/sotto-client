/**
 * The approval windows of third-party sites (Sotto Connect, dApp tier). A hostile site picks its host name, the token, the
 * recipient, the label and the moment, so:
 *  - site, amount, token and recipient are pinned at the top and the buttons at the bottom; only explanations scroll.
 *    Nothing the site chooses can push one of them out of the window while the button is in it;
 *  - the confirm button works only after the window was visible, focused and left alone for a second (confirmGuard).
 * Every value was resolved and checked by the worker; only the label is the site's own text. A payment or swap window opens
 * before the numbers that depend on the private balance are there (`loading`): the button waits for them.
 */
import { siteDomain } from '@sotto/wallet-core/connectDapps'
import type { ConnectApprovalPayloads, DappFeeView, DappRepeat, DappTokenView } from '@sotto/wallet-core/connect'
import { h, hint, type Child } from './dom'

// ------------------------------------------------------------------ the site

/** two lines of the fixed-width site font (46 characters each at 332 px); the longest registrable domain fits */
const SITE_MAX = 84

/** the host, cut at its START when it is too long: the registrable domain is always complete */
export function siteParts(origin: string): { sub: string; domain: string } {
  const u = new URL(origin)
  const domain = siteDomain(u.hostname) + (u.port ? `:${u.port}` : '')
  const sub = u.host.slice(0, u.host.length - domain.length)
  const room = Math.max(0, SITE_MAX - domain.length)
  return { sub: sub.length > room ? `…${room > 1 ? sub.slice(1 - room) : ''}` : sub, domain }
}

export function siteLine(origin: string) {
  const { sub, domain } = siteParts(origin)
  return h('div', { class: 'dapp-site', 'data-testid': 'origin' }, sub ? h('span', null, sub) : null, h('b', { 'data-testid': 'site-domain' }, domain))
}

// ------------------------------------------------------------------ the click guard

const ARM_MS = 1_000

/**
 * A confirm button that cannot be hit by a click or key meant for something else: it counts as ready after ARM_MS in which
 * the window was visible and focused and got no press. Losing focus or visibility takes it back; every press while it is not
 * ready starts the time again (a user who clicks fast on a page never gets there).
 */
export function confirmGuard(changed: () => void, ms = ARM_MS) {
  let ready = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const restart = () => {
    clearTimeout(timer)
    ready = false
    const here = () => document.visibilityState === 'visible' && document.hasFocus()
    if (here()) timer = setTimeout(() => { if (here()) { ready = true; changed() } }, ms)
    changed()
  }
  for (const ev of ['focus', 'blur', 'pageshow']) addEventListener(ev, (e) => { if (e.target === window || e.target === document) restart() })
  document.addEventListener('visibilitychange', restart)
  // the CSS takes pointer events off a disabled button, so a press on it arrives here too
  for (const ev of ['pointerdown', 'pointerup', 'mousedown', 'click', 'keydown', 'keyup']) addEventListener(ev, () => { if (!ready) restart() }, { capture: true, passive: true })
  restart()
  return { ready: () => ready, restart }
}

// ------------------------------------------------------------------ the parts

const kv = (k: string, v: Child) => h('div', null, h('span', { class: 'muted' }, k), typeof v === 'string' ? h('span', null, v) : v)
const label = (t: string) => h('div', { class: 'dapp-label' }, t)
const warn = (level: 'caution' | 'danger', testid: string, title: string | null, text: string) => h('div', { class: `verdict ${level}`, 'data-testid': testid }, title ? h('strong', null, title) : null, text)
const LINK_WARNING = 'This site already sees one of your public accounts. It could link that account to your private address.'

/** an amount in full: smaller when long, never cut */
const amount = (testid: string, value: string, symbol: string) =>
  h('div', { class: `dapp-amount${value.length + symbol.length > 22 ? ' long' : ''}`, 'data-testid': testid }, `${value} ${symbol}`)

/** next to the amount: whether the wallet knows this token, and the address when it does not */
const tokenTag = (t: DappTokenView) => t.verified
  ? h('span', { class: 'dapp-tag ok', 'data-testid': 'token-tag' }, 'in the Sotto token list')
  : h('span', { class: `dapp-tag ${t.imitates ? 'bad' : 'warn'}`, 'data-testid': 'token-tag' }, t.imitates ? `NOT ${t.imitates}: another token` : 'unknown token')
const tokenAddress = (t: DappTokenView) => h('div', { class: 'mono', 'data-testid': 'dapp-token-address' }, t.address)
const pinnedToken = (t: DappTokenView) => [tokenTag(t), t.verified ? null : tokenAddress(t)]
const listedToken = (t: DappTokenView, what: string) => t.verified ? [label(`${what}: ${t.symbol}`), tokenAddress(t)] : []
const tokenWarning = (t: DappTokenView) => t.verified ? null
  : warn(t.imitates ? 'danger' : 'caution', 'token-warning', t.imitates ? `This is NOT ${t.imitates}` : `Unknown token: ${t.symbol}`,
      t.imitates ? `Another token uses the name ${t.symbol}. Anyone can create a token with any name.` : 'Anyone can create a token with any name. Check its address.')

const WAIT = '…'
const preparing = (loading: boolean) => loading ? h('p', { class: 'muted', 'data-testid': 'dapp-loading' }, 'Your wallet is preparing this request. You can confirm it when the fee is shown.') : null
const feeRow = (f: (DappFeeView & { inside?: boolean }) | undefined, loading: boolean) => loading
  ? h('div', { class: 'dapp-fee' }, h('span', { class: 'muted' }, 'Relayer fee'), h('span', { 'data-testid': 'dapp-fee' }, WAIT)) : f
  ? h('div', { class: 'dapp-fee' }, h('span', { class: 'muted' }, f.merges ? `Relayer fees, ${f.merges + 1} transactions` : 'Relayer fee'),
      h('span', { 'data-testid': 'dapp-fee' }, `up to ${f.amount} ${f.symbol}${f.inside ? ' (in "You pay")' : ''}`))
  : null
const feeNotes = (f: DappFeeView | undefined) => [
  f?.merges ? h('p', { class: 'hint', 'data-testid': 'dapp-merges' }, `Your balance is in small parts. The wallet first joins them in ${f.merges} extra transaction${f.merges > 1 ? 's' : ''} to yourself. The fees of all ${f.merges + 1} are shown above.`) : null,
  f?.visible ? hint(`No free private HYPE for the fee: it is paid in ${f.symbol}, so the transaction shows which token it moves.`) : null,
]
/** equal requests before this one: what confirming means for the money */
const repeats = (r: readonly DappRepeat[], what: 'payment' | 'swap') => r.map((x) => {
  const open = `An earlier ${what} like this may still go through`
  if (x === 'open') return warn('caution', 'dapp-repeat-open', open, `The wallet does not know yet how it ended. If you confirm, only one of the two goes through, never both. If you want both, wait until Activity shows how the first one ended.`)
  if (x === 'other') return warn('danger', 'dapp-repeat-other', open, `It was made with another account of this wallet. If you confirm here, both can go through. Check Activity of that account first.`)
  return warn('caution', 'dapp-repeat', what === 'payment' ? 'You already paid this' : 'You already made this swap', `This site asked for the same ${what} before, and it went through. Confirm only if you want to do it again.`)
})
const cannot = (text: string | undefined) => text ? warn('danger', 'dapp-blocked', 'This cannot be confirmed', text) : null

export interface DappView {
  /** pinned: what the user agrees to */
  top: Child[]
  /** scrolls; the most important warning first */
  mid: Child[]
  danger?: boolean
  blocked?: boolean
}

export const DAPP_VIEWS: { [K in 'dappConnect' | 'dappAddress' | 'dappPayment' | 'dappSwap']: (x: ConnectApprovalPayloads[K], loading: boolean) => DappView } = {
  dappConnect: (x) => ({
    top: [h('div', null, 'This site asks to use your private wallet. It is not a Sotto site.')],
    mid: [
      x.seesAccount ? warn('caution', 'link-warning', null, LINK_WARNING) : null,
      h('ul', { class: 'kinds', 'data-testid': 'dapp-connect' },
        h('li', null, 'It can ask for payments and swaps. Each one opens a window here.'),
        h('li', null, 'It can ask for your private address. That opens a window too.'),
        h('li', null, x.seesAccount ? 'It does not see your private balances or payments.' : 'It does not see your balances, your public accounts or your history.')),
      hint('While connected, the site can tell whether the wallet is locked. Disconnect it any time in Sites.'),
    ],
  }),
  dappAddress: (x) => ({
    top: [h('div', null, 'This site asks for your private address, so it can pay you.'), h('div', { class: 'mono dapp-to', 'data-testid': 'dapp-address' }, x.address)],
    mid: [
      x.seesAccount ? warn('caution', 'link-warning', null, LINK_WARNING) : null,
      h('p', { class: 'muted' }, 'The address does not show your balance or payments. It is the same on every site, so sites that have it can tell that you are the same user.'),
    ],
  }),
  dappPayment: (x, loading) => ({
    danger: !!x.token.imitates, blocked: !!x.blocked,
    top: [
      label('You pay'), amount('dapp-amount', x.amount, x.token.symbol), pinnedToken(x.token),
      x.to.name ? h('div', { class: 'dapp-label' }, 'To ', h('b', { 'data-testid': 'dapp-name' }, x.to.name), ', now this address') : label('To'),
      h('div', { class: 'mono dapp-to', 'data-testid': 'dapp-recipient' }, x.to.address), feeRow(x.fee, loading),
    ].flat(),
    mid: [
      preparing(loading), cannot(x.blocked),
      ...repeats(x.repeat, 'payment'),
      tokenWarning(x.token),
      x.label ? h('div', { class: 'card inner' }, label('Text from this site (not checked by Sotto)'), h('bdi', { 'data-testid': 'dapp-label', style: 'word-break:break-word' }, x.label)) : null,
      ...feeNotes(x.fee), ...listedToken(x.token, 'Token'),
      hint('A payment cannot be taken back. It goes from your private balance to the address above.'),
    ],
  }),
  dappSwap: (x, loading) => ({
    danger: !!(x.tokenIn.imitates || x.tokenOut.imitates), blocked: !!x.blocked,
    top: [
      label('You pay'), amount('dapp-amount', x.pay ?? WAIT, x.tokenIn.symbol), pinnedToken(x.tokenIn),
      label('You get at least'), amount('dapp-at-least', x.atLeast ?? WAIT, x.tokenOut.symbol), pinnedToken(x.tokenOut), feeRow(x.fee, loading),
    ].flat(),
    mid: [
      preparing(loading), cannot(x.blocked), ...repeats(x.repeat, 'swap'), tokenWarning(x.tokenIn), tokenWarning(x.tokenOut),
      h('div', { class: 'list' },
        kv('You get (expected)', h('span', { style: 'word-break:break-all;text-align:right' }, `${x.expected ?? WAIT} ${x.tokenOut.symbol}`)), kv('Slippage', `${(x.slippageBps / 100).toFixed(2)} %`), kv('Swap fee', '0.3 % (included above)')),
      ...feeNotes(x.fee), ...listedToken(x.tokenIn, 'Token you pay'), ...listedToken(x.tokenOut, 'Token you get'),
      hint('From your private balance. The result stays in your private balance; the site does not get it.'),
    ],
  }),
}

/** title, network and site, then `top`; `mid` scrolls; `end` (checkbox, error, buttons) stays at the bottom */
export function dappFrame(o: { title: Child[]; network?: string; origin: string; top?: Child[]; mid: Child[]; end: Child[] }) {
  document.body.classList.add('dapp')
  return h('div', { class: 'dapp-win' },
    h('div', { class: 'dapp-top' },
      h('div', { class: 'row dapp-title' }, o.title, o.network ? h('bdi', { class: 'dapp-net', 'data-testid': 'dapp-network', title: 'Network' }, o.network) : null),
      siteLine(o.origin), o.top ?? []),
    h('div', { class: 'dapp-mid', tabindex: '0' }, o.mid),
    h('div', { class: 'dapp-end' }, o.end))
}
