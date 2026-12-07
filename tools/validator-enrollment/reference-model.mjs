// Test-only in-memory validator enrollment and key-epoch model.
// This is NOT a cryptographic verifier, durable registry, external witness,
// signer gate, or production consensus integration.
const HASH = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9._:-]{1,64}$/;
const fail = (code) => {
  const error = new Error(code);
  error.code = code;
  throw error;
};
const clone = (value) => structuredClone(value);
const exactKeys = (value, keys) =>
  value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join("|") === [...keys].sort().join("|");

function validateKeySet(keys) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 4) {
    fail("ENROLLMENT_KEYS_INVALID");
  }
  let previous = "";
  const fingerprints = new Set();
  for (const key of keys) {
    if (!exactKeys(key, ["algorithm", "fingerprint"]) ||
        typeof key.algorithm !== "string" || !TOKEN.test(key.algorithm) ||
        !HASH.test(key.fingerprint) || key.algorithm <= previous ||
        fingerprints.has(key.fingerprint)) {
      fail("ENROLLMENT_KEYS_INVALID");
    }
    previous = key.algorithm;
    fingerprints.add(key.fingerprint);
  }
  return keys;
}

function validateProofs(keys, challengeDigest, proofs) {
  if (!HASH.test(challengeDigest) || !Array.isArray(proofs) ||
      proofs.length !== keys.length) fail("ENROLLMENT_PROOFS_INVALID");
  const expected = new Map(keys.map((key) => [key.algorithm, key.fingerprint]));
  let previous = "";
  for (const proof of proofs) {
    if (!exactKeys(proof, ["algorithm", "fingerprint", "challengeDigest", "valid"]) ||
        typeof proof.algorithm !== "string" || proof.algorithm <= previous ||
        expected.get(proof.algorithm) !== proof.fingerprint ||
        proof.challengeDigest !== challengeDigest || proof.valid !== true) {
      fail("ENROLLMENT_PROOF_REJECTED");
    }
    previous = proof.algorithm;
    expected.delete(proof.algorithm);
  }
  if (expected.size !== 0) fail("ENROLLMENT_PROOFS_INVALID");
}

function validateIdentityInput(input) {
  if (!exactKeys(input, [
    "chainId", "networkId", "validatorId", "enrollmentNonce",
    "suite", "keys", "challengeDigest", "proofs",
  ]) ||
      typeof input.chainId !== "string" || !TOKEN.test(input.chainId) ||
      typeof input.networkId !== "string" || !TOKEN.test(input.networkId) ||
      !HASH.test(input.validatorId) || !HASH.test(input.enrollmentNonce) ||
      typeof input.suite !== "string" || !TOKEN.test(input.suite)) {
    fail("ENROLLMENT_REQUEST_INVALID");
  }
  validateKeySet(input.keys);
  validateProofs(input.keys, input.challengeDigest, input.proofs);
}

function validateFreshness(freshness, registryVersion, keyEpoch) {
  if (!exactKeys(freshness, ["valid", "registryVersion", "keyEpoch"]) ||
      freshness.valid !== true ||
      !Number.isSafeInteger(freshness.registryVersion) ||
      freshness.registryVersion !== registryVersion ||
      !Number.isSafeInteger(freshness.keyEpoch) ||
      freshness.keyEpoch !== keyEpoch) {
    fail("ENROLLMENT_FRESHNESS_INVALID");
  }
}

function validateUniqueFingerprints(fingerprints, records, exceptValidatorId = null) {
  const candidate = new Set(fingerprints);
  if (candidate.size !== fingerprints.length) fail("ENROLLMENT_KEY_ALREADY_ASSIGNED");
  for (const [id, record] of records) {
    if (id === exceptValidatorId) continue;
    const reserved = [
      ...record.keys.map((key) => key.fingerprint),
      ...record.retiredFingerprints,
    ];
    for (const fingerprint of reserved) {
      if (candidate.has(fingerprint)) fail("ENROLLMENT_KEY_ALREADY_ASSIGNED");
    }
  }
}

export class InMemoryValidatorEnrollmentModel {
  constructor({ legacyValidatorIds = [] } = {}) {
    if (!Array.isArray(legacyValidatorIds) ||
        legacyValidatorIds.some((id) => !HASH.test(id)) ||
        new Set(legacyValidatorIds).size !== legacyValidatorIds.length) {
      fail("ENROLLMENT_LEGACY_SET_INVALID");
    }
    this.legacyValidatorIds = new Set(legacyValidatorIds);
    this.records = new Map();
  }

