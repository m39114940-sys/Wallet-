import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryValidatorEnrollmentModel } from "../tools/validator-enrollment/reference-model.mjs";

const hash = (letter) => letter.repeat(64);
const keys1 = [
  { algorithm: "ed25519", fingerprint: hash("a") },
  { algorithm: "ml-dsa-65", fingerprint: hash("b") },
];
const keys2 = [
  { algorithm: "ed25519", fingerprint: hash("c") },
  { algorithm: "ml-dsa-65", fingerprint: hash("d") },
];
const enrollment = (overrides = {}) => {
  const base = {
    chainId: "snn-test",
    networkId: "testnet",
    validatorId: hash("1"),
    enrollmentNonce: hash("2"),
    suite: "hybrid-test-v1",
    keys: keys1,
    challengeDigest: hash("3"),
  };
  const value = { ...base, ...overrides };
  value.proofs = value.keys.map((key) => ({
    algorithm: key.algorithm,
    fingerprint: key.fingerprint,
    challengeDigest: value.challengeDigest,
    valid: true,
  }));
  return value;
};
const activation = (overrides = {}) => ({
  membershipAuthorized: true,
  authorizationRef: "membership-record-1",
  freshness: { valid: true, registryVersion: 1, keyEpoch: 1 },
  durableCommit: true,
  signerGateReady: true,
  membershipTransitionValid: true,
  ...overrides,
});
const rotation = (overrides = {}) => {
  const value = {
    nextEpoch: 2,
    suite: "hybrid-test-v2",
    keys: keys2,
    challengeDigest: hash("4"),
    transitionAuthorizationRef: "rotation-record-2",
    transitionAuthorized: true,
    freshness: { valid: true, registryVersion: 2, keyEpoch: 2 },
    durableCommit: true,
    ...overrides,
  };
  value.proofs = value.keys.map((key) => ({
    algorithm: key.algorithm,
    fingerprint: key.fingerprint,
    challengeDigest: value.challengeDigest,
    valid: true,
  }));
  return value;
};
const activeModel = () => {
  const model = new InMemoryValidatorEnrollmentModel();
  model.beginEnrollment(enrollment());
  model.activateEnrollment(hash("1"), activation());
  return model;
};

test("new identity remains pending until independently authorized activation gates pass", () => {
  const model = new InMemoryValidatorEnrollmentModel();
  assert.equal(model.beginEnrollment(enrollment()).status, "PENDING_MEMBERSHIP");
  assert.throws(() => model.authorizeSigning(hash("1"), 1, {
    valid: true, registryVersion: 1, keyEpoch: 1,
  }), { code: "SIGNING_VALIDATOR_NOT_ACTIVE" });
  assert.throws(() => model.activateEnrollment(hash("1"), activation({
    membershipAuthorized: false,
  })), { code: "ENROLLMENT_ACTIVATION_GATE_FAILED" });
  assert.equal(model.activateEnrollment(hash("1"), activation()).status, "ACTIVE");
});

test("an identity classified as legacy cannot use the new-enrollment path", () => {
  const legacyId = hash("7");
  const model = new InMemoryValidatorEnrollmentModel({
    legacyValidatorIds: [legacyId],
  });
  assert.throws(() => model.beginEnrollment(enrollment({
    validatorId: legacyId,
    enrollmentNonce: hash("8"),
  })), { code: "ENROLLMENT_LEGACY_IDENTITY_BLOCKED" });
});

test("duplicate identity and duplicate active public keys are rejected", () => {
  const model = new InMemoryValidatorEnrollmentModel();
  model.beginEnrollment(enrollment());
  assert.throws(() => model.beginEnrollment(enrollment()), {
    code: "ENROLLMENT_IDENTITY_ALREADY_EXISTS",
  });
  assert.throws(() => model.beginEnrollment(enrollment({
    validatorId: hash("5"),
    enrollmentNonce: hash("6"),
  })), { code: "ENROLLMENT_KEY_ALREADY_ASSIGNED" });
});

