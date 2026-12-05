// Sotto multi-asset JoinSplit for UltraHonk (no per-circuit trusted setup). Built on the Tornado Nova transaction
// circuit (MIT), with these rules:
//   * note { amount, pubkey, blinding, asset }; all main notes share one PRIVATE asset, bound to the public
//     `public_asset` only when value enters or leaves (public_amount != 0)
//   * a separate gas group (1 input, 1 change output) in the public `gas_asset` pays the relayer:
//     gas input = gas_fee + gas change, the change is range checked so the fee never exceeds the gas note
//   * Merkle membership (depth 32: 2^32 leaves, security review MEDIUM-3) only for non-zero inputs, nullifiers, no duplicate nullifiers,
//     output amounts and the gas fee fit into 248 bits, extDataHash bound as a public input
//
// Hashes. Poseidon2 (Barretenberg's native permutation, t=4) is ~10x cheaper in UltraHonk than circomlib
// Poseidon, which takes the circuit from 2^17 to 2^14 gates (4-8x faster proving). The note KEY stays circomlib
// Poseidon so shielded addresses (`sotto…`, @username) do not change:
//   pubkey     = Poseidon(privKey)                                 circomlib
//   commitment = P2(amount, pubkey, P2(blinding, asset))
//   signature  = P2(privKey, commitment, pathIndex)
//   nullifier  = P2(commitment, pathIndex, signature)
//   tree node  = P2(left, right),  zero leaf = keccak256("tornado") % p
// where P2(x..) = Poseidon2 sponge of the inputs (Noir `Poseidon2::hash`, poseidon2-evm `hash_2/hash_3`,
// @zkpassport/poseidon2 `poseidon2Hash`).
//
// Public inputs, in this order (the Solidity verifier and SottoVault.verifyProof depend on it):
//   root, public_amount, public_asset, gas_fee, gas_asset, ext_data_hash, input_nullifier[3], output_commitment[3]
use poseidon::poseidon::bn254::hash_1;
use poseidon::poseidon2::Poseidon2;

global LEVELS: u32 = 32;
/// main inputs / outputs; index N_MAIN is the gas note
global N_MAIN: u32 = 2;
global N: u32 = 3;

fn p2_2(a: Field, b: Field) -> Field {
    Poseidon2::hash([a, b], 2)
}

fn p2_3(a: Field, b: Field, c: Field) -> Field {
    Poseidon2::hash([a, b, c], 3)
}

fn commitment(amount: Field, pubkey: Field, blinding: Field, asset: Field) -> Field {
    p2_3(amount, pubkey, p2_2(blinding, asset))
}

fn merkle_root(leaf: Field, path_index: Field, path: [Field; LEVELS]) -> Field {
    // the index must fit into LEVELS bits (as Num2Bits(levels) in the circom version)
    let bits: [bool; LEVELS] = path_index.to_le_bits();
    let mut cur = leaf;
    for i in 0..LEVELS {
        let (l, r) = if bits[i] { (path[i], cur) } else { (cur, path[i]) };
        cur = p2_2(l, r);
    }
    cur
}

fn main(
    root: pub Field,
    // main group: public_amount = extAmount - fee (field encoded, as in Nova), in `public_asset`
    public_amount: pub Field,
    public_asset: pub Field,
    // gas group: relayer fee paid from a separate note of `gas_asset`
    gas_fee: pub Field,
    gas_asset: pub Field,
    // keccak(extData) % p. A public input is bound by the verifier itself, no constraint needed. Everything a
    // transaction wants to commit to (recipient, relayer, fees, adapter order, future fields) goes in here.
    ext_data_hash: pub Field,
    input_nullifier: pub [Field; N],
    output_commitment: pub [Field; N],
    // private
    in_amount: [Field; N],
    in_private_key: [Field; N],
    in_blinding: [Field; N],
    in_path_indices: [Field; N],
    in_path_elements: [[Field; LEVELS]; N],
    out_amount: [Field; N],
    out_pubkey: [Field; N],
    out_blinding: [Field; N],
    // the asset of all main notes
    asset: Field,
) {
    let _ = ext_data_hash;
    let mut sum_ins: Field = 0;
    for tx in 0..N {
        let note_asset = if tx < N_MAIN { asset } else { gas_asset };
        let pubkey = hash_1([in_private_key[tx]]);
        let c = commitment(in_amount[tx], pubkey, in_blinding[tx], note_asset);
        let signature = p2_3(in_private_key[tx], c, in_path_indices[tx]);
        let nullifier = p2_3(c, in_path_indices[tx], signature);
        assert(nullifier == input_nullifier[tx], "bad nullifier");

        let computed_root = merkle_root(c, in_path_indices[tx], in_path_elements[tx]);
        // Merkle membership only for non-zero inputs (zero-amount dummies need no proof)
        assert(in_amount[tx] * (computed_root - root) == 0, "note not in tree");

        if tx < N_MAIN {
            sum_ins += in_amount[tx];
        }
    }

    let mut sum_outs: Field = 0;
    for tx in 0..N {
        let note_asset = if tx < N_MAIN { asset } else { gas_asset };
        let c = commitment(out_amount[tx], out_pubkey[tx], out_blinding[tx], note_asset);
        assert(c == output_commitment[tx], "bad output commitment");
        // amounts fit into 248 bits: no field overflow, and the gas change cannot go negative
        out_amount[tx].assert_max_bit_size::<248>();
        if tx < N_MAIN {
            sum_outs += out_amount[tx];
        }
    }

    // no duplicate nullifiers among all inputs
    for i in 0..N - 1 {
        for j in i + 1..N {
            assert(input_nullifier[i] != input_nullifier[j], "duplicate nullifier");
        }
    }

    // main group: value is conserved in the private asset
    assert(sum_ins + public_amount == sum_outs, "main amounts do not balance");
    // value entering or leaving the pool must be in the main asset: public_amount != 0 => public_asset == asset
    assert(public_amount * (public_asset - asset) == 0, "public asset mismatch");

    // gas group: gas input = relayer fee + gas change (change range-checked above, so fee <= input)
    assert(in_amount[N_MAIN] == gas_fee + out_amount[N_MAIN], "gas amounts do not balance");
    gas_fee.assert_max_bit_size::<248>();
}
