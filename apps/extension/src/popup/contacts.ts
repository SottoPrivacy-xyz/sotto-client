/**
 * Contacts (address book) in the popup: the Contacts page (Settings → Contacts, or "Manage" in the picker) and the
 * pieces the Send page uses — a picker next to the recipient, the contact's name under a typed address, and
 * "Save to contacts" after a send to a new address.
 *
 * The list is the wallet in use's, kept in its encrypted state by the background (background/contacts.ts); the popup
 * holds a copy in memory while a page is open. Matching and search: wallet-core contacts.ts.
 */
import { CONTACT_KIND_LABEL, contactKind, findContact, searchContacts, shortContactAddress, type Contact, type ContactKind } from '@sotto/wallet-core/contacts'
import { h, call, errBox, action, errorBlock, hint } from './dom'
import { icon, pageHead, overlay, tag, copyButton } from './ui'
import type { Ctx } from './wallet'

const kindTag = (c: Contact) => tag(CONTACT_KIND_LABEL[c.kind], c.kind === 'private' ? 'private' : '')

const emptyState = () => h('div', { class: 'empty-state', 'data-testid': 'contacts-empty' }, icon('book', 28, 1.6), h('b', null, 'No contacts yet'),
  h('span', null, 'Save the addresses you send to. They stay on this device, locked with your wallet.'))

/** Settings → Contacts: add, rename, delete, search */
export function contactsPage(ctx: Ctx, backTo?: () => void, prefill?: { address?: string }) {
  ctx.page((back) => {
    let list: Contact[] = []
    const q = h('input', { class: 'search', placeholder: 'Search by name', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'contacts-search' }) as HTMLInputElement
    const rows = h('div', { class: 'contact-list', 'data-testid': 'contacts' })
    const draw = () => {
      const shown = searchContacts(list, q.value)
      if (!list.length) return rows.replaceChildren(emptyState())
      if (!shown.length) return rows.replaceChildren(h('p', { class: 'muted contact-none' }, 'No contact with that name.'))
      rows.replaceChildren(...shown.map(row))
    }
    const set = (l: Contact[]) => { list = l; draw() }
    const row = (c: Contact): HTMLElement => {
      const box = errBox()
      const el = h('div', { class: 'contact-row', 'data-testid': 'contact', 'data-kind': c.kind })
      const view = () => el.replaceChildren(
        h('div', { class: 'contact-main' },
          h('div', { class: 'row' }, h('b', { class: 'contact-name', 'data-testid': 'contact-name' }, c.name), kindTag(c)),
          h('span', { class: 'muted mono', title: c.address }, shortContactAddress(c.address))),
        h('div', { class: 'row' },
          copyButton(() => c.address, 'Copy address'),
          h('button', { class: 'chip', 'data-testid': 'contact-rename', onclick: edit }, 'Rename'),
          h('button', { class: 'chip danger', 'data-testid': 'contact-delete', onclick: confirmDelete }, 'Delete')),
        box)
      const edit = () => {
        const name = h('input', { value: c.name, maxlength: 40, 'aria-label': 'Contact name', 'data-testid': 'contact-rename-input' }) as HTMLInputElement
        const save = h('button', { class: 'chip', 'data-testid': 'contact-rename-save' }, 'Save') as HTMLButtonElement
        save.onclick = action(save, box, async () => set(await call('contactsRename', { id: c.id, name: name.value })))
        name.onkeydown = (e) => { if (e.key === 'Enter') save.click(); if (e.key === 'Escape') view() }
        el.replaceChildren(h('div', { class: 'row' }, name, save, h('button', { class: 'chip', onclick: view }, 'Cancel')), box)
        name.focus()
      }
      const confirmDelete = () => {
        const yes = h('button', { class: 'chip danger', 'data-testid': 'contact-delete-yes' }, 'Delete') as HTMLButtonElement
        yes.onclick = action(yes, box, async () => set(await call('contactsRemove', { id: c.id })))
        el.replaceChildren(h('div', { class: 'row' }, h('span', { class: 'grow' }, `Delete “${c.name}”?`), yes, h('button', { class: 'chip', onclick: view }, 'Cancel')), box)
      }
      view()
      return el
    }
    q.oninput = draw

    // add
    const name = h('input', { placeholder: 'Name', maxlength: 40, autocomplete: 'off', 'data-testid': 'contact-add-name' }) as HTMLInputElement
    const addr = h('input', { placeholder: 'sotto1… or 0x… address', value: prefill?.address ?? '', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'contact-add-address' }) as HTMLInputElement
    const kindLine = h('div', { class: 'kindline' })
    const showKind = () => {
      const k = contactKind(addr.value)
      kindLine.className = `kindline${k === 'private' ? ' private' : ''}`
      kindLine.replaceChildren(...(k ? [icon(k === 'private' ? 'shieldCheck' : 'globe', 16), h('span', null, k === 'private' ? 'Private address: payments to it stay private.' : 'Public address: payments to it are visible on chain.')] : []))
    }
    addr.oninput = showKind
    const addBox = errBox()
    const add = h('button', { class: 'primary full', 'data-testid': 'contact-add' }, 'Save contact') as HTMLButtonElement
    add.onclick = action(add, addBox, async () => {
      set(await call('contactsAdd', { name: name.value, address: addr.value }))
      name.value = addr.value = ''
      showKind()
    }, 'Saving…')
    showKind()

    const load = async () => {
      rows.replaceChildren(h('p', { class: 'muted loading' }, 'Loading…'))
      try { set(await call('contactsList')) } catch (e) { rows.replaceChildren(errorBlock(e, () => void load())) }
    }
    void load()
    if (prefill?.address) queueMicrotask(() => name.focus())
    return [
      pageHead('Contacts', backTo ?? back),
      h('div', { class: 'pagebody', 'data-testid': 'contacts-page' },
        h('div', { class: 'search-wrap' }, icon('search', 16), q),
        rows,
        h('p', { class: 'field-label' }, 'Add a contact'),
        name, addr, kindLine, addBox, add,
        hint('Contacts are kept only on this device, encrypted with this wallet. Each wallet has its own list.')),
    ]
  })
}

