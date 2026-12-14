import test from "node:test";
import assert from "node:assert/strict";
import {
  selectValidatorCommittee,
  CommitteeSelectionError,
} from "../node/validator-committee-selection-reference.js";

const hash = (n) => n.toString(16).padStart(64, "0");
const members = [
  { validatorId: "validator-a", operatorGroupCommitment: hash(1) },
  { validatorId: "validator-b", operatorGroupCommitment: hash(2) },
  { validatorId: "validator-c", operatorGroupCommitment: hash(3) },
  { validatorId: "validator-d", operatorGroupCommitment: hash(4) },
  { validatorId: "validator-e", operatorGroupCommitment: hash(1) },
];
const base = {
  members,
  randomness: hash(99),
  snapshotHash: hash(100),
  committeeSize: 3,
};

test("selects exactly one validator from each selected operator group", () => {
  const result = selectValidatorCommittee(base);
  assert.equal(result.selected.length, 3);
  assert.equal(new Set(result.selected.map((item) => item.operatorGroupCommitment)).size, 3);
  assert.equal(new Set(result.selected.map((item) => item.validatorId)).size, 3);
  assert.match(result.transcript, /^[0-9a-f]{64}$/);
});

test("matches the published deterministic committee transcript vector", () => {
  const result = selectValidatorCommittee(base);
  assert.deepEqual(result.selected.map((item) => item.validatorId), [
    "validator-c",
    "validator-b",
    "validator-a",
  ]);
  assert.equal(
    result.transcript,
    "61254e7117421d0e254063dfc3dfcec8507c04bbc290eeb2a9c399a2dfaa594e"
  );
});

test("selection is independent of caller member ordering", () => {
  const forward = selectValidatorCommittee(base);
  const reversed = selectValidatorCommittee({ ...base, members: members.slice().reverse() });
  assert.deepEqual(reversed, forward);
});

test("different finalized randomness outputs can produce different committees", () => {
  const outputs = new Set(
    Array.from({ length: 12 }, (_, i) =>
      selectValidatorCommittee({ ...base, randomness: hash(200 + i) })
        .selected.map((item) => item.validatorId).sort().join(","))
  );
  assert.ok(outputs.size > 1);
});

test("rejects a committee larger than the distinct operator-group count", () => {
  assert.throws(
    () => selectValidatorCommittee({ ...base, committeeSize: 5 }),
    (error) => error instanceof CommitteeSelectionError &&
      error.code === "COMMITTEE_SELECTION_INSUFFICIENT_INDEPENDENT_GROUPS"
  );
});

test("rejects duplicate validator identities", () => {
  assert.throws(
    () => selectValidatorCommittee({
      ...base,
      members: [...members, members[0]],
    }),
    /COMMITTEE_SELECTION_MEMBER_INVALID/
  );
});

test("rejects unknown operator group commitments instead of assuming independence", () => {
  assert.throws(
    () => selectValidatorCommittee({
      ...base,
      members: members.map((member) => ({
        ...member,
        operatorGroupCommitment: "0".repeat(64),
      })),
    }),
    /COMMITTEE_SELECTION_MEMBER_INVALID/
  );
});

test("accepts a valid all-zero beacon output and snapshot digest", () => {
  const result = selectValidatorCommittee({
    ...base,
    randomness: "0".repeat(64),
    snapshotHash: "0".repeat(64),
  });
  assert.equal(result.selected.length, 3);
});

test("rejects malformed randomness and non-canonical member schemas", () => {
  assert.throws(
    () => selectValidatorCommittee({ ...base, randomness: "not-random" }),
    /COMMITTEE_SELECTION_INPUT_INVALID/
  );
  assert.throws(
    () => selectValidatorCommittee({
      ...base,
      members: [{ ...members[0], claimedScore: 10_000 }, ...members.slice(1)],
    }),
    /COMMITTEE_SELECTION_MEMBER_INVALID/
  );
  const hidden = {};
  Object.defineProperty(hidden, "validatorId", { value: "validator-hidden", enumerable: false });
  Object.defineProperty(hidden, "operatorGroupCommitment", { value: hash(8), enumerable: true });
  assert.throws(
    () => selectValidatorCommittee({ ...base, members: [hidden, ...members.slice(1)] }),
    /COMMITTEE_SELECTION_MEMBER_INVALID/
  );
  const accessor = { operatorGroupCommitment: hash(8) };
  Object.defineProperty(accessor, "validatorId", { enumerable: true, get: () => "validator-getter" });
  assert.throws(
    () => selectValidatorCommittee({ ...base, members: [accessor, ...members.slice(1)] }),
    /COMMITTEE_SELECTION_MEMBER_INVALID/
  );
});

test("rejects a zero or invalid committee size", () => {
  assert.throws(
    () => selectValidatorCommittee({ ...base, committeeSize: 0 }),
    /COMMITTEE_SELECTION_INPUT_INVALID/
  );
});
