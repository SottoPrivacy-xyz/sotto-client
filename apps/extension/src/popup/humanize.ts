/**
 * Plain-language error texts for the popup. The worker and the client library throw short technical messages (relayer status
 * codes, RouteCheck details, viem errors); the user sees one human sentence with what to do next, and the original
 * message stays available as a secondary "Details" line. Pure (no DOM), unit-tested in test/humanize.test.ts.
 *
 * Display only: this never changes the messages or codes the worker sends to sites (Sotto Connect / EIP-1193).
 */
export interface HumanError {
  /** one sentence for the user, with the next step */
  text: string
  /** the original message, when it differs from `text` */
  detail?: string
}

/**
 * Nothing private can pay the relayer fee: a token the relayer cannot price (a stock, a meme) and no private WHYPE note at
 * all. Said with the quote (before the click) and for the error. A WHYPE note held by a quick-buy ticket is not this case:
 * it pays a user's action.
 */
export const NO_FEE_FUNDS_TEXT = 'This token cannot pay the network fee, and this wallet has no private HYPE for it. Make a little HYPE private (Make private), then try again.'

/** [pattern, sentence, plain]: `plain` rules answer a simple input / wallet message, so no "Details" is kept */
type Rule = [RegExp, string | ((m: RegExpMatchArray) => string), boolean?]

