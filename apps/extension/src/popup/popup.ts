/**
 * Popup UI (toolbar popup, onboarding tab and approval windows). No framework; every value that comes from a site
 * (origin, message, typed data, transaction) is rendered with textContent only, never as HTML.
 */
import { BRAND, logoDataUri } from '../brand'
import { PORT_UI, KEEPALIVE_MS } from '../shared/constants'
import { h, call, short, fmt, field, hint, errBox, errorBlock, setErr, action, type Child } from './dom'
import { renderPerpsPage } from './perps'
import { setIdleLine } from './stage'
import { humanText } from './humanize'
import { renderWallet } from './wallet'
import { iconsReady } from './ui'
import { DAPP_VIEWS, confirmGuard, dappFrame } from './dappWindow'
import { syncTheme } from './theme'

// ------------------------------------------------------------------ helpers

const app = document.getElementById('app')!
const route = () => location.hash.replace(/^#/, '')
const logo = (cls = 'logo') => h('img', { class: cls, alt: '', src: logoDataUri() })
/** logo, wordmark and tagline (onboarding, unlock) */
const hero = (big = false) => h('div', { class: 'hero' }, logo(big ? 'logo-xl' : 'logo-lg'), h('div', { class: 'wordmark' }, BRAND.name), h('p', { class: 'tagline' }, BRAND.texts.tagline))

function mount(...nodes: Child[]) {
  document.body.classList.remove('shell', 'subpage')
  app.replaceChildren(...(nodes.filter(Boolean) as Node[]))
}

document.title = BRAND.name
// the light theme's accent; the dark theme has its own lighter one (popup.css)
document.documentElement.style.setProperty('--brand-accent', BRAND.colors.accent)
document.documentElement.style.setProperty('--brand-accent-ink', BRAND.colors.accentInk)
syncTheme()
/** where this page runs: the toolbar popup (360 x 600), Chrome's side panel (sidepanel.html), a full tab, a window */
const inPanel = document.body.classList.contains('sidepanel')
if (route().startsWith('approve/')) document.body.classList.add('approval')
else if (route() === 'perps') document.body.classList.add('terminal')
else if (!inPanel && ['onboarding', 'home', 'swap', 'settings', 'perps-tab', 'onchain', 'orders', 'activity'].includes(route())) document.body.classList.add('wide')

// keeps the worker alive while this page is open (not the wallet unlocked: an open page is not use)
const keep = chrome.runtime.connect({ name: PORT_UI })
setInterval(() => keep.postMessage('ping'), KEEPALIVE_MS)
// the auto-lock window moves only with real input in a visible page (review-3 M-5), at most every 10 s
let lastInput = 0
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
  addEventListener(ev, (e) => {
    if (!e.isTrusted || document.visibilityState !== 'visible' || Date.now() - lastInput < 10_000) return
    lastInput = Date.now()
    void chrome.runtime.sendMessage({ ui: 'userActive' }).catch(() => {})
  }, { capture: true, passive: true })
}

// progress of the private operations goes to the form that started it (stage.ts); the rest lands here
const statusLine = h('div', { class: 'status', 'data-testid': 'progress' })
setIdleLine(statusLine)
chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === 'locked' && !route().startsWith('approve/')) void render()
})
/** "Step 1 of 3" above an onboarding heading */
const stepPill = (text: string) => h('div', { class: 'pill step' }, text)

// ------------------------------------------------------------------ router

async function render() {
  const r = route()
  if (r.startsWith('approve/')) return renderApproval(r.slice('approve/'.length))
  const [s] = await Promise.all([call('status'), iconsReady])
  if (!s.hasVault) return r === 'onboarding' ? renderWelcome() : renderOpenOnboarding()
  if (!s.unlocked) return renderUnlock(() => render(), s.ordersPaused)
  if (r === 'perps') return renderPerpsPage(app, s)
  const initial = r === 'swap' ? 'swap' : r === 'settings' ? 'settings' : r === 'perps-tab' ? 'perps' : r === 'onchain' ? 'onchain' : r === 'orders' ? 'orders' : r === 'activity' ? 'activity' : 'home'
  return renderWallet(app, s, () => void render(), initial)
}

