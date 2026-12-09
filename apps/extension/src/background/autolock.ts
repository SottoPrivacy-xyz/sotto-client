/**
 * What extends the auto-lock window (review-3 M-5): only REAL user actions.
 *
 *   - input in an extension page (popup, side panel, tab, approval window): the page reports trusted pointer / key
 *     input while visible with the `userActive` UI call (throttled there);
 *   - approving or rejecting a request, and the value-moving actions the user starts from the popup;
 *   - on the official site (Sotto Connect; index.ts asks only for official origins): the value-moving requests the user clicked
 *     (swap, ticket, prepared submit, perps orders and transfers, connect / session start).
 *
 * Never: any call of a third-party site, sotto_* included (the approval itself counts); a site's EIP-1193 calls (eth_chainId / eth_accounts polling, even eth_requestAccounts: the approval itself
 * counts), Sotto reads and quote watches, the popup's background refreshes (status, portfolio, quotes, warm), and the
 * extension pages' keep-alive port pings (an open side panel or tab must not keep the wallet unlocked).
 */

/** UI calls that come from the user's own click in an extension page */
export const UI_USER_ACTIONS: ReadonlySet<string> = new Set([
  'userActive', 'approvalResolve', 'approvalReject',
  'sendPublic', 'sendPrivate', 'unshield', 'shield', 'swapPrivate', 'publicSwap', 'submitPrepared', 'buyFast', 'sellFast',
  'bridgeSend', 'hlSpotBuy', 'unwrapWhype', 'addAccount', 'select', 'walletSelect', 'setSettings',
  'perpsOrder', 'perpsOrderConfirm', 'perpsClose', 'perpsCancel', 'perpsFund', 'perpsReturn',
  'ordersCreate', 'ordersCancel', 'ordersPause', 'ordersResume', 'ordersClear',
])

/** Sotto Connect requests that are a user's click on the official site (never reads, watches or warm-ups) */
export const SOTTO_USER_ACTIONS: ReadonlySet<string> = new Set([
  'sotto_connect', 'sotto_startSession', 'sotto_swap', 'sotto_ticket', 'sotto_submitPrepared',
  'sotto_perpsFund', 'sotto_perpsOrder', 'sotto_perpsCancel', 'sotto_perpsClose', 'sotto_perpsWithdraw',
  'sotto_hyperEvmSend',
])

export type SessionEvent =
  | { from: 'ui'; action: string }
  | { from: 'site'; method: string }
  | { from: 'uiPort' }

/** true when this event is a real user action that may extend the auto-lock window */
export function extendsSession(e: SessionEvent): boolean {
  switch (e.from) {
    case 'ui':
      return UI_USER_ACTIONS.has(e.action)
    case 'site':
      return SOTTO_USER_ACTIONS.has(e.method)
    default:
      return false // keep-alive pings: the worker stays up, the auto-lock window does not move
  }
}