test("each required key needs a valid proof bound to the exact challenge and fingerprint", () => {
  const model = new InMemoryValidatorEnrollmentModel();
  const bad = enrollment();
  bad.proofs[1].valid = false;
  assert.throws(() => model.beginEnrollment(bad), { code: "ENROLLMENT_PROOF_REJECTED" });
  const wrongChallenge = enrollment();
  wrongChallenge.proofs[0].challengeDigest = hash("9");
  assert.throws(() => model.beginEnrollment(wrongChallenge), {
    code: "ENROLLMENT_PROOF_REJECTED",
  });
  const wrongKey = enrollment();
  wrongKey.proofs[0].fingerprint = hash("8");
  assert.throws(() => model.beginEnrollment(wrongKey), {
    code: "ENROLLMENT_PROOF_REJECTED",
  });
});

test("wrong chain or malformed/unsorted/duplicate key sets fail closed", () => {
  const model = new InMemoryValidatorEnrollmentModel();
  assert.throws(() => model.beginEnrollment(enrollment({ chainId: "bad domain with spaces" })), {
    code: "ENROLLMENT_REQUEST_INVALID",
  });
  const duplicateAlgorithm = enrollment({
    keys: [
      { algorithm: "ed25519", fingerprint: hash("a") },
      { algorithm: "ed25519", fingerprint: hash("b") },
    ],
  });
  duplicateAlgorithm.proofs = duplicateAlgorithm.keys.map((key) => ({
    algorithm: key.algorithm, fingerprint: key.fingerprint,
    challengeDigest: duplicateAlgorithm.challengeDigest, valid: true,
  }));
  assert.throws(() => model.beginEnrollment(duplicateAlgorithm), {
    code: "ENROLLMENT_KEYS_INVALID",
  });
});

test("missing durable commit, signer gate, membership transition, or freshness blocks activation", () => {
  for (const overrides of [
    { durableCommit: false },
    { signerGateReady: false },
    { membershipTransitionValid: false },
    { freshness: { valid: false, registryVersion: 1, keyEpoch: 1 } },
    { freshness: { valid: true, registryVersion: 0, keyEpoch: 1 } },
  ]) {
    const model = new InMemoryValidatorEnrollmentModel();
    model.beginEnrollment(enrollment());
    assert.throws(() => model.activateEnrollment(hash("1"), activation(overrides)));
    assert.equal(model.get(hash("1")).status, "PENDING_MEMBERSHIP");
  }
});

test("a valid proof without membership authorization never activates", () => {
  const model = new InMemoryValidatorEnrollmentModel();
  model.beginEnrollment(enrollment());
  assert.throws(() => model.activateEnrollment(hash("1"), activation({
    membershipAuthorized: false,
  })));
  assert.equal(model.get(hash("1")).status, "PENDING_MEMBERSHIP");
});

test("only the next key epoch can rotate and old keys remain retired", () => {
  const model = activeModel();
  const rotated = model.rotateKeys(hash("1"), rotation());
  assert.equal(rotated.keyEpoch, 2);
  assert.equal(rotated.registryVersion, 2);
  assert.deepEqual(rotated.retiredFingerprints, [hash("a"), hash("b")]);
  assert.throws(() => model.rotateKeys(hash("1"), rotation({
    nextEpoch: 1,
    freshness: { valid: true, registryVersion: 3, keyEpoch: 1 },
  })), { code: "KEY_ROTATION_REQUEST_INVALID" });
  assert.throws(() => model.rotateKeys(hash("1"), rotation({
    nextEpoch: 4,
    freshness: { valid: true, registryVersion: 3, keyEpoch: 4 },
  })), { code: "KEY_ROTATION_REQUEST_INVALID" });
});

test("retired keys cannot be reintroduced in a later epoch", () => {
  const model = activeModel();
  model.rotateKeys(hash("1"), rotation());
  const backToOld = rotation({
    nextEpoch: 3,
    keys: [
      { algorithm: "ed25519", fingerprint: hash("a") },
      { algorithm: "ml-dsa-65", fingerprint: hash("e") },
    ],
    challengeDigest: hash("7"),
    freshness: { valid: true, registryVersion: 3, keyEpoch: 3 },
  });
  backToOld.proofs = backToOld.keys.map((key) => ({
    algorithm: key.algorithm, fingerprint: key.fingerprint,
    challengeDigest: backToOld.challengeDigest, valid: true,
  }));
  assert.throws(() => model.rotateKeys(hash("1"), backToOld), {
    code: "KEY_ROTATION_RETIRED_KEY_REUSED",
  });
});


