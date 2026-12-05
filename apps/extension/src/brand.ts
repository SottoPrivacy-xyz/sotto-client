/**
 * BRAND CONFIG — the ONLY place that holds the product's user-visible name, logo and brand texts.
 * The product is "Sotto". A rename of the extension brand is a change to
 * this one file (then rebuild); the client library's name-bearing key/signature strings live in packages/client/src/domains.ts.
 *
 * Used by: manifest.json (build.ts), toolbar/popup UI, EIP-6963 provider info (name, rdns, icon), the injected
 * provider flag. Toolbar / store PNG icons are static/icons/icon-<size>.png (the transparent Overlap mark, SOTTO-MARK-FINAL-1024.png).
 *
 * HARD RULE: nothing here may feed key derivation, encryption labels, storage keys, message channels or any message
 * the user signs. Those use brand-neutral constants (src/shared/constants.ts) so a rename never changes anyone's keys
 * or invalidates stored data. The client library still has name-dependent derivation labels; they are listed in ARCHITECTURE.md
 * ("Name-dependent constants") and must be decided by the backend team, not here.
 */
export const BRAND = {
  /** extension name in Chrome and in the store listing, popup title, EIP-6963 `info.name` */
  name: 'Sotto',
  shortName: 'Sotto',
  /** manifest description = the store's short description (max 132 characters; no absolute privacy claims) */
  description: 'Trade sotto voce. A privacy wallet for Elysium: shielded balances, private swaps, Hyperliquid perps and phishing checks.',
  /**
   * EIP-6963 reverse-DNS id. Dapps may remember it (e.g. "last used wallet"), so change it together with the name and
   * before a public release. Reverse of the project's own domain (sottoprivacy.xyz; changed from trade.sotto.wallet on 2026-12-01).
   */
  rdns: 'xyz.sottoprivacy.wallet',
  /** boolean flag set on the injected provider (`window.ethereum.isSotto`), like `isMetaMask` / `isRabby` */
  providerFlag: 'isSotto',
  /**
   * our own sites (the owner's registered domain, 2026-12-01): treated as official by the phishing check, and the only
   * origins a release build lets use Sotto Connect (exact host, https, default port; connect.ts connectOriginAllowed)
   */
  officialDomains: ['sottoprivacy.xyz', 'www.sottoprivacy.xyz'] as string[],
  /**
   * Settings → About links (opened in a new tab). Launch destinations only: never a preview / workers.dev / pages.dev
   * host. test/brand.test.ts checks they stay https on the official domain or the official X / GitHub accounts.
   */
  links: [
    { id: 'website', label: 'Website', icon: 'globe', url: 'https://sottoprivacy.xyz' },
    { id: 'docs', label: 'Docs', icon: 'book', url: 'https://sottoprivacy.xyz/docs' },
    { id: 'support', label: 'Support', icon: 'lifebuoy', url: 'https://sottoprivacy.xyz/support' },
    { id: 'privacy', label: 'Privacy policy', icon: 'lockKey', url: 'https://sottoprivacy.xyz/privacy' },
    { id: 'x', label: 'X', icon: 'xLogo', url: 'https://x.com/Sotto_Privacy' },
    { id: 'github', label: 'GitHub', icon: 'github', url: 'https://github.com/SottoPrivacy-xyz' },
  ] as { id: string; label: string; icon: string; url: string }[],
  /** prefix shown before shielded addresses in the UI (display only; the client library address format is separate) */
  privateLabel: 'Private',
  /** sky palette (brand: sky blue, clouds, frosted glass); logoBg is only used by build.ts' fallback icon renderer */
  colors: { accent: '#2f6fb4', accentInk: '#ffffff', logoBg: '#e4f0fb' },
  /**
   * The logo: the Overlap mark alone on a TRANSPARENT background (brand/sotto/export/SOTTO-MARK-FINAL-1024.png, cropped
   * to the mark, 4 px margin), 128 px WebP with alpha. Embedded as a data: URI because EIP-6963 requires one; also shown
   * in the popup. ~4 KB. The toolbar PNGs (static/icons) come from the same file.
   */
  logoWebp:
    'data:image/webp;base64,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',
  texts: {
    tagline: 'Trade sotto voce.',
    privateSection: 'Private balance',
    publicSection: 'Public balance',
  },
} as const

/** EIP-6963 icon and popup logo: the WebP inside a square SVG (a data: URI any wallet picker can show) */
export const logoDataUri = () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><image width="128" height="128" href="${BRAND.logoWebp}"/></svg>`
  return `data:image/svg+xml;base64,${typeof btoa === 'function' ? btoa(svg) : Buffer.from(svg).toString('base64')}`
}
