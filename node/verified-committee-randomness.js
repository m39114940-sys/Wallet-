// Verify an RFC 9381 ECVRF proof against a precommitted committee candidate set.
// The caller must obtain candidateSetCommitment from durable consensus state that
// was finalized before the VRF proof/output was revealed. This module does not
// implement threshold-beacon aggregation, enrollment credentials, or anti-withholding.
import { createHash } from "node:crypto";
import { vrfVerify } from "../chain/vrf.js";

const HEX32 = /^[0-9a-f]{64}$/;
const HEX80 = /^[0-9a-f]{160}$/;

function invalid(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function validateScope({ chainId, committeePurpose, epoch, candidateSetCommitment }) {
  if (typeof chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(chainId) ||
      typeof committeePurpose !== "string" || !/^[a-z0-9-]{1,48}$/.test(committeePurpose) ||
      !Number.isSafeInteger(epoch) || epoch < 0 ||
      typeof candidateSetCommitment !== "string" || !HEX32.test(candidateSetCommitment)) {
    invalid("COMMITTEE_VRF_SCOPE_INVALID");
  }
}

export function committeeVrfInput(scope) {
  validateScope(scope);
  const domain = [
    "SNN-COMMITTEE-VRF-v1",
    scope.chainId,
    scope.committeePurpose,
    String(scope.epoch),
    scope.candidateSetCommitment,
  ].join("|");
  return Buffer.from(domain, "utf8").toString("hex");
}

/**
 * Returns a 32-byte seed (hex) only when the VRF proof verifies.
 * publicKey must be the validator VRF key already authorized for this epoch.
 */
export function verifyCommitteeRandomness({ scope, publicKey, proof }) {
  const alpha = committeeVrfInput(scope);
  if (typeof publicKey !== "string" || !HEX32.test(publicKey) ||
      typeof proof !== "string" || !HEX80.test(proof)) {
    invalid("COMMITTEE_VRF_PROOF_FORMAT_INVALID");
  }
  const output = vrfVerify(publicKey, alpha, proof);
  if (typeof output !== "string" || !/^[0-9a-f]{128}$/.test(output)) {
    invalid("COMMITTEE_VRF_PROOF_INVALID");
  }
  // Committee assignment consumes a fixed-width seed derived from the verified beta.
  return createHash("sha256")
    .update("SNN-COMMITTEE-SEED-v1|", "utf8")
    .update(Buffer.from(output, "hex"))
    .digest("hex");
}
