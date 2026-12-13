/**
 * Settings (menu ☰): everything that is not used every day. One list, each row opens its own page.
 *
 *   Wallets & accounts · Recovery phrase · Auto-lock · Open Sotto in (popup / side panel) · Connected sites
 *   Network · Services · Privacy (proof mode) · Change password · About · Lock / Reset
 */
import { h, call, errBox, action, errorBlock, field, hint, type Child } from './dom'
import { icon, pageHead, listRow, segmented, shortAddr, usd } from './ui'
import type { Ctx } from './wallet'
import { BRAND } from '../brand'
import { themeLabel, themeSettings } from './themeSettings'
import { contactsPage } from './contacts'

const AUTOLOCK: [number, string][] = [[5, '5 minutes'], [10, '10 minutes'], [20, '20 minutes'], [60, '1 hour'], [240, '4 hours'], [0, 'When the browser closes']]
export const autoLockText = (m: number) => AUTOLOCK.find(([x]) => x === m)?.[1] ?? `${m} minutes`

type Sub = 'sites' | 'autolock' | 'phrase' | 'services' | 'network' | 'wallets' | 'password' | 'about' | 'privacy' | 'reset' | 'name' | 'theme'

export function settingsPage(ctx: Ctx, open?: Sub) {
  const s = ctx.s
  const sub = (k: Sub) => () => settingsSub(ctx, k)
  ctx.page((back) => [
    pageHead('Settings', back),
    h('div', { class: 'pagebody flush', 'data-testid': 'settings' },
      h('div', { class: 'group-title' }, 'Wallet'),
      listRow({ icon: 'wallet', title: 'Wallets & accounts', sub: 'Rename, add, import, remove', onclick: sub('wallets'), testid: 'set-wallets' }),
      listRow({ icon: 'book', title: 'Contacts', sub: 'Saved addresses for Send', onclick: () => contactsPage(ctx, () => settingsPage(ctx)), testid: 'set-contacts' }),
      listRow({ icon: 'key', title: 'Recovery phrase', sub: 'Show your 12 or 24 words', onclick: sub('phrase'), testid: 'set-phrase' }),
      listRow({ icon: 'shieldCheck', title: '@name', sub: 'Your name and its post-quantum key', onclick: sub('name'), testid: 'set-name' }),
      h('div', { class: 'group-title' }, 'Security & privacy'),
      listRow({ icon: 'lock', title: 'Auto-lock', sub: `Ask for the password after: ${autoLockText(s.settings?.autoLockMinutes ?? 20).toLowerCase()}`, onclick: sub('autolock'), testid: 'set-autolock' }),
      listRow({ icon: 'shield', title: 'Privacy', sub: 'Proof mode, what services see', onclick: sub('privacy'), testid: 'set-privacy' }),
      listRow({ icon: 'link', title: 'Connected sites', onclick: sub('sites'), testid: 'set-sites' }),
      listRow({ icon: 'key', title: 'Change password', onclick: sub('password') }),
      h('div', { class: 'group-title' }, 'General'),
      listRow({ icon: 'circleHalf', title: 'Theme', sub: themeLabel(), onclick: sub('theme'), testid: 'set-theme' }),
      listRow({ icon: 'panel', title: 'Open Sotto in', sub: s.settings?.openIn === 'sidepanel' ? 'Side panel' : 'Popup', onclick: sub('about'), testid: 'set-openin' }),
      listRow({ icon: 'globe', title: 'Network', sub: s.network?.name, onclick: sub('network'), testid: 'set-network' }),
      listRow({ icon: 'server', title: 'Services', sub: 'Indexer, relayer, Hyperliquid proxy, bridge keeper', onclick: sub('services'), testid: 'set-services' }),
      listRow({ icon: 'info', title: 'About', sub: `Version ${chrome.runtime.getManifest?.().version ?? ''}`, onclick: sub('about') }),
      h('div', { class: 'group-title' }, ''),
      listRow({ icon: 'lock', title: 'Lock wallet', onclick: async () => { await call('lock'); ctx.refresh() } }),
      listRow({ icon: 'trash', title: 'Reset wallet', sub: 'Remove every wallet from this browser', danger: true, onclick: sub('reset') })),
  ])
  if (open) settingsSub(ctx, open)
}