  beginEnrollment(input) {
    validateIdentityInput(input);
    if (this.legacyValidatorIds.has(input.validatorId)) {
      fail("ENROLLMENT_LEGACY_IDENTITY_BLOCKED");
    }
    if (this.records.has(input.validatorId)) fail("ENROLLMENT_IDENTITY_ALREADY_EXISTS");
    validateUniqueFingerprints(input.keys.map((key) => key.fingerprint), this.records);
    const record = {
      chainId: input.chainId,
      networkId: input.networkId,
      validatorId: input.validatorId,
      enrollmentNonce: input.enrollmentNonce,
      suite: input.suite,
      keys: clone(input.keys),
      retiredFingerprints: [],
      status: "PENDING_MEMBERSHIP",
      keyEpoch: 1,
      registryVersion: 1,
      unresolvedSigningOutcome: false,
      membershipAuthorizationRef: null,
    };
    this.records.set(input.validatorId, record);
    return clone(record);
  }

  activateEnrollment(validatorId, evidence) {
    const record = this.#require(validatorId);
    if (record.status !== "PENDING_MEMBERSHIP") {
      fail("ENROLLMENT_ACTIVATION_STATE_INVALID");
    }
    if (!exactKeys(evidence, [
      "membershipAuthorized", "authorizationRef", "freshness",
      "durableCommit", "signerGateReady", "membershipTransitionValid",
    ]) ||
        evidence.membershipAuthorized !== true ||
        typeof evidence.authorizationRef !== "string" ||
        !TOKEN.test(evidence.authorizationRef) ||
        evidence.durableCommit !== true ||
        evidence.signerGateReady !== true ||
        evidence.membershipTransitionValid !== true) {
      fail("ENROLLMENT_ACTIVATION_GATE_FAILED");
    }
    validateFreshness(evidence.freshness, record.registryVersion, record.keyEpoch);
    record.membershipAuthorizationRef = evidence.authorizationRef;
    record.status = "ACTIVE";
    return clone(record);
  }

  rotateKeys(validatorId, input) {
    const record = this.#require(validatorId);
    if (record.status !== "ACTIVE") fail("KEY_ROTATION_VALIDATOR_NOT_ACTIVE");
    if (record.unresolvedSigningOutcome) fail("KEY_ROTATION_SIGNING_OUTCOME_UNKNOWN");
    if (!exactKeys(input, [
      "nextEpoch", "suite", "keys", "challengeDigest", "proofs",
      "transitionAuthorizationRef", "transitionAuthorized", "freshness",
      "durableCommit",
    ]) ||
        !Number.isSafeInteger(input.nextEpoch) ||
        input.nextEpoch !== record.keyEpoch + 1 ||
        typeof input.suite !== "string" || !TOKEN.test(input.suite) ||
        typeof input.transitionAuthorizationRef !== "string" ||
        !TOKEN.test(input.transitionAuthorizationRef) ||
        input.transitionAuthorized !== true || input.durableCommit !== true) {
      fail("KEY_ROTATION_REQUEST_INVALID");
    }
    validateKeySet(input.keys);
    validateProofs(input.keys, input.challengeDigest, input.proofs);
    const retired = new Set(record.retiredFingerprints);
    for (const key of input.keys) {
      if (retired.has(key.fingerprint)) fail("KEY_ROTATION_RETIRED_KEY_REUSED");
    }
    validateUniqueFingerprints(input.keys.map((key) => key.fingerprint), this.records, validatorId);
    const nextRegistryVersion = record.registryVersion + 1;
    validateFreshness(input.freshness, nextRegistryVersion, input.nextEpoch);

    const nextFingerprints = new Set(input.keys.map((key) => key.fingerprint));
    const newlyRetired = record.keys
      .filter((key) => !nextFingerprints.has(key.fingerprint))
      .map((key) => key.fingerprint);
    record.retiredFingerprints = [...new Set([
      ...record.retiredFingerprints, ...newlyRetired,
    ])].sort();
    record.keys = clone(input.keys);
    record.suite = input.suite;
    record.keyEpoch = input.nextEpoch;
    record.registryVersion = nextRegistryVersion;
    return clone(record);
  }

  markUnknownSigningOutcome(validatorId) {
    const record = this.#require(validatorId);
    if (record.status !== "ACTIVE") fail("SIGNING_VALIDATOR_NOT_ACTIVE");
    record.unresolvedSigningOutcome = true;
    return clone(record);
  }

  resolveSigningOutcome(validatorId) {
    const record = this.#require(validatorId);
    if (!record.unresolvedSigningOutcome) fail("SIGNING_OUTCOME_NOT_UNKNOWN");
    record.unresolvedSigningOutcome = false;
    return clone(record);
  }

