/**
 * Swap: one place to swap anything from the private balance.
 *
 *   To network   Elysium (default)   in-vault swap into any Elysium token (Main coins pinned, tokenized stocks, memes)
 *                HyperEVM            private withdrawal bridged by Relay to an address on HyperEVM (chain 999)
 *                Hyperliquid         spot tokens on HyperCore: fund the one-time trading account, then a spot buy
 *
 * The token picker searches by name, symbol or 0x address; every entry carries its tag (Main, Meme, Hyperliquid spot…).
 *
 * Elysium also swaps FROM THE PUBLIC ADDRESS (From: Public): tokens that were never made private, swapped by the
 * public account itself (wallet-core publicSwap.ts: KyberSwap like private swaps, or a direct on-chain DEX route when it
 * gives more, HYPE ⇄ WHYPE 1:1). Public on chain.
 */
import { isAddress } from 'viem'
import { h, call, errBox, setErr, action, type Child } from './dom'
import { icon, tokenAvatar, usd, pct, dir, amount, price, pageHead, segmented, overlay, shortAddr, tag } from './ui'
import { stageBox, PRIVATE_STEPS } from './stage'
import { NO_FEE_FUNDS_TEXT, humanText } from './humanize'
import { preparedSlot, submitOr, timed, validAmount, untilIncluded } from './speed'
import { orderCreatePage } from './orders'
import { withdrawWarnings } from '@sotto/wallet-core/privacyHints'
import { costRows } from '../shared/swapLimit'
import type { Ctx } from './wallet'

/** the Swap page re-reads a cached private balance older than this (fresh profile: no reading at all) */
const PAY_WITH_MAX_AGE_MS = 60_000

/** the Elysium quote on screen is renewed this often while the form stays as it is */
const REQUOTE_MS = 15_000

type Dest = 'elysium' | 'hyperevm' | 'hyperliquid'

interface Tok {
  id: string
  symbol: string
  name: string
  group: string
  tag: string
  address?: string
  decimals?: number
  coin?: string
  priceUsd: number | null
  change24hPct: number | null
  balance?: string
}

const DEST_NOTE: Record<Dest, string> = {
  elysium: 'Runs inside the vault: no public address is used and the result stays in your private balance.',
  hyperevm: 'Arrives publicly on HyperEVM. The link to your wallet stays hidden: it leaves the vault, not your address. The amount is rounded so it does not repeat an exact one.',
  hyperliquid: "This account and its trades are public on Hyperliquid and visibly funded from the Sotto pool. It isn't linked to your wallet.",
}

/** Elysium, From: Public — the line that replaces the vault note */
const PUBLIC_NOTE = 'Public swap: it goes out from your public address, so the address, the tokens and the amounts are visible on-chain. Gas is paid in HYPE from that address.'

/** which balance an Elysium swap spends */
type FromAcct = 'private' | 'public'

/** HyperEVM: USDC only (Relay USDC -> USDC; HYPE needs a WHYPE route on Relay first) */
const BRIDGE_TOKENS = ['USDC']

