// Gas optimization of the bb-generated UltraHonk Solidity verifier (bb 6.0.0 layout).
//
// The stock verifier inverts ~431 field elements one by one, each with a MODEXP precompile call. On Elysium MODEXP is
// priced by EIP-7883 (~4,000 gas for a 254-bit exponent), so inversions are ~1.74M of the ~3.34M verification gas.
// This patch replaces them with Montgomery batch inversion (one MODEXP per batch, 3 multiplications per element):
//   * checkEvalsConsistency: 256 subgroup denominators -> 1 inversion (and drops a 256-element memory array)
//   * computeNextTargetSum:  9 barycentric denominators per sumcheck round -> 1 inversion per round
//   * computeFoldPosEvaluations: logN denominators -> 1 inversion
//   * verifyShplemini: 2*logN Gemini/Shplonk denominators, 1/r and the 3 small-IPA denominators -> 1 inversion
// Nothing else changes: same transcript, same checks, same accept/reject (a zero denominator still reverts with
// InvertOfZero, only possibly at a different point). test/VaultVerifierDiff.t.sol checks the two verifiers agree on
// valid, tampered and random proofs.
//
// Every anchor must match exactly once; on a bb upgrade that changes the generated code the script fails loudly
// instead of producing a half-patched verifier. Then re-derive the patch against the new output (or ship stock).
//
//   node scripts/optimize-verifier.mjs <stock.sol> <out.sol> <NewName> [StockName] [zk|nonzk]
import { readFileSync, writeFileSync } from 'node:fs'

/**
 * @param src stock bb verifier source
 * @param contractName name for the patched leaf contract
 * @param o.zk true: ZK flavour (the vault, BaseZKHonkVerifier); false: non-ZK (the aggregation circuit, BaseHonkVerifier)
 * @param o.from the stock leaf contract name in src
 */
