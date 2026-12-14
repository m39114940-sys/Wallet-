import test from "node:test";
import assert from "node:assert/strict";
import { normalizeEvidence } from "../chain/core.js";

const VALID = Object.freeze({
  type: "prevote",
  validator: "a".repeat(64),
  height: 1,
  round: 0,
  blockA: "b".repeat(64),
  signatureA: "c".repeat(128),
  blockB: "d".repeat(64),
  signatureB: "e".repeat(128),
});

function rejectsEvidence(value) {
  assert.throws(
    () => normalizeEvidence(value),
    (error) => error?.code === "BAD_EVIDENCE",
  );
}

test("normalizes a canonical signed double-vote evidence envelope", () => {
  assert.deepEqual(normalizeEvidence(VALID), { ...VALID });
});

test("accepts NIL as a canonical vote target", () => {
  assert.equal(normalizeEvidence({ ...VALID, blockA: "nil" }).blockA, "nil");
});

test("accepts consensus height zero and rejects unsafe or negative heights", () => {
  assert.equal(normalizeEvidence({ ...VALID, height: 0 }).height, 0);
  rejectsEvidence({ ...VALID, height: -1 });
  rejectsEvidence({ ...VALID, height: Number.MAX_SAFE_INTEGER + 1 });
});

test("rejects unsafe, negative, and fractional rounds", () => {
  rejectsEvidence({ ...VALID, round: -1 });
  rejectsEvidence({ ...VALID, round: Number.MAX_SAFE_INTEGER + 1 });
  rejectsEvidence({ ...VALID, round: 0.5 });
});

test("rejects malformed validator keys, vote targets, and signatures", () => {
  rejectsEvidence({ ...VALID, validator: "A".repeat(64) });
  rejectsEvidence({ ...VALID, validator: "a".repeat(63) });
  rejectsEvidence({ ...VALID, blockA: "not-a-block-hash" });
  rejectsEvidence({ ...VALID, blockB: "" });
  rejectsEvidence({ ...VALID, signatureA: "f".repeat(127) });
  rejectsEvidence({ ...VALID, signatureB: "F".repeat(128) });
});

test("rejects unknown fields and non-plain evidence containers", () => {
  rejectsEvidence({ ...VALID, claimedOperatorGroup: "unverified" });
  rejectsEvidence(Object.assign([], VALID));
  rejectsEvidence(null);
  rejectsEvidence(Object.create({ ...VALID }));
});

test("rejects hidden, symbol, and accessor evidence properties", () => {
  const hidden = { ...VALID };
  Object.defineProperty(hidden, "extra", { value: "ignored", enumerable: false });
  rejectsEvidence(hidden);

  const symbolKey = { ...VALID, [Symbol("extra")]: "ignored" };
  rejectsEvidence(symbolKey);

  const accessor = { ...VALID };
  Object.defineProperty(accessor, "height", { get() { throw new Error("getter executed"); }, enumerable: true });
  rejectsEvidence(accessor);
});

test("rejects unsupported evidence types", () => {
  rejectsEvidence({ ...VALID, type: "proposal" });
});
