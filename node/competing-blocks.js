// PIECE 22: competing-block evaluation.
//
// This module does not add a second fork-choice rule. It reuses chain/forkchoice.js
// (work, prefix, canonical order) and node/consensus-finality.js (finality, reorg
// limit, conflicting-finality refusal) and only adds deterministic evaluation of
// several candidate chains offered at the same time.
import {
  chainWork,
  compareCanonicalChains,
  decideAdoption,
  keepsCommittedPrefix,
  selectCanonicalChain,
} from "../chain/forkchoice.js";

export const COMPETING_BLOCK_CODES = Object.freeze({
  invalid: "COMPETING_BLOCK_INVALID",
  candidateInvalid: "COMPETING_BLOCK_CANDIDATE_INVALID",
  noCandidates: "COMPETING_BLOCK_NO_CANDIDATES",
  noEligible: "COMPETING_BLOCK_NO_ELIGIBLE_CHAIN",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validateChain(chain, code = COMPETING_BLOCK_CODES.candidateInvalid) {
  if (!Array.isArray(chain) || chain.length === 0) fail(code);
  for (const block of chain) {
    if (block === null || typeof block !== "object" || Array.isArray(block) ||
        typeof block.hash !== "string" || block.hash.length === 0) {
      fail(code);
    }
  }
}

function tipOf(chain) {
  return chain[chain.length - 1] ?? null;
}

// Check one candidate against the finalized checkpoint without changing state.
// Existing stable codes are reused: CHECKPOINT_STALE_CHAIN / CHECKPOINT_CONFLICT.
export function assertFinalizedPrefix(finality, chain) {
  if (!finality) return true;
  finality.assertChainNotStale(chain);
  if (typeof finality.commits?.get === "function") {
    for (let height = 1; height <= finality.finalizedHeight; height += 1) {
      const committed = finality.commits.get(height);
      if (!committed) continue;
      if (chain[height]?.hash !== undefined && chain[height].hash !== committed.hash) {
        fail("CHECKPOINT_CONFLICT");
      }
    }
  }
  return true;
}

// Evaluate all competing candidates from the same inputs and select one canonical
// winner. Candidates that conflict with finality are refused with their existing
// checkpoint code. If no candidate is eligible, the call fails closed.
export function evaluateCompetingChains({ candidates, config, finality = null } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    fail(COMPETING_BLOCK_CODES.noCandidates);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    fail(COMPETING_BLOCK_CODES.invalid);
  }
  const evaluations = [];
  const eligible = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const chain = candidates[index];
    validateChain(chain);
    const tip = tipOf(chain);
    let rejection = null;
    if (finality) {
      try {
        assertFinalizedPrefix(finality, chain);
      } catch (error) {
        rejection = error?.code ?? "CHECKPOINT_CONFLICT";
      }
    }
    const evaluation = Object.freeze({
      index,
      tipHash: tip.hash,
      height: chain.length - 1,
      work: chainWork(chain, config),
      rejection,
    });
    evaluations.push(evaluation);
    if (rejection === null) eligible.push(chain);
  }
  if (eligible.length === 0) {
    const error = new Error(COMPETING_BLOCK_CODES.noEligible);
    error.code = COMPETING_BLOCK_CODES.noEligible;
    error.causeCode = evaluations.find((entry) => entry.rejection)?.rejection ?? null;
    throw error;
  }
  const winner = selectCanonicalChain(eligible, config);
  return Object.freeze({
    winner,
    winnerTipHash: tipOf(winner).hash,
    evaluations: Object.freeze(evaluations),
  });
}

// Pure comparison of two chains under the fixed tie rule.
export function compareCompetingChains(first, second, config) {
  validateChain(first);
  validateChain(second);
  return compareCanonicalChains(first, second, config);
}

// Apply one competing candidate to the local chain. A reorg deeper than the
// configured limit fails loudly with REORG_TOO_DEEP. A candidate that rewrites a
// finalized block fails with CHECKPOINT_CONFLICT or CHECKPOINT_STALE_CHAIN.
export function applyCompetingCandidate({ localChain, candidateChain, config, finality = null } = {}) {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    fail(COMPETING_BLOCK_CODES.invalid);
  }
  validateChain(localChain);
  validateChain(candidateChain);
  if (finality) {
    finality.assertReorgAllowed(localChain, candidateChain);
    assertFinalizedPrefix(finality, candidateChain);
  }
  return decideAdoption(localChain, candidateChain, config);
}

// Record the chosen winner's tip as final in the single existing finality store.
// Conflicting finality at one height is refused by FinalityTracker with
// FINALITY_CONFLICT (or CHECKPOINT_CONFLICT for header/block checks).
export function recordFinalizedWinner({ finality, winner, commitment = {} } = {}) {
  if (!finality) fail(COMPETING_BLOCK_CODES.invalid);
  validateChain(winner);
  const tip = tipOf(winner);
  const height = Number.isSafeInteger(tip.height) ? tip.height : winner.length - 1;
  return finality.recordCommitment({ ...commitment, height, hash: tip.hash });
}

export { chainWork, compareCanonicalChains, keepsCommittedPrefix, selectCanonicalChain };
