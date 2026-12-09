/**
 * Unwrap to HYPE: WHYPE on the selected public account -> native HYPE (WHYPE.withdraw, 1:1). The vault pays HYPE out as
 * WHYPE, and wallets such as MetaMask show only native HYPE.
 *
 *   Home      a line while the public address holds WHYPE, with the "Unwrap to HYPE" button (unwrapBanner)
 *   the page  amount + Max -> Review (the worker checks it and prices the network fee) -> Confirm -> done / error
 *
 * The worker signs (background/unwrap.ts, the same wallet-core code as the site's Account page); the popup only sends
 * the amount it showed on the confirm screen, and the worker checks everything again before it signs.
 */
import { h, call, errBox, action, setErr } from './dom'
import { icon, amount, pageHead, shortAddr } from './ui'
import type { Ctx } from './wallet'
import { checkUnwrap, maxUnwrap, publicWhype, UNWRAP_NO_GAS } from './whype'

/** Home: shown only while the public address holds WHYPE */
export function unwrapBanner(ctx: Ctx, rows: any[] | null | undefined): HTMLElement | null {
  const { held } = publicWhype(rows)
  if (held === 0n) return null
  return h('div', { class: 'note public', 'data-testid': 'unwrap-banner' }, icon('info', 16),
    h('div', null,
      h('div', null, `${amount(held, 18)} WHYPE on your public address (wrapped HYPE, 1:1). Most wallets show only HYPE.`),
      h('div', { class: 'row', 'data-testid': 'unwrap-row' }, h('button', { class: 'chip', 'data-testid': 'unwrap-open', onclick: () => unwrapPage(ctx) }, icon('receive', 14), 'Unwrap to HYPE'))))
}

export function unwrapPage(ctx: Ctx) {
  ctx.page((back) => {
    let held = 0n
    let native = 0n
    let loaded = false
    const amt = h('input', { class: 'amount-input sm', inputmode: 'decimal', placeholder: '0', 'data-testid': 'unwrap-amount' }) as HTMLInputElement
    const max = h('button', { class: 'chip', 'data-testid': 'unwrap-max', onclick: () => { amt.value = maxUnwrap(held); edit() } }, 'Max') as HTMLButtonElement
    const bal = h('span', { class: 'muted', 'data-testid': 'unwrap-balance' }, 'Reading your public balance…')
    const noGas = h('div', { class: 'note bad', hidden: true, 'data-testid': 'unwrap-no-gas' }, icon('alert', 16), h('span', null, UNWRAP_NO_GAS))
    const formErr = h('div', { class: 'warnline', hidden: true, 'data-testid': 'unwrap-form-error' })
    const box = errBox()
    const confirmBox = h('div', { 'data-testid': 'unwrap-confirm-box' })
    const done = h('div', { class: 'ok', 'data-testid': 'unwrap-done' })
    const review = h('button', { class: 'primary full', 'data-testid': 'unwrap-review' }, 'Review') as HTMLButtonElement

    /** the form changed: a confirm screen made for another amount is dropped */
    const edit = () => {
      confirmBox.replaceChildren()
      review.hidden = false
      const c = checkUnwrap(amt.value, held, native)
      noGas.hidden = !loaded || !(!c.ok && c.noGas)
      const msg = !c.ok && !c.noGas ? c.error : null
      formErr.hidden = !msg
      formErr.replaceChildren(...(msg ? [icon('alert', 14), h('span', null, msg)] : []))
      review.disabled = !loaded || !c.ok
    }
    amt.oninput = edit

    const load = async () => {
      try {
        const p = await call('portfolio', { sync: false })
        ;({ held, native } = publicWhype(p.rows))
        loaded = true
        bal.textContent = `Balance ${amount(held, 18)} WHYPE · ${amount(native, 18)} HYPE for network fees`
      } catch (e) {
        bal.textContent = ''
        setErr(box, e)
      }
      if (amt.isConnected) edit()
    }

    review.onclick = action(review, box, async () => {
      done.textContent = ''
      const typed = amt.value.trim()
      const q = await call('unwrapQuote', { amount: typed })
      if (!q.ok) {
        if (q.reason === 'NO_GAS') noGas.hidden = false
        throw new Error(q.message)
      }
      if (amt.value.trim() !== typed) return // edited while the worker checked it
      const wei = BigInt(q.amount)
      const yes = h('button', { class: 'primary full', 'data-testid': 'unwrap-confirm' }, 'Confirm') as HTMLButtonElement
      const no = h('button', { class: 'full', 'data-testid': 'unwrap-cancel', onclick: () => edit() }, 'Cancel') as HTMLButtonElement
      yes.onclick = action(yes, box, async () => {
        no.disabled = true
        amt.disabled = max.disabled = true
        try {
          const hash = await call('unwrapWhype', { amount: typed })
          confirmBox.replaceChildren()
          amt.value = ''
          done.textContent = `Unwrapped ✓ ${shortAddr(hash)}. ${amount(wei, 18, 18)} HYPE is on your public address.`
          await load()
        } finally {
          no.disabled = false
          amt.disabled = max.disabled = false
        }
      }, 'Unwrapping…')
      review.hidden = true
      confirmBox.replaceChildren(h('div', { class: 'card inner' },
        h('div', { class: 'muted' }, 'Confirm the unwrap'),
        h('div', { class: 'kvlist' },
          h('div', null, h('span', null, 'Unwrap'), h('b', { 'data-testid': 'unwrap-confirm-amount' }, `${amount(wei, 18, 18)} WHYPE`)),
          h('div', null, h('span', null, 'You receive'), h('b', null, `${amount(wei, 18, 18)} HYPE`)),
          h('div', { title: 'Paid in HYPE by this public address; usually much less than this cap' }, h('span', null, 'Network fee'), h('b', { 'data-testid': 'unwrap-confirm-fee' }, `up to ${amount(BigInt(q.maxFee), 18, 8)} HYPE`)),
          h('div', null, h('span', null, 'From'), h('b', { class: 'mono' }, shortAddr(q.from)))),
        h('p', { class: 'hint' }, 'A public transaction from your public address to the WHYPE contract (withdraw). Nothing private is involved.'),
        h('div', { class: 'row' }, yes, no)))
    }, 'Checking…')

    void load()
    return [
      pageHead('Unwrap to HYPE', back),
      h('div', { class: 'pagebody' },
        h('p', { class: 'lead-sm' }, 'Turn WHYPE (wrapped HYPE, 1:1) on your public address into HYPE. Most wallets show only HYPE.'),
        h('span', { class: 'field-label' }, 'Amount (WHYPE)'), h('div', { class: 'amount-row' }, amt, max), bal,
        noGas, formErr, box, confirmBox, done,
        h('div', { class: 'sticky-cta' }, review)),
    ]
  })
}
