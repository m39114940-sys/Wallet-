import test from "node:test";
import assert from "node:assert/strict";
import {
  clonePlainData,
  readOwnDataProperties,
  readOwnDataProperty,
  readDataMethod,
} from "../node/witness-safe-record.js";

test("clones and deeply freezes plain JSON-like records without changing values", () => {
  const source = { operation: { height: 4, digest: "a".repeat(64) }, receipts: [{ id: "a" }, { id: "b" }] };
  const copy = clonePlainData(source);
  assert.deepEqual(copy, source);
  assert.notEqual(copy, source);
  assert.notEqual(copy.operation, source.operation);
  assert.equal(Object.isFrozen(copy), true);
  assert.equal(Object.isFrozen(copy.operation), true);
  assert.equal(Object.isFrozen(copy.receipts), true);
  assert.equal(Object.isFrozen(copy.receipts[0]), true);
});

test("rejects accessor properties without executing getters at every depth", () => {
  let executed = 0;
  const nested = { value: "safe" };
  Object.defineProperty(nested, "secret", {
    enumerable: true,
    get() { executed += 1; throw new Error("getter executed"); },
  });
  assert.throws(() => clonePlainData({ nested }), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });
  assert.equal(executed, 0);
});

test("rejects hidden, symbol-keyed, sparse, and decorated array data", () => {
  const hidden = { value: 1 };
  Object.defineProperty(hidden, "extra", { enumerable: false, value: 2 });
  assert.throws(() => clonePlainData(hidden), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });

  const symbol = { value: 1 };
  symbol[Symbol("hidden")] = 2;
  assert.throws(() => clonePlainData(symbol), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });

  const sparse = [];
  sparse[1] = "hole";
  assert.throws(() => clonePlainData(sparse), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });

  const decorated = ["ok"];
  decorated.extra = true;
  assert.throws(() => clonePlainData(decorated), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });
});

test("rejects cyclic, exotic, oversized, and non-JSON values", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => clonePlainData(cyclic), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });
  assert.throws(() => clonePlainData(new Date()), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });
  assert.throws(() => clonePlainData({ value: Number.NaN }), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });
  assert.throws(() => clonePlainData({ value: "x".repeat(1_048_577) }), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });
  assert.throws(() => clonePlainData(Array.from({ length: 1025 }, () => 1)), { code: "WITNESS_UNTRUSTED_RECORD_INVALID" });
});

test("reads exact own data properties without executing accessors", () => {
  let executed = 0;
  const request = { operation: { id: "x" } };
  Object.defineProperty(request, "authorization", {
    enumerable: true,
    get() { executed += 1; return {}; },
  });
  assert.throws(
    () => readOwnDataProperties(request, ["operation"], ["authorization"]),
    { code: "WITNESS_UNTRUSTED_RECORD_INVALID" },
  );
  assert.equal(executed, 0);
  assert.equal(readOwnDataProperty({ id: "validator" }, "id"), "validator");
});

test("resolves class methods without invoking accessor-backed methods", () => {
  class Provider {
    async invoke() { return "ok"; }
  }
  assert.equal(readDataMethod(new Provider(), "invoke")(), "ok");

  let executed = 0;
  const hostile = {};
  Object.defineProperty(hostile, "invoke", {
    get() { executed += 1; return () => "bad"; },
  });
  assert.throws(() => readDataMethod(hostile, "invoke"), { code: "WITNESS_PROVIDER_METHOD_INVALID" });
  assert.equal(executed, 0);
});
