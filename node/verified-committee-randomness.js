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

function ownDataRecord(value, expectedKeys, errorCode) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) invalid(errorCode);
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string")) invalid(errorCode);
  const actual = keys.sort();
  const expected = [...expectedKeys].sort();
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) invalid(errorCode);
  const copy = Object.create(null);
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) invalid(errorCode);
    copy[key] = descriptor.value;
  }
  return copy;
}

function validateScope(scope) {
  if (typeof scope.chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(scope.chainId) ||
      typeof scope.committeePurpose !== "string" || !/^[a-z0-9-]{1,48}$/.test(scope.committeePurpose) ||
      !Number.isSafeInteger(scope.epoch) || scope.epoch < 0 ||
      typeof scope.candidateSetCommitment !== "string" || !HEX32.test(scope.candidateSetCommitment)) {
    invalid("COMMITTEE_VRF_SCOPE_INVALID");
  }
}

export function committeeVrfInput(untrustedScope) {
  const scope = ownDataRecord(untrustedScope,
    ["chainId", "committeePurpose", "epoch", "candidateSetCommitment"],
    "COMMITTEE_VRF_SCOPE_INVALID");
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
export function verifyCommitteeRandomness(untrustedInput) {
  const input = ownDataRecord(untrustedInput, ["scope", "publicKey", "proof"], "COMMITTEE_VRF_INPUT_INVALID");
  const scope = ownDataRecord(input.scope,
    ["chainId", "committeePurpose", "epoch", "candidateSetCommitment"],
    "COMMITTEE_VRF_SCOPE_INVALID");
  const { publicKey, proof } = input;
  // scope is an own-data-property snapshot with a null prototype. Build the
  // already-validated message directly instead of re-validating that snapshot.
  const alpha = Buffer.from([
    "SNN-COMMITTEE-VRF-v1",
    scope.chainId,
    scope.committeePurpose,
    String(scope.epoch),
    scope.candidateSetCommitment,
  ].join("|"), "utf8").toString("hex");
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