export function swapPage(ctx: Ctx, preset?: { dest?: Dest; to?: Tok }) {
  ctx.page((back) => {
    let dest: Dest = preset?.dest ?? 'elysium'
    let balances: any[] = []
    /** the public address's tokens (HYPE native and WHYPE are separate rows), for From: Public */
    let publicBalances: any[] = []
    let fromAcct: FromAcct = 'private'
    const isPublic = () => dest === 'elysium' && fromAcct === 'public'
    /** the From: Public quote on screen: the swap keeps to its minimum */
    let pubShown: { key: string; minOut: string; kind: string; target: string; at: number } | null = null
    let from: any = null
    let to: Tok | null = preset?.to ?? null
    let recipientMode: 'fresh' | 'own' = 'fresh'
    /**
     * the HyperEVM quote on screen, with exactly what it was made for (review-3 M-4): cleared by every edit, early return
     * and failure; the click sends only when it still matches the form, and the worker checks the same again
     */
    let bridgeQuote: { id: string; to: string; amount: string; token: string; recipient: string; feeVisible?: boolean } | null = null
    /** the Elysium quote on screen: the swap keeps to its `limit` (what leaves, the fee, "at least") */
    let shown: { key: string; limit: unknown; at: number; noFee?: boolean } | null = null
    let quoteSeq = 0
    /** a quote for the form as it is now is on its way (also while the edit settles) */
    let quoting = false
    const bridgeForm = () => ({ to: recipientMode === 'own' ? addr.value.trim() : 'fresh', amount: amt.value.trim(), token: from?.token ?? '' })
    const matchesForm = (q: NonNullable<typeof bridgeQuote>) => {
      const f = bridgeForm()
      return q.to.toLowerCase() === f.to.toLowerCase() && q.amount === f.amount && q.token === f.token
    }

    const destSel = segmented([['elysium', 'Elysium'], ['hyperevm', 'HyperEVM'], ['hyperliquid', 'Hyperliquid']] as const, dest, (v) => { dest = v; to = null; sync() }, 'swap-dest')
    const acctSel = segmented([['private', 'Private balance'], ['public', 'Public address']] as const, fromAcct, (v) => { fromAcct = v; from = null; sync() }, 'swap-from-account')
    const acctRow = h('div', { class: 'dest-row' }, h('span', { class: 'field-label' }, 'From'), acctSel)
    const amt = h('input', { class: 'amount-input', inputmode: 'decimal', placeholder: '0', autocomplete: 'off', 'data-testid': 'swap-amount' }) as HTMLInputElement
    const fromBtn = h('button', { class: 'token-btn', 'data-testid': 'swap-from' })
    const toBtn = h('button', { class: 'token-btn', 'data-testid': 'swap-to' })
    const fromBal = h('button', { class: 'bal-btn', title: 'Use the whole private balance' })
    const fromUsd = h('span', { class: 'muted' })
    const toAmt = h('div', { class: 'amount-out', 'data-testid': 'swap-quote' }, '0')
    const toSub = h('span', { class: 'muted' })
    const recipient = h('div', { class: 'recipient' })
    const addr = h('input', { placeholder: '0x… address on HyperEVM', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'bridge-to' }) as HTMLInputElement
    const plan = h('div', { class: 'plan' })
    const note = h('p', { class: 'note', 'data-testid': 'swap-note' })
    const box = errBox()
    const done = h('div', { class: 'ok', 'data-testid': 'swap-done' })
    const stage = stageBox(PRIVATE_STEPS)
    const go = h('button', { class: 'primary full', 'data-testid': 'swap' }, 'Review') as HTMLButtonElement
    // a token on Elysium: its take-profit / stop-loss order in one click (Orders tab, client-side order on this device)
    const tpsl = h('button', { class: 'link-btn', 'data-testid': 'swap-tpsl', hidden: true }) as HTMLButtonElement
    const orderable = () => dest === 'elysium' && fromAcct === 'private' && !!to?.address && to.address !== 'native' && isAddress(to.address) && !['WHYPE', 'HYPE'].includes(to.symbol)
    tpsl.onclick = () => { if (orderable()) orderCreatePage(ctx, { kind: 'exit', token: { address: to!.address!, symbol: to!.symbol, decimals: to!.decimals } }) }
    // speed: an Elysium swap is proved while the form is edited (once the token to receive is known); the click only
    // relays it. While this page is open the wallet keeps the relayer, tickets, tree counters and the token's quotes warm
    const ready = h('div', { class: 'hint', 'data-testid': 'swap-prepared' })
    // honest button: while the proof for this exact form is still being made (wallet start-up, prover load, the proof
    // itself), a click works but proves first, so the button says "warming up"
    let warming = false
    const drawGo = () => {
      go.textContent = (isPublic() ? 'Swap from public address' : dest === 'elysium' ? 'Swap privately' : dest === 'hyperevm' ? 'Send to HyperEVM' : 'Buy on Hyperliquid') + (warming && dest === 'elysium' ? ' · warming up' : '')
      go.setAttribute('data-warming', warming && dest === 'elysium' ? '1' : '0')
    }
    const prep = preparedSlot(ready, (s) => {
      warming = s === 'preparing'
      drawGo()
    })
    const outAddr = () => (to?.address === 'native' ? 'WHYPE' : to?.address ?? '')
    const swapParams = () => ({ tokenIn: from?.token ?? '', tokenOut: outAddr(), amount: amt.value.trim(), decimals: from?.decimals })
    const prepKey = () => {
      const p = swapParams()
      return dest === 'elysium' && fromAcct === 'private' && from && to && p.tokenOut && validAmount(p.amount) ? `${p.tokenIn}:${p.tokenOut}:${p.amount}` : null
    }
    const warm = setInterval(() => {
      if (!go.isConnected) {
        clearInterval(warm)
        prep.cancel()
        void call('unwatch').catch(() => {})
        return
      }
      if (dest !== 'elysium') return
      // From: Public: fresh numbers every REQUOTE_MS while the form stays as it is (no private wallet to keep warm)
      if (fromAcct === 'public') { if (pubShown && Date.now() - pubShown.at > REQUOTE_MS && !go.disabled) void quote(); return }
      if (shown && Date.now() - shown.at > REQUOTE_MS && !go.disabled) void requote()
      const token = to?.address && isAddress(to.address) ? to.address : undefined
      void call('warm', token ? { token } : {}).catch(() => void call('warmTickets').catch(() => {}))
      // both tokens chosen: the pair's price check is read in the background, before the amount is typed
      if (from?.token && to) void call('pricesShown', { pair: [from.token, outAddr()] }).catch(() => {})
    }, 1_500)

    const tokenBtn = (b: HTMLElement, t: { symbol: string } | null, placeholder: string) =>
      b.replaceChildren(...(t ? [tokenAvatar(t.symbol, 24, { address: (t as any).address && (t as any).address !== 'native' ? (t as any).address : (t as any).token !== 'native' ? (t as any).token : undefined, ...((t as any).group === 'hlSpot' ? { hl: `${t.symbol}_spot` } : {}) }), h('b', null, t.symbol)] : [h('span', { class: 'muted' }, placeholder)]), icon('down', 16))

    const pickFrom = () => {
      const opts = isPublic() ? publicBalances : balances.filter((b) => dest === 'elysium' || (dest === 'hyperevm' ? BRIDGE_TOKENS.includes(b.symbol) : b.symbol === 'USDC'))
      const list = h('div', { class: 'picker-list' }, ...(opts.length ? opts.map((b) => h('button', {
        class: 'pick-row', onclick: () => { from = b; close(); sync() },
      }, tokenAvatar(b.symbol), h('span', { class: 'pick-main' }, h('b', null, b.symbol), h('span', { class: 'muted' }, isPublic() ? 'Public address' : 'Private balance')),
        h('span', { class: 'pick-right' }, amount(BigInt(b.balance), b.decimals)))) : [h('p', { class: 'muted pad' }, isPublic() ? 'Nothing on your public address to swap yet.' : 'Nothing in your private balance that can go this way yet.')]))
      const close = overlay(h('div', { class: 'sheet-box' }, h('div', { class: 'sheet-head' }, h('b', null, 'Pay with'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))), list))
    }
    const pickTo = () => tokenPicker(dest, (t) => {
      if (t.group === 'hlStock') {
        // a HIP-3 stock is a perp, not a spot token: trade it on the Perps tab
        back()
        ctx.tab('perps')
        return
      }
      to = t
      sync()
    })
    fromBtn.onclick = pickFrom
    toBtn.onclick = () => { if (dest !== 'hyperevm') pickTo() }

    let qt: ReturnType<typeof setTimeout> | undefined
    const quoteSoon = () => {
      clearTimeout(qt)
      // any edit invalidates the quote on screen at once (not after the debounce)
      bridgeQuote = null
      shown = null
      pubShown = null
      quoteSeq++
      quoting = true
      plan.replaceChildren()
      qt = setTimeout(() => void quote(), 350)
    }
    amt.oninput = quoteSoon
    addr.oninput = quoteSoon
    fromBal.onclick = () => { if (from) { amt.value = amount(BigInt(from.balance), from.decimals, from.decimals).replace(/,/g, ''); quoteSoon() } }

    const drawRecipient = () => {
      if (dest !== 'hyperevm') return recipient.replaceChildren()
      recipient.replaceChildren(
        h('div', { class: 'field-label' }, 'Receive on HyperEVM at'),
        segmented([['fresh', 'New account of this wallet'], ['own', 'Another address']] as const, recipientMode, (v) => { recipientMode = v; drawRecipient(); quoteSoon() }, 'bridge-recipient'),
        recipientMode === 'own' ? addr : h('p', { class: 'hint' }, 'A new account of this wallet (its own public and private address) receives it: nothing ties it to the accounts you already use.'))
    }

    const showSwap = (key: string, q: any) => {
      const dec = to?.decimals ?? 18
      const ok = BigInt(q.amountOut) > 0n
      shown = ok && q.limit ? { key, limit: q.limit, at: Date.now(), noFee: !!q.noFeeFunds } : null
      // private HYPE is held as WHYPE: WHYPE -> HYPE inside the vault is the same token, not a swap (mainnet 2026-12-10)
      const sameHype = !ok && fromAcct === 'private' && ['HYPE', 'WHYPE'].includes(from?.symbol ?? '') && (to?.address === 'native' || ['HYPE', 'WHYPE'].includes(to?.symbol ?? ''))
      toAmt.textContent = ok ? amount(BigInt(q.amountOut), dec) : sameHype ? 'Same token' : 'No route'
      plan.replaceChildren(...(shown && from ? [stepList(costRows(q, from))] : []),
        ...(shown?.noFee ? [h('div', { class: 'warnline', 'data-testid': 'swap-no-fee-funds' }, icon('alert', 16), h('span', null, NO_FEE_FUNDS_TEXT))] : []))
      toSub.textContent = ok
        ? `${q.minOut ? `at least ${amount(BigInt(q.minOut), dec)} · ` : ''}via ${q.route} · 0.3% fee included`
        : sameHype ? 'Private HYPE is kept as WHYPE. To get plain HYPE, use Send to a public address: it is unwrapped on the way.' : ''
    }
    /** From: Public: what the quote and the swap are for ('native' = HYPE; WHYPE stays WHYPE) */
    const publicForm = () => ({ tokenIn: from?.token ?? '', tokenOut: to?.address ?? '', amount: amt.value.trim(), decimals: from?.decimals })
    const publicKey = (f: ReturnType<typeof publicForm>) => `public:${f.tokenIn}:${f.tokenOut}:${f.amount}`
    const showPublic = (key: string, q: any) => {
      const dec = to?.decimals ?? 18
      pubShown = q.problem ? null : { key, minOut: q.minOut, kind: q.kind, target: q.target, at: Date.now() }
      toAmt.textContent = amount(BigInt(q.amountOut), dec)
      // a routed swap (KyberSwap or an on-chain DEX route): its minimum and its source; wrap / unwrap: 1:1
      const routed = q.kind === 'kyber' || q.kind === 'dex'
      toSub.textContent = routed ? `at least ${amount(BigInt(q.minOut), dec)} · via ${q.route} · no Sotto fee` : `${q.route} · no fee`
      plan.replaceChildren(stepList([
        ...(q.needsApproval ? [['Approval first', `exactly ${amt.value.trim()} ${from?.symbol ?? ''} for the router`] as [string, string]] : []),
        ['Network fee', `up to ${amount(BigInt(q.gasCostWei), 18)} HYPE from your public address`],
        ...(routed ? [['Slippage', `${q.slippageBps / 100}%`] as [string, string]] : []),
      ]), ...(q.problem ? [h('div', { class: 'warnline', 'data-testid': `swap-public-${q.problem.reason}` }, icon('alert', 16), h('span', null, q.problem.message))] : []))
    }
    /** new numbers for the same form (it stayed open, or they did not hold any more); the old ones stay until they are there */
    async function requote() {
      const my = quoteSeq
      const key = prepKey()
      if (!key) return
      if (shown) shown.at = Date.now()
      const q = await call('swapQuote', { ...swapParams(), live: true }).catch(() => null)
      if (q && my === quoteSeq && key === prepKey() && box.isConnected) showSwap(key, q)
    }

    async function quote() {
      const my = ++quoteSeq
      quoting = true
      await readQuote(my).finally(() => { if (my === quoteSeq) quoting = false })
    }

    async function readQuote(my: number) {
      bridgeQuote = null
      shown = null
      pubShown = null
      setErr(box, null)
      plan.replaceChildren()
      toAmt.textContent = '0'
      toSub.textContent = ''
      const v = amt.value.trim()
      fromUsd.textContent = from && v && Number(v) > 0 && from.priceUsd ? usd(Number(v) * from.priceUsd) : ''
      const key = prepKey()
      prep.update(key, () => call('prepareSwap', swapParams()))
      if (!from || !v || !(Number(v) > 0)) return
      try {
        if (isPublic()) {
          if (!to) return
          toAmt.textContent = '…'
          const form = publicForm()
          const q = await call('publicSwapQuote', form)
          if (my !== quoteSeq) return // a newer edit or quote: this answer is stale
          showPublic(publicKey(form), q)
        } else if (dest === 'elysium') {
          if (!to) return
          toAmt.textContent = '…'
          const q = await call('swapQuote', { tokenIn: from.token, tokenOut: to.address === 'native' ? 'WHYPE' : to.address, amount: v, decimals: from.decimals })
          if (my !== quoteSeq) return // a newer edit or quote: this answer is stale
          showSwap(key ?? '', q)
        } else if (dest === 'hyperevm') {
          toAmt.textContent = '…'
          if (recipientMode === 'own' && !isAddress(addr.value.trim())) { toAmt.textContent = '0'; return }
          const f = bridgeForm()
          const q = await call('bridgeQuote', { token: f.token, amount: f.amount, decimals: from.decimals, to: f.to })
          if (my !== quoteSeq) return // a newer edit or quote: this answer is stale
          bridgeQuote = { id: q.id, ...f, recipient: q.recipient, feeVisible: !!q.feeVisible }
          toAmt.textContent = q.receive
          toSub.textContent = `${q.receiveSymbol} on HyperEVM · fees ${q.fees}`
          plan.replaceChildren(stepList([
            [`Leaves your private balance`, `${q.spend} ${from.symbol}${q.rounded ? ' (rounded)' : ''}`],
            ...(q.relayerFee ? [['Relayer fee', `${q.relayerFee}${q.feeVisible ? ' (visible: no private HYPE)' : ' (private HYPE)'}`] as [string, string]] : []),
            ['Bridge (Relay)', q.eta ?? 'about a minute'],
            ['Arrives', `${q.receive} ${q.receiveSymbol} at ${q.recipient}`],
          ]), ...(q.feeVisible ? [h('div', { class: 'warnline', 'data-testid': 'bridge-fee-visible' }, icon('alert', 16),
            'No free private HYPE for the relayer fee: it would be paid in USDC, which makes the token visible in this transaction. Add a little private HYPE to keep it hidden.')] : []),
          // the same privacy checks as a withdrawal: amount / time close to a deposit, few depositors, a depositing address
          ...withdrawWarnings<any>(q.warnings).map((w: any) => h('div', { class: `warnline${w.level === 'danger' ? ' danger' : w.level === 'info' ? ' info' : ''}`, 'data-testid': `bridge-warning-${w.code}` }, icon('alert', 16), h('span', null, w.message))))
        } else {
          if (!to) return
          const p = await call('hlSpotPlan', { coin: to.coin, usd: Number(v) })
          if (!p.ok) { plan.replaceChildren(h('div', { class: 'warnline' }, icon('alert', 16), p.reason)); return }
          toAmt.textContent = to.priceUsd ? `≈ ${amount(BigInt(Math.floor((Number(v) / to.priceUsd) * 1e6)), 6)}` : '—'
          toSub.textContent = `${to.symbol} on Hyperliquid spot · ${price(to.priceUsd)}`
          plan.replaceChildren(stepList(p.steps.map((st: any, i: number) => st.kind === 'fund'
            ? [`${i + 1}. Fund your Hyperliquid account`, `${st.amount} USDC from your private balance${st.newAccount ? ' (new one-time account)' : ''}`]
            : [`${i + 1}. Buy ${to!.symbol}`, `market order for ${usd(st.usd)}`])))
        }
      } catch (e) {
        if (my !== quoteSeq) return
        bridgeQuote = null
        toAmt.textContent = '—'
        toSub.textContent = humanText(e)
      }
    }

    go.onclick = action(go, box, async () => {
      done.textContent = ''
      const v = amt.value.trim()
      if (!from) throw new Error('Choose what to pay with.')
      if (!(Number(v) > 0)) throw new Error('Enter an amount.')
      if (isPublic()) {
        if (!to) throw new Error('Choose the token to receive.')
        const form = publicForm()
        // the swap keeps to the minimum on screen, so there has to be one for this form
        const seen = pubShown && pubShown.key === publicKey(form) ? pubShown : null
        if (!seen) {
          const loading = quoting
          if (!loading) void quote()
          throw new Error(`${loading ? 'The price is still loading' : 'There is no price for this swap that can go out now'}. Check the amounts when they appear, then click again.`)
        }
        // the route on screen too (source + router): a fresh quote that switched is refused, not signed
        const r = await call('publicSwap', { ...form, minOut: seen.minOut, kind: seen.kind, target: seen.target, symbolIn: from.symbol, symbolOut: to.symbol }).catch((e) => {
          void quote()
          throw e
        })
        ctx.done({ text: `Swapped ✓ ${shortAddr(r.hash)}${r.approveHash ? ' · approval sent first' : ''} · from your public address`, testid: 'swap-done' })
      } else if (dest === 'elysium') {
        if (!to) throw new Error('Choose the token to receive.')
        const key = prepKey()
        // the swap keeps to the numbers on screen, so there have to be some for this form
        const limit = shown && key && shown.key === key ? shown.limit : undefined
        if (!key || !limit) {
          const loading = quoting
          if (!loading) void quote()
          throw new Error(`${loading ? 'The price is still loading' : 'There was no price for this swap, so the wallet asks again'}. Check the amounts when they appear, then click again.`)
        }
        if (shown?.noFee) throw new Error(NO_FEE_FUNDS_TEXT)
        const id = prep.take(key)
        const t0 = performance.now()
        const r = await timed('swap', stage, id ? 'Sending the prepared proof…' : 'Preparing the private proof…',
          () => submitOr(id, () => call('swapPrivate', { tokenIn: from.token, tokenOut: to!.address === 'native' ? 'WHYPE' : to!.address, amount: v, decimals: from.decimals, limit }), limit)).catch((e) => {
            void requote()
            throw e
          })
        ctx.done({ text: `Swapped ✓ ${shortAddr(r.hash)} · ${(untilIncluded(stage, t0) / 1000).toFixed(2)} s${r.viaTicket ? ' · instant' : ''}`, testid: 'swap-done' })
      } else if (dest === 'hyperevm') {
        if (recipientMode === 'own' && !isAddress(addr.value.trim())) throw new Error('Enter the 0x address on HyperEVM.')
        clearTimeout(qt)
        if (!bridgeQuote || !matchesForm(bridgeQuote)) await quote()
        const q = bridgeQuote as typeof bridgeQuote
        if (!q || !matchesForm(q)) throw new Error('Could not get a quote for this recipient and amount. Try again.')
        // the full recipient, once more, before anything leaves the vault (HyperEVM sends cannot be undone)
        if (!(await confirmBridge(q.recipient, toAmt.textContent ?? '', q.to === 'fresh', q.feeVisible))) return
        if (!bridgeQuote || bridgeQuote.id !== q.id || !matchesForm(q)) throw new Error('The form changed. Check the recipient and amount again.')
        bridgeQuote = null
        const r = await stage.run('Preparing the private withdrawal…', () => call('bridgeSend', { quoteId: q.id, to: q.to, amount: q.amount, token: q.token, allowVisibleFee: q.feeVisible }))
        ctx.done({ text: `On its way to HyperEVM ✓ ${shortAddr(r.recipient)}. Follow it in Activity.`, testid: 'swap-done', activity: true })
      } else {
        if (!to) throw new Error('Choose the token to receive.')
        const r = await stage.run('Funding your Hyperliquid account…', () => call('hlSpotBuy', { coin: to!.coin, usd: Number(v) }))
        ctx.done(r.stage === 'funding'
          ? { text: 'Funding sent ✓ The buy is placed when the USDC arrives (a few minutes). Follow it in Activity.', testid: 'swap-done', activity: true }
          : { text: `Bought ✓ ${to.symbol} on Hyperliquid`, testid: 'swap-done' })
      }
    }, 'Working…')

    function sync() {
      if (from && dest !== 'elysium' && !(dest === 'hyperevm' ? BRIDGE_TOKENS.includes(from.symbol) : from.symbol === 'USDC')) from = null
      if (from && !(isPublic() ? publicBalances : balances).includes(from)) from = null
      if (!from) from = isPublic() ? (publicBalances[0] ?? null) : balances.find((b) => (dest === 'elysium' ? true : dest === 'hyperevm' ? BRIDGE_TOKENS.includes(b.symbol) : b.symbol === 'USDC')) ?? null
      tokenBtn(fromBtn, from, 'Select')
      if (dest === 'hyperevm') {
        to = from ? { id: 'bridge', symbol: from.symbol === 'WHYPE' ? 'HYPE' : from.symbol, name: '', group: 'main', tag: 'HyperEVM', priceUsd: from.priceUsd, change24hPct: null } : null
        toBtn.classList.add('static')
      } else toBtn.classList.remove('static')
      tokenBtn(toBtn, to, 'Select token')
      tpsl.hidden = !orderable()
      tpsl.replaceChildren(icon('clock', 14), `Set TP / SL for ${to?.symbol ?? ''}`)
      fromBal.textContent = from ? `${isPublic() ? 'Public' : 'Private'}: ${amount(BigInt(from.balance), from.decimals)} · Max` : ''
      fromBal.title = isPublic() ? 'Use the whole public balance' : 'Use the whole private balance'
      acctRow.hidden = dest !== 'elysium'
      drawGo()
      const priv = dest === 'elysium' && !isPublic()
      note.replaceChildren(icon(priv ? 'shieldCheck' : 'info', 16), h('span', isPublic() ? { 'data-testid': 'swap-public-visible' } : null, isPublic() ? PUBLIC_NOTE : DEST_NOTE[dest]))
      note.className = `note ${priv ? 'private' : 'public'}`
      drawRecipient()
      quoteSoon()
    }

    // what can be paid with: the private balance (with prices, from the same call as Home). The cached reading is
    // shown at once; without one (fresh profile, a restarted worker, Home's sync not finished) or when it is old,
    // the page reads the private balance itself instead of offering nothing to pay with
    const fill = (p: any) => {
      const keep = from ? { token: from.token, pub: isPublic() } : null
      balances = p.rows.filter((r: any) => BigInt(r.private) > 0n && r.token !== 'native')
        .map((r: any) => ({ token: r.token, symbol: r.symbol, decimals: r.decimals, balance: r.private, priceUsd: r.priceUsd }))
      publicBalances = p.rows.filter((r: any) => BigInt(r.public) > 0n)
        .map((r: any) => ({ token: r.token, symbol: r.symbol, decimals: r.decimals, balance: r.public, priceUsd: r.priceUsd }))
      // the same token stays chosen after a re-read
      if (keep && keep.pub === isPublic()) from = (keep.pub ? publicBalances : balances).find((b) => b.token === keep.token) ?? null
      sync()
    }
    const loadBalances = (fresh = false) => call('portfolio', { sync: fresh }).then((p: any) => { if (box.isConnected) fill(p) }).catch(() => {})
    void call('portfolio', { sync: false }).then((p: any) => {
      fill(p)
      if (p.private?.ok && (p.private.syncing || !p.private.syncedAt || Date.now() - p.private.syncedAt > PAY_WITH_MAX_AGE_MS))
        return call('portfolio', { sync: true }).then((q: any) => { if (box.isConnected) fill(q) })
    }).catch((e) => setErr(box, e))
    sync()

    return [
      pageHead('Swap', back),
      h('div', { class: 'pagebody' },
        h('div', { class: 'dest-row' }, h('span', { class: 'field-label' }, 'To network'), destSel),
        acctRow,
        h('div', { class: 'swap-box' },
          h('div', { class: 'swap-side' }, h('div', { class: 'swap-side-head' }, h('span', { class: 'field-label' }, 'You pay'), fromBal),
            h('div', { class: 'swap-line' }, amt, fromBtn), fromUsd),
          h('div', { class: 'swap-mid' }, h('span', { class: 'swap-arrow' }, icon('arrowDown', 16, 2.2))),
          h('div', { class: 'swap-side' }, h('div', { class: 'swap-side-head' }, h('span', { class: 'field-label' }, 'You receive')),
            h('div', { class: 'swap-line' }, toAmt, toBtn), toSub)),
        tpsl, recipient, plan, note, box, stage.el, done, ready,
        h('div', { class: 'sticky-cta' }, go)),
    ]
  })
}

