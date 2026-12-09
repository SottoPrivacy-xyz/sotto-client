/**
 * ADDRESS BOOK — the checked side, run where the keys are (extension background, site wallet worker).
 *
 * Addresses are checked with the same parsers a send uses: the client library's `decodePaymentLink` for a private address or a
 * payment link (old address formats refused with the client library's message; a link's post-quantum key must match its address)
 * and viem for a 0x address (a mixed-case address must have a valid checksum).
 *
 * Storage is the caller's: `read` / `write` the whole list, encrypted with the wallet (the extension: the keyring's
 * encrypted state; the site: the wallet's encrypted store). `exclusive` runs a change alone (the site: a Web Lock per
 * wallet, so two tabs do not overwrite each other's change).
 */
import { decodePaymentLink, encodeAddress, encodePaymentLink } from '@sotto/client'
import { getAddress, isAddress } from 'viem'

import { addContact, cleanContactName, parseContacts, removeContact, renameContact, sortContacts, type Contact, type ContactKind } from './contacts'

/**
 * A typed address in its canonical form, or a plain-English error: a private address `sotto1…` (lower case), a payment
 * link `sotto:sotto1…?pk=…` (kept as a link: it carries the post-quantum key), or a checksummed 0x address.
 */
export function checkContactAddress(text: unknown): { address: string; kind: ContactKind } {
  const t = typeof text === 'string' ? text.trim() : ''
  if (!t) throw new Error('Enter an address.')
  if (t.length > 2500) throw new Error('That is not an address.')
  if (/^@/.test(t)) throw new Error('Save the full address, not an @name: a name can later point to other keys.')
  if (t.startsWith('sotto1') || t.startsWith('sotto:')) {
    let a: ReturnType<typeof decodePaymentLink>
    try {
      a = decodePaymentLink(t) // the send's own parser: old format, bad length, a link whose key does not match
    } catch (e) {
      const m = String((e as Error)?.message ?? e)
      if (/old .*address format/i.test(m)) throw new Error('This is an old Sotto address format. Ask for the current address (198 characters, starting with sotto1).')
      if (/does not match/i.test(m)) throw new Error('This payment link is damaged or altered. Ask for a new one.')
      throw new Error('That is not a valid private address. It starts with sotto1 and is 198 characters long.')
    }
    return { address: a.pqPubkey ? encodePaymentLink(a, { withKey: true }) : encodeAddress(a), kind: 'private' }
  }
  if (/^0x/i.test(t)) {
    const hex = t.slice(2)
    if (!/^[0-9a-fA-F]{40}$/.test(hex)) throw new Error('That is not a valid 0x address: it has 40 characters after 0x.')
    const noChecksum = hex === hex.toLowerCase() || hex === hex.toUpperCase()
    if (!isAddress(noChecksum ? t.toLowerCase() : t, { strict: true })) throw new Error('That is not a valid 0x address: check for a typo (the checksum does not match).')
    return { address: getAddress(t.toLowerCase()), kind: 'public' }
  }
  throw new Error('Not an address: use a private address (sotto1…) or a public one (0x…).')
}

export interface ContactStorage {
  read(): Promise<unknown>
  write(list: Contact[]): Promise<void>
  /** runs one read-change-write alone (default: as is) */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>
}

const newId = () => {
  const b = new Uint8Array(8)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * The address book's methods over one wallet's storage. Arguments come from a page: everything is checked here.
 * Every method returns the whole list, sorted by name.
 */
export function contactBook(io: ContactStorage, o: { now?: () => number; id?: () => string } = {}) {
  const now = o.now ?? Date.now
  const id = o.id ?? newId
  const alone = <T>(fn: () => Promise<T>) => (io.exclusive ? io.exclusive(fn) : fn())
  const load = async () => parseContacts(await io.read())
  const change = (fn: (list: Contact[]) => Contact[]) =>
    alone(async () => {
      const next = fn(await load())
      await io.write(next)
      return sortContacts(next)
    })
  return {
    list: async (): Promise<Contact[]> => sortContacts(await load()),
    add: (a: { name?: unknown; address?: unknown }) => {
      const name = cleanContactName(a.name)
      const { address, kind } = checkContactAddress(a.address)
      return change((list) => addContact(list, { id: id(), name, address, kind, addedAt: now() }))
    },
    rename: (a: { id?: unknown; name?: unknown }) => {
      if (typeof a.id !== 'string' || !a.id || a.id.length > 64) throw new Error('Unknown contact.')
      const name = cleanContactName(a.name)
      return change((list) => renameContact(list, a.id as string, name))
    },
    remove: (a: { id?: unknown }) => {
      if (typeof a.id !== 'string' || !a.id || a.id.length > 64) throw new Error('Unknown contact.')
      return change((list) => removeContact(list, a.id as string))
    },
  }
}

export type ContactBook = ReturnType<typeof contactBook>

/** the method names a page may call (extension: `contacts*` ui actions; site: `contacts*` account methods) */
export const CONTACT_METHODS = { contactsList: 'list', contactsAdd: 'add', contactsRename: 'rename', contactsRemove: 'remove' } as const
export type ContactMethod = keyof typeof CONTACT_METHODS

/** runs one of CONTACT_METHODS with page arguments; undefined for any other method name */
export function contactCall(book: ContactBook, method: string, args: Record<string, unknown> = {}): Promise<Contact[]> | undefined {
  if (!Object.prototype.hasOwnProperty.call(CONTACT_METHODS, method)) return undefined
  const m = CONTACT_METHODS[method as ContactMethod]
  return m === 'list' ? book.list() : book[m](args)
}