test("retired fingerprints remain globally reserved across validator identities", () => {
  const model = activeModel();
  model.rotateKeys(hash("1"), rotation());
  const newIdentity = enrollment({
    validatorId: hash("5"),
    enrollmentNonce: hash("6"),
    keys: [
      { algorithm: "ed25519", fingerprint: hash("a") },
      { algorithm: "ml-dsa-65", fingerprint: hash("e") },
    ],
  });
  newIdentity.proofs = newIdentity.keys.map((key) => ({
    algorithm: key.algorithm,
    fingerprint: key.fingerprint,
    challengeDigest: newIdentity.challengeDigest,
    valid: true,
  }));
  assert.throws(() => model.beginEnrollment(newIdentity), {
    code: "ENROLLMENT_KEY_ALREADY_ASSIGNED",
  });

  const other = new InMemoryValidatorEnrollmentModel();
  other.beginEnrollment(enrollment());
  other.activateEnrollment(hash("1"), activation());
  const replacement = rotation({
    keys: [
      { algorithm: "ed25519", fingerprint: hash("c") },
      { algorithm: "ml-dsa-65", fingerprint: hash("d") },
    ],
  });
  other.rotateKeys(hash("1"), replacement);
  const secondIdentity = enrollment({
    validatorId: hash("5"),
    enrollmentNonce: hash("6"),
  });
  assert.throws(() => other.beginEnrollment(secondIdentity), {
    code: "ENROLLMENT_KEY_ALREADY_ASSIGNED",
  });
});

test("snapshot restore rejects cross-identity reuse of retired fingerprints", () => {
  const model = activeModel();
  model.rotateKeys(hash("1"), rotation());
  const snapshot = model.snapshotForTest();
  const second = {
    ...snapshot.records[0][1],
    validatorId: hash("5"),
    enrollmentNonce: hash("6"),
    keys: [
      { algorithm: "ed25519", fingerprint: hash("a") },
      { algorithm: "ml-dsa-65", fingerprint: hash("e") },
    ],
    retiredFingerprints: [],
  };
  snapshot.records.push([hash("5"), second]);
  assert.throws(() => InMemoryValidatorEnrollmentModel.restoreForTest(snapshot), {
    code: "ENROLLMENT_SNAPSHOT_INVALID",
  });
});

test("rotation is blocked while signing outcome is unknown", () => {
  const model = activeModel();
  model.markUnknownSigningOutcome(hash("1"));
  assert.throws(() => model.rotateKeys(hash("1"), rotation()), {
    code: "KEY_ROTATION_SIGNING_OUTCOME_UNKNOWN",
  });
  model.resolveSigningOutcome(hash("1"));
  assert.equal(model.rotateKeys(hash("1"), rotation()).keyEpoch, 2);
});

test("signing requires ACTIVE status, exact epoch, and fresh registry evidence", () => {
  const model = activeModel();
  assert.equal(model.authorizeSigning(hash("1"), 1, {
    valid: true, registryVersion: 1, keyEpoch: 1,
  }).authorized, true);
  assert.throws(() => model.authorizeSigning(hash("1"), 0, {
    valid: true, registryVersion: 1, keyEpoch: 1,
  }), { code: "SIGNING_KEY_EPOCH_MISMATCH" });
  assert.throws(() => model.authorizeSigning(hash("1"), 1, {
    valid: true, registryVersion: 0, keyEpoch: 1,
  }), { code: "ENROLLMENT_FRESHNESS_INVALID" });
  model.markUnknownSigningOutcome(hash("1"));
  assert.throws(() => model.authorizeSigning(hash("1"), 1, {
    valid: true, registryVersion: 1, keyEpoch: 1,
  }), { code: "SIGNING_OUTCOME_UNKNOWN" });
});