function settingsSub(ctx: Ctx, k: Sub) {
  const s = ctx.s
  const backToSettings = () => settingsPage(ctx)
  ctx.page(() => {
    const body = h('div', { class: 'pagebody' })
    const titles: Record<Sub, string> = {
      sites: 'Connected sites', autolock: 'Auto-lock', phrase: 'Recovery phrase', services: 'Services', network: 'Network',
      wallets: 'Wallets & accounts', password: 'Change password', about: 'About & display', privacy: 'Privacy', reset: 'Reset wallet', name: '@name', theme: 'Theme',
    }
    switch (k) {
      case 'autolock': {
        const box = errBox()
        const ok = h('div', { class: 'ok' })
        const opts = h('div', { class: 'radio-list', 'data-testid': 'autolock-options' }, ...AUTOLOCK.map(([m, label]) => {
          const r = h('input', { type: 'radio', name: 'al', value: m, checked: (s.settings?.autoLockMinutes ?? 20) === m }) as HTMLInputElement
          r.onchange = async () => {
            try {
              await call('setSettings', { autoLockMinutes: m })
              s.settings.autoLockMinutes = m
              ok.textContent = 'Saved'
            } catch (e) { box.textContent = String((e as Error).message) }
          }
          return h('label', { class: 'radio' }, r, h('span', null, label))
        }))
        const scr = h('input', { type: 'checkbox', checked: !!s.settings?.lockOnScreenLock }) as HTMLInputElement
        scr.onchange = () => void call('setSettings', { lockOnScreenLock: scr.checked })
        body.append(h('p', { class: 'field-label' }, 'Ask for the password after'), opts,
          h('label', { class: 'check' }, scr, 'Also lock when the computer locks'),
          hint('Counted from the last time you used the wallet. While unlocked, the keys are kept only in memory (never on disk); closing the browser always locks.'), box, ok)
        break
      }
      case 'phrase': {
        const pw = h('input', { type: 'password', placeholder: 'Your password', 'data-testid': 'phrase-password' }) as HTMLInputElement
        const out = h('div')
        const box = errBox()
        const btn = h('button', { class: 'primary full' }, 'Show recovery phrase') as HTMLButtonElement
        btn.onclick = action(btn, box, async () => {
          const words: string = await call('revealSeed', { password: pw.value })
          pw.value = ''
          out.replaceChildren(h('div', { class: 'words' }, words.split(' ').map((w, i) => h('div', null, h('span', null, i + 1), w))))
          setTimeout(() => out.replaceChildren(), 30_000)
        })
        body.append(h('div', { class: 'note bad' }, icon('alert', 16), h('span', null, 'Anyone with these words controls all your funds, public and private. Never type them into a website.')),
          pw, box, btn, out, hint('Shown for 30 seconds. This phrase belongs to the wallet in use; each wallet has its own.'))
        break
      }
      case 'privacy': {
        const prover = segmented([['in-worker', 'Inside the wallet'], ['offscreen', 'Faster (background page)']] as const, s.prover, (v) => void call('setSettings', { prover: v }))
        const ready = h('input', { type: 'checkbox', checked: s.settings?.tradeReady !== false, 'data-testid': 'trade-ready' }) as HTMLInputElement
        ready.onchange = () => void call('setSettings', { tradeReady: ready.checked }).then(() => { if (s.settings) s.settings.tradeReady = ready.checked })
        body.append(h('p', { class: 'field-label' }, 'Proof mode'), prover,
          hint('Where the zero-knowledge proof of each private transaction is made. Both run on this device. Faster (the default) uses several processor cores in a background page of the wallet and switches to Inside the wallet by itself if that page fails.'),
          h('p', { class: 'field-label' }, 'Trading speed'),
          h('label', { class: 'check' }, ready, 'Keep my balance ready for fast trades'),
          hint('When your private balance of a token is split into many small parts, a trade first has to join them, one transaction each (2–3 s per join). With this on, the wallet joins two parts at a time in the background while you are not trading: a private transfer to yourself, paid from your private HYPE, at most 0.02 HYPE a day, never for parts worth less than ten fees. Each join is listed in Activity with its fee.'),
          h('p', { class: 'field-label' }, 'What our services see'),
          hint('The indexer, relayer, Hyperliquid proxy and bridge keeper see your IP while you use them; they do not store it. Use Tor or a VPN to hide it from them too.'))
        break
      }
      case 'services': {
        const idx = h('input', { value: s.private?.indexerUrl ?? '', placeholder: 'https://…' }) as HTMLInputElement
        const rel = h('input', { value: s.private?.relayerUrl ?? '', placeholder: 'https://…' }) as HTMLInputElement
        const hlp = h('input', { value: s.perps?.hlProxyUrl ?? '', placeholder: 'https://…', 'data-testid': 'hl-proxy-url' }) as HTMLInputElement
        const kpr = h('input', { value: s.perps?.keeperUrl ?? '', placeholder: 'https://…', 'data-testid': 'keeper-url' }) as HTMLInputElement
        const box = errBox()
        const ok = h('div', { class: 'ok' })
        const save = h('button', { class: 'primary full', 'data-testid': 'save-settings' }, 'Save') as HTMLButtonElement
        save.onclick = action(save, box, async () => {
          await call('setSettings', { services: { indexerUrl: idx.value, relayerUrl: rel.value, hlProxyUrl: hlp.value, keeperUrl: kpr.value } })
          ok.textContent = 'Saved'
        }, 'Saving…')
        body.append(hint(`For ${s.network?.name}. Leave as they are unless you run your own: they cannot move your funds; the wallet builds and checks every transaction.`),
          field('Indexer', idx), field('Relayer', rel), field('Hyperliquid proxy', hlp), field('Bridge keeper', kpr), box, ok, save)
        break
      }
      case 'network': {
        body.append(h('div', { class: 'radio-list', 'data-testid': 'networks' }, ...s.networks.map((n: any) => {
          const r = h('input', { type: 'radio', name: 'net', checked: n.chainId === s.chainId }) as HTMLInputElement
          r.onchange = async () => { await call('setNetwork', { chainId: n.chainId }); ctx.refresh() }
          return h('label', { class: 'radio' }, r, h('span', null, n.name, n.testnet ? h('span', { class: 'tag' }, 'test') : null))
        })), hint('Sites pick their own network; this is the one the wallet screens use.'))
        break
      }
      case 'sites':
        void sitesList(body)
        break
      case 'name':
        namePage(body)
        break
      case 'theme':
        themeSettings(body)
        break
      case 'wallets':
        void walletsList(ctx, body)
        break
      case 'password': {
        const a = h('input', { type: 'password', placeholder: 'Current password' }) as HTMLInputElement
        const b = h('input', { type: 'password', placeholder: 'New password (at least 8 characters)' }) as HTMLInputElement
        const c = h('input', { type: 'password', placeholder: 'Repeat new password' }) as HTMLInputElement
        const box = errBox()
        const ok = h('div', { class: 'ok' })
        const btn = h('button', { class: 'primary full' }, 'Change password') as HTMLButtonElement
        btn.onclick = action(btn, box, async () => {
          if (b.value.length < 8) throw new Error('Use at least 8 characters.')
          if (b.value !== c.value) throw new Error('The new passwords do not match.')
          await call('changePassword', { oldPassword: a.value, newPassword: b.value })
          a.value = b.value = c.value = ''
          ok.textContent = 'Password changed'
        })
        body.append(a, b, c, box, ok, btn)
        break
      }
      case 'about': {
        const mode = segmented([['popup', 'Popup'], ['sidepanel', 'Side panel']] as const, s.settings?.openIn === 'sidepanel' ? 'sidepanel' : 'popup',
          (v) => void call('setSettings', { openIn: v }).then(() => { s.settings.openIn = v }), 'openin')
        body.append(h('p', { class: 'field-label' }, 'Open Sotto in'), mode,
          hint('Side panel: the wallet stays open next to the page you are on. You can also open it any time from the menu.'),
          h('p', { class: 'field-label' }, 'About'),
          h('div', { class: 'kvlist' },
            h('div', null, h('span', null, 'Version'), h('b', null, chrome.runtime.getManifest?.().version ?? '—')),
            h('div', null, h('span', null, 'Network'), h('b', null, s.network?.name ?? '—'))),
          h('p', { class: 'field-label' }, 'Links'),
          h('div', { class: 'kvlist kvlinks', 'data-testid': 'about-links' },
            ...BRAND.links.map((l) => {
              const u = new URL(l.url)
              const shown = (u.host + u.pathname).replace(/\/$/, '')
              return h('button', { type: 'button', class: 'kvlink', 'data-testid': `about-link-${l.id}`, 'data-url': l.url, title: l.url,
                onclick: () => void chrome.tabs.create({ url: l.url }) },
                h('span', null, icon(l.icon, 16), l.label),
                h('b', null, shown, icon('external', 12)))
            })))
        break
      }
      case 'reset': {
        const pw = h('input', { type: 'password', placeholder: 'Your password' }) as HTMLInputElement
        const box = errBox()
        const btn = h('button', { class: 'danger full' }, 'Remove every wallet from this browser') as HTMLButtonElement
        btn.onclick = action(btn, box, async () => { await call('reset', { password: pw.value }); ctx.refresh() })
        body.append(h('div', { class: 'note bad' }, icon('alert', 16), h('span', null, 'Only the recovery phrases bring the wallets back, public and private. Make sure you have every one of them.')), pw, box, btn)
        break
      }
    }
    return [pageHead(titles[k], backToSettings), body]
  })
}

