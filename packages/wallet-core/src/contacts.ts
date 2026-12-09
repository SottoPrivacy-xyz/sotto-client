/**
 * ADDRESS BOOK: saved recipients (name + address), shared by the extension and the site wallet.
 *
 * Pure list logic only — no client library, no storage — so the popup and the site page can import it (matching a typed
 * recipient, search) without pulling the prover code into their bundles. The full address check (client library
 * `decodePaymentLink`, viem checksum) and the storage live in contactBook.ts, which runs where the keys are (the
 * extension's background, the site wallet's worker).
 *
 * Contacts are private data: they are kept on this device only, encrypted with the wallet they belong to, and are
 * never sent to a server.
 */

export type ContactKind = 'private' | 'public'

export interface Contact {
  id: string
  name: string
  /**
   * canonical form: a public address checksummed (0x…), a private address `sotto1…` (lower case), or a payment link
   * `sotto:sotto1…?pk=…` when the user saved one (it carries the recipient's post-quantum key: pays it without the key
   * directory)
   */
  address: string
  kind: ContactKind
  addedAt: number
}

export const CONTACT_NAME_MAX = 40
export const CONTACTS_MAX = 500

const PRIVATE_HEX = 192
const PRIVATE_RE = new RegExp(`^sotto1[0-9a-f]{${PRIVATE_HEX}}$`, 'i')
const LINK_RE = new RegExp(`^sotto:sotto1[0-9a-f]{${PRIVATE_HEX}}(\\?[\\x21-\\x7e]*)?$`, 'i')
const PUBLIC_RE = /^0x[0-9a-fA-F]{40}$/

/**
 * What kind of address a text looks like (shape only; contactBook.ts checks it fully before it is saved):
 * 'private' for a sotto1… address or a sotto: payment link, 'public' for a 0x address, null otherwise (an @name too).
 */
export function contactKind(text: string): ContactKind | null {
  const t = text.trim()
  if (PRIVATE_RE.test(t) || LINK_RE.test(t)) return 'private'
  if (PUBLIC_RE.test(t)) return 'public'
  return null
}

/**
 * The identity of an address for matching: lower case, a payment link reduced to its sotto1… address. A contact saved
 * as a link matches the bare address and the other way round. null if the text is not an address.
 */
export function contactKey(text: string): string | null {
  const t = text.trim()
  const kind = contactKind(t)
  if (!kind) return null
  if (kind === 'public') return t.toLowerCase()
  return t.replace(/^sotto:/i, '').split('?')[0].toLowerCase()
}

/** a contact name: trimmed, inner spaces collapsed, at most CONTACT_NAME_MAX characters; throws when empty */
export function cleanContactName(name: unknown): string {
  const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : ''
  if (!n) throw new Error('Enter a name for the contact.')
  return [...n].slice(0, CONTACT_NAME_MAX).join('')
}

const sameName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0

/** the contact whose address is `text` (bare address or payment link, any case), if any */
export function findContact(list: readonly Contact[], text: string): Contact | undefined {
  const key = contactKey(text)
  return key ? list.find((c) => contactKey(c.address) === key) : undefined
}

/** sorted by name (case-insensitive) */
export function sortContacts(list: readonly Contact[]): Contact[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.addedAt - b.addedAt)
}

/**
 * Search by name (any part, case-insensitive); an address typed or pasted finds its contact too. `kind` limits the
 * list to what the form can use (e.g. a withdrawal needs a public address). Sorted by name.
 */
export function searchContacts(list: readonly Contact[], query = '', kind?: ContactKind): Contact[] {
  const q = query.replace(/\s+/g, ' ').trim().toLowerCase()
  const key = q ? contactKey(q) : null
  return sortContacts(list.filter((c) => (!kind || c.kind === kind) && (!q || c.name.toLowerCase().includes(q) || (key !== null && contactKey(c.address) === key))))
}

/** adds a contact (address already checked and canonical: contactBook.ts); refuses a repeated address or name */
export function addContact(list: readonly Contact[], c: Contact): Contact[] {
  if (list.length >= CONTACTS_MAX) throw new Error(`The address book is full (${CONTACTS_MAX} contacts).`)
  const dup = findContact(list, c.address)
  if (dup) throw new Error(`This address is already saved as “${dup.name}”.`)
  const name = cleanContactName(c.name)
  if (list.some((x) => sameName(x.name, name))) throw new Error(`There is already a contact named “${name}”.`)
  return [...list, { ...c, name }]
}

export function renameContact(list: readonly Contact[], id: string, name: string): Contact[] {
  const n = cleanContactName(name)
  if (!list.some((x) => x.id === id)) throw new Error('This contact no longer exists.')
  if (list.some((x) => x.id !== id && sameName(x.name, n))) throw new Error(`There is already a contact named “${n}”.`)
  return list.map((x) => (x.id === id ? { ...x, name: n } : x))
}

export function removeContact(list: readonly Contact[], id: string): Contact[] {
  return list.filter((x) => x.id !== id)
}

/** stored data back to a clean list: anything malformed is dropped (never throws) */
export function parseContacts(raw: unknown): Contact[] {
  if (!Array.isArray(raw)) return []
  const out: Contact[] = []
  for (const r of raw.slice(0, CONTACTS_MAX)) {
    if (!r || typeof r !== 'object') continue
    const x = r as Record<string, unknown>
    if (typeof x.id !== 'string' || !x.id || typeof x.name !== 'string' || !x.name.trim() || typeof x.address !== 'string') continue
    const kind = contactKind(x.address)
    if (!kind || findContact(out, x.address)) continue
    out.push({ id: x.id, name: [...x.name.trim()].slice(0, CONTACT_NAME_MAX).join(''), address: x.address.trim(), kind, addedAt: Number(x.addedAt) || 0 })
  }
  return out
}

/** short form for lists: sotto1abc…wxyz / 0x1234…abcd (a payment link shows its address) */
export function shortContactAddress(address: string): string {
  const a = address.replace(/^sotto:/i, '').split('?')[0]
  return a.startsWith('sotto1') ? `${a.slice(0, 9)}…${a.slice(-4)}` : `${a.slice(0, 6)}…${a.slice(-4)}`
}

/** the label on a contact: Private (a Sotto address) or Public (a 0x address) */
export const CONTACT_KIND_LABEL: Record<ContactKind, string> = { private: 'Private', public: 'Public' }
