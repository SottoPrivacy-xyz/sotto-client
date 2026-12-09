/**
 * Send, Receive and Make private (shield) as full pages. Private sends go to a sotto1… address (or a sotto: payment
 * link) or an @name; a 0x
 * recipient from the private balance is a withdrawal (public on arrival, rounded amount, optional gas drop).
 */
import { getAddress, isAddress } from 'viem'
import { h, call, errBox, action } from './dom'
import { icon, tokenAvatar, usd, amount, pageHead, segmented, overlay, shortAddr, copyButton } from './ui'
import { stageBox, PRIVATE_STEPS, SHIELD_STEPS } from './stage'
import { preparedSlot, submitOr, timed, validAmount, untilIncluded } from './speed'
import type { Ctx } from './wallet'
import { maxPublic } from './max'
import { WHYPE_ARRIVES, isPrivateHype } from './whype'
import { qrSvgPath } from '@sotto/wallet-core/qr'
import { withdrawWarnings, wavesHint, wavesHintText } from '@sotto/wallet-core/privacyHints'
import { orderCreatePage } from './orders'
import { contactsField, contactsPage } from './contacts'

/** a private recipient: a sotto1… address, a sotto: payment link (address + key) or an @name */
const isPrivateTo = (v: string) => v.startsWith('sotto1') || v.startsWith('sotto:') || v.startsWith('@')
/** the address form from before the post-quantum keys (no key hash): refused with a clear message */
const OLD_PRIVATE = /^sotto1[0-9a-f]{128}$/i
const OLD_PRIVATE_MSG = 'Old Sotto address format: ask the recipient for their current address (198 characters, starting with sotto1).'

