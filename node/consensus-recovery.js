// PIECE 22: deterministic consensus recovery after faults.
//
// Isolated helper layer. It is not wired into ChainNode or CLI. It reuses
// FinalityTracker for finalized checkpoints and chain/forkchoice.js for work
// and canonical order. A node that fell behind catches up to the offered
// canonical chain, refuses conflicting finalized state, and repeated
// recoveries from the same inputs give the same tip.
import { compareCanonicalChains } from "../chain/forkchoice.js";

export const CONSENSUS_RECOVERY_VERSION = "piece22-consensus-recovery-v1";

export const DEFAULT_RECOVERY_POLICY = Object.freeze({
  enabled: false,
});

export const RECOVERY_CODES = Object.freeze({
  policyInvalid: "RECOVERY_POLICY_INVALID",
  policyDisabled: "RECOVERY_POLICY_DISABLED",
  chainInvalid: "RECOVERY_CHAIN_INVALID",
  tipMismatch: "RECOVERY_TIP_MISMATCH",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

export function normalizeRecoveryPolicy(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail(RECOVERY_CODES.policyInvalid);
  }
  const enabled = options.enabled ?? DEFAULT_RECOVERY_POLICY.enabled;
  if (typeof enabled !== "boolean") fail(RECOVERY_CODES.policyInvalid);
  return Object.freeze({ enabled });
}

function validateChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) fail(RECOVERY_CODES.chainInvalid);
  for (const block of chain) {
    if (block === null || typeof block !== "object" || Array.isArray(block) ||
        typeof block.hash !== "string" || block.hash.length === 0) {
      fail(RECOVERY_CODES.chainInvalid);
    }
  }
}

function tipOf(chain) {
  const tip = chain[chain.length - 1];
  const height = Number.isSafeInteger(tip.height) ? tip.height : chain.length - 1;
  return { height, hash: tip.hash };
}

function checkLocalAgainstFinality(finality, localChain) {
  if (!finality) return;
  for (let height = 1; height <= finality.finalizedHeight; height += 1) {
    const committed = finality.commits?.get?.(height);
    const localBlock = localChain[height];
    if (committed && localBlock && localBlock.hash !== committed.hash) {
      fail("CHECKPOINT_CONFLICT");
    }
  }
  if (finality.finalizedHeight > 0 && finality.finalizedHash !== null &&
      localChain[finality.finalizedHeight]?.hash !== undefined &&
      localChain[finality.finalizedHeight].hash !== finality.finalizedHash) {
    fail("CHECKPOINT_CONFLICT");
  }
}

// Recover a node from a local chain and an offered canonical chain.
// - The canonical chain must not conflict with the finalized checkpoint.
// - Local state that conflicts with the finalized checkpoint is refused.
// - If the canonical chain extends the local prefix, the node adopts it.
// - If local and canonical differ, the reorg limit and canonical work rule apply.
export function recoverNode({
  policy = {},
  finality,
  localChain,
  canonicalChain,
  config = { rules: "testnet" },
} = {}) {
  const normalizedPolicy = normalizeRecoveryPolicy(policy);
  if (!normalizedPolicy.enabled) fail(RECOVERY_CODES.policyDisabled);
  if (!finality || typeof finality.assertChainNotStale !== "function" ||
      typeof finality.assertReorgAllowed !== "function") {
    fail(RECOVERY_CODES.chainInvalid);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    fail(RECOVERY_CODES.chainInvalid);
  }
  validateChain(localChain);
  validateChain(canonicalChain);

  // Offering a stale or conflicting canonical chain fails loudly with the
  // existing checkpoint code (CHECKPOINT_STALE_CHAIN / CHECKPOINT_CONFLICT).
  finality.assertChainNotStale(canonicalChain);
  checkLocalAgainstFinality(finality, localChain);
  for (let height = 1; height <= finality.finalizedHeight; height += 1) {
    const committed = finality.commits?.get?.(height);
    if (committed && canonicalChain[height]?.hash !== undefined &&
        canonicalChain[height].hash !== committed.hash) {
      fail("CHECKPOINT_CONFLICT");
    }
  }

  const localTip = tipOf(localChain);
  const canonicalTip = tipOf(canonicalChain);
  let result;
  if (localTip.height === canonicalTip.height && localTip.hash === canonicalTip.hash) {
    result = Object.freeze({
      chain: canonicalChain,
      tip: Object.freeze(canonicalTip),
      adopted: false,
      caughtUp: false,
      reason: "already_current",
    });
  } else if (canonicalChain.length >= localChain.length &&
             localChain.every((block, index) => canonicalChain[index]?.hash === block.hash)) {
    result = Object.freeze({
      chain: canonicalChain,
      tip: Object.freeze(canonicalTip),
      adopted: true,
      caughtUp: canonicalTip.height > localTip.height,
      reason: "catch_up",
    });
  } else {
    // Local has a divergent or longer unfinalized tail. Apply the existing
    // reorg limit and canonical order, then either adopt canonical or fail.
    finality.assertReorgAllowed(localChain, canonicalChain);
    const adopted = compareCanonicalChains(canonicalChain, localChain, config) <= 0;
    if (!adopted) fail(RECOVERY_CODES.tipMismatch);
    result = Object.freeze({
      chain: canonicalChain,
      tip: Object.freeze(canonicalTip),
      adopted: true,
      caughtUp: false,
      reason: "reorg_to_canonical",
    });
  }
  return Object.freeze({
    version: CONSENSUS_RECOVERY_VERSION,
    ...result,
    finalizedTip: finality.finalizedTip(),
  });
}

