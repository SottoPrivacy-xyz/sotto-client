// Economy lane: one proof that N vault proofs are valid. The relayer-side aggregator only sees public data:
// each user's UltraHonk proof (zero knowledge, Poseidon2 transcript: bb.js target "noir-recursive") and its 12
// public inputs. It never sees notes, keys or witnesses.
//
// The vault circuit's verification key is a compile-time constant (src/vault_vk.nr, generated from the vault
// circuit), so the aggregate proof can only vouch for proofs of THAT circuit.
// Public inputs: N x 12 vault public inputs, in batch order (SottoVault.transactBatch rebuilds them).
mod vault_vk;
mod batch;

use batch::N;
use vault_vk::{VAULT_VK, VAULT_VK_HASH, VAULT_PROOF_LEN};

/// bb PROOF_TYPE::HONK_ZK (barretenberg dsl/acir_format/recursion_constraint.hpp)
global HONK_ZK: u32 = 6;

fn main(proofs: [[Field; VAULT_PROOF_LEN]; N], public_inputs: pub [[Field; 12]; N]) {
    for i in 0..N {
        std::verify_proof_with_type(VAULT_VK, proofs[i], public_inputs[i], VAULT_VK_HASH, HONK_ZK);
    }
}
