import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createHash as heCreateHash, sha256Hex, hashWithContext, HASH_CONTEXTS } from "../../chain/pqc/hash-engine.js";

test("B75 hash: hash-engine createHash matches node:crypto byte-for-byte", () => {
  const data = "snn-b75-hash-migration";
  const a = createHash("sha256").update(data, "utf8").digest("hex");
  const b = heCreateHash("sha256").update(data, "utf8").digest("hex");
  assert.equal(a, b);
});

test("B75 hash: sha256Hex helper matches node:crypto", () => {
  const data = Buffer.from([1, 2, 3, 4]);
  const a = createHash("sha256").update(data).digest("hex");
  const b = sha256Hex(data);
  assert.equal(a, b);
});

test("B75 hash: migrated identity hash stable", async () => {
  const { nodeIdOf } = await import("../../node/identity.js");
  // nodeIdOf uses hash-engine now; ensure it produces 64-hex
  const id = nodeIdOf("0".repeat(64));
  assert.match(id, /^[0-9a-f]{64}$/);
});

test("B75 hash: context separation still enforced", () => {
  assert.throws(() => hashWithContext("nope", { a: 1 }), (e) => e.message === "HASH_CONTEXT_REQUIRED");
  const h = hashWithContext(HASH_CONTEXTS.TX, { a: 1 });
  assert.match(h, /^[0-9a-f]{64}$/);
});