/** a QR code as inline SVG (no innerHTML: the popup CSP and dom.ts rules) */
function qrSvg(text: string, px = 168): SVGSVGElement {
  const { size, d } = qrSvgPath(text)
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`)
  svg.setAttribute('width', String(px))
  svg.setAttribute('height', String(px))
  svg.setAttribute('shape-rendering', 'crispEdges')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', 'QR code of your private address')
  const bg = document.createElementNS(NS, 'rect')
  bg.setAttribute('width', String(size))
  bg.setAttribute('height', String(size))
  bg.setAttribute('fill', '#fff')
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', d)
  path.setAttribute('fill', '#000')
  svg.append(bg, path)
  return svg
}

type Side = 'private' | 'public'

/**
 * The tokens with a balance on that side. `unread`: the private balance could not be read (no reading yet, or the
 * sync failed: indexer / RPC hiccup, worker just restarted), so an empty list means "not known yet", not "nothing".
 */
export async function holdings(side: Side): Promise<{ list: any[]; unread: boolean }> {
  let p = await call('portfolio', { sync: false })
  // no private reading yet (fresh profile, restarted worker): read it instead of offering nothing to send
  if (side === 'private' && p.private?.ok && (p.private.syncing || !p.private.syncedAt || p.private.error)) p = await call('portfolio', { sync: true })
  const list = (p.rows as any[])
    .map((r) => ({ token: r.token, symbol: r.symbol, decimals: r.decimals, balance: BigInt(side === 'private' ? r.private : r.public), priceUsd: r.priceUsd }))
    .filter((r) => r.balance > 0n)
  return { list, unread: side === 'private' && !!p.private?.ok && (!p.private.syncedAt || !!p.private.error) }
}

/** waits between attempts to read the private balance when it could not be read at open; then only on focus */
export const HOLDINGS_RETRY_MS = [1000, 2000, 4000, 8000, 15000, 30000]

/**
 * Loads the token list for `side` into the token field; when the private balance cannot be read, shows "Reading…"
 * (never "Nothing to send") and tries again with backoff and whenever the popup gets focus, until it is read or the
 * page is left (the field is no longer in the document).
 */
function holdingsLoader(tf: ReturnType<typeof tokenField>, side: () => Side) {
  let seq = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let unread = false
  let busy = false
  const run = async (my: number) => {
    busy = true
    const s = side()
    const r = await holdings(s).catch(() => ({ list: [] as any[], unread: s === 'private' }))
    busy = false
    if (my !== seq) return
    unread = r.unread && !r.list.length
    if (unread) tf.reading()
    else tf.set(r.list)
    clearTimeout(timer)
    if (unread && attempt < HOLDINGS_RETRY_MS.length) {
      timer = setTimeout(() => { if (tf.el.isConnected && my === seq) { attempt++; void run(my) } }, HOLDINGS_RETRY_MS[attempt])
    }
  }
  const again = () => {
    if (!tf.el.isConnected) { window.removeEventListener('focus', again); document.removeEventListener('visibilitychange', onVis); return }
    if (unread && !busy) void run(seq)
  }
  const onVis = () => { if (document.visibilityState === 'visible') again() }
  window.addEventListener('focus', again)
  document.addEventListener('visibilitychange', onVis)
  /** a fresh load (page open, side switched, after a send): restarts the backoff */
  return () => { clearTimeout(timer); attempt = 0; unread = false; void run(++seq) }
}

function tokenField(onPick: (t: any) => void) {
  const btn = h('button', { class: 'token-field', 'data-testid': 'token-field' }) as HTMLButtonElement
  let list: any[] = []
  const draw = (t: any | null) => btn.replaceChildren(...(t
    ? [tokenAvatar(t.symbol, 28), h('span', { class: 'tf-main' }, h('b', null, t.symbol), h('span', { class: 'muted' }, `Balance ${amount(t.balance, t.decimals)}`))]
    : [h('span', { class: 'muted' }, 'Nothing to send here yet')]), icon('down', 16))
  btn.onclick = () => {
    if (!list.length) return
    const close = overlay(h('div', { class: 'sheet-box' }, h('div', { class: 'sheet-head' }, h('b', null, 'Token'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
      h('div', { class: 'picker-list' }, ...list.map((t) => h('button', { class: 'pick-row', onclick: () => { close(); draw(t); onPick(t) } },
        tokenAvatar(t.symbol), h('span', { class: 'pick-main' }, h('b', null, t.symbol)), h('span', { class: 'pick-right' }, amount(t.balance, t.decimals)))))))
  }
  return {
    el: btn,
    set(l: any[]) { btn.removeAttribute('data-reading'); list = l; draw(l[0] ?? null); onPick(l[0] ?? null) },
    /** the private balance could not be read yet: say so (it is being read again), never "nothing to send" */
    reading() {
      list = []
      btn.setAttribute('data-reading', '1')
      btn.replaceChildren(h('span', { class: 'muted' }, 'Reading your private balance…'), icon('refresh', 16))
      onPick(null)
    },
  }
}

export function sendPage(ctx: Ctx) {
  ctx.page((back) => {
    let side: Side = 'private'
    let tok: any = null
    const to = h('input', { placeholder: 'sotto1… address, @name or 0x… address', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'send-to' }) as HTMLInputElement
    const amt = h('input', { class: 'amount-input sm', inputmode: 'decimal', placeholder: '0', 'data-testid': 'send-amount' }) as HTMLInputElement
    const usdLine = h('span', { class: 'muted' })
    const kind = h('div', { class: 'kindline', 'data-testid': 'send-kind' })
    // contacts: pick a recipient, see the name of a saved one, save a new one after the send
    const book = contactsField(to, { kinds: () => (side === 'private' ? ['private', 'public'] : ['public']), manage: () => contactsPage(ctx, () => sendPage(ctx)) })
    // a withdrawal's public amount is rounded (privacy audit #3): shown, with its warnings, before anything is signed
    const preview = h('div', { class: 'preview', 'data-testid': 'unshield-preview' })
    /**
     * the preview on screen, tagged with what it was made for (review-3 L-8): token, recipient and typed amount. Every
     * edit (token, Max, recipient, amount, side) clears it and asks again; a late answer for an older form is dropped;
     * the click sends only a preview that matches the form, and the worker checks its id, token and amount again
     */
    let previewed: { amount: string; rounded: boolean; previewId: string; token: string; to: string; typed: string } | null = null
    let previewSeq = 0
    let pt: ReturnType<typeof setTimeout> | undefined
    /** "withdraw in waves" for a large amount or one that pairs with a deposit: opens the order form prefilled */
    const wavesBlock = (t: any, a: string, warnings: any[] | undefined) => {
      const why = wavesHint({ usd: t.priceUsd ? Number(a) * t.priceUsd : null, warnings })
      if (!why) return []
      return [h('div', { class: 'waves-hint', 'data-testid': `waves-hint-${why}` },
        h('span', null, wavesHintText(why)),
        h('button', { class: 'chip', 'data-testid': 'waves-open', onclick: () => orderCreatePage(ctx, { kind: 'withdraw-waves', token: { address: t.token, symbol: t.symbol, decimals: t.decimals }, amount: a }) }, 'Withdraw in waves'))]
    }
    const showPreview = () => {
      clearTimeout(pt)
      const my = ++previewSeq
      previewed = null
      preview.replaceChildren()
      const v = to.value.trim()
      const a = amt.value.trim()
      const t = tok
      if (side !== 'private' || !isAddress(v) || !t || !(Number(a) > 0)) return
      pt = setTimeout(async () => {
        try {
          const p = await call('exitPreview', { token: t.token, amount: a, decimals: t.decimals, kind: 'withdraw', to: v })
          if (my !== previewSeq) return // the form changed meanwhile
          previewed = { amount: amount(BigInt(p.amount), t.decimals, t.decimals).replace(/,/g, ''), rounded: p.rounded, previewId: p.previewId, token: t.token, to: v.toLowerCase(), typed: a }
          preview.replaceChildren(h('div', { class: 'muted' }, p.rounded
            ? `Withdraws ${previewed.amount} ${t.symbol} to ${v}: rounded so the public amount does not repeat an exact one. The rest stays private.`
            : `Withdraws ${previewed.amount} ${t.symbol} to ${v}.`),
            ...withdrawWarnings<any>(p.warnings, { ownAddressShown: ctx.s.accounts.some((x: any) => x.address === getAddress(v)) })
              .map((w: any) => h('div', { class: `warnline${w.level === 'danger' ? ' danger' : w.level === 'info' ? ' info' : ''}`, 'data-testid': `exit-warning-${w.code}` }, icon('alert', 14), h('span', null, w.message))),
            ...wavesBlock(t, a, p.warnings))
        } catch {}
      }, 300)
    }
    const gas = h('input', { type: 'checkbox', checked: true, 'data-testid': 'unshield-gasdrop' }) as HTMLInputElement
    // the gas drop: what it delivers and what it adds to the fee, from the relayer's public fee table (same for all)
    const gasInfo = h('span', { class: 'gasdrop-info', 'data-testid': 'gasdrop-info' })
    const gasRow = h('label', { class: 'check', hidden: true }, gas,
      h('span', null,
        h('span', null, 'New, empty address: the relayer also sends it HYPE for gas, enough for one later Make private. Untick for an exchange or an address that already has HYPE.'),
        gasInfo))
    let dropFor = ''
    const showDrop = () => {
      const t = tok
      if (!t || gasRow.hidden || dropFor === t.token) return
      dropFor = t.token
      gasInfo.textContent = ''
      void call('gasDropQuote', { token: t.token }).then((q: { drop: string; withDrop: string; without: string }) => {
        if (tok !== t) return
        const d = BigInt(q.drop)
        gasInfo.textContent = (d > 0n ? `Gas drop ${amount(d, 18, 6)} HYPE · ` : '')
          + `fee ${amount(BigInt(q.withDrop), t.decimals, 6)} ${t.symbol} with it, ${amount(BigInt(q.without), t.decimals, 6)} without`
      }).catch(() => { if (tok === t) dropFor = '' })
    }
    const whypeNote = h('div', { class: 'note small', hidden: true, 'data-testid': 'whype-note' }, icon('info', 14), h('span', null, WHYPE_ARRIVES))
    const box = errBox()
    const done = h('div', { class: 'ok', 'data-testid': 'send-done' })
    const stage = stageBox(PRIVATE_STEPS)
    const btn = h('button', { class: 'primary full', 'data-testid': 'send' }, 'Send') as HTMLButtonElement
    const tf = tokenField((t) => { tok = t; classify(); showPreview(); edit() })
    /** Max leaves the fee: the relayer's on the private side (it is taken from the same balance), the network's for HYPE */
    let maxed = '' // what Max put in: the gas-drop box changes the fee, so it is worked out again
    let maxSeq = 0
    const fillMax = async () => {
      const t = tok
      if (!t) return
      const my = ++maxSeq
      const s = side
      const v = to.value.trim()
      const before = amt.value
      let n: bigint = t.balance
      if (s === 'public') n = maxPublic(t, 'send')
      else {
        const feeKind = isPrivateTo(v) ? 'transfer' : gas.checked ? 'withdraw_gas' : 'withdraw'
        const most = await call('maxPrivate', { token: t.token, kind: feeKind }).catch(() => null)
        if (most !== null) n = BigInt(most)
      }
      if (my !== maxSeq || tok !== t || side !== s || amt.value !== before) return // the form changed meanwhile
      amt.value = maxed = amount(n, t.decimals, t.decimals).replace(/,/g, '')
      classify()
      if (n === 0n) usdLine.textContent = 'This balance does not cover the fee.'
      showPreview()
      edit()
    }
    const max = h('button', { class: 'chip', 'data-testid': 'send-max', onclick: () => void fillMax() }, 'Max')

    const classify = () => {
      const v = to.value.trim()
      usdLine.textContent = tok?.priceUsd && Number(amt.value) > 0 ? usd(Number(amt.value) * tok.priceUsd) : ''
      gasRow.hidden = true
      whypeNote.hidden = true
      if (!v) { kind.replaceChildren(); btn.textContent = 'Send'; return }
      if (OLD_PRIVATE.test(v)) {
        kind.className = 'kindline bad'
        kind.replaceChildren(icon('alert', 16), h('span', null, OLD_PRIVATE_MSG))
        return
      }
      if (side === 'private' && isPrivateTo(v)) {
        kind.className = 'kindline private'
        kind.replaceChildren(icon('shieldCheck', 16), h('span', null, 'Private transfer: the recipient and the amount are not public.'))
        btn.textContent = 'Send privately'
      } else if (isAddress(v)) {
        const own = ctx.s.accounts.some((a: any) => a.address === getAddress(v))
        kind.className = 'kindline public'
        kind.replaceChildren(icon('info', 16), h('span', null, side === 'private'
          ? own ? 'To one of your own public accounts: this links it to your private balance. A fresh address is more private.' : 'Withdrawal to a public address: token, amount and recipient become visible (rounded amount, 0.3% fee). The link to your wallet stays hidden.'
          : 'A regular public transfer from your public account.'))
        gasRow.hidden = side !== 'private'
        whypeNote.hidden = side !== 'private' || !isPrivateHype(tok)
        if (own) gas.checked = false
        showDrop()
        btn.textContent = side === 'private' ? 'Withdraw' : 'Send'
      } else {
        kind.className = 'kindline bad'
        kind.replaceChildren(icon('alert', 16), h('span', null, side === 'public' && isPrivateTo(v) ? 'To send to a private address, use your private balance (or Make private first).' : 'Not an address: use sotto1…, @name or 0x…'))
      }
    }
    // speed: a private send / withdrawal is proved while the form is edited; the click only relays it. A withdrawal is
    // prepared with the typed amount: the wallet rounds it exactly like the preview (rounding is idempotent)
    const ready = h('div', { class: 'hint', 'data-testid': 'send-prepared' })
    const prep = preparedSlot(ready)
    const prepKey = (): string | null => {
      const v = to.value.trim()
      const a = amt.value.trim()
      if (side !== 'private' || !tok || !validAmount(a)) return null
      if (OLD_PRIVATE.test(v)) return null
      if (v.startsWith('sotto1') || v.startsWith('sotto:') || /^@[a-z0-9_]{1,32}$/i.test(v)) return `send:${tok.token}:${v}:${a}`
      if (isAddress(v)) return `withdraw:${tok.token}:${v.toLowerCase()}:${a}:${gas.checked}`
      return null
    }
    const edit = () => {
      const key = prepKey()
      const v = to.value.trim()
      const a = amt.value.trim()
      const t = tok
      prep.update(key, () => key!.startsWith('send:')
        ? call('prepareSend', { token: t.token, decimals: t.decimals, to: v, amount: a })
        : call('prepareUnshield', { token: t.token, decimals: t.decimals, to: v, amount: a, gasDrop: gas.checked }))
    }
    to.oninput = () => { classify(); showPreview(); edit(); if (maxed && amt.value === maxed) void fillMax() } // a withdrawal costs more than a private send
    amt.oninput = () => { classify(); showPreview(); edit() }
    gas.addEventListener('change', () => { if (maxed && amt.value === maxed) void fillMax(); else edit() })

    const load = holdingsLoader(tf, () => side)
    btn.onclick = action(btn, box, async () => {
      done.textContent = ''
      if (!tok) throw new Error('Choose a token.')
      const v = to.value.trim()
      const a = amt.value.trim()
      const key = prepKey()
      const id = key ? prep.take(key) : null
      const first = id ? 'Sending the prepared proof…' : 'Preparing the private proof…'
      if (side === 'private' && OLD_PRIVATE.test(v)) throw new Error(OLD_PRIVATE_MSG)
      let msg: string
      if (side === 'private' && isPrivateTo(v)) {
        const t0 = performance.now()
        const r = await timed('send', stage, first, () => submitOr(id, () => call('sendPrivate', { token: tok.token, decimals: tok.decimals, to: v, amount: a })))
        msg = `Sent privately ✓ ${shortAddr(r.hash)} · ${(untilIncluded(stage, t0) / 1000).toFixed(2)} s`
      } else if (isAddress(v) && side === 'private') {
        // the previewed (rounded) amount the user saw; rounding is idempotent, so the wallet keeps it as it is
        const sent = previewed
        if (!sent || sent.token !== tok.token || sent.to !== v.toLowerCase() || sent.typed !== a) {
          if (id) void call('cancelPrepared', { id }).catch(() => {})
          showPreview()
          throw new Error('Wait for the withdrawal preview (the rounded public amount) first.')
        }
        previewed = null // one send per preview
        const drop = gas.checked
        const r = await timed('withdraw', stage, first, () => submitOr(id, () => call('unshield', { token: sent.token, decimals: tok.decimals, to: v, amount: sent.amount, gasDrop: drop, previewId: sent.previewId })))
        msg = `Withdrawn ✓ ${shortAddr(r.hash)}${sent.rounded ? ` · ${sent.amount} ${tok.symbol} (rounded)` : ''}`
      } else if (isAddress(v)) {
        if (id) void call('cancelPrepared', { id }).catch(() => {})
        const hash = await call('sendPublic', { token: tok.token, decimals: tok.decimals, to: v, amount: a })
        msg = `Sent ✓ ${shortAddr(hash)}`
      } else throw new Error('Enter a sotto1… or @name (private) or a 0x address.')
      // back to Home with the result on top (and the "Save to contacts?" form for a new address)
      ctx.done({ text: msg, testid: 'send-done', extra: book.offer(v) ? book.saveEl : null })
    }, 'Sending…')

    void load()
    return [
      pageHead('Send', back),
      h('div', { class: 'pagebody' },
        h('span', { class: 'field-label' }, 'From'),
        segmented([['private', 'Private balance'], ['public', 'Public account']] as const, side, (v) => { side = v; void load(); classify(); showPreview(); edit() }, 'send-from'),
        tf.el,
        h('div', { class: 'field-label-row' }, h('span', { class: 'field-label' }, 'To'), book.button), to, book.line, kind,
        h('span', { class: 'field-label' }, 'Amount'), h('div', { class: 'amount-row' }, amt, max), usdLine, preview,
        whypeNote, gasRow, box, stage.el, done, book.saveEl, ready,
        h('div', { class: 'sticky-cta' }, btn)),
    ]
  })
}

export function receivePage(ctx: Ctx) {
  ctx.page((back) => {
    const me = ctx.s.accounts.find((a: any) => a.index === ctx.s.selected)
    const block = (title: string, sub: string, value: string, priv: boolean, testid: string) =>
      h('div', { class: `recv ${priv ? 'private' : ''}` },
        h('div', { class: 'recv-head' }, priv ? icon('shield', 16, 2.4) : icon('globe', 16), h('b', null, title)),
        h('div', { class: 'mono recv-addr', 'data-testid': testid }, value),
        h('div', { class: 'recv-foot' }, h('span', { class: 'muted' }, sub), copyButton(() => value, `Copy ${title.toLowerCase()}`)))
    // the private address: QR, copy, and a payment link that also carries the ML-KEM key (pays it without the key
    // directory); whether the key directory serves the key yet (the wallet publishes it when it starts)
    const status = ctx.s.pqKeyStatus === 'published'
      ? 'Ready to receive: your key is published.'
      : String(ctx.s.pqKeyStatus ?? '').startsWith('not published')
        ? 'Your key is not published yet (the wallet retries when it starts). Until then, share the payment link: it carries the key.'
        : 'Publishing your key… Until it is done, share the payment link: it carries the key.'
    const privateBlock = h('div', { class: 'recv private' },
      h('div', { class: 'recv-head' }, icon('shield', 16, 2.4), h('b', null, 'Private address')),
      h('div', { class: 'recv-qr', 'data-testid': 'receive-private-qr' }, qrSvg(ctx.s.privateAddress)),
      h('div', { class: 'mono recv-addr', 'data-testid': 'receive-private' }, ctx.s.privateAddress),
      h('div', { class: 'recv-foot' }, h('span', { class: 'muted' }, 'Recommended. Senders and amounts stay private; it does not show your public address.'),
        copyButton(() => ctx.s.privateAddress, 'Copy private address')),
      h('div', { class: 'recv-foot' }, h('span', { class: 'muted', 'data-testid': 'receive-key-status' }, status),
        copyButton(() => ctx.s.privateLink ?? ctx.s.privateAddress, 'Copy payment link (with your key)', 'copy-payment-link')))
    return [
      pageHead('Receive', back),
      h('div', { class: 'pagebody' },
        privateBlock,
        block('Public address', `For exchanges and regular wallets on ${ctx.s.network?.name ?? 'Elysium'}. Anyone can see its balance.`, me.address, false, 'receive-public'),
        h('p', { class: 'hint' }, 'Tokens sent to the public address can be moved into your private balance with Make private.')),
    ]
  })
}

export function shieldPage(ctx: Ctx) {
  ctx.page((back) => {
    let tok: any = null
    const amt = h('input', { class: 'amount-input sm', inputmode: 'decimal', placeholder: '0', 'data-testid': 'shield-amount' }) as HTMLInputElement
    const usdLine = h('span', { class: 'muted' })
    const box = errBox()
    const done = h('div', { class: 'ok', 'data-testid': 'shield-done' })
    const stage = stageBox(SHIELD_STEPS, 'shield')
    const btn = h('button', { class: 'primary full', 'data-testid': 'shield' }, 'Make private') as HTMLButtonElement
    const wrapNote = h('p', { class: 'hint' })
    const tf = tokenField((t) => {
      tok = t
      wrapNote.textContent = t?.token === 'native' ? 'HYPE is wrapped to WHYPE automatically (up to 3 transactions). Keep a little HYPE for network fees.' : ''
    })
    const max = h('button', { class: 'chip', 'data-testid': 'shield-max', onclick: () => { if (tok) amt.value = amount(maxPublic(tok, 'shield'), tok.decimals, tok.decimals).replace(/,/g, '') } }, 'Max')
    amt.oninput = () => { usdLine.textContent = tok?.priceUsd && Number(amt.value) > 0 ? usd(Number(amt.value) * tok.priceUsd) : '' }
    btn.onclick = action(btn, box, async () => {
      done.textContent = ''
      if (!tok) throw new Error('Choose a token.')
      const token = tok.token === 'native' ? 'WHYPE' : tok.token
      const hash = await stage.run('Preparing the deposit…', () => call('shield', { token, amount: amt.value.trim() }))
      ctx.done({ text: `Deposited ✓ ${shortAddr(hash)}. It shows in your private balance after the next sync.`, testid: 'shield-done' })
    }, 'Depositing…')
    void holdings('public').then((r) => tf.set(r.list)).catch(() => tf.set([]))
    return [
      pageHead('Make private', back),
      h('div', { class: 'pagebody' },
        h('p', { class: 'lead-sm' }, 'Move tokens from your public account into your private balance.'),
        h('span', { class: 'field-label' }, 'Token (public account)'), tf.el, wrapNote,
        h('span', { class: 'field-label' }, 'Amount'), h('div', { class: 'amount-row' }, amt, max), usdLine,
        h('div', { class: 'note public' }, icon('info', 16), h('span', null, 'The deposit itself is public (address, token, amount). Round amounts and waiting a while before you withdraw make it harder to link.')),
        box, stage.el, done,
        h('div', { class: 'sticky-cta' }, btn)),
    ]
  })
}