/**
 * The Send page's contacts: a "Contacts" button for the label row, a line that names the contact of the typed address,
 * and a "Save to contacts" offer after a send to an address not saved yet. `kinds()`: what the form can send to now
 * (the public account cannot pay a private address).
 */
export function contactsField(input: HTMLInputElement, o: { kinds: () => readonly ContactKind[]; manage: () => void }) {
  let list: Contact[] = []
  const line = h('div', { class: 'kindline contact-match', 'data-testid': 'send-contact' })
  const saveEl = h('div', { class: 'contact-save', hidden: true, 'data-testid': 'contact-save' })
  let offeredFor = ''
  const match = () => {
    const c = input.value.trim() ? findContact(list, input.value) : undefined
    line.replaceChildren(...(c ? [icon('book', 14), h('span', null, 'Contact: ', h('b', null, c.name))] : []))
    if (offeredFor && input.value.trim() !== offeredFor) { saveEl.hidden = true; offeredFor = '' }
  }
  const load = () => call('contactsList').then((l: Contact[]) => { list = l; match() }).catch(() => {})
  input.addEventListener('input', match)

  const button = h('button', { type: 'button', class: 'chip contact-pick', 'data-testid': 'send-contacts' }, icon('book', 14), 'Contacts') as HTMLButtonElement
  button.onclick = () => {
    const kinds = o.kinds()
    const q = h('input', { class: 'search', placeholder: 'Search by name', autocomplete: 'off', spellcheck: 'false', 'data-testid': 'contact-pick-search' }) as HTMLInputElement
    const box = h('div', { class: 'picker-list', 'data-testid': 'contact-pick-list' })
    const close = overlay(h('div', { class: 'sheet-box tall' },
      h('div', { class: 'sheet-head' }, h('b', null, 'Contacts'),
        h('div', { class: 'row' }, h('button', { class: 'chip', 'data-testid': 'contacts-manage', onclick: () => { close(); o.manage() } }, 'Manage'),
          h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close')))),
      h('div', { class: 'search-wrap' }, icon('search', 16), q), box))
    const draw = () => {
      const all = searchContacts(list, q.value)
      const usable = all.filter((c) => kinds.includes(c.kind))
      if (!list.length) return box.replaceChildren(emptyState())
      if (!usable.length) return box.replaceChildren(h('p', { class: 'muted contact-none' }, all.length ? 'Only private contacts match: send to them from your private balance.' : 'No contact with that name.'))
      box.replaceChildren(...usable.map((c) => h('button', { class: 'pick-row', 'data-testid': 'contact-pick', onclick: () => {
        close()
        input.value = c.address
        input.dispatchEvent(new Event('input')) // the page re-checks the recipient as if typed
      } },
      h('span', { class: 'pick-main' }, h('b', null, c.name), h('span', { class: 'muted mono' }, shortContactAddress(c.address))),
      h('span', { class: 'pick-right' }, kindTag(c)))))
    }
    q.oninput = draw
    draw()
    void load().then(draw)
    q.focus()
  }

  /** after a successful send to `to`: offer to save it when it is an address not in the list (true = `saveEl` shows it) */
  const offer = (to: string): boolean => {
    const v = to.trim()
    if (!contactKind(v) || findContact(list, v)) return false
    offeredFor = v
    const name = h('input', { placeholder: 'Name', maxlength: 40, autocomplete: 'off', 'data-testid': 'contact-save-name' }) as HTMLInputElement
    const box = errBox()
    const save = h('button', { class: 'chip', 'data-testid': 'contact-save-btn' }, 'Save') as HTMLButtonElement
    save.onclick = action(save, box, async () => {
      list = await call('contactsAdd', { name: name.value, address: v })
      saveEl.replaceChildren(h('div', { class: 'ok' }, `Saved to contacts as “${name.value.trim()}”.`))
      offeredFor = ''
      match()
    })
    name.onkeydown = (e) => { if (e.key === 'Enter') save.click() }
    saveEl.replaceChildren(h('span', { class: 'field-label' }, 'Save to contacts?'), h('div', { class: 'row' }, name, save), box)
    saveEl.hidden = false
    return true
  }

  void load()
  return { button, line, saveEl, offer }
}