const RULES: Rule[] = [
  // first: the relay has the transaction, whatever stopped the action afterwards. Never "nothing was sent" here
  [/earlier try went through/i, 'Your earlier try went through, so no second one was made. Check your balance, and do it again only if you want another one.'],
  [/may still go through.*takes its notes again after (.+?)\.?$/i,
    (m) => `The relay service refused this, but it may still go through. Check your balance or Activity first. The same again works only after ${m[1]}.`],
  [/refused.*may still go through/i, 'The relay service refused this, but it may still go through. Check your balance or Activity before you try again.'],
  [/may still go through/i, 'The relay service gave no clear answer. This may still go through: check your balance or Activity before you try again.'],

  // wallet / onboarding
  [/^wrong password$/i, 'Wrong password. Check the keyboard layout and Caps Lock, then try again.', true],
  [/too many attempts, wait (\d+) s/i, (m) => `Too many wrong passwords. Wait ${m[1]} seconds, then try again.`, true],
  [/invalid seed phrase/i, 'These words are not a valid seed phrase. Check the spelling and the order of the words.', true],
  [/a wallet already exists/i, 'A wallet already exists in this browser. Erase it first (Forgot password) to import another one.', true],
  [/wallet is locked/i, 'The wallet is locked. Unlock it and try again.', true],
  [/no response from the wallet|Receiving end does not exist|Could not establish connection|Extension context invalidated/i,
    'The wallet did not answer. Close this window and open it again.'],
  [/This request is no longer pending/i, 'This request was already answered, or the site closed it.', true],
  [/user rejected|user denied/i, 'Cancelled.', true],

  // input
  [/is not a valid decimal number|Enter a valid amount|^enter an amount$/i, 'Enter the amount as a number, for example 0.5.'],
  [/^Address ".*" is invalid|^Enter a valid 0x address$/i, 'Enter a valid public address (0x followed by 40 characters).'],
  [/old (pre-launch|Sotto) address format/i, 'This is an old private address format. Ask the recipient for their current address (198 characters, starting with sotto1).'],
  [/invalid .*private address/i, 'That is not a valid private address. It starts with sotto1 and is 198 characters long, or use an @name.'],
  [/payment link carries a post-quantum key that does not match/i, 'This payment link is damaged or altered (its key does not match its address). Ask the recipient for a new one.', true],
  [/not in the key directory/i, 'The recipient has not published their key yet. Ask them to open their Sotto wallet once, or to send you a payment link (it carries the key).', true],
  [/post-quantum key does not match the address/i, 'The key directory returned a wrong key for this address, so nothing was sent. Ask the recipient for a payment link.', true],
  [/@names are not available yet/i, 'Sending to @names is not available yet. Paste the full private address (sotto1…) instead.', true],
  [/^@(\w+) has no post-quantum key yet/i, (m) => `@${m[1]} has not been updated for the new keys yet. Ask its owner for their private address (sotto1…).`, true],
  [/^invalid @name$/i, 'That @name is not valid: use letters, digits and _ (up to 32 characters).', true],
  [/^@(\w+) is not registered/i, (m) => `@${m[1]} is not registered. Check the name, or paste the private address (sotto1…).`, true],
  [/pick two different tokens/i, 'Pick two different tokens.', true],
  [/unknown token on this network/i, 'This token is not supported on this network.'],

  // balances and amounts
  [/insufficient private balance/i, 'Not enough in your private balance for this amount, fees included. Try a smaller amount.', true],
  [/^not enough tokens$/i, 'Not enough of this token on your public account. Lower the amount or add funds first.', true],
  [/not enough HYPE for the network fee of this deposit/i, 'Not enough HYPE on this public account for the network fee, so the deposit was not sent. Add a little HYPE (0.005 is enough) and try again.', true],
  [/exceeds the balance of the account|insufficient funds/i, 'Not enough HYPE on this public account to pay the network fee.'],
  [/amount is smaller than the relayer fee/i, 'This amount is smaller than the network fee. Enter a larger amount.', true],
  [/note too small to split|nothing to sell/i, 'There is nothing (or too little) of this token in your private balance to do that.'],

  // swaps and tickets
  [/no route for this pair|^No route/i, 'No swap route for this pair right now. Try a smaller amount or another token.'],
  [/RouteCheckError|not the adapter|is not allowed in a Sotto swap|calldata|unknown swap target|takes nothing out/i,
    'The swap route failed the wallet\'s safety check, so nothing was sent. Try again in a moment.'],
  [/ticket was proved on a root/i, 'A pre-proved ticket was out of date. Try again: the wallet proves a fresh one.'],
  [/more than what was confirmed/i, 'The network fee changed since the quote. Nothing was sent: check the new amounts and try again.'],
  [/quote expired|quote is outdated|price moved|^slippage: the price is/i, 'The price changed since the quote. Get a new quote and try again.'],

  // relayer (the service that submits private transactions)
  [/temporarily refused after a failed attempt; retry after ([^ (]+)/i,
    (m) => `An earlier attempt with these funds failed, so they rest until ${m[1]}. Try again after that.`],
  [/RELAYER_FEE_TOO_HIGH/, 'The relay fee is unusually high right now, so the wallet stopped. Nothing was sent; try again later.'],
  // only when there is no private WHYPE at all: one held by a quick-buy ticket pays a user's action (mainnet fork 2026-12-11)
  [/RELAYER_FEE_UNPRICEABLE|relayer cannot price this token|cannot bound a relayer fee/i, NO_FEE_FUNDS_TEXT],
  [/RELAYER_NOT_TRUSTED/, 'The relay service is not the expected one, so the wallet stopped. Check the relayer URL in Settings.'],
  [/relayer tx timeout/i, 'The relay did not confirm in time. It may still go through: check your balance or Activity before you try again.'],
  [/^relayer (4\d\d)/i, 'The relay service refused this transaction. Nothing was sent. Sync and try again.'],
  [/^relayer \d+|no relayer URL/i, 'The relay service is not responding. Nothing was sent; try again in a minute.'],

  // indexer (serves the encrypted notes)
  [/indexer is behind|stale indexer|^indexer/i, 'The private balance service is catching up. Sync again in a minute.'],

  // chain
  [/reverted|transaction .* (failed|reverted)/i, 'The transaction failed on-chain, so your funds did not move. Check the amount and try again.'],

  // network / services
  [/429|Too Many Requests|rate limit/i, 'The service is busy. Wait a few seconds and try again.'],
  [/Failed to fetch|fetch failed|NetworkError|ERR_CONNECTION|ERR_INTERNET|ECONNREFUSED|HTTP request failed|timed? ?out|socket hang up/i,
    'Cannot reach the network right now. Check your internet connection and try again.'],
  [/bridge keeper:/i, 'The bridge service is not responding. Nothing was sent; try again in a minute.'],
]

const sentence = (s: string) => {
  const t = s.trim()
  if (!t) return 'Something went wrong. Try again.'
  const c = t[0].toUpperCase() + t.slice(1)
  return /[.!?…)]$/.test(c) ? c : `${c}.`
}

/** a thrown value (or its message) as a sentence for the user, keeping the original as `detail` */
export function humanError(e: unknown): HumanError {
  const raw = String((e as Error)?.message ?? e ?? '').trim()
  for (const [re, out, plain] of RULES) {
    const m = raw.match(re)
    if (m) {
      const text = typeof out === 'string' ? out : out(m)
      return text === raw || plain ? { text } : { text, detail: raw }
    }
  }
  const text = sentence(raw)
  return text === raw ? { text } : { text, detail: raw === text.slice(0, -1) ? undefined : raw }
}

/** just the sentence (inline status lines) */
export const humanText = (e: unknown) => humanError(e).text
