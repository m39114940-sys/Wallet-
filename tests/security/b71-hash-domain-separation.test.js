import { test } from "node:test";
import assert from "node:assert/strict";
import { hashWithContext, HASH_CONTEXTS, canonicalEncode, merkleRoot, merkleNode } from "../../chain/pqc/hash-engine.js";

test("B71 hash: same data different context -> different hash", () => {
  const data = { a: 1, b: "x" };
  const h1 = hashWithContext(HASH_CONTEXTS.TX, data);
  const h2 = hashWithContext(HASH_CONTEXTS.BLOCK, data);
  assert.notEqual(h1, h2);
});

test("B71 hash: canonical encoding ignores field order", () => {
  const h1 = hashWithContext(HASH_CONTEXTS.TX, { a: 1, b: 2 });
  const h2 = hashWithContext(HASH_CONTEXTS.TX, { b: 2, a: 1 });
  assert.equal(h1, h2);
});

test("B71 hash: context required", () => {
  assert.throws(() => hashWithContext("nope", { a: 1 }), (e) => e.message === "HASH_CONTEXT_REQUIRED");
});

test("B71 hash: merkle tamper changes root", () => {
  const leaves = ["a", "b", "c"];
  const r1 = merkleRoot(leaves);
  const r2 = merkleRoot(["a", "X", "c"]);
  assert.notEqual(r1, r2);
});

test("B71 hash: merkle node differs on swap", () => {
  assert.notEqual(merkleNode("a", "b"), merkleNode("b", "a"));
});