/** confirm sheet with the FULL HyperEVM recipient (review-3 M-4) */
function confirmBridge(recipient: string, receive: string, fresh: boolean, feeVisible = false): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (v: boolean) => { if (settled) return; settled = true; close(); resolve(v) }
    const close = overlay(h('div', { class: 'sheet-box', 'data-testid': 'bridge-confirm' },
      h('div', { class: 'sheet-head' }, h('b', null, 'Send to HyperEVM?'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => done(false) }, icon('close'))),
      h('div', { class: 'pagebody' },
        h('span', { class: 'field-label' }, fresh ? 'A new account of this wallet' : 'Recipient on HyperEVM'),
        h('div', { class: 'mono recv-addr', 'data-testid': 'bridge-confirm-to' }, recipient),
        h('p', { class: 'muted' }, `Arrives: ${receive} USDC. This cannot be undone.`),
        ...(feeVisible ? [h('p', { class: 'note bad small', 'data-testid': 'bridge-confirm-fee-visible' }, 'The relayer fee will be paid in USDC (no free private HYPE): this transaction shows that USDC left the pool.')] : []),
        h('button', { class: 'primary full', 'data-testid': 'bridge-confirm-send', onclick: () => done(true) }, feeVisible ? 'Send, fee in USDC' : 'Send'),
        h('button', { class: 'full', onclick: () => done(false) }, 'Cancel'))), { onClose: () => done(false) })
  })
}