test("stale freshness cannot commit a key rotation", () => {
  const model = activeModel();
  assert.throws(() => model.rotateKeys(hash("1"), rotation({
    freshness: { valid: true, registryVersion: 1, keyEpoch: 1 },
  })), { code: "ENROLLMENT_FRESHNESS_INVALID" });
  assert.equal(model.get(hash("1")).keyEpoch, 1);
  assert.equal(model.get(hash("1")).status, "ACTIVE");
});

test("quarantined and retired identities cannot sign or rotate", () => {
  const model = activeModel();
  model.quarantine(hash("1"));
  assert.throws(() => model.authorizeSigning(hash("1"), 1, {
    valid: true, registryVersion: 1, keyEpoch: 1,
  }), { code: "SIGNING_VALIDATOR_NOT_ACTIVE" });
  assert.throws(() => model.rotateKeys(hash("1"), rotation()), {
    code: "KEY_ROTATION_VALIDATOR_NOT_ACTIVE",
  });
});

test("test snapshot restore preserves epoch state and rejects malformed snapshots", () => {
  const before = activeModel();
  before.rotateKeys(hash("1"), rotation());
  const restored = InMemoryValidatorEnrollmentModel.restoreForTest(before.snapshotForTest());
  assert.equal(restored.get(hash("1")).keyEpoch, 2);
  assert.equal(restored.get(hash("1")).registryVersion, 2);
  const corrupt = before.snapshotForTest();
  corrupt.records[0][1].registryVersion = 0;
  assert.throws(() => InMemoryValidatorEnrollmentModel.restoreForTest(corrupt), {
    code: "ENROLLMENT_SNAPSHOT_INVALID",
  });
});

test("a test snapshot is explicitly not evidence of durable or external anti-rollback", () => {
  const model = activeModel();
  const snapshot = model.snapshotForTest();
  const restored = InMemoryValidatorEnrollmentModel.restoreForTest(snapshot);
  assert.equal(restored.get(hash("1")).keyEpoch, 1);
});


test("snapshot restore rejects malformed identity and enrollment metadata", () => {
  const mutations = [
    (record) => { record.chainId = "bad chain"; },
    (record) => { record.networkId = ""; },
    (record) => { record.enrollmentNonce = "not-a-hash"; },
    (record) => { record.suite = "bad suite"; },
    (record) => { record.membershipAuthorizationRef = 42; },
  ];
  for (const mutate of mutations) {
    const snapshot = activeModel().snapshotForTest();
    mutate(snapshot.records[0][1]);
    assert.throws(() => InMemoryValidatorEnrollmentModel.restoreForTest(snapshot), {
      code: "ENROLLMENT_SNAPSHOT_INVALID",
    });
  }
});

test("snapshot restore rejects impossible membership state metadata", () => {
  const snapshot = activeModel().snapshotForTest();
  snapshot.records[0][1].membershipAuthorizationRef = null;
  assert.throws(() => InMemoryValidatorEnrollmentModel.restoreForTest(snapshot), {
    code: "ENROLLMENT_SNAPSHOT_INVALID",
  });
  const pending = new InMemoryValidatorEnrollmentModel();
  pending.beginEnrollment(enrollment());
  const pendingSnapshot = pending.snapshotForTest();
  pendingSnapshot.records[0][1].membershipAuthorizationRef = "membership-record-1";
  assert.throws(() => InMemoryValidatorEnrollmentModel.restoreForTest(pendingSnapshot), {
    code: "ENROLLMENT_SNAPSHOT_INVALID",
  });
});

test("snapshot restore rejects duplicate legacy identity entries", () => {
  const snapshot = activeModel().snapshotForTest();
  snapshot.legacyValidatorIds = [hash("7"), hash("7")];
  assert.throws(() => InMemoryValidatorEnrollmentModel.restoreForTest(snapshot), {
    code: "ENROLLMENT_SNAPSHOT_INVALID",
  });
});


test("constructor rejects duplicate legacy validator identities", () => {
  const legacyId = hash("7");
  assert.throws(() => new InMemoryValidatorEnrollmentModel({
    legacyValidatorIds: [legacyId, legacyId],
  }), { code: "ENROLLMENT_LEGACY_SET_INVALID" });
});
