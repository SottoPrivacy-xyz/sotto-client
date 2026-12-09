/**
 * Address book of the wallet in use (Settings → Contacts, the Send page's picker). The list lives in the keyring's
 * encrypted state (PrivateState.contacts): XChaCha20-Poly1305 under the wallet's data key, so it is unreadable while
 * locked and goes with its wallet (each wallet of the extension has its own list). Never sent anywhere.
 * Checks and list rules: wallet-core contacts.ts / contactBook.ts (the same as the site wallet).
 */
import { CONTACT_METHODS, contactBook, contactCall } from '@sotto/wallet-core/contactBook'
import type { Keyring } from '@sotto/wallet-core/keyring'

/** the address book of the keyring `ring()` returns (the active wallet: re-read at every call) */
export function keyringContacts(ring: () => Keyring) {
  return contactBook({
    read: async () => ring().state.contacts ?? [], // throws "wallet is locked" while locked
    write: (list) => ring().update((s) => void (s.contacts = list)),
  })
}

/** the popup's `contacts*` actions (contactsList, contactsAdd, contactsRename, contactsRemove) */
export function contactsUi(ring: () => Keyring): Record<string, (a: any) => Promise<unknown>> {
  const out: Record<string, (a: any) => Promise<unknown>> = {}
  for (const k of Object.keys(CONTACT_METHODS)) out[k] = async (a) => contactCall(keyringContacts(ring), k, a ?? {})
  return out
}
