// Operator-level stake policy layer.
//
// The consensus cap in consensus/sim.js (capWeights) is unchanged and remains
// per identity. This module adds a POLICY LAYER on top of it: identities are
// grouped under an operator key, and the combined weight of all identities of
// one operator is checked against an operator-level limit. Ambiguous or
// unregistered identities fail closed. No Genesis, consensus constant, or SNN
// economy rule is changed here.

export const DEFAULT_OPERATOR_SHARE = 0.1;

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

export function createOperatorRegistry() {
  return { operators: new Map(), identities: new Map() };
}

export function registerOperatorIdentity(registry, { operatorKey, identity } = {}) {
  if (!registry || !(registry.operators instanceof Map) || !(registry.identities instanceof Map)) {
    fail("OPERATOR_REGISTRY_INVALID");
  }
  if (typeof operatorKey !== "string" || operatorKey.length === 0 || operatorKey.length > 128) {
    fail("OPERATOR_KEY_INVALID");
  }
  if (typeof identity !== "string" || identity.length === 0 || identity.length > 128) {
    fail("IDENTITY_INVALID");
  }
  const previous = registry.identities.get(identity);
  if (previous !== undefined && previous !== operatorKey) {
    fail("IDENTITY_OPERATOR_AMBIGUOUS");
  }
  registry.identities.set(identity, operatorKey);
  if (!registry.operators.has(operatorKey)) registry.operators.set(operatorKey, new Set());
  registry.operators.get(operatorKey).add(identity);
  return registry;
}

export function operatorFor(registry, identity) {
  if (!registry || !(registry.identities instanceof Map)) fail("OPERATOR_REGISTRY_INVALID");
  if (typeof identity !== "string") fail("IDENTITY_INVALID");
  const operatorKey = registry.identities.get(identity);
  if (operatorKey === undefined) fail("IDENTITY_UNREGISTERED");
  return operatorKey;
}

export function operatorIdentities(registry, operatorKey) {
  if (!registry || !(registry.operators instanceof Map)) fail("OPERATOR_REGISTRY_INVALID");
  if (typeof operatorKey !== "string") fail("OPERATOR_KEY_INVALID");
  const set = registry.operators.get(operatorKey);
  if (!set) fail("OPERATOR_UNKNOWN");
  return [...set];
}

export function operatorStakeTotal(registry, stakes, operatorKey) {
  if (!(stakes instanceof Map)) fail("STAKES_INVALID");
  const identities = operatorIdentities(registry, operatorKey);
  let total = 0;
  for (const identity of identities) {
    const stake = stakes.get(identity);
    if (stake === undefined) continue;
    if (typeof stake !== "number" || !Number.isFinite(stake) || stake < 0) fail("STAKE_INVALID");
    total += stake;
  }
  return total;
}

export function enforceOperatorCap(stakes, registry, options = {}) {
  if (!(stakes instanceof Map)) fail("STAKES_INVALID");
  if (!registry || !(registry.identities instanceof Map) || !(registry.operators instanceof Map)) {
    fail("OPERATOR_REGISTRY_INVALID");
  }
  const maxOperatorShare = Number.isFinite(options.maxOperatorShare)
    ? options.maxOperatorShare
    : DEFAULT_OPERATOR_SHARE;
  if (!(maxOperatorShare > 0 && maxOperatorShare <= 1)) fail("OPERATOR_SHARE_INVALID");
  // Fail closed on any unregistered identity.
  for (const identity of stakes.keys()) {
    if (!registry.identities.has(identity)) fail("IDENTITY_UNREGISTERED");
  }
  // Fail closed on ambiguous registrations.
  for (const [identity, operatorKey] of registry.identities) {
    if (typeof operatorKey !== "string" || operatorKey.length === 0) fail("OPERATOR_KEY_INVALID");
  }
  const total = [...stakes.values()].reduce((a, b) => a + b, 0);
  if (!(total > 0)) fail("TOTAL_STAKE_INVALID");
  const violations = [];
  for (const operatorKey of registry.operators.keys()) {
    const operatorTotal = operatorStakeTotal(registry, stakes, operatorKey);
    if (operatorTotal / total > maxOperatorShare + 1e-12) {
      violations.push({ operatorKey, operatorTotal, share: operatorTotal / total, limit: maxOperatorShare });
    }
  }
  if (violations.length > 0) {
    const error = new Error("OPERATOR_STAKE_CAP_EXCEEDED");
    error.code = "OPERATOR_STAKE_CAP_EXCEEDED";
    error.violations = violations;
    throw error;
  }
  return { ok: true, total, maxOperatorShare, operators: registry.operators.size };
}

// Policy-layer committee sampling (B136). Consensus rules are untouched.
import { sampleCommittee as sampleCommitteeCandidates } from "../node/hsp/quantum-walk-sampling.js";

export function sampleCommitteeFromCandidates(options) {
  return sampleCommitteeCandidates(options);
}