const NAME_STATE: Record<string, string> = {
  free: 'Free', taken: 'Taken', 'other-wallet': 'Points to other keys', missing: 'Post-quantum key missing',
  stale: 'Post-quantum key stale', 'other-key': 'Another wallet\'s key', ok: 'Ready: can be paid', unavailable: 'Not available yet',
}

/**
 * Settings → @name: look up a name for the selected account and fix it. Register (two transactions: the name, then
 * its post-quantum key) or set the post-quantum key of a name already pointing here (one). Both come from the selected
 * public account, which pays the gas and is publicly linked to the name.
 */
function namePage(body: HTMLElement) {
  const input = h('input', { placeholder: '@yourname', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'name-input' }) as HTMLInputElement
  const out = h('div', { 'data-testid': 'name-status' })
  const box = errBox()
  const check = h('button', { class: 'primary full', 'data-testid': 'name-check' }, 'Check') as HTMLButtonElement
  const show = (st: any) => {
    const fix = st.action === 'register'
      ? h('button', { class: 'primary full', 'data-testid': 'name-register' }, st.state === 'free' ? `Register @${st.name} (2 transactions)` : `Point @${st.name} to this wallet (2 transactions)`) as HTMLButtonElement
      : st.action === 'set-pq-key'
        ? h('button', { class: 'primary full', 'data-testid': 'name-set-pq' }, 'Set post-quantum key (1 transaction)') as HTMLButtonElement
        : null
    if (fix) {
      fix.onclick = action(fix, box, async () => {
        const r = await call(st.action === 'register' ? 'nameRegister' : 'nameSetPqKey', { name: st.name })
        show(r.status)
      }, 'Waiting for the transactions…')
    }
    out.replaceChildren(
      h('div', { class: 'kvlist' },
        h('div', null, h('span', null, 'Name'), h('b', null, `@${st.name}`)),
        h('div', null, h('span', null, 'Status'), h('b', { 'data-testid': 'name-state', 'data-state': st.state }, NAME_STATE[st.state] ?? st.state)),
        st.controller ? h('div', null, h('span', null, 'Controller'), h('b', { class: 'mono' }, shortAddr(st.controller))) : null),
      hint(st.message),
      ...(fix ? [fix] : []))
  }
  check.onclick = action(check, box, async () => show(await call('nameStatus', { name: input.value })), 'Reading…')
  body.append(
    hint('A name lets people pay you with @name instead of your long address. Since the post-quantum notes a name also needs your post-quantum key in the second name registry; without it nobody can pay it.'),
    hint('Registering and setting the key are public transactions from your selected public account: that account is linked to the name for everyone to see. Use an account you do not mind linking.'),
    field('Name', input), box, check, out)
}