// ------------------------------------------------------------------ onboarding

function renderOpenOnboarding() {
  const go = h('button', { class: 'primary full', onclick: () => { void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#onboarding') }); window.close() } }, 'Set up wallet')
  mount(h('div', { class: 'stack', style: 'padding-top:56px' }, hero(true),
    h('p', { class: 'lead', style: 'text-align:center' }, 'A privacy wallet for Elysium. Setup opens in a tab and takes about a minute.'), go))
}

function renderWelcome() {
  mount(
    hero(true),
    h('ul', { class: 'features' },
      h('li', null, h('div', null, h('b', null, 'A public account and a private balance'),
        'Your public account works like any wallet. "Shield" moves tokens into a shared vault: your private balance, which only this wallet can read.')),
      h('li', null, h('div', null, h('b', null, 'Send, swap and trade privately'),
        'From the private balance you send, swap and fund Hyperliquid perps without your public address.')),
      h('li', null, h('div', null, h('b', null, 'Checked before you sign'), 'Phishing lists, drainer patterns and plain-language transaction checks.')),
    ),
    h('div', { class: 'stack', style: 'margin-top:18px' },
      h('button', { class: 'primary full', 'data-testid': 'create', onclick: () => void renderCreate() }, 'Create a new wallet'),
      h('button', { class: 'full', 'data-testid': 'import', onclick: () => renderImport() }, 'Import a seed phrase'),
    ),
    h('p', { class: 'fineprint' }, 'No account, no email. Your keys stay in this browser, and one seed phrase restores everything, public and private.'),
  )
}

async function renderCreate() {
  const words: string = await call('generate')
  const list = words.split(' ')
  const ok = h('input', { type: 'checkbox' }) as HTMLInputElement
  const next = h('button', { class: 'primary full', disabled: true, onclick: () => renderConfirm(list) }, 'Next') as HTMLButtonElement
  ok.onchange = () => { next.disabled = !ok.checked }
  mount(
    stepPill('Step 1 of 3'),
    h('h1', null, 'Your seed phrase'),
    hint('These 12 words are the only backup of this wallet: your public accounts and your private balance. If this browser is lost, they restore everything. We cannot recover them for you.'),
    h('div', { class: 'verdict caution' },
      h('strong', null, 'Write these 12 words on paper, in order.'),
      'Anyone who has them controls all your funds, public and private. Never type them into a website or share them. ',
      'There is no copy button on purpose: other apps can read the clipboard.'),
    h('div', { class: 'words', 'data-testid': 'words' }, list.map((w, i) => h('div', null, h('span', null, i + 1), w))),
    h('label', { class: 'check' }, ok, 'I wrote the words down and stored them safely'),
    next,
  )
}

function renderConfirm(list: string[]) {
  const a = Math.floor(Math.random() * 6)
  const b = 6 + Math.floor(Math.random() * 6)
  const ia = h('input', { autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  const ib = h('input', { autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement
  const box = errBox()
  const btn = h('button', { class: 'primary full' }, 'Continue') as HTMLButtonElement
  btn.onclick = () => {
    if (ia.value.trim().toLowerCase() !== list[a] || ib.value.trim().toLowerCase() !== list[b]) return setErr(box, new Error('The words do not match. Check your paper copy.'))
    renderPassword(list.join(' '), 'Step 3 of 3')
  }
  mount(stepPill('Step 2 of 3'), h('h1', null, 'Check your copy'), hint('Type two words from your paper, so you know the copy is right.'),
    field(`Word #${a + 1}`, ia), field(`Word #${b + 1}`, ib), box, btn,
    h('button', { class: 'link', onclick: () => renderWelcome() }, 'Start over'))
}

function renderImport() {
  const ta = h('textarea', { 'data-testid': 'mnemonic', autocomplete: 'off', spellcheck: 'false', placeholder: '12 or 24 words separated by spaces' }) as HTMLTextAreaElement
  const box = errBox()
  const btn = h('button', { class: 'primary full' }, 'Continue') as HTMLButtonElement
  btn.onclick = () => {
    const words = ta.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (![12, 15, 18, 21, 24].includes(words.length)) return setErr(box, new Error(`That is ${words.length} word${words.length === 1 ? '' : 's'}. A seed phrase has 12, 15, 18, 21 or 24 words.`))
    ta.value = ''
    renderPassword(words.join(' '), 'Step 2 of 2')
  }
  mount(stepPill('Step 1 of 2'), h('h1', null, 'Import a seed phrase'),
    hint('Restores the public accounts and the private balance of an existing wallet (the private balance shows up after the first sync).'),
    h('p', { class: 'muted' }, 'Only type your phrase here, never on a website.'), ta, box, btn,
    h('button', { class: 'link', onclick: () => renderWelcome() }, 'Back'))
}

function renderPassword(mnemonic: string, step: string) {
  const p1 = h('input', { type: 'password', 'data-testid': 'password', autocomplete: 'new-password' }) as HTMLInputElement
  const p2 = h('input', { type: 'password', 'data-testid': 'password2', autocomplete: 'new-password' }) as HTMLInputElement
  const box = errBox()
  const btn = h('button', { class: 'primary full', 'data-testid': 'finish' }, 'Create wallet') as HTMLButtonElement
  btn.onclick = action(btn, box, async () => {
    if (p1.value.length < 8) throw new Error('Use at least 8 characters.')
    if (p1.value !== p2.value) throw new Error('The two passwords do not match.')
    await call('create', { mnemonic, password: p1.value })
    renderReady()
  }, 'Encrypting…')
  mount(stepPill(step), h('h1', null, 'Set a password'),
    hint('It unlocks the wallet in this browser and encrypts the seed phrase on this device. It cannot restore the wallet anywhere else: only the seed phrase can.'),
    field('Password (at least 8 characters)', p1), field('Repeat password', p2), box, btn)
}

/** after setup: where things are and how the first shield works */
function renderReady() {
  mount(h('div', { class: 'hero', 'data-testid': 'ready' }, logo('logo-xl'), h('h1', null, 'Wallet ready'),
    h('p', { class: 'lead' }, `Open ${BRAND.name} from the toolbar. Pin it with the puzzle icon so it is one click away.`)),
  h('h2', null, 'Your first private transaction'),
  h('ul', { class: 'features' },
    h('li', null, h('div', null, h('b', null, 'Fund your public account'), 'Send HYPE or tokens to its 0x address (Public tab). Keep a little HYPE for network fees.')),
    h('li', null, h('div', null, h('b', null, 'Shield'), 'Private tab, then Shield. The deposit itself is public; what you do afterwards from the private balance does not use your public address.')),
    h('li', null, h('div', null, h('b', null, 'Use the private balance'), 'Send, swap, trade or fund perps from it. Each private transaction takes a few seconds to prove.')),
  ))
}

// ------------------------------------------------------------------ unlock

function unlockForm(onDone: () => void, note?: string) {
  const pw = h('input', { type: 'password', 'data-testid': 'unlock-password', autocomplete: 'current-password', autofocus: true, placeholder: 'Password' }) as HTMLInputElement
  const box = errBox()
  const btn = h('button', { class: 'primary full', 'data-testid': 'unlock' }, 'Unlock') as HTMLButtonElement
  const go = action(btn, box, async () => {
    await call('unlock', { password: pw.value })
    pw.value = ''
    onDone()
  }, 'Unlocking…')
  btn.onclick = go
  pw.onkeydown = (e) => { if (e.key === 'Enter') void go() }
  return h('div', { class: 'stack' }, note ? h('p', { class: 'muted' }, note) : null, pw, box, btn)
}

function renderUnlock(onDone: () => void, ordersPaused = 0) {
  mount(
    h('div', { style: 'padding-top:44px' }, hero()),
    h('div', { class: 'card' }, unlockForm(onDone, 'The wallet is locked. Enter your password to open it.')),
    // client-side orders need the wallet's keys: they wait while it is locked
    ordersPaused > 0 ? h('p', { class: 'note public small', 'data-testid': 'orders-paused' }, h('span', null,
      `${ordersPaused} order${ordersPaused === 1 ? ' is' : 's are'} paused until you unlock: orders run only while the wallet is unlocked.`)) : null,
    h('div', { style: 'text-align:center' }, h('button', { class: 'link', onclick: () => renderForgot() }, 'Forgot password?')),
  )
}

function renderForgot() {
  const inp = h('input', { placeholder: 'type ERASE' }) as HTMLInputElement
  const box = errBox()
  const btn = h('button', { class: 'danger full' }, 'Erase this wallet') as HTMLButtonElement
  btn.onclick = action(btn, box, async () => {
    if (inp.value !== 'ERASE') throw new Error('Type ERASE (in capitals) to confirm.')
    await call('erase', { confirm: 'ERASE' })
    void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#onboarding') })
    window.close()
  })
  mount(h('h1', null, 'Forgot password'), h('p', null, 'The password cannot be recovered. Erase the wallet from this browser, then import your seed phrase again with a new password. Your private balance comes back with the phrase.'),
    h('div', { class: 'verdict danger' }, 'Without the seed phrase your funds are lost. Make sure you have it before erasing.'), inp, box, btn,
    h('button', { class: 'link', onclick: () => void render() }, 'Back'))
}

// ------------------------------------------------------------------ approvals

const KIND_TITLE: Record<string, string> = {
  unlock: 'Unlock request', connect: 'Connect request', personalSign: 'Signature request', typedData: 'Signature request',
  transaction: 'Transaction request', addChain: 'Add network',
  sottoConnect: 'Sotto Connect', sottoSession: 'Start trading session', sottoAction: 'Confirm trade',
  dappConnect: 'Connect request', dappAddress: 'Address request', dappPayment: 'Payment request', dappSwap: 'Swap request',
}
const APPROVE_LABEL: Record<string, string> = {
  connect: 'Connect', transaction: 'Confirm', addChain: 'Add network', sottoConnect: 'Connect', sottoSession: 'Start session', sottoAction: 'Confirm',
  dappConnect: 'Connect', dappAddress: 'Share address', dappPayment: 'Pay', dappSwap: 'Swap',
}
const SESSION_KIND_TEXT: Record<string, string> = {
  swap: 'Swaps from your private balance',
  ticket: 'Instant token buys and sells (proofs prepared in advance)',
  perps: "Perps: fund this session's Hyperliquid account, place, cancel and close orders",
}
const usdText = (n: number) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const kvRow = (k: string, v: Child) => h('div', null, h('span', { class: 'muted' }, k), typeof v === 'string' ? h('span', null, v) : v)

function verdictBox(title: string, r: { verdict: string; findings: { level: string; code: string; message: string }[] } | null | undefined) {
  if (!r) return null
  const label = r.verdict === 'danger' ? 'Danger' : r.verdict === 'caution' ? 'Caution' : 'Looks safe'
  return h('div', { class: `verdict ${r.verdict}`, 'data-testid': 'verdict', 'data-verdict': r.verdict },
    h('strong', null, `${title}: ${label}`),
    r.findings.map((f) => h('div', { class: 'finding', 'data-code': f.code }, h('span', { class: `dot ${f.level}` }), h('span', null, f.message))))
}

/** `whole`: the window is already there, without the part that the wallet still works out */
async function renderApproval(id: string, whole = false) {
  if (!whole) mount(h('p', { class: 'muted loading' }, 'Checking the request…'))
  let a: any
  try {
    a = await call('approvalGet', { id, whole })
  } catch (e) {
    mount(h('h1', null, 'Request closed'), h('p', { class: 'muted' }, humanText(e)), h('button', { class: 'full', onclick: () => window.close() }, 'Close'))
    return
  }
  const host = new URL(a.origin).host
  const isDapp = String(a.kind).startsWith('dapp')
  const title = [logo(), h('span', { class: 'muted' }, KIND_TITLE[a.kind] ?? a.kind)]
  const header = [
    h('div', { class: 'row' }, title),
    h('div', { class: 'card' }, h('div', { class: 'muted' }, 'From'), h('div', { class: 'origin', 'data-testid': 'origin' }, host), h('div', { class: 'mono muted' }, a.origin)),
    verdictBox('Site check', a.report?.domain),
  ]
  const reject = h('button', { 'data-testid': 'reject', onclick: async () => { await call('approvalReject', { id }).catch(() => {}); window.close() } }, 'Reject')

  // locked: unlock first, then show the actual request
  if (!a.accounts) {
    const form = (text: string) => h('div', { class: 'card' }, unlockForm(() => {
      if (a.kind === 'unlock') window.close() // the worker resolves "unlock" requests by itself
      else void renderApproval(id)
    }, text))
    if (isDapp || !a.official) mount(dappFrame({ title, origin: a.origin, mid: [form('This site wants to use your wallet. Unlock to continue.'), verdictBox('Site check', a.report?.domain)], end: [h('div', { class: 'actions' }, reject)] }))
    else mount(...header, form(`${host} wants to use your wallet. Unlock to continue.`), h('div', { class: 'actions' }, reject))
    return
  }
  if (a.kind === 'unlock') {
    window.close()
    return
  }

  if (isDapp) return renderDapp(a, title, reject)

  const body: Child[] = []
  let risk: any = null
  let hardBlock = false
  const resolveArgs: () => unknown = () => ({ id })
  let getArgs = resolveArgs
  const acct = (addr: string) => {
    const x = a.accounts.find((y: any) => y.address === addr)
    return h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Account'), h('div', null, x ? `${x.name} · ` : '', h('span', { class: 'mono' }, addr)))
  }

  switch (a.kind) {
    case 'connect': {
      const boxes = a.accounts.map((x: any) => {
        const cb = h('input', { type: 'checkbox', value: x.address, checked: x.index === a.selected }) as HTMLInputElement
        return { cb, el: h('label', { class: 'check' }, cb, `${x.name} · ${short(x.address)}`) }
      })
      body.push(h('div', { class: 'card' }, h('div', { class: 'muted' }, 'Public accounts this site will see'), boxes.map((b: any) => b.el)),
        h('p', { class: 'muted' }, `The site will see these addresses and their public activity on ${a.chain?.name ?? 'this network'}. It will not see your private balance or your other accounts.`),
        a.privateSite ? h('div', { class: 'verdict caution', 'data-testid': 'link-warning' }, h('strong', null, 'This site uses your private wallet'), 'If you also show it a public account, it can link that account to your private address and payments.') : null)
      getArgs = () => ({ id, accounts: boxes.filter((b: any) => b.cb.checked).map((b: any) => b.cb.value) })
      break
    }
    case 'personalSign': {
      const m = a.report?.message
      risk = m
      hardBlock = !!m?.findings.some((f: any) => f.code === 'PRIVATE_KEY_MESSAGE')
      body.push(acct(a.payload.address), h('div', { class: 'card' }, h('div', { class: 'muted' }, m?.text === null ? 'Raw data (not readable text)' : 'Message'),
        h('pre', { 'data-testid': 'message' }, m?.text ?? a.payload.data)), verdictBox('Message check', m))
      break
    }
    case 'typedData': {
      const td = a.payload.typedData
      risk = a.report?.typed
      body.push(acct(a.payload.address),
        h('div', { class: 'card' },
          h('div', { class: 'muted' }, 'Type'), h('div', null, td.primaryType),
          h('div', { class: 'muted', style: 'margin-top:6px' }, 'App (domain)'), h('div', null, `${td.domain.name ?? '—'} · chain ${td.domain.chainId ?? '—'}`),
          td.domain.verifyingContract ? h('div', { class: 'mono' }, td.domain.verifyingContract) : null,
          h('div', { class: 'muted', style: 'margin-top:6px' }, 'Message'), h('pre', null, JSON.stringify(td.message, null, 2))),
        verdictBox('Signature check', risk))
      break
    }
    case 'transaction': {
      const tx = a.payload.tx
      const r = a.report?.tx
      risk = r
      const cur = a.chain?.currency ?? { symbol: 'HYPE', decimals: 18 }
      body.push(acct(tx.from),
        h('div', { class: 'card' },
          h('div', { class: 'list' },
            h('div', null, h('span', { class: 'muted' }, 'To'), h('span', { class: 'mono' }, tx.to ?? 'new contract')),
            h('div', null, h('span', { class: 'muted' }, 'Value'), h('span', { 'data-testid': 'tx-value' }, `${fmt(tx.value ? BigInt(tx.value) : 0n, cur.decimals, 8)} ${cur.symbol}`)),
            h('div', null, h('span', { class: 'muted' }, 'Function'), h('span', null, r?.function ?? (tx.data && tx.data !== '0x' ? r?.selector ?? 'unknown' : 'plain transfer'))),
            h('div', null, h('span', { class: 'muted' }, 'Network'), h('span', null, a.chain?.name ?? '?')),
            r?.token?.symbol ? h('div', null, h('span', { class: 'muted' }, 'Token'), h('span', null, r.token.symbol)) : null,
            h('div', null, h('span', { class: 'muted' }, 'Simulation'), h('span', null, r?.simulation ? (r.simulation.ok ? 'succeeds' : 'FAILS') : 'not run'))),
          tx.data && tx.data !== '0x' ? h('details', null, h('summary', { class: 'muted' }, 'Data'), h('pre', null, tx.data)) : null),
        verdictBox('Transaction check', r))
      break
    }
    case 'sottoConnect': {
      const x = a.payload
      const share = h('input', { type: 'checkbox', 'data-testid': 'share-balances' }) as HTMLInputElement // default off
      body.push(
        h('div', { class: 'card' },
          h('div', null, x.reconnect ? 'The Sotto site asks to see your private balance.' : 'The Sotto site asks to use your private wallet.'),
          hint('Each trade still needs your approval here, unless you start a trading session.'),
          h('div', { class: 'list', style: 'margin-top:6px' },
            kvRow('Public account', h('span', { class: 'mono' }, short(x.publicAddress))), kvRow('Network', x.network))),
        h('label', { class: 'check' }, share, 'Show my private balance on this site'),
        h('p', { class: 'muted' }, 'Off: the site can still ask you to approve trades, but your private balance and perps account are not shown to it. You can change this any time in Sites.'))
      getArgs = () => ({ id, balancesShared: share.checked })
      break
    }
    case 'sottoSession': {
      const x = a.payload
      const ends = new Date(Date.now() + x.ttlSec * 1000)
      const dur = x.ttlSec >= 3600 ? `${Math.floor(x.ttlSec / 3600)} h ${Math.round((x.ttlSec % 3600) / 60)} min` : `${Math.round(x.ttlSec / 60)} min`
      body.push(
        h('div', { class: 'card' },
          h('div', { class: 'muted' }, 'Allowed without asking'),
          h('ul', { class: 'kinds', 'data-testid': 'session-kinds' }, x.kinds.map((k: string) => h('li', null, SESSION_KIND_TEXT[k] ?? k))),
          h('div', { class: 'list', style: 'margin-top:6px' },
            kvRow('Spend limit', h('b', { 'data-testid': 'session-cap' }, usdText(x.maxSpendUsd))),
            kvRow('Ends', h('span', { 'data-testid': 'session-ends' }, `${ends.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (in ${dur})`)),
            kvRow('Network', x.network))),
        h('p', { class: 'muted' }, 'During the session the site trades from your private balance without a window per trade, up to the spend limit (USD value at quote time; sells back to HYPE do not count). The wallet still checks every fee and route.'),
        hint('It ends at the time above, when you lock the wallet or step away, or in Sites.'))
      break
    }
    case 'sottoAction': {
      const x = a.payload
      body.push(
        h('div', { class: 'card' },
          h('h2', { 'data-testid': 'action-title' }, x.title),
          h('div', { class: 'list', 'data-testid': 'action-rows' }, (x.rows as [string, string][]).map(([k, v]) => kvRow(k, v)), kvRow('Network', x.network))),
        x.note ? h('p', { class: 'muted' }, x.note) : null)
      break
    }
    case 'addChain': {
      const n = a.payload.network
      risk = a.report?.chain ? { verdict: 'caution', findings: a.report.chain.findings } : null
      body.push(h('div', { class: 'card list' },
        h('div', null, h('span', { class: 'muted' }, 'Name'), h('span', null, n.name)),
        h('div', null, h('span', { class: 'muted' }, 'Chain ID'), h('span', null, n.chainId)),
        h('div', null, h('span', { class: 'muted' }, 'RPC'), h('span', { class: 'mono' }, n.rpcUrl)),
        h('div', null, h('span', { class: 'muted' }, 'Currency'), h('span', null, n.currency.symbol)),
        n.explorer ? h('div', null, h('span', { class: 'muted' }, 'Explorer'), h('span', { class: 'mono' }, n.explorer)) : null),
        verdictBox('Network check', risk))
      break
    }
  }

  const danger = a.report?.domain?.verdict === 'danger' || risk?.verdict === 'danger'
  const box = errBox()
  const label = danger ? 'Approve anyway' : APPROVE_LABEL[a.kind] ?? 'Sign'
  const approve = h('button', { class: 'primary', 'data-testid': 'approve' }, label) as HTMLButtonElement
  approve.onclick = action(approve, box, async () => {
    await call('approvalResolve', getArgs())
    window.close()
  }, 'Approving…')
  let ack: HTMLElement | null = null
  if (danger && !hardBlock) {
    approve.disabled = true
    const cb = h('input', { type: 'checkbox', 'data-testid': 'ack' }) as HTMLInputElement
    cb.onchange = () => { approve.disabled = !cb.checked }
    ack = h('label', { class: 'check' }, cb, 'I understand the risk and want to continue')
  }
  mount(...header, ...body, ack, box,
    h('div', { class: 'actions' }, reject, hardBlock ? h('span', { class: 'err', style: 'flex:2' }, 'Blocked for your safety: this signature would give away your private balance.') : approve))
}

/** a third-party site's request (dappWindow.ts): fixed layout, and a click guard on the confirm button */
function renderDapp(a: any, title: Child[], reject: HTMLElement) {
  const view = DAPP_VIEWS[a.kind as keyof typeof DAPP_VIEWS](a.payload, !!a.loading)
  const danger = a.report?.domain?.verdict === 'danger' || !!view.danger
  const site = verdictBox('Site check', a.report?.domain)
  const siteDanger = a.report?.domain?.verdict === 'danger'
  const box = errBox()
  const end: Child[] = []
  if (view.blocked) end.push(h('div', { class: 'actions' }, reject, h('span', { class: 'err', style: 'flex:2' }, 'Reject this request to close it.')))
  else if (a.loading) {
    // no guard, no checkbox yet: the second of quiet starts when every number is there
    end.push(h('div', { class: 'actions' }, reject, h('button', { class: 'primary', 'data-testid': 'approve', disabled: true }, APPROVE_LABEL[a.kind])))
    void renderApproval(a.id, true)
  } else {
    const approve = h('button', { class: 'primary', 'data-testid': 'approve', disabled: true }, danger ? 'Approve anyway' : APPROVE_LABEL[a.kind]) as HTMLButtonElement
    let acked = !danger
    let busy = false
    const update = () => { approve.disabled = busy || !acked || !guard?.ready() }
    let guard: ReturnType<typeof confirmGuard> | undefined
    const run = action(approve, box, async () => {
      await call('approvalResolve', { id: a.id })
      window.close()
    }, 'Approving…')
    approve.onclick = async () => {
      if (busy || !acked || !guard?.ready()) return
      busy = true
      await run()
      busy = false
      update()
    }
    if (danger) {
      const cb = h('input', { type: 'checkbox', 'data-testid': 'ack' }) as HTMLInputElement
      cb.onchange = () => { acked = cb.checked; guard?.restart() }
      end.push(h('label', { class: 'check' }, cb, 'I understand the risk and want to continue'))
    }
    end.push(box, h('div', { class: 'actions' }, reject, approve))
    guard = confirmGuard(update)
  }
  mount(dappFrame({ title, network: a.payload.network, origin: a.origin, top: view.top, mid: siteDanger ? [site, ...view.mid] : [...view.mid, site], end }))
}

void render().catch((e) => mount(h('div', { style: 'padding-top:44px' }, hero()), h('h2', null, 'The wallet could not start'), errorBlock(e, () => location.reload())))
