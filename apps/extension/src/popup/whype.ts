/** the vault pays HYPE out as WHYPE: wallets such as MetaMask show only native HYPE, so the Send page says it before a withdrawal */
export const WHYPE_ARRIVES = 'Arrives as WHYPE (wrapped HYPE, 1:1). Unwrap it to HYPE on the Account page, or add the WHYPE token in your wallet.'

/** the private balance's HYPE (the pool holds WHYPE; the list may name it either way) */
export const isPrivateHype = (t: { symbol?: string } | null | undefined): boolean => !!t && /^W?HYPE$/i.test(String(t.symbol ?? ''))
