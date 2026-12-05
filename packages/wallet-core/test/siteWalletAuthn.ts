/** test helper: a WebAuthn assertion as a browser would relay it (clientDataJSON + authenticatorData, base64url) */
import { sha256 } from '@noble/hashes/sha2'
import { utf8ToBytes } from '@noble/hashes/utils'

import { bytesToB64u } from '../src/siteWallet'

export function assertionFor(
  origin: string,
  challenge: string,
  credentialId: string,
  o: { origin?: string; rpId?: string; flags?: number; type?: string; crossOrigin?: boolean } = {},
) {
  const clientData = { type: o.type ?? 'webauthn.get', challenge, origin: o.origin ?? origin, crossOrigin: o.crossOrigin ?? false }
  const authData = new Uint8Array([...sha256(utf8ToBytes(o.rpId ?? new URL(origin).hostname)), o.flags ?? 0x05, 0, 0, 0, 1])
  return { credentialId, clientDataJSON: bytesToB64u(utf8ToBytes(JSON.stringify(clientData))), authenticatorData: bytesToB64u(authData) }
}