const stepList = (rows: [string, string][]) =>
  h('ol', { class: 'steps-list' }, ...rows.map(([a, b]) => h('li', null, h('b', null, a), h('span', null, b))))

/** the token picker (bottom sheet): search + sections with tags */
export function tokenPicker(dest: Dest, onPick: (t: Tok) => void) {
  const q = h('input', { class: 'search', placeholder: 'Search name, symbol or 0x address', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'token-search' }) as HTMLInputElement
  const list = h('div', { class: 'picker-list', 'data-testid': 'token-list' }, h('p', { class: 'muted loading pad' }, 'Loading tokens…'))
  const close = overlay(h('div', { class: 'sheet-box tall' },
    h('div', { class: 'sheet-head' }, h('b', null, 'Select a token'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    h('div', { class: 'search-wrap' }, icon('search', 16), q), list))
  let seq = 0
  const load = async () => {
    const my = ++seq
    try {
      const sections: any[] = await call('swapTokens', { query: q.value.trim(), dest })
      if (my !== seq) return
      const rows: Child[] = []
      for (const s of sections) {
        rows.push(h('div', { class: 'pick-section' }, s.title))
        for (const t of s.entries as Tok[]) {
          rows.push(h('button', { class: 'pick-row', 'data-testid': `pick-${t.id}`, onclick: () => { close(); onPick(t) } },
            tokenAvatar(t.symbol, 32, { fetch: true, ...(t.group === 'hlSpot' ? { hl: `${t.symbol}_spot` } : t.group === 'hlStock' ? { hl: t.coin } : { address: t.address === 'native' ? undefined : t.address }) }),
            h('span', { class: 'pick-main' }, h('span', { class: 'pick-top' }, h('b', null, t.symbol), tag(t.tag, `g-${t.group}`)), h('span', { class: 'muted' }, t.name)),
            h('span', { class: 'pick-right' }, h('span', null, t.balance ?? price(t.priceUsd)), h('span', { class: `coin-chg ${dir(t.change24hPct)}` }, t.balance ? '' : pct(t.change24hPct)))))
        }
      }
      if (!rows.length) {
        const v = q.value.trim()
        rows.push(isAddress(v) && dest === 'elysium'
          ? h('button', { class: 'pick-row', onclick: async () => { const i = await call('tokenInfo', { token: v }); close(); onPick({ id: v.toLowerCase(), symbol: i.symbol, name: shortAddr(v), group: 'meme', tag: 'Token', address: i.address, decimals: i.decimals, priceUsd: null, change24hPct: null }) } },
              tokenAvatar('?'), h('span', { class: 'pick-main' }, h('b', null, 'Use this address'), h('span', { class: 'muted mono' }, shortAddr(v))))
          : h('p', { class: 'muted pad' }, 'No token found. Paste the token\'s 0x address to use any Elysium token.'))
      }
      list.replaceChildren(...(rows as Node[]))
    } catch (e) {
      if (my === seq) list.replaceChildren(h('p', { class: 'err pad' }, humanText(e)))
    }
  }
  let t: ReturnType<typeof setTimeout> | undefined
  q.oninput = () => { clearTimeout(t); t = setTimeout(() => void load(), 200) }
  void load()
  requestAnimationFrame(() => q.focus())
}
