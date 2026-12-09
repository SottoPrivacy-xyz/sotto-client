# Browser-extension wallet: architecture (milestone 1)

Chrome Manifest V3 wallet, MetaMask-like, with the Sotto shielded vault built in. Priorities: **privacy first, then
speed**. The product is Sotto: every user-visible name, logo and brand string lives in
[`src/brand.ts`](src/brand.ts) (see [Brand and name-dependent constants](#brand-and-name-dependent-constants)).

The backend is being reworked (Noir/UltraHonk proofs, indexer/relayer/wallet privacy changes). The extension
consumes `@sotto/client` only through its public exports and keeps every point that will change behind a small
interface in `src/integrations/` (see [Integration points](#integration-points)).

## 1. Pieces

```
 web page (MAIN world)          content script (isolated)        service worker (background.js)
 ┌───────────────────────┐ post  ┌──────────────────────┐ port   ┌──────────────────────────────────────┐
 │ inpage.js             │ Msg   │ content.js           │"wx-    │ provider router (EIP-1193 rules)     │
 │ EIP-1193 provider     │──────▶│ dumb relay, no state │provider│ keyring (only place with keys)       │
 │ EIP-6963 announce     │◀──────│ lazy port            │◀──────▶│ approvals · security checks          │
 │ window.ethereum (only │       └──────────────────────┘ ">     │ phishing lists · private wallet      │
 │ if nobody set it)     │                                        │ viem clients (RPC)                   │
 └───────────────────────┘                                        └───────┬───────────────┬──────────────┘
                                         runtime.sendMessage (UI actions) │               │ runtime.sendMessage
                                 ┌────────────────────────────────────────┘               │ (opt-in prover)
                     ┌───────────┴──────────────────┐                        ┌────────────┴──────────────┐
                     │ popup.html                   │                        │ offscreen.html            │
                     │ toolbar popup · #onboarding  │                        │ bb.js UltraHonk prover    │
                     │ tab · #approve/<id> windows  │                        │ + Web Workers, COI on     │
                     └──────────────────────────────┘                        └───────────────────────────┘
```

| Piece | File | Role |
|---|---|---|
| Service worker | `src/background/index.ts` | Holds decrypted keys (memory only), routes provider requests, opens approval windows, signs, runs the private wallet |
| Provider router | `src/background/provider.ts` | Pure EIP-1193 logic over an injected backend (unit-tested): permissions, chain rules, method allow/deny lists |
| Keyring | `src/background/keyring.ts` | BIP39 seed → accounts `m/44'/60'/0'/0/i` + private keys; encrypted vault; auto-lock |
| Permissions | `src/background/permissions.ts` | Per-origin account grants (stored inside the encrypted state) |
| Security | `src/background/security.ts`, `phishing.ts` | Origin check, message / typed-data / transaction analysis, local phishing + drainer lists |
| Content script | `src/content/content.ts` | Relay page ⇄ worker; top frame only; opens its port only on first use |
| Injected provider | `src/inpage/inpage.ts` | `world: "MAIN"` content script at `document_start` (Chrome 111+): no `<script>` tag injection, so page CSP does not matter and no `web_accessible_resources` are needed |
| Popup | `src/popup/popup.ts`, `perps.ts`, `dom.ts` | Onboarding, unlock, accounts, public/private balances, shield/send/unshield, Perps tab, connected sites, settings, approval screens; `popup.html#perps` = full-page trading terminal |
| Perps | `src/integrations/perps.ts`, `src/background/perpsActions.ts` | Hyperliquid from one-time accounts (section 10): funding from the vault, trading, return, recovery |
| Offscreen document | `src/offscreen/offscreen.ts` | Multithreaded UltraHonk proving (bb.js, opt-in "Faster" mode); loads the prover when it starts and keeps it warm |

## 2. Message passing

| From → to | Channel | Trust rule |
|---|---|---|
| inpage → content | `window.postMessage({channel:'wx-provider/v1', dir:'req', id, method, params})` | The page fully controls this side. Content script only checks shape and forwards |
| content → worker | `chrome.runtime.connect({name:'wx-provider'})` port | Worker takes the origin from **`port.sender.origin` (set by Chrome)**, refuses non-top frames, foreign extension ids and origins other than `https://*` / `http://localhost` |
| worker → page | same port → `postMessage` to `location.origin` | Events: `accountsChanged`, `chainChanged`, `connect` per origin |
| popup / approval window → worker | `chrome.runtime.sendMessage({ui, args})` | Accepted only if `sender.origin === chrome-extension://<own id>` (content scripts carry the page origin, so a page cannot call UI actions like `approvalResolve`) |
| popup → worker keep-alive | port `wx-ui`, ping every 20 s | Keeps the worker (and the unlocked session) alive while a window is open |
| worker → offscreen | `chrome.runtime.sendMessage({target:'offscreen', …})` | Offscreen checks `sender.id`; only `runtime` APIs exist there |

Approvals: each request gets an id and its own small window (`popup.html#approve/<id>`). The worker computes the
security report while the window opens. Closing the window = reject (4001). At most 3 pending requests per origin;
one connect prompt per origin at a time (`-32002`).

## 3. Storage

| Where | Key | Content | Protection |
|---|---|---|---|
| `chrome.storage.local` (disk) | `wx.vault.v1` | seed phrase | client `encryptVault`: scrypt (N=2^17, r=8, p=1) + XChaCha20-Poly1305 |
| `chrome.storage.local` | `wx.state.v1` | account names, selected account, **connected sites**, custom networks, indexer/relayer URLs, prover choice | XChaCha20-Poly1305, key = HKDF-SHA256(seed phrase, info `wx/state-key/v1`). Unreadable while locked, so the disk holds **no browsing history** |
| `chrome.storage.local` | `wx.settings.v1` | auto-lock minutes, popup / side panel, lock with the computer | plaintext (needed before unlock) |
| `chrome.storage.local` + extension-page `localStorage` | `wx.theme.v1` | colour theme: `system` / `light` / `dark` (`src/popup/theme.ts`; localStorage is the synchronous copy read before the first paint) | plaintext (not secret) |
| `chrome.storage.local` | `wx.icons.v1` | logos of tokens the user browsed (64 px WebP, max 300) | public images; no balances |
| `chrome.storage.session` | `wx.session.v1` | the unlocked phrase of every wallet + time of last use (v2 auto-lock) | RAM only, trusted contexts only (`setAccessLevel`), wiped on lock / expiry, gone when the browser closes |
| `chrome.storage.local` | `wx.phishing.v1` | public phishing / drainer lists | public data |
| `chrome.storage.session` (RAM, cleared on browser exit, trusted contexts only) | `wx.originChains.v1` | per-site selected chain | never on disk |
| worker memory | — | decrypted phrase, derived EVM accounts, private keys, synced notes | dropped on lock and auto-lock (and on OS lock when the user chose it) |

Addresses are never stored: they are derived after unlock. Brute force: scrypt makes each guess slow; after 5 wrong
passwords the worker adds an exponential pause.

**Auto-lock (v2, owner decision 2026-12-01).** "Ask for the password after 5 / 10 / 20 min / 1 h / 4 h / when the
browser closes", default 20 min (wallet-core `walletSession.ts`). MV3 stops an idle worker after 30 s [S4]; to keep
"opening the popup inside the window needs no password", the unlocked phrases are kept in `chrome.storage.session`
(RAM, never disk, extension contexts only) together with the time of last use. A restarted worker re-opens the
wallets from it while the window is open (no scrypt) and wipes it once expired. Lock, Reset and expiry wipe it; the
browser closing drops it. Timer + 30 s alarm (timers do not survive sleep). Tested on a fake clock (wallet-core
test/walletSession.test.ts).

**Accounts (v2).** Account i of a phrase = public address i AND private address i (client `accountsFromMnemonic`
derives the private keys per index; index 0 unchanged). Before, every account of a phrase shared account 0's private
address. The popup restarts the private wallet and perps services on account switch.

## 4. Proving, offscreen document and cross-origin isolation

Vault proofs are Noir + UltraHonk (Barretenberg bb.js, through the client library's `getHonkProver`). The wallet gets
`artifacts: { prover: routedProver }` (`src/integrations/prover.ts`), a `VaultProverLike` that forwards to the prover
chosen in Settings, so switching needs no new wallet object.

- **Packaged files only** (`build.ts`): the circuit, verification key and SRS slice (`circuits/noir/vault.json`,
  `vault.vk`, `crs.g1`, `crs.g2`, ~1 MB) are passed to bb.js as `crs`, so it never downloads the CRS from the
  Aztec CDN. bb.js embeds its WASM as base64 `data:` modules; the build writes them to `bb/barretenberg.wasm.gz` and
  `bb/barretenberg-threads.wasm.gz` and replaces those modules by their file URL (keeps ~11 MB of base64 out of the
  service worker, which is parsed on every worker start). bb.js's own Web Workers (`new URL('./main.worker.js',
  import.meta.url)`, `./thread.worker.js`) are built as `main.worker.js` / `thread.worker.js` next to the bundles.
  Noir's witness generator loads `acvm_js_bg.wasm` / `noirc_abi_wasm_bg.wasm` the same way. Extension-page CSP is at
  least `script-src 'self' 'wasm-unsafe-eval'` and cannot be relaxed (no `blob:`, no `unsafe-eval`) [S3]; nothing
  here needs more (msgpackr's optional `new Function` fast path is refused by the CSP and it falls back by itself).
- The client library's v1 Groth16 path (`prove`, per-token pools) is not used by the extension: the build stubs its `snarkjs`
  import (throws if called), so no snarkjs/ffjavascript is bundled.
- **In-worker** (default, privacy): bb.js runs directly in the service worker with 1 thread (a service worker cannot
  start Web Workers; bb.js falls back to its in-thread WASM backend because there is no `window`). The proof blocks
  the worker's event loop while it runs. The circuit inputs (they contain the spending key) never leave the context
  that holds the keys. The prover is loaded on the first proof and stays loaded until Chrome stops the worker.
- **Offscreen** (opt-in "Faster"): the **offscreen document** (`chrome.offscreen`, reason `WORKERS`, one per
  extension, only `chrome.runtime` available) [S2] loads the prover as soon as it starts (`getHonkProver`, threads =
  cores up to 16 when `crossOriginIsolated`, else 1), keeps it warm and answers `prove` messages. chrome.runtime
  messages are JSON, not structured clone, so the proof bytes come back as hex (`proofToWire` / `proofFromWire`).
- **Cross-origin isolation**: the manifest sets `cross_origin_embedder_policy: require-corp` and
  `cross_origin_opener_policy: same-origin`, which makes extension *pages* (popup, offscreen) cross-origin isolated,
  i.e. `SharedArrayBuffer` works there — needed by bb.js threads. Chrome documents that **service and shared workers
  are not cross-origin isolated** even with these keys [S1], so a threaded prover can only live in the offscreen
  document (or a page), never in the worker. Side effect: extension pages can only embed cross-origin resources that
  opt in via CORP/CORS (we embed none; `fetch` with CORS is unaffected). The e2e test asserts
  `crossOriginIsolated === true`, `state: 'ready'` and more than one thread in the offscreen document.

Measured (e2e `proverBench`: a real vault proof, hidden transfer with a gas note, through `buildVaultTransaction`,
verified against the packaged verification key, plus a one-bit-tampered proof that must fail; Playwright Chromium,
8-core Windows laptop, other workloads running): **in-worker 1.2–2.4 s** per warm proof (witness ~0.3 s),
**offscreen with 8 threads 0.5–1.0 s**; loading the prover (bb.js WASM + circuit + vk + SRS) 0.3–1.1 s once per
context lifetime. Proof: 8000 bytes. (Groth16 before: 16.6–19.8 s in-worker, 6.6–7.7 s offscreen.)

Sources:
- [S1] Chrome for Developers, *Cross-origin isolation in extensions*: https://developer.chrome.com/docs/extensions/develop/concepts/cross-origin-isolation ("service and shared workers" not isolated; manifest keys)
- [S2] *chrome.offscreen*: https://developer.chrome.com/docs/extensions/reference/api/offscreen (reasons incl. `WORKERS`, one document, runtime-only)
- [S3] *Manifest — content_security_policy*: https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy (minimum `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`, cannot be relaxed)
- [S4] *Extension service worker lifecycle*: https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle (30 s idle, API calls reset timers since 110, port messages since 114)
- [S5] *chrome.storage* (`storage.session` in memory, trusted contexts by default): https://developer.chrome.com/docs/extensions/reference/api/storage

## 5. Provider (EIP-1193 / EIP-6963)

- Announced via EIP-6963 (`info.name`, `info.rdns`, `info.icon` as data URI, from `brand.ts`), so it coexists
  with MetaMask/Rabby. `window.ethereum` is set only if empty and stays configurable.
- Supported: `eth_requestAccounts`, `eth_accounts`, `eth_coinbase`, `eth_chainId`, `net_version`,
  `wallet_switchEthereumChain`, `wallet_addEthereumChain`, `wallet_requestPermissions` / `getPermissions` /
  `revokePermissions`, `personal_sign`, `eth_signTypedData_v4`, `eth_sendTransaction`, read-only passthrough
  (`eth_call`, `eth_getBalance`, `eth_estimateGas`, logs, receipts …, see `PASSTHROUGH`).
- Refused: `eth_sign`, `eth_signTransaction`, `eth_signTypedData` v1/v3 (4200). Everything unknown: 4200.
- Per-origin rules: accounts are granted per origin (user picks which); signing requires the address to be granted
  to that origin (4100); locked → `eth_accounts` is `[]` and a signing request first opens an unlock window.
- Chains are **per site** (MetaMask-style per-dapp network): switching between known chains needs no prompt and
  affects only that site; `wallet_addEthereumChain` needs approval, `https` RPC only. Typed data whose
  `domain.chainId` differs from the site's chain is refused.
- Built-in networks: Elysium (99901, default), Elysium Testnet (99801); dev builds add Local anvil (31337) with the
  e2e deployment file embedded.

## 6. Before every signature

All checks run locally. The origin and the transaction are **not** sent to our indexer (`/v1/scan/*` would see both).

| Request | Checks (shown with verdict safe / caution / danger) |
|---|---|
| any | client `checkDomain` with the local MetaMask + ScamSniffer lists: blocklist, lookalikes/typos/homoglyphs, punycode, unknown site; "lists not loaded" warning |
| `personal_sign` | readable text vs blind bytes; raw 32-byte hash = danger; SIWE domain/address mismatch; **the client library's key-derivation message (`SOTTO_SEED_MESSAGE`) is hard-blocked** (whoever has that signature owns the private balance) |
| `eth_signTypedData_v4` | chain mismatch, EIP-2612 `Permit` (unlimited = danger, long deadline), Permit2 `PermitSingle/Batch` (unlimited = danger) and transfers, Seaport orders (danger), parties on the drainer list |
| `eth_sendTransaction` | client `explainCall` (unlimited approve, `setApprovalForAll`, Permit2, unknown function/spender), client `simulateCall` (would revert = danger), client `checkToken` for token calls (fake WHYPE/USDC, blacklist/pause/tax setters, proxy, owner), spender/receiver on the ScamSniffer drainer list, value sent to a contract |
| `wallet_addEthereumChain` | "this RPC sees your addresses and transactions" |

Danger disables the approve button until the user ticks "I understand the risk"; the key-derivation message cannot
be approved at all. Honeypot buy/sell simulation (`simulateTrade`) is not wired yet (needs to know the token being
bought; next milestone with swap decoding).

## 7. Threat model

| Threat | Mitigation |
|---|---|
| **Malicious dapp** | Sees only accounts the user granted to its origin; cannot sign without a window showing the decoded request and warnings; `eth_sign` disabled; chain-mismatched typed data refused; popup-spam limit; cannot reach UI actions (sender origin check); cannot learn the private balance or shielded address (never exposed to sites; only the official Sotto site, after the user ticks "Show my private balance", section 11) |
| **Phishing site** | Local phishing lists + lookalike detection on every connect/sign; origin shown prominently (host, full origin); key-derivation message blocked; seed phrase is never requested by any web flow (onboarding is an extension page) |
| **Compromised page / XSS on a real dapp** | Same as malicious dapp: the page can only *request*; every value it sends is rendered with `textContent` (never HTML) in the confirm window; simulation shows reverts; drainer list on spender/receiver |
| **Compromised frame / ad iframe** | Provider is injected in the top frame only; worker rejects `frameId !== 0` |
| **Clipboard** | No copy button for the seed phrase (clipboard is readable by other apps and clipboard hijackers swap addresses); address copy is explicit; unshield warns when the target is one of your own accounts (links identities) |
| **Local attacker with disk access** | Vault scrypt-encrypted; private state (sites, names, networks) encrypted; no addresses at rest; unlock throttling |
| **Local attacker with an unlocked session** | Auto-lock (default 15 min), lock on OS screen lock, reveal-phrase needs the password again and auto-hides after 30 s |
| **Other extensions** | Cannot message us (`sender.id` checks); `storage.session` restricted to trusted contexts |
| **Network observers / RPC** | RPC sees IP + queried addresses (custom RPC supported); indexer serves everyone's encrypted notes and never learns which are yours; relayer sees the proof and your IP (it cannot change recipients — `extDataHash`) |
| **Fingerprinting** | Any injected wallet is detectable via EIP-6963; we expose no `web_accessible_resources` (no file probing) and the content script opens no connection until a site uses the provider |
| **Supply chain** | Few, well-known, pinned deps (viem, @noble, esbuild); no UI framework; lockfile committed |

Out of scope for M1: hardware wallets, a malicious browser/OS, multi-chain private balances, Tor/OHTTP transport.

## 8. What never leaves the device

| Data | Leaves the device? |
|---|---|
| seed phrase, password, EVM private keys, spending key, viewing key | **never** (viewing key only if the user exports it later for an auditor) |
| which notes are yours, private balances, shielded transaction history | **never** (trial decryption is local) |
| connected sites, account names | **never** (encrypted at rest) |
| the sites you visit / sign on | **never** (phishing lists are downloaded whole, checks are local) |
| your public addresses + balances | to the chain RPC (unavoidable for public balances) |
| a deposit/withdrawal (address, token, amount) | public on-chain by design |
| a private transaction's proof | to the relayer (with your IP) |

## 9. Integration points

| Interface | File | Today | Waits for |
|---|---|---|---|
| `Prover` | `src/integrations/prover.ts`, `provers.ts` | UltraHonk (bb.js): in-worker 1 thread (default) or offscreen multithreaded; passed to the client library as `artifacts: { prover }` | — |
| `PrivateWallet` | `src/integrations/privateWallet.ts` | `SottoVaultWallet` (balances, deposit = shield, send, withdraw = unshield, fee); sync = download all commitments + trial-decrypt, cached in memory while unlocked | **vault wallet sync rework** (indexer privacy changes; incremental/persisted note cache) |
| `RelayerApi` | `src/integrations/relayer.ts` | health/fee calls only; the client library wallet creates its own `RelayerClient` internally | **relayer privacy rework** and an client option to inject the client |

Private features need a network whose deployment has `vault` plus indexer/relayer URLs (Elysium mainnet:
`packages/client/deployments/99901.json` and the public services in `src/shared/networks.ts`); on other networks the
Private tab shows a clear "unavailable" reason.

## 10. Perps (Hyperliquid, variant A)

Trading and the money path live in the client library (`hlTrading.ts`, `perpsFunding.ts`) and `services/hl-proxy`. The extension adds the screens and
runs everything in the service worker (`PerpsService`, one per network, dropped on lock).

| | |
|---|---|
| Keys | one-time account #i = client library `perpsAccount(keys, i)`, transfer keys = `perpsTransferKeys`, derived in the worker from the private keys; never sent to a page or a server. Every Hyperliquid action, Relay nonce mapping and helper transaction is signed in the worker |
| Rotation | one account per **session** (owner decision): funding opens account #nextIndex; "Close everything and end the session" cancels orders, closes positions, sells spot, returns all USDC and marks the account `closing` → `returned`; the next funding uses a new account |
| Funding | standard nominals 100 / 500 / 1,000 / 5,000 USDC, cap 5,000 per account. Quote first (Relay via the keeper's `/v1/bridge/quote`, checked by `checkPerpsFundingQuote` incl. the recomputed orderId) with the full cost breakdown (vault outflow, 0.05 % bridge fee read from `feeBps()`, 0.20 keeper fee, Relay fee, expected / guaranteed credit, relayer gas). Confirm = keeper Out job (forward 15-300 s later) + vault `spendToAdapter` (perps bridge). Stages: private payment → forwarder → Relay → credited (account value or ledger) → setup (`userSetAbstraction` standard + `approveBuilderFee`) → ready |
| Trading | `HlTrader` through hl-proxy: markets = main perps + USDC HIP-3 dexes + spot, liquid filter 24h volume ≥ $1M (toggle for all), search; market / limit (Gtc / Alo / Ioc), size in USD or coin, leverage + cross / isolated (`updateLeverage` when it changes), reduce-only, TP / SL children; HIP-3 margin is moved to its dex and spot buys get USDC moved to spot (standard account mode). Builder code 0.025 % from `NetworkConfig.perps.builder`. `NotionalCapError` → a clear "$5,000 notional cap" message. Prices: hl-proxy `/ws` `allMids` in the terminal, polling `perpsMids` as fallback; account data polled (10 s terminal, 15 s popup) |
| Return | partial "return X USDC" or everything (end of session); default **private timing** (random 5-60 min, `schedulePerpsReturn`) or now. Quote → `checkPerpsReturnQuote` → keeper In job FIRST → signed nonce mapping + `sendAsset` (via keeper `/authorize` and hl-proxy `/exchange`). Stages: waiting → sent → arrived (In forwarder balance) → back in the vault (keeper state `done`) |
| Recovery | stuck states with buttons: funding never forwarded → gas drop to the transfer's helper from the vault (0.001 WHYPE withdrawal with the relayer's gas drop) → helper `refund`; return arrived but not completed → gas drop from the account (Relay USDC → HYPE) or vault → helper `complete`; late arrival → `rescueIn` to the seed-derived fallback; nothing arrived / not sent → retry with a new transfer index; scheduled → send now / cancel. "Find my accounts" = `HlAccountBook.recover` through the proxy |
| Storage | `perps.v1.<chainId>` in the client library `EncryptedStore` over `chrome.storage.local` (key from the viewing key): account book, transfer counters, funded amounts, jobs incl. the forwarder structs + sink data (needed for self-service calls: the sink note's ciphertext is randomized, so a plan cannot be rebuilt from indexes). No keys |
| Timers | alarm `perps` every minute (while unlocked) + every status poll (≥ 8 s apart) advance the jobs |
| Config | per network: `perps.hlProxyUrl`, `perps.keeperUrl`, `perps.builder` (`src/shared/networks.ts`; Settings override the URLs), `private.deployment.perpsBridge`. Funding is disabled with a reason when the bridge, the keeper URL or the private balance is missing; trading needs only the proxy |

Not built: Relay's stuck-deposit withdrawal (ERC-1271, keeper state `failed`) is shown but has no button; funds at a
fallback address after `rescueIn` are shown (address) but not re-shielded from the UI; funding parts are sent at
confirm (no 15 min - 2 h split schedule: the Out deadline is fixed at planning time, so a delayed part would need a new
quote without the user seeing its costs).

Tests: `test/perps.test.ts` drives the background actions against `test/fakes/perpsBackend.ts` (simulated
Hyperliquid with signature recovery, Relay quotes built so the client library's orderId check passes, keeper, Elysium chain,
vault); every Hyperliquid request goes through the real `services/hl-proxy` validation.

## 11. Sotto Connect (the official site uses the private wallet)

Typed client: `packages/client/src/sottoConnect.ts`. Router:
`src/background/connect.ts` (pure, unit-tested in `test/connect.test.ts`), dispatched from the provider port for every
`sotto_*` method.

| | |
|---|---|
| Origin gate | `BRAND.officialDomains` exact hosts over https (`sottoprivacy.xyz`, `www.sottoprivacy.xyz`), plus `http://localhost` / `127.0.0.1` only when `__DEV__` (dev builds; never the store build). Anything else: the dApp tier below, or 4100 |
| Grants | per origin `{ balancesShared }` in the keyring's encrypted state (`state.connect`); connect also grants the selected public account for `eth_accounts`. "Show my private balance on this site" is unticked by default; revocable in the Sites tab |
| Trades | the SAME `PrivateWallet` (quote, swap, buyFast / sellFast with tickets) and `PerpsService` (fundQuote / fund, order, cancel, closePosition, returnFunds, endSession) calls as the popup and the terminal, so FeeGuard, routeCheck, the perps checks and the $5k cap apply unchanged. Swaps are re-quoted at execution (5002 below the quote's minOut) |
| Approvals | `sottoConnect` (balance checkbox), `sottoSession` (kinds, USD cap, expiry), `sottoAction` (swap / perps fund / order / cancel / close / withdraw: rows built in the worker, rendered as text) |
| Sessions | one per origin, worker memory only: kinds, USD spend cap reserved before each trade (released when the trade fails and nothing of it can land; kept after `OUTCOME_UNKNOWN`), max 8 h; end on lock, `chrome.idle` idle (15 min), worker restart, expiry, Sites tab. Tickets are session-only; `sotto_prepareTickets` warms the click path and runs a few background proving rounds |
| USD prices (cap only) | USDC = 1; WHYPE = HYPE mid via hl-proxy (fallback WHYPE -> USDC quote); others via a route quote into WHYPE; cached 60 s |
| Events | `sotto_balancesChanged` / `sotto_perpsChanged` (only to origins with balances shared), `sotto_sessionChanged`, `sotto_locked`, `sotto_progress`, `sotto_prepared` (speed, below) |
| Speed (click → inclusion) | see the table below; code in `packages/wallet-core/src/connect.ts` + `speed.ts`, tests in `packages/wallet-core/test/speed.test.ts` |

Speed methods (not yet in the typed client). Older wallets answer 4200, and every caller falls back to the normal path.

| Method / event | Params → result | Permission |
|---|---|---|
| `sotto_watchQuotes` | `{ tokens: Address[] }` (1..8; WHYPE ignored) → `{ watching, ttlMs, available }`. The wallet keeps fresh quotes + pre-built router calldata for every quick-buy size and ready sell ticket of each token. A watch ends 15 s after the last `sotto_watchQuotes` / `sotto_warm` | connected site; no window; nothing spent |
| `sotto_unwatchQuotes` | `{ tokens? }` → `true` (all of the site's watches without `tokens`) | unlocked |
| `sotto_warm` | — → `{ warm: true, watching }`: relayer keep-alive, ticket store, tree counters, cached WHYPE USD price; renews the site's watches. Call every ~2 s while a trade screen is visible | connected site; no window |
| `sotto_prepare` | `{ kind: 'swap', tokenIn, tokenOut, amountIn, slippageBps?, wait? }` → `{ id, kind, state: 'preparing', amountIn, expiresAt }` (with `wait: true`: when ready, incl. `amountOut`, `minOut`). The proof is made now and stays in the wallet; its notes are reserved until submit / cancel / expiry (~2 min). At most 3 per site (the oldest is cancelled). Only swaps: send / withdraw are not Connect methods | connected site; no window; nothing spent |
| `sotto_submitPrepared` | `{ id, tag? }` → `{ hash, status: 'included', viaTicket: false, reproved, expectedOut, amountIn, op?, timeline?, relayer?, blockNumber? }`. Unknown / used / expired id → 5002 `{ reason: 'PREPARED_GONE' }` | EXACTLY `sotto_swap`'s rule: inside a session with `swap` its USD cap is reserved (no window); otherwise the same `sottoAction` swap window (the numbers of the proof, "at least" re-checked after it) BEFORE the relay. Refused → the prepared notes are freed |
| `sotto_cancelPrepared` | `{ id }` → `true` / `false` | connected site |
| `tag` on `sotto_ticket` / `sotto_swap` / `sotto_submitPrepared` | `[A-Za-z0-9_.:-]{1,40}`; results also carry `op`, `timeline` (`[{ mark, at }]`), `relayer` timings, `blockNumber` | unchanged |
| event `sotto_progress` | `{ tag?, op, mark, at, hash?, blockNumber?, timings? }` per mark (click, ticket-selected, quote-ready, exec-ready, proof-ready, signed, submitted, relayer-sent, included, confirmed), only to the origin that started the action. No amounts, notes or keys | — |
| event `sotto_prepared` | `{ id, kind, state: 'ready', amountIn, amountOut, minOut, expiresAt }` or `{ id, kind, state: 'failed', error }` | — |

`sotto_watchQuotes`, `sotto_unwatchQuotes`, `sotto_warm` and `sotto_cancelPrepared` do not count as user activity
(they do not extend the auto-lock). The popup uses the same wallet calls through its own UI actions (`warm`,
`prepareSend` / `prepareUnshield` / `prepareSwap`, `preparedWait`, `submitPrepared`, `cancelPrepared`).

**Shown numbers are limits** (official site and popup swaps). `quote({ slippageBps })` asks the client library for a `swapPlan`: the
rounded amount, and who pays the relayer fee. The fee shown is a cap: the fee now, all merges of own notes included, plus room
for a 20 % rise. A private HYPE note pays it: "You pay" is the amount and the fee is a line of its own (`gasFee`, "up to");
when HYPE is also the paid token, "You pay" contains it. Otherwise the fee comes off before the rounding and "You pay" /
`amountIn` contains it (no `gasFee` then); a HYPE buy keeps its amount and has the fee on top. More than one transaction is
shown too (`transactions`). The quote's `limit` (amount, minimum, fee cap, merges) goes with `swap` / `submitPrepared`:
every path (ticket, prepared proof, proof at the click, a second proof) keeps to it, else nothing is sent and the site
gets 5002. The popup's Swap page sends only with the limit of the form as it is now.

**After a hand-over there is no "nothing was sent".** When the relayer has a proof and the action ends with an error, whatever
it was, the wallet throws `OUTCOME_UNKNOWN`: the site gets 5004 (`data.reason`, `sent: 'unknown'`, `refused`, `hash?`), never
5002, which the site answers with a second trade. The session limit stays used. 5004 with `reason: 'EARLIER_LANDED'`: an
equal earlier try went through and no second one was made. The content script answers 5004 too when the worker goes
away during a request that can move money. Proofs made ahead take over the minimum last shown, and a quote never shows more than a ready
proof guarantees, so a quick click needs no second proof. `sotto_ticket` trades are not bound to a quote.

### Third-party sites (dApp tier)

Rules, limits and error texts: `packages/wallet-core/src/connectDapps.ts`; flows: `connectDappTier.ts`; wallet-side facts
(phishing list, token list, Activity): `src/background/dapps.ts`. Typed client for websites: `@sottoprivacy/sdk/dapp`
(`packages/sotto-sdk/src/dapp.ts`). Only a backend with `dapps` opens it: the in-site wallet has none and stays
official-only. Origins: every https origin that is not official; in dev builds also `http://<name>.localhost` and
`http://[::1]` (plain `localhost` stands for the official site there).

| Method | Params → result | Window |
|---|---|---|
| `sotto_getState` | — → `{ version, capabilities: ['dapp'], connected, locked? }` (`locked` for a connected site only) | none |
| `sotto_connect` | — → the same. No public address, no `eth_accounts` grant, no balances | once per origin (plus the unlock window) |
| `sotto_disconnect` | — → `true` | none |
| `sotto_requestAddress` | — → `{ address, link }` | always |
| `sotto_requestPayment` | `{ to, token, amount, label? }` (`token`: `'USDC'`, `'HYPE'` or an address; `amount`: base units) → `{ hash, status: 'included', earlier? }` | always |
| `sotto_quote` | `{ tokenIn, tokenOut, amountIn, slippageBps? ≤ 500 }` → `{ quoteId, tokenIn, tokenOut, amountIn, amountOut, minOut, slippageBps, expiresAt }` (priced for exactly `amountIn`) | none |
| `sotto_swap` | `{ quoteId }` → `{ hash, status: 'included', earlier? }` | always, no session covers it |
| any other `sotto_*` | 4100 `{ reason: 'OFFICIAL_ONLY' }` (allowlist `DAPP_METHODS`: a new method is closed until it is added there) | — |

Grants carry `tier: 'dapp'`; neither tier accepts the other's. Events: only `sotto_disconnected` (`DAPP_EVENTS`), checked in
`SottoConnect.emit` and again in the worker's `emit`. Errors carry `data.reason` and `data.sent`: `false` = certainly
nothing was sent; 5004 with `'unknown'` = it may have been (never retry). Internal error texts never reach the site. An
amount the user cannot pay still opens the window, with Confirm off, so a site cannot probe the balance. Recipient
(@name), token and decimals are resolved before the window, the fee and a swap's amounts while it is open; Confirm works
only when all of them are shown, and those values are what is sent. Afterwards the wallet and the grant must still be the same.
`accountsChanged` on lock or wallet switch goes only to sites that saw an account.

- **The window is the limit.** The swapped amount is rounded (`roundExit`) once, for the window, and proved as it is
  (`exactIn`); "You get at least" is the floor in the proof (`minOutPer`); the relayer fee, all merges of own notes
  included, is shown as "up to" (current fee + 20 %) and enforced before proving (`SendOptions.cap`, `SPEND_OVER_CAP`).
  Quotes use the site's own amount, so the private rounding is in none of them.
- **"Not sent" needs evidence.** `sent: false` after the click means that no proof was handed to the relayer, or that the
  chain shows another transaction spent its notes (`spendOutcome`). A refusal of the relayer is no evidence: the wallet
  looks at the chain for about 7 s, then answers 5004. Further routes of one swap spend a note of the earlier
  proofs, so at most one can land.
- **Record.** `DappBook` (`dapps.ts`) writes the spend with its fingerprints into the encrypted Activity list, bound to the
  paying account, before the proof leaves. Open records are looked up after unlock, when Activity opens and
  before the same payment is shown again; while one is open the repeat warning stays. They are never dropped.
- **Repeats.** Equal = same site, recipient, token and amount, or same site, pair and amount. While an equal one is open, a
  confirmed repeat spends a note of it (`conflictWith`), so at most one of the two lands; if the earlier one did, the answer is
  its hash with `earlier: true`. Once it is settled, the same payment again is a new one (with a notice for 10 minutes).
- **No balance oracle.** Before the window only what does not depend on the wallet is looked up: the site's input, the token,
  the recipient, the price of the site's own amount. A site can make its token slow to quote for chosen amounts, so a
  look-up that depends on the notes could be timed there. Fee, merges, the rounded amount, its price and the repeat
  warning are worked out once the window is open (`approve(…, rest)`, `Approvals.request`); until then the popup shows "…"
  and `Approvals.resolve` refuses. A request ends with its window or page at once, whatever still runs. One that cannot be
  paid has Confirm off and ends in the same 4001. Windows open in steps of 500 ms after the request, which hides what the
  wallet still knows of other sites' tokens.
- **Window layout** (`src/popup/dappWindow.ts`): site (two lines at most, registrable domain complete), amount, token,
  recipient and fee are pinned, buttons too; the rest scrolls. Confirm works after one second in which the window was
  visible, focused and got no press (`confirmGuard`).
- **Limits** (`DAPP_LIMITS`) count per registrable domain (`siteDomain`: the open second levels per country and the
  common shared hosts; there is no public suffix list here, an unknown one errs towards the shorter name). A page that goes away closes its window (`gone`); a payment that is being sent
  does not use up one of the three windows of all sites.

## Brand and name-dependent constants

`src/brand.ts` is the only file with the name, short name, description, EIP-6963 `rdns`, provider flag
(`isSotto`), logo SVG (placeholder ring, also rendered to PNG icons at build time) and brand texts. The manifest is
generated from it. Internal identifiers (storage keys `wx.*`, HKDF label `wx/state-key/v1`, message channel
`wx-provider/v1`, port names) are brand-neutral on purpose: a rename changes no keys and loses no data.

Name-dependent constants that are **not** in the extension live in the client library's one constants module
`packages/client/src/domains.ts` (product name Sotto, tag `sotto`, permanent after launch):

| Where | Constant | Effect of changing |
|---|---|---|
| `domains.ts` `KEY_DOMAINS.mnemonicSeed` | `'sotto/seed/mnemonic/v1'` (seed → private keys) | every seed-phrase user gets **different private keys** (funds in old notes need the old label) |
| `domains.ts` `KEY_DOMAINS.spend` / `.view` | `'sotto/spend/v1'`, `'sotto/view/v1'` | changes spending/viewing keys for everyone |
| `domains.ts` `KEY_DOMAINS.note` | `'sotto/note/v1'` (note encryption KDF) | old notes no longer decrypt |
| `branding.ts` | `SOTTO_SEED_MESSAGE` text ("Sotto private account v1 …", user-signed) and `'sotto/seed/sig/v1'` | changes keys of sign-in-derived wallets; the extension blocks this message from dapps |
| `domains.ts` `ADDRESS_PREFIX` | private address prefix `sotto1` + 128 hex | address format; the extension validates via client `decodeAddress` (addresses with the pre-launch prefix are refused with a clear error) |
| `packages/client/src/scanner.ts` | `PRODUCT_TAG` in `BRANDS` (lookalike detection), `OFFICIAL_DOMAINS` | phishing detection of the name / domains (`sottoprivacy.xyz` is ours since 2026-12-01) |
| `src/brand.ts` | `rdns` | dapps that remember the wallet by rdns forget it (not key-related) |

The extension's own derivation (BIP44 path, HKDF label) does not depend on the name.

## Client library asks

1. ~~Injectable prover~~ done: `artifacts: { prover }` (`VaultProverLike`) in `buildVaultTransaction` /
   `SottoVaultWallet`.
2. **Injectable `RelayerClient` / `IndexerClient`** (or `fetch`) in `SottoVaultWallet` (today built from URLs).
3. **Persistable sync state**: export/import of synced rows + decrypted notes (encrypted by the wallet), so a worker
   restart does not re-download and re-decrypt the whole tree.
4. `seedFromMnemonic` / a way to derive the private keys without also deriving the EVM account (and exporting the
   BIP39 seed for app-level KDFs), plus an explicit `accountIndex`-independent `privateKeysFromMnemonic`.
5. `analyzeTypedData` (Permit / Permit2 / Seaport) and a drainer-address list loader next to `loadPhishingLists`
   (we implemented both in the extension).
6. Decoding of swap/router calls for `explainCall` (to run `simulateTrade` honeypot checks on the token bought).
7. `VaultProgress` events for deposit sub-steps (wrap/approve) and a cancellable/abortable operation API.
8. Export the `Vault` scrypt parameters as a constant and a `normalizeMnemonic` helper.

## Build, load, test

```
pnpm install
cd apps/extension
pnpm build          # → dist/ (production: Elysium mainnet + testnet)
pnpm build:dev      # + Local anvil network (embeds packages/client/deployments/31337.json if it exists)
pnpm test           # unit tests: keyring, permissions/provider rules, security checks
```

Load in Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → select `apps/extension/dist`. The
onboarding tab opens on first install. The vault circuit files (`vault.json`, `vault.vk`, `crs.g1`, `crs.g2`) are
copied from `packages/circuits/artifacts/noir` to `dist/circuits/noir`.