async function sitesList(body: HTMLElement) {
  body.replaceChildren(h('p', { class: 'muted loading' }, 'Loading…'))
  let sites: any[]
  try {
    sites = await call('sites')
  } catch (e) {
    body.replaceChildren(errorBlock(e, () => void sitesList(body)))
    return
  }
  const again = () => void sitesList(body)
  body.replaceChildren(
    sites.length
      ? h('div', { class: 'site-list', 'data-testid': 'sites' }, ...sites.map((x) => h('div', { class: 'site', 'data-origin': x.origin },
          h('div', { class: 'grow' },
            h('b', null, new URL(x.origin).host),
            x.accounts.length ? h('div', { class: 'muted mono' }, x.accounts.map(shortAddr).join(', ')) : null,
            x.connect?.tier === 'dapp' ? h('div', { class: 'muted', 'data-testid': 'site-dapp' }, 'Private wallet: can ask for payments, swaps and your private address. Each opens a window.') : null,
            x.connect && !x.connect.tier ? h('div', { class: 'muted', 'data-testid': 'site-connect' }, `Sotto Connect · private balance ${x.connect.balancesShared ? 'shown' : 'hidden'}`) : null,
            x.connect?.session ? h('div', { class: 'muted', 'data-testid': 'site-session' },
              `Trading session: ${x.connect.session.kinds.join(', ')} · ${usd(x.connect.session.spentUsd)} of ${usd(x.connect.session.maxSpendUsd)} · until ${new Date(x.connect.session.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`) : null,
            x.connect && !x.connect.tier ? h('div', { class: 'row' },
              h('button', { class: 'chip', 'data-testid': 'site-share', onclick: async () => { await call('siteBalances', { origin: x.origin, shared: !x.connect.balancesShared }); again() } }, x.connect.balancesShared ? 'Hide private balance' : 'Show private balance'),
              x.connect.session ? h('button', { class: 'chip', 'data-testid': 'site-end-session', onclick: async () => { await call('siteEndSession', { origin: x.origin }); again() } }, 'End trading session') : null) : null),
          h('button', { class: 'chip danger', onclick: async () => { await call('revokeSite', { origin: x.origin }); again() } }, 'Disconnect'))))
      : h('div', { class: 'empty-state' }, icon('link', 28, 1.6), h('b', null, 'No connected sites'), h('span', null, 'When a site asks to connect, a window opens and you choose which accounts it sees.')),
    hint('Connected sites see the accounts you chose and their public activity. Only sottoprivacy.xyz can ask for your private balance, and only after you allow it.'))
}

