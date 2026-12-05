# Third-party code

- **Tornado Nova** (https://github.com/tornadocash/tornado-nova), MIT. The vault circuit
  (`packages/circuits/noir/vault`) and the client's transaction builder are built on its JoinSplit transaction logic.
  Nova's code was audited by Igor Gulamov (ZeroPool). Sotto's modifications are not audited yet.
- **Noir** (`@noir-lang/noir_wasm`, `@noir-lang/noir_js`), MIT/Apache-2.0, and **Barretenberg**
  (`@aztec-foundation/bb.js`), MIT: build and prove the vault circuit (UltraHonk).
- **noir-lang/poseidon** v0.4.0, Apache-2.0, vendored unmodified in `packages/circuits/noir/lib/poseidon` (with its
  LICENSE).
- **@zkpassport/poseidon2** 0.6.2, MIT: Poseidon2 in TypeScript (client). **poseidon-lite**, MIT: circomlib-compatible
  Poseidon in TypeScript. **snarkjs** (iden3), GPL-3.0: Groth16 prover for the legacy per-token pools.
- **@noble/curves, @noble/hashes, @noble/ciphers, @noble/post-quantum, @scure/bip32, @scure/bip39** (Paul Miller), MIT.
- Extension assets: Phosphor icons (MIT, `apps/extension/static/icons/PHOSPHOR-LICENSE.txt`), General Sans
  (Fontshare / ITF Free Font License, `apps/extension/static/fonts/GeneralSans-ITF-FFL.txt`), Gloock (SIL OFL,
  `apps/extension/static/fonts/Gloock-OFL.txt`), token logos (see `apps/extension/static/tokens/SOURCES.txt`).
