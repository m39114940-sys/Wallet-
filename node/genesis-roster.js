// Assemble a candidate Genesis from operator-generated public validator identities.
// This validates structure and deterministic serialization only. It does not prove key possession,
// operator approval, validator independence, or authorize a network launch.

import { createGenesisConfig, genesisBlock, validateGenesis } from "../chain/core.js";
import { isValidAddress } from "../js/ledger.js";

const TEMPLATE_FIELDS = new Set([
  "chainId", "timestamp", "allocations", "maxShareBps", "rules", "powTarget",
  "powRetargetWindow", "powBlockTimeMs", "stateRootV1", "stateRootVersion",
  "evmChainId", "evmAllocations", "economics", "blockLimits",
]);
const ROSTER_FIELDS = ["publicKey", "stake", "tlsFingerprint"];
const HEX_64 = /^[0-9a-f]{64}$/;
const STAKE = /^[1-9][0-9]*$/;

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function assembleGenesisFromPublicRoster(template, roster) {
  if (!plainObject(template)) throw new Error("GENESIS_TEMPLATE_INVALID");
  for (const key of Object.keys(template)) {
    if (!TEMPLATE_FIELDS.has(key)) throw new Error(`GENESIS_TEMPLATE_FIELD_NOT_ALLOWED:${key}`);
  }
  for (const key of ["chainId", "timestamp", "allocations", "maxShareBps"]) {
    if (!Object.hasOwn(template, key)) throw new Error(`GENESIS_TEMPLATE_FIELD_REQUIRED:${key}`);
  }
  if (typeof template.chainId !== "string" || template.chainId.length === 0 ||
      !Number.isSafeInteger(template.timestamp) || template.timestamp < 0 ||
      !Array.isArray(template.allocations) ||
      !template.allocations.every(isValidAddress) ||
      new Set(template.allocations).size !== template.allocations.length) {
    throw new Error("GENESIS_TEMPLATE_BASE_FIELDS_INVALID");
  }
  if (!Array.isArray(roster) || roster.length === 0) throw new Error("VALIDATOR_ROSTER_REQUIRED");

  const keys = new Set();
  const fingerprints = new Set();
  const normalized = roster.map((entry) => {
    if (!plainObject(entry) || Object.keys(entry).sort().join("|") !== ROSTER_FIELDS.join("|")) {
      throw new Error("VALIDATOR_ROSTER_ENTRY_SCHEMA_INVALID");
    }
    if (typeof entry.publicKey !== "string" || !HEX_64.test(entry.publicKey) ||
        typeof entry.stake !== "string" || !STAKE.test(entry.stake) ||
        typeof entry.tlsFingerprint !== "string" || !HEX_64.test(entry.tlsFingerprint)) {
      throw new Error("VALIDATOR_ROSTER_ENTRY_INVALID");
    }
    if (keys.has(entry.publicKey)) throw new Error("VALIDATOR_ROSTER_DUPLICATE_PUBLIC_KEY");
    if (fingerprints.has(entry.tlsFingerprint)) throw new Error("VALIDATOR_ROSTER_DUPLICATE_TLS_FINGERPRINT");
    keys.add(entry.publicKey);
    fingerprints.add(entry.tlsFingerprint);
    return { publicKey: entry.publicKey, stake: entry.stake, tlsFingerprint: entry.tlsFingerprint };
  });

  const config = createGenesisConfig({ ...template, validators: normalized });
  validateGenesis(config);
  const minimumValidators = Math.ceil(10_000 / config.maxShareBps);
  if (config.validators.length < minimumValidators) {
    throw new Error(`VALIDATOR_ROSTER_TOO_SMALL_FOR_WEIGHT_CAP:minimum=${minimumValidators}`);
  }
  return {
    config,
    genesisHash: genesisBlock(config).hash,
    validatorCount: config.validators.length,
    enrollmentVerification: "not-performed",
    launchAuthorization: "not-granted",
  };
}