  authorizeSigning(validatorId, requestedEpoch, freshness) {
    const record = this.#require(validatorId);
    if (record.status !== "ACTIVE") fail("SIGNING_VALIDATOR_NOT_ACTIVE");
    if (record.unresolvedSigningOutcome) fail("SIGNING_OUTCOME_UNKNOWN");
    if (requestedEpoch !== record.keyEpoch) fail("SIGNING_KEY_EPOCH_MISMATCH");
    validateFreshness(freshness, record.registryVersion, record.keyEpoch);
    return Object.freeze({
      authorized: true,
      validatorId,
      keyEpoch: record.keyEpoch,
      registryVersion: record.registryVersion,
    });
  }

  quarantine(validatorId) {
    const record = this.#require(validatorId);
    record.status = "QUARANTINED";
    return clone(record);
  }

  get(validatorId) {
    return clone(this.#require(validatorId));
  }

  snapshotForTest() {
    return clone({
      legacyValidatorIds: [...this.legacyValidatorIds].sort(),
      records: [...this.records.entries()],
    });
  }

  static restoreForTest(snapshot) {
    if (!exactKeys(snapshot, ["legacyValidatorIds", "records"]) ||
        !Array.isArray(snapshot.legacyValidatorIds) ||
        !Array.isArray(snapshot.records)) {
      fail("ENROLLMENT_SNAPSHOT_INVALID");
    }
    if (new Set(snapshot.legacyValidatorIds).size !== snapshot.legacyValidatorIds.length) {
      fail("ENROLLMENT_SNAPSHOT_INVALID");
    }
    const model = new InMemoryValidatorEnrollmentModel({
      legacyValidatorIds: snapshot.legacyValidatorIds,
    });
    for (const entry of snapshot.records) {
      if (!Array.isArray(entry) || entry.length !== 2) fail("ENROLLMENT_SNAPSHOT_INVALID");
      const [id, record] = entry;
      if (!HASH.test(id) || !exactKeys(record, [
        "chainId", "networkId", "validatorId", "enrollmentNonce", "suite",
        "keys", "retiredFingerprints", "status", "keyEpoch", "registryVersion",
        "unresolvedSigningOutcome", "membershipAuthorizationRef",
      ]) ||
          record.validatorId !== id ||
          typeof record.chainId !== "string" || !TOKEN.test(record.chainId) ||
          typeof record.networkId !== "string" || !TOKEN.test(record.networkId) ||
          !HASH.test(record.enrollmentNonce) ||
          typeof record.suite !== "string" || !TOKEN.test(record.suite) ||
          !["PENDING_MEMBERSHIP", "ACTIVE", "SUSPENDED", "QUARANTINED", "RETIRED"].includes(record.status) ||
          !Number.isSafeInteger(record.keyEpoch) || record.keyEpoch < 1 ||
          !Number.isSafeInteger(record.registryVersion) || record.registryVersion < 1 ||
          typeof record.unresolvedSigningOutcome !== "boolean" ||
          (record.status === "PENDING_MEMBERSHIP"
            ? record.membershipAuthorizationRef !== null
            : typeof record.membershipAuthorizationRef !== "string" ||
              !TOKEN.test(record.membershipAuthorizationRef)) ||
          !Array.isArray(record.retiredFingerprints) ||
          record.retiredFingerprints.some((fingerprint) => !HASH.test(fingerprint)) ||
          new Set(record.retiredFingerprints).size !== record.retiredFingerprints.length ||
          !Array.isArray(record.keys)) {
        fail("ENROLLMENT_SNAPSHOT_INVALID");
      }
      validateKeySet(record.keys);
      const currentFingerprints = record.keys.map((key) => key.fingerprint);
      const historicalFingerprints = [
        ...currentFingerprints,
        ...record.retiredFingerprints,
      ];
      if (model.records.has(id) || model.legacyValidatorIds.has(id) ||
          new Set(historicalFingerprints).size !== historicalFingerprints.length) {
        fail("ENROLLMENT_SNAPSHOT_INVALID");
      }
      try {
        validateUniqueFingerprints(historicalFingerprints, model.records);
      } catch {
        fail("ENROLLMENT_SNAPSHOT_INVALID");
      }
      model.records.set(id, clone(record));
    }
    return model;
  }

  #require(validatorId) {
    const record = this.records.get(validatorId);
    if (!record) fail("ENROLLMENT_IDENTITY_NOT_FOUND");
    return record;
  }
}