export function optimizeVerifier(src, contractName, o = {}) {
  const zk = o.zk ?? true
  const from = o.from ?? 'VaultHonkVerifier'
  let s = src
  const patch = (name, from, to) => {
    const n = s.split(from).length - 1
    if (n !== 1) throw new Error(`optimize-verifier: anchor "${name}" found ${n} times (expected 1): bb output changed`)
    s = s.replace(from, to)
  }

  // 0. batch inversion helper in FrLib
  patch(
    'FrLib.div',
    `    function div(Fr numerator, Fr denominator) internal view returns (Fr) {`,
    `    /// @dev [SOTTO PATCH] Montgomery batch inversion: values[i] := 1 / values[i] with one MODEXP for the whole array.
    ///      Reverts with InvertOfZero if any element is zero (as invert() does).
    function batchInvert(Fr[] memory values) internal view {
        uint256 n = values.length;
        if (n == 0) return;
        uint256[] memory prefix = new uint256[](n);
        uint256 acc = 1;
        for (uint256 i = 0; i < n; i++) {
            uint256 v = Fr.unwrap(values[i]);
            require(v != 0, Errors.InvertOfZero());
            prefix[i] = acc;
            acc = mulmod(acc, v, MODULUS);
        }
        uint256 inv = Fr.unwrap(invert(Fr.wrap(acc)));
        for (uint256 i = n; i > 0;) {
            unchecked {
                --i;
            }
            uint256 v = Fr.unwrap(values[i]);
            values[i] = Fr.wrap(mulmod(inv, prefix[i], MODULUS));
            inv = mulmod(inv, v, MODULUS);
        }
    }

    function div(Fr numerator, Fr denominator) internal view returns (Fr) {`,
  )

  // 1. sumcheck: one inversion per round instead of nine (eight without ZK)
  if (zk) patch(
    'computeNextTargetSum inverses',
    `        Fr[ZK_BATCHED_RELATION_PARTIAL_LENGTH] memory denominatorInverses;
        for (uint256 i = 0; i < ZK_BATCHED_RELATION_PARTIAL_LENGTH; ++i) {
            denominatorInverses[i] = FrLib.invert(BARYCENTRIC_LAGRANGE_DENOMINATORS[i] * (roundChallenge - Fr.wrap(i)));
        }`,
    `        // [SOTTO PATCH] batch inversion
        Fr[] memory denominatorInverses = new Fr[](ZK_BATCHED_RELATION_PARTIAL_LENGTH);
        for (uint256 i = 0; i < ZK_BATCHED_RELATION_PARTIAL_LENGTH; ++i) {
            denominatorInverses[i] = BARYCENTRIC_LAGRANGE_DENOMINATORS[i] * (roundChallenge - Fr.wrap(i));
        }
        FrLib.batchInvert(denominatorInverses);`,
  )
  else
    patch(
      'computeNextTargetSum inverses (non-ZK)',
      `        Fr[BATCHED_RELATION_PARTIAL_LENGTH] memory denominatorInverses;
        for (uint256 i = 0; i < BATCHED_RELATION_PARTIAL_LENGTH; ++i) {
            Fr inv = BARYCENTRIC_LAGRANGE_DENOMINATORS[i];
            inv = inv * (roundChallenge - Fr.wrap(i));
            inv = FrLib.invert(inv);
            denominatorInverses[i] = inv;
        }`,
      `        // [SOTTO PATCH] batch inversion
        Fr[] memory denominatorInverses = new Fr[](BATCHED_RELATION_PARTIAL_LENGTH);
        for (uint256 i = 0; i < BATCHED_RELATION_PARTIAL_LENGTH; ++i) {
            denominatorInverses[i] = BARYCENTRIC_LAGRANGE_DENOMINATORS[i] * (roundChallenge - Fr.wrap(i));
        }
        FrLib.batchInvert(denominatorInverses);`,
    )

  // 2. Gemini fold evaluations: the denominators do not depend on the accumulator
  patch(
    'computeFoldPosEvaluations',
    `        Fr[] memory foldPosEvaluations = new Fr[](logSize);
        for (uint256 i = logSize; i > 0; --i) {`,
    `        Fr[] memory foldPosEvaluations = new Fr[](logSize);
        // [SOTTO PATCH] batch inversion of (r^{2^i} * (1 - u_i) + u_i)
        Fr[] memory foldInverses = new Fr[](logSize);
        for (uint256 i = 0; i < logSize; ++i) {
            foldInverses[i] = geminiEvalChallengePowers[i] * (ONE - sumcheckUChallenges[i]) + sumcheckUChallenges[i];
        }
        FrLib.batchInvert(foldInverses);
        for (uint256 i = logSize; i > 0; --i) {`,
  )
  patch(
    'computeFoldPosEvaluations division',
    `            batchedEvalRoundAcc = batchedEvalRoundAcc * (challengePower * (ONE - u) + u).invert();`,
    `            batchedEvalRoundAcc = batchedEvalRoundAcc * foldInverses[i - 1];`,
  )

  // 3. Shplemini: every denominator in one batch, kept in the intermediates struct (stack too deep otherwise)
  patch(
    'ShpleminiIntermediates.invs',
    `        // Fold_i(r^{2^i}) reconstructed by Verifier
        Fr[] foldPosEvaluations;
    }`,
    `        // Fold_i(r^{2^i}) reconstructed by Verifier
        Fr[] foldPosEvaluations;
        // [SOTTO PATCH] batch-inverted denominators: 1/(z -+ r^{2^i}) at 2i / 2i+1, then 1/r, 1/(z-r), 1/(z-g*r), 1/(z-1)
        Fr[] invs;
    }`,
  )
  patch(
    'shplemini first denominators',
    `        mem.posInvertedDenominator = (tp.shplonkZ - powers_of_evaluation_challenge[0]).invert();
        mem.negInvertedDenominator = (tp.shplonkZ + powers_of_evaluation_challenge[0]).invert();

        mem.unshiftedScalar = mem.posInvertedDenominator + (tp.shplonkNu * mem.negInvertedDenominator);
        mem.shiftedScalar =
            tp.geminiR.invert() * (mem.posInvertedDenominator - (tp.shplonkNu * mem.negInvertedDenominator));`,
    `        // [SOTTO PATCH] all Shplemini denominators in one batch inversion
        mem.invs = new Fr[](2 * $LOG_N + ${zk ? 4 : 1});
        for (uint256 i = 0; i < $LOG_N; ++i) {
            mem.invs[2 * i] = tp.shplonkZ - powers_of_evaluation_challenge[i];
            mem.invs[2 * i + 1] = tp.shplonkZ + powers_of_evaluation_challenge[i];
        }
        mem.invs[2 * $LOG_N] = tp.geminiR;
${zk ? `        mem.invs[2 * $LOG_N + 1] = tp.shplonkZ - tp.geminiR;
        mem.invs[2 * $LOG_N + 2] = tp.shplonkZ - SUBGROUP_GENERATOR * tp.geminiR;
        mem.invs[2 * $LOG_N + 3] = tp.shplonkZ - ONE;
` : ''}        FrLib.batchInvert(mem.invs);

        mem.posInvertedDenominator = mem.invs[0];
        mem.negInvertedDenominator = mem.invs[1];

        mem.unshiftedScalar = mem.posInvertedDenominator + (tp.shplonkNu * mem.negInvertedDenominator);
        mem.shiftedScalar =
            mem.invs[2 * $LOG_N] * (mem.posInvertedDenominator - (tp.shplonkNu * mem.negInvertedDenominator));`,
  )
  const ind = zk ? '                ' : '            '
  patch(
    'shplemini loop denominators',
    `${ind}mem.posInvertedDenominator = (tp.shplonkZ - powers_of_evaluation_challenge[i + 1]).invert();
${ind}mem.negInvertedDenominator = (tp.shplonkZ + powers_of_evaluation_challenge[i + 1]).invert();`,
    `${ind}mem.posInvertedDenominator = mem.invs[2 * (i + 1)];
${ind}mem.negInvertedDenominator = mem.invs[2 * (i + 1) + 1];`,
  )
  if (!zk) {
    patch('contract name', `contract ${from} is BaseHonkVerifier(`, `contract ${contractName} is BaseHonkVerifier(`)
    return s
  }
  patch(
    'shplemini small IPA denominators',
    `        mem.denominators[0] = ONE.div(tp.shplonkZ - tp.geminiR);
        mem.denominators[1] = ONE.div(tp.shplonkZ - SUBGROUP_GENERATOR * tp.geminiR);
        mem.denominators[2] = mem.denominators[0];
        mem.denominators[SMALL_IPA_BOUNDARY_OPENING_IDX] = ONE.div(tp.shplonkZ - ONE);`,
    `        mem.denominators[0] = mem.invs[2 * $LOG_N + 1];
        mem.denominators[1] = mem.invs[2 * $LOG_N + 2];
        mem.denominators[2] = mem.denominators[0];
        mem.denominators[SMALL_IPA_BOUNDARY_OPENING_IDX] = mem.invs[2 * $LOG_N + 3];`,
  )

  // 4. small-subgroup IPA consistency check: 256 inversions -> 1
  patch(
    'SmallSubgroupIpaIntermediates.denominators',
    `        Fr[SUBGROUP_SIZE] denominators; // this has to disappear
`,
    `        Fr[] denominators; // [SOTTO PATCH] dynamic: batch-inverted in place
`,
  )
  patch(
    'checkEvalsConsistency loop',
    `        for (uint256 idx = 0; idx < SUBGROUP_SIZE; idx++) {
            mem.denominators[idx] = mem.rootPower * geminiR - one;
            mem.denominators[idx] = mem.denominators[idx].invert();
            mem.challengePolyEval = mem.challengePolyEval + mem.challengePolyLagrange[idx] * mem.denominators[idx];
            mem.rootPower = mem.rootPower * SUBGROUP_GENERATOR_INVERSE;
        }`,
    `        // [SOTTO PATCH] batch inversion
        mem.denominators = new Fr[](SUBGROUP_SIZE);
        for (uint256 idx = 0; idx < SUBGROUP_SIZE; idx++) {
            mem.denominators[idx] = mem.rootPower * geminiR - one;
            mem.rootPower = mem.rootPower * SUBGROUP_GENERATOR_INVERSE;
        }
        FrLib.batchInvert(mem.denominators);
        for (uint256 idx = 0; idx < SUBGROUP_SIZE; idx++) {
            mem.challengePolyEval = mem.challengePolyEval + mem.challengePolyLagrange[idx] * mem.denominators[idx];
        }`,
  )

  patch('contract name', `contract ${from} is BaseZKHonkVerifier(`, `contract ${contractName} is BaseZKHonkVerifier(`)
  return s
}

if (process.argv[1] && process.argv[1].endsWith('optimize-verifier.mjs') && process.argv.length >= 5) {
  const [inp, out, name, from, flavour] = process.argv.slice(2)
  writeFileSync(out, optimizeVerifier(readFileSync(inp, 'utf8'), name, { from, zk: flavour !== 'nonzk' }))
  console.log('wrote', out)
}