async function walletsList(ctx: Ctx, body: HTMLElement) {
  const list: any[] = await call('walletsList').catch(() => [])
  const rows: Child[] = list.map((w) => {
    const name = h('input', { value: w.name ?? '', 'aria-label': 'Wallet name' }) as HTMLInputElement
    const save = h('button', { class: 'chip' }, 'Rename') as HTMLButtonElement
    save.onclick = async () => { await call('walletRename', { id: w.id, name: name.value }); ctx.refresh() }
    const parts: Child[] = [h('div', { class: 'row' }, name, save), h('div', { class: 'muted mono' }, w.address ? shortAddr(w.address) : '', w.selected ? ' · in use' : '')]
    if (!w.selected) parts.push(h('button', { class: 'chip', 'data-testid': `wallet-use-${w.id}`, onclick: async () => { await call('walletSelect', { id: w.id }); ctx.refresh() } }, 'Use this wallet'))
    if (w.id !== 'main') {
      const pw = h('input', { type: 'password', placeholder: 'Password to remove' }) as HTMLInputElement
      const box = errBox()
      const rm = h('button', { class: 'chip danger' }, 'Remove from this browser') as HTMLButtonElement
      rm.onclick = action(rm, box, async () => { await call('walletRemove', { id: w.id, password: pw.value }); ctx.refresh() })
      parts.push(h('details', null, h('summary', { class: 'muted' }, 'Remove'), hint('Only its recovery phrase brings it back.'), pw, box, rm))
    }
    return h('div', { class: 'wallet-item' }, ...parts)
  })
  body.replaceChildren(...(rows as Node[]),
    listRow({ icon: 'plus', title: 'Create a new wallet', onclick: () => walletAddPage(ctx, 'new') }),
    listRow({ icon: 'key', title: 'Import a recovery phrase', onclick: () => walletAddPage(ctx, 'import') }),
    hint('Each wallet has its own recovery phrase; one password opens them all. Each account of a wallet has its own public and private address.'))
}

