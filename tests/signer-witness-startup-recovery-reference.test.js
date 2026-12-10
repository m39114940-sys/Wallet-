import { test } from "node:test";
import assert from "node:assert/strict";

const identity = Object.freeze({
  chainId: "snn-first-enrollment-reference",
  validatorPublicKey: "a".repeat(64),
});
const digest0 = "b".repeat(64);
const digest1 = "c".repeat(64);

function halt(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function sameIdentity(value) {
  // Validator identity is stable across signer-instance replacement. Ownership
  // and monotonic fencing epochs are enforced by the separate fencing contract.
  return value?.chainId === identity.chainId &&
    value?.validatorPublicKey === identity.validatorPublicKey;
}

function sameState(left, right) {
  return Boolean(left && right && sameIdentity(left) && sameIdentity(right) &&
    left.status === right.status &&
    left.generation === right.generation &&
    left.journalDigest === right.journalDigest);
}

/**
 * Test-only decision model. A matching local journal and witness never enables
 * signing by itself: the node-chain/safety/signer reconciliation is still required.
 */
export function decideWitnessStartupReference({ localJournal, witness, approvalVerified = false }) {
  if (!witness || witness.available !== true || witness.fresh !== true) {
    halt("STARTUP_WITNESS_UNAVAILABLE_OR_STALE");
  }
  if (!sameIdentity(witness)) halt("STARTUP_WITNESS_IDENTITY_MISMATCH");

  if (localJournal === null) {
    if (witness.status === "unenrolled") {
      if (approvalVerified !== true) halt("STARTUP_FIRST_ENROLLMENT_APPROVAL_REQUIRED");
      return Object.freeze({
        action: "first-enrollment-only",
        signingAllowed: false,
        next: Object.freeze([
          "witness-create-if-absent-using-canonical-empty-journal-digest",
          "verify-authenticated-enrollment-receipt",
          "create-and-fsync-empty-journal",
          "reconcile-chain-and-node-safety-state",
        ]),
      });
    }
    halt("STARTUP_JOURNAL_MISSING_AFTER_ENROLLMENT");
  }

  if (!localJournal || localJournal.available !== true || localJournal.complete !== true ||
      !sameIdentity(localJournal) || !Number.isSafeInteger(localJournal.generation) ||
      localJournal.generation < 0 || !/^[a-f0-9]{64}$/.test(localJournal.journalDigest ?? "")) {
    halt("STARTUP_LOCAL_JOURNAL_INVALID");
  }
  if (witness.status === "revoked") halt("STARTUP_WITNESS_REVOKED");
  if (witness.status !== "enrolled") halt("STARTUP_LOCAL_JOURNAL_WITHOUT_ENROLLMENT");
  if (!Number.isSafeInteger(witness.generation) || witness.generation < 0 ||
      !/^[a-f0-9]{64}$/.test(witness.journalDigest ?? "")) {
    halt("STARTUP_WITNESS_STATE_INVALID");
  }
  if (localJournal.generation !== witness.generation ||
      localJournal.journalDigest !== witness.journalDigest) {
    halt("STARTUP_LOCAL_WITNESS_DIVERGENCE");
  }

  return Object.freeze({
    action: "chain-reconciliation-required",
    signingAllowed: false,
    generation: localJournal.generation,
    journalDigest: localJournal.journalDigest,
  });
}

/**
 * Resolves a lost/ambiguous witness response only by an authenticated read-back.
 * A third state or unavailable read-back is never guessed or overwritten.
 */
export function resolveWitnessOutcomeReference({ before, desired, observed }) {
  if (!observed || observed.available !== true || observed.fresh !== true) {
    halt("WITNESS_OUTCOME_UNRESOLVED");
  }
  if (sameState(observed, desired)) return "committed";
  if (sameState(observed, before)) return "not-committed-retry-exact-operation";
  halt("WITNESS_OUTCOME_CONFLICT");
}

function witness(status = "enrolled", generation = 0, journalDigest = digest0) {
  return { ...identity, available: true, fresh: true, status, generation, journalDigest };
}
function local(generation = 0, journalDigest = digest0) {
  return { ...identity, available: true, complete: true, generation, journalDigest };
}

test("first enrollment is a gated ceremony and never directly enables signing", () => {
  assert.throws(
    () => decideWitnessStartupReference({ localJournal: null, witness: witness("unenrolled") }),
    { code: "STARTUP_FIRST_ENROLLMENT_APPROVAL_REQUIRED" },
  );
  const result = decideWitnessStartupReference({
    localJournal: null, witness: witness("unenrolled"), approvalVerified: true,
  });
  assert.equal(result.action, "first-enrollment-only");
  assert.equal(result.signingAllowed, false);
  assert.ok(result.next.includes("witness-create-if-absent-using-canonical-empty-journal-digest"));
});

test("missing local journal after witness enrollment halts instead of re-enrolling", () => {
  assert.throws(
    () => decideWitnessStartupReference({ localJournal: null, witness: witness() }),
    { code: "STARTUP_JOURNAL_MISSING_AFTER_ENROLLMENT" },
  );
});

test("matching local journal and witness still require chain reconciliation", () => {
  const result = decideWitnessStartupReference({ localJournal: local(), witness: witness() });
  assert.equal(result.action, "chain-reconciliation-required");
  assert.equal(result.signingAllowed, false);
});

test("validator witness identity remains stable across signer-instance replacement", () => {
  const result = decideWitnessStartupReference({
    localJournal: local(),
    witness: { ...witness(), signerInstanceId: "replacement-instance" },
  });
  assert.equal(result.action, "chain-reconciliation-required");
  assert.equal(result.signingAllowed, false);
});

test("older or newer local generation and digest divergence halt", () => {
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: local(0, digest0), witness: witness("enrolled", 1, digest1),
    }),
    { code: "STARTUP_LOCAL_WITNESS_DIVERGENCE" },
  );
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: local(1, digest1), witness: witness("enrolled", 0, digest0),
    }),
    { code: "STARTUP_LOCAL_WITNESS_DIVERGENCE" },
  );
});

