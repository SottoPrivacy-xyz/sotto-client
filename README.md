# Sotto

Sotto is a privacy layer on the Elysium EVM chain: a shielded pool for every token, zero-knowledge proofs made on
your own device, and encrypted notes that only the recipient can read. This repository holds Sotto's off-chain code:
the client library, the browser wallet and the services. The contracts and circuits are in
[sotto-contracts](https://github.com/SottoPrivacy-xyz/sotto-contracts).

> Not audited yet. Use small amounts.

## What is here

| Path | What |
| --- | --- |
| `packages/client` | `@sotto/client`, the client library: keys, notes and their encryption (X25519 + ML-KEM-768), Merkle tree, UltraHonk proofs, sync, private swaps, trade tickets, perps funding |
| `packages/circuits` | the Noir vault circuit and the compiled artifacts the client proves with (`artifacts/noir`) |
| `packages/wallet-core` | wallet logic shared by the extension: keyring, private wallet, Sotto Connect, orders |
| `packages/rpc` | RPC transport for the services (fallbacks, redaction of keyed URLs in logs) |
| `apps/extension` | the browser wallet (Chrome MV3); design notes in `apps/extension/ARCHITECTURE.md` |
| `services/relayer` | submits private transactions, so the user's own address does not appear in the transaction |
| `services/indexer` | serves commitments, encrypted notes and nullifiers; every client gets the same data |
| `services/bridge-keeper` | moves funds through one-time forwarder addresses between Elysium, HyperEVM and HyperCore |
| `services/hl-proxy` | stateless Hyperliquid API proxy (no logs, no keys) |
| `services/solver` | solver and oracle for private Hyperliquid accounts (v0 perps escrow) |

Elysium mainnet contract addresses: `packages/client/deployments/99901.json`.

## How the privacy works, at a glance

- Your balance is a set of **notes** in one shielded vault. Each note is a commitment (Poseidon / Poseidon2 hash of
  amount, owner key, random blinding and token) in an on-chain Merkle tree. The chain does not show which note is yours.
- To spend, your device proves with **UltraHonk** (Noir circuit, Barretenberg `bb.js`) that you own unspent notes in
  the tree and that amounts balance. The proof reveals only nullifiers (to stop double spends) and the new
  commitments, not which notes were spent, the sender or the token moved inside the pool.
- Every note is encrypted for its recipient with a **hybrid X25519 + ML-KEM-768** key exchange (post-quantum), and
  your own change notes with a symmetric key. All encrypted notes have the same length.
- Your wallet downloads all notes and **trial-decrypts them locally**: the client does not tell the indexer which ones are yours.
- The **relayer** sends the transaction and is paid from the proof, so your own address does not appear in the transaction.
- Keys come from one seed; the spending, viewing and note keys are derived with fixed domain strings
  (`packages/client/src/domains.ts`).

## Run the tests

Requirements: Node 22 or newer, pnpm 9.15 (`corepack enable` picks the version from `package.json`).

```bash
pnpm install
pnpm test        # = pnpm -r test, every package
```

The proof tests make and verify real UltraHonk proofs with `bb.js` 6.0.0 and `noir_js` 1.0.0. No test needs the
network. A few checks compare embedded bytecode with the compiled contracts; they run only when
`SOTTO_CONTRACTS_DIR` points at a built [sotto-contracts](https://github.com/SottoPrivacy-xyz/sotto-contracts)
checkout and are skipped otherwise.

Check that the circuit artifacts match the Noir sources (offline):

```bash
pnpm circuits:check
```

Build the wallet extension (then load `apps/extension/dist` as an unpacked extension):

```bash
pnpm --filter @sotto/extension build
```

Each service reads its configuration from the environment; see `services/*/.env.example`.

## Links

- Website: https://sottoprivacy.xyz
- Contracts and circuits: https://github.com/SottoPrivacy-xyz/sotto-contracts
- Tests: https://github.com/SottoPrivacy-xyz/sotto-tests

## License

MIT, see [LICENSE](LICENSE). Third-party code: [NOTICE.md](NOTICE.md).