/** add a wallet: a new phrase (shown once, with a check box) or an imported one; needs the current password */
export function walletAddPage(ctx: Ctx, mode: 'new' | 'import') {
  ctx.page((back) => {
    const phrase = h('textarea', { rows: 3, placeholder: '12 or 24 words', 'data-testid': 'wallet-add-phrase', spellcheck: 'false', autocomplete: 'off' }) as HTMLTextAreaElement
    const words = h('div')
    const wrote = h('input', { type: 'checkbox' }) as HTMLInputElement
    const name = h('input', { placeholder: 'Name (optional)', 'data-testid': 'wallet-add-name' }) as HTMLInputElement
    const pw = h('input', { type: 'password', placeholder: 'Your password', 'data-testid': 'wallet-add-password' }) as HTMLInputElement
    const box = errBox()
    const add = h('button', { class: 'primary full', 'data-testid': 'wallet-add' }, mode === 'new' ? 'Create wallet' : 'Import wallet') as HTMLButtonElement
    if (mode === 'new') {
      void call('generate').then((w: string) => {
        phrase.value = w
        words.replaceChildren(h('div', { class: 'words' }, w.split(' ').map((x, i) => h('div', null, h('span', null, i + 1), x))))
      })
    }
    add.onclick = action(add, box, async () => {
      if (mode === 'new' && !wrote.checked) throw new Error('Write the words down first: they are the only way back to this wallet.')
      await call('walletAdd', { mnemonic: phrase.value, password: pw.value, name: name.value })
      pw.value = phrase.value = ''
      ctx.refresh()
    }, 'Adding…')
    return [
      pageHead(mode === 'new' ? 'New wallet' : 'Import wallet', back),
      h('div', { class: 'pagebody' },
        mode === 'new'
          ? [h('div', { class: 'note bad' }, icon('alert', 16), h('span', null, 'Write these words on paper, in order. They are the only backup of this wallet.')), words, h('label', { class: 'check' }, wrote, 'I wrote the words down')]
          : [hint('A phrase from another Sotto wallet (e.g. sottoprivacy.xyz) gives the same public and private address here.'), phrase],
        name, pw, box, h('div', { class: 'sticky-cta' }, add)),
    ]
  })
}