test("local journal without a witness enrollment halts", () => {
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: local(), witness: witness("unenrolled", 0, digest0),
    }),
    { code: "STARTUP_LOCAL_JOURNAL_WITHOUT_ENROLLMENT" },
  );
});

test("revoked, stale, unavailable, or wrong-identity witness halts", () => {
  assert.throws(
    () => decideWitnessStartupReference({ localJournal: local(), witness: witness("revoked") }),
    { code: "STARTUP_WITNESS_REVOKED" },
  );
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: local(), witness: { ...witness(), fresh: false },
    }),
    { code: "STARTUP_WITNESS_UNAVAILABLE_OR_STALE" },
  );
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: local(), witness: { ...witness(), available: false },
    }),
    { code: "STARTUP_WITNESS_UNAVAILABLE_OR_STALE" },
  );
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: local(), witness: { ...witness(), validatorPublicKey: "f".repeat(64) },
    }),
    { code: "STARTUP_WITNESS_IDENTITY_MISMATCH" },
  );
});

test("incomplete or malformed local journal halts", () => {
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: { ...local(), complete: false }, witness: witness(),
    }),
    { code: "STARTUP_LOCAL_JOURNAL_INVALID" },
  );
  assert.throws(
    () => decideWitnessStartupReference({
      localJournal: { ...local(), journalDigest: "bad" }, witness: witness(),
    }),
    { code: "STARTUP_LOCAL_JOURNAL_INVALID" },
  );
});

test("lost witness response resolves when read-back shows the desired commit", () => {
  const before = witness("enrolled", 0, digest0);
  const desired = witness("enrolled", 1, digest1);
  assert.equal(
    resolveWitnessOutcomeReference({ before, desired, observed: { ...desired } }),
    "committed",
  );
});

test("lost witness response permits only exact retry when read-back is unchanged", () => {
  const before = witness("enrolled", 0, digest0);
  const desired = witness("enrolled", 1, digest1);
  assert.equal(
    resolveWitnessOutcomeReference({ before, desired, observed: { ...before } }),
    "not-committed-retry-exact-operation",
  );
});

test("ambiguous witness outcome never guesses when read-back is unavailable or divergent", () => {
  const before = witness("enrolled", 0, digest0);
  const desired = witness("enrolled", 1, digest1);
  assert.throws(
    () => resolveWitnessOutcomeReference({ before, desired, observed: null }),
    { code: "WITNESS_OUTCOME_UNRESOLVED" },
  );
  assert.throws(
    () => resolveWitnessOutcomeReference({
      before, desired, observed: witness("enrolled", 2, "d".repeat(64)),
    }),
    { code: "WITNESS_OUTCOME_CONFLICT" },
  );
});
