// V3 validator registry commitments. Public identity data is represented only by fixed-size
// commitments; raw operator identity and private evidence must never be placed in consensus state.
import { sha256Hex, canonicalJson } from "./crypto.js";
import { ledgerRootV2, validatorRootV2 } from "./stateroot-v2.js";

export const VALIDATOR_REGISTRY_ROOT_V3_DOMAIN = "snn-validator-registry-v3";
export const STATE_ROOT_V3_DOMAIN = "snn-state-v3";
export const ZERO_COMMITMENT_V3 = "0".repeat(64);

const HEX_64 = /^[0-9a-f]{64}$/;
const EVM_ROOT = /^0x[0-9a-f]{64}$/;
const STATUSES = new Set(["active", "suspended", "jailed", "exiting"]);

function bad(message) {
  return Object.assign(new Error(message), { code: "BAD_V3_VALIDATOR_REGISTRY" });
}

function hashCanonical(value) {
  return sha256Hex(canonicalJson(value));
}

// Every validator gets a consensus record at genesis. Zero commitments mean "not enrolled";
// they do not assert that identity or operator independence has been verified.
export function createValidatorRegistryV3(stakes) {
  if (!(stakes instanceof Map)) throw bad("V3 registry requires a validator stake map");
  const registry = new Map();
  for (const [publicKey, stake] of stakes) {
    if (!HEX_64.test(publicKey) || typeof stake !== "bigint" || stake < 0n) throw bad("Invalid V3 genesis validator");
    registry.set(publicKey, {
      operatorCommitment: ZERO_COMMITMENT_V3,
      identityCommitment: ZERO_COMMITMENT_V3,
      operatorGroupCommitment: ZERO_COMMITMENT_V3,
      status: "active",
      trustScoreBps: 0,
      lockedStake: 0n,
      slashedTotal: 0n,
      rewardNonce: 0,
      policyVersion: 1,
      evidenceRoot: ZERO_COMMITMENT_V3,
      appealRoot: ZERO_COMMITMENT_V3,
    });
  }
  return registry;
}

export function validatorRegistryRootV3(stakes, jailed, registry) {
  if (!(stakes instanceof Map) || !(jailed instanceof Set) || !(registry instanceof Map) || registry.size !== stakes.size) {
    throw bad("V3 registry must exactly cover the validator set");
  }
  for (const publicKey of jailed) if (!stakes.has(publicKey)) throw bad("Jailed validator is absent from V3 registry");
  const records = [...registry]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([publicKey, record]) => {
      if (!stakes.has(publicKey) || !record || typeof record !== "object" || Array.isArray(record)) throw bad("Unknown or malformed V3 validator record");
      const expected = [
        "operatorCommitment", "identityCommitment", "operatorGroupCommitment", "status",
        "trustScoreBps", "lockedStake", "slashedTotal", "rewardNonce", "policyVersion",
        "evidenceRoot", "appealRoot",
      ].sort();
      if (Object.keys(record).sort().join("|") !== expected.join("|")) throw bad("V3 validator record has missing or unknown fields");
      for (const field of ["operatorCommitment", "identityCommitment", "operatorGroupCommitment", "evidenceRoot", "appealRoot"]) {
        if (typeof record[field] !== "string" || !HEX_64.test(record[field])) throw bad(`Invalid V3 ${field}`);
      }
      if (!STATUSES.has(record.status) || (jailed.has(publicKey) && record.status !== "jailed")) throw bad("V3 status does not match consensus jail state");
      if (!Number.isSafeInteger(record.trustScoreBps) || record.trustScoreBps < 0 || record.trustScoreBps > 10_000) throw bad("Invalid V3 trust score");
      if (typeof record.lockedStake !== "bigint" || record.lockedStake < 0n || record.lockedStake > stakes.get(publicKey)) throw bad("Invalid V3 locked stake");
      if (typeof record.slashedTotal !== "bigint" || record.slashedTotal < 0n) throw bad("Invalid V3 slashed total");
      if (!Number.isSafeInteger(record.rewardNonce) || record.rewardNonce < 0) throw bad("Invalid V3 reward nonce");
      if (!Number.isSafeInteger(record.policyVersion) || record.policyVersion < 1) throw bad("Invalid V3 policy version");
      return [
        publicKey, record.operatorCommitment, record.identityCommitment, record.operatorGroupCommitment,
        record.status, record.trustScoreBps, record.lockedStake.toString(), record.slashedTotal.toString(),
        record.rewardNonce, record.policyVersion, record.evidenceRoot, record.appealRoot,
      ];
    });
  return hashCanonical({ domain: VALIDATOR_REGISTRY_ROOT_V3_DOMAIN, records });
}

export function appendValidatorEvidenceRootV3(previousRoot, evidence) {
  if (typeof previousRoot !== "string" || !HEX_64.test(previousRoot)) throw bad("Invalid prior evidence root");
  const evidenceHash = sha256Hex(canonicalJson(evidence));
  return sha256Hex(`snn-validator-evidence-v3|${previousRoot}|${evidenceHash}`);
}

export function compositeStateRootV3(ledger, stakes, jailed, registry, evmRoot) {
  if (typeof evmRoot !== "string" || !EVM_ROOT.test(evmRoot)) {
    throw Object.assign(new Error("V3 EVM root must be 0x followed by 64 lowercase hex characters"), { code: "BAD_V3_EVM_ROOT" });
  }
  return hashCanonical({
    domain: STATE_ROOT_V3_DOMAIN,
    ledger: ledgerRootV2(ledger),
    validators: validatorRootV2(stakes, jailed),
    validatorRegistry: validatorRegistryRootV3(stakes, jailed, registry),
    evm: evmRoot,
  });
}
