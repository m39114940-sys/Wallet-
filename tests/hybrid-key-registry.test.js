import { test } from "node:test";
import assert from "node:assert/strict";
import {
  authorizeHybridKeyPair,
  validateRegistryEntry,
} from "../node/hybrid-key-registry.js";

const ED_1 = "11".repeat(32);
const ML_1 = "22".repeat(32);
const ED_2 = "33".repeat(32);
const ML_2 = "44".repeat(32);

function entry(overrides = {}) {
  return {
    chainId: "snn-test-1",
    validatorId: "validator-a",
    keyEpoch: 1,
    ed25519KeyId: ED_1,
    mldsa65KeyId: ML_1,
    activationHeight: 100,
    retirementHeight: null,
    status: "active",
    registryVersion: 1,
    ...overrides,
  };
}

function query(overrides = {}) {
  return {
    entries: [entry()],
    chainId: "snn-test-1",
    validatorId: "validator-a",
    height: 100,
    keyEpoch: 1,
    ed25519KeyId: ED_1,
    mldsa65KeyId: ML_1,
    ...overrides,
  };
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => error.code === code, `expected ${code}`);
}

test("active key pair authorizes votes from its activation height onward", () => {
  assert.equal(authorizeHybridKeyPair(query({ height: 100 })).keyEpoch, 1);
  assert.equal(authorizeHybridKeyPair(query({ height: 10_000 })).keyEpoch, 1);
});

test("votes before activation height are rejected", () => {
  assertCode(() => authorizeHybridKeyPair(query({ height: 99 })), "REGISTRY_KEY_OUTSIDE_VALIDITY");
});

test("retired entry is valid only inside its half-open validity interval", () => {
  const entries = [entry({ status: "retired", retirementHeight: 200 })];
  assert.equal(authorizeHybridKeyPair(query({ entries, height: 199 })).status, "retired");
  assertCode(() => authorizeHybridKeyPair(query({ entries, height: 200 })), "REGISTRY_KEY_OUTSIDE_VALIDITY");
});

test("pending and revoked keys never authorize a vote", () => {
  assertCode(
    () => authorizeHybridKeyPair(query({ entries: [entry({ status: "pending" })] })),
    "REGISTRY_KEY_PENDING",
  );
  assertCode(
    () => authorizeHybridKeyPair(query({ entries: [entry({ status: "revoked" })] })),
    "REGISTRY_KEY_REVOKED",
  );
});

test("a pair assembled from two different epochs is rejected", () => {
  const entries = [
    entry({ keyEpoch: 1 }),
    entry({ keyEpoch: 2, ed25519KeyId: ED_2, mldsa65KeyId: ML_2, activationHeight: 50 }),
  ];
  // Ed25519 key from epoch 1 paired with the ML-DSA-65 key from epoch 2.
  assertCode(
    () => authorizeHybridKeyPair(query({ entries, keyEpoch: 1, mldsa65KeyId: ML_2 })),
    "REGISTRY_KEY_NOT_AUTHORIZED",
  );
  // The same epoch's own pair still authorizes.
  assert.equal(
    authorizeHybridKeyPair(query({ entries, keyEpoch: 2, ed25519KeyId: ED_2, mldsa65KeyId: ML_2, height: 120 })).keyEpoch,
    2,
  );
});

test("no fallback to an older epoch when the current epoch does not match", () => {
  const entries = [entry({ keyEpoch: 1, status: "retired", retirementHeight: 150 }), entry({ keyEpoch: 2, ed25519KeyId: ED_2, mldsa65KeyId: ML_2, activationHeight: 150 })];
  assertCode(
    () => authorizeHybridKeyPair(query({ entries, keyEpoch: 2, height: 160 })),
    "REGISTRY_KEY_NOT_AUTHORIZED",
  );
});

test("wrong chain, wrong validator, or unknown epoch is not authorized", () => {
  assertCode(() => authorizeHybridKeyPair(query({ chainId: "other-chain" })), "REGISTRY_KEY_NOT_AUTHORIZED");
  assertCode(() => authorizeHybridKeyPair(query({ validatorId: "validator-b" })), "REGISTRY_KEY_NOT_AUTHORIZED");
  assertCode(() => authorizeHybridKeyPair(query({ keyEpoch: 9 })), "REGISTRY_KEY_NOT_AUTHORIZED");
  assertCode(() => authorizeHybridKeyPair(query({ entries: [] })), "REGISTRY_KEY_NOT_AUTHORIZED");
});

test("two entries for the same validator, chain, and epoch are ambiguous", () => {
  const entries = [entry(), entry({ ed25519KeyId: ED_2, mldsa65KeyId: ML_2 })];
  assertCode(() => authorizeHybridKeyPair(query({ entries })), "REGISTRY_AMBIGUOUS");
});

test("entries for other chains or validators do not create ambiguity", () => {
  const entries = [
    entry(),
    entry({ chainId: "other-chain", ed25519KeyId: ED_2, mldsa65KeyId: ML_2 }),
    entry({ validatorId: "validator-b", ed25519KeyId: ED_2, mldsa65KeyId: ML_2 }),
  ];
  assert.equal(authorizeHybridKeyPair(query({ entries })).validatorId, "validator-a");
});

test("any malformed entry makes the whole registry snapshot untrusted", () => {
  const malformed = [
    { ...entry(), extra: true },
    { ...entry(), registryVersion: 2 },
    { ...entry(), keyEpoch: -1 },
    { ...entry(), keyEpoch: 1.5 },
    { ...entry(), ed25519KeyId: "AB".repeat(32) },
    { ...entry(), mldsa65KeyId: "abc" },
    { ...entry(), status: "compromised" },
    { ...entry(), retirementHeight: 100 },
    { ...entry(), retirementHeight: 50 },
    { ...entry(), chainId: " snn-test-1" },
    { ...entry(), chainId: "bad\u0000id" },
  ];
  for (const bad of malformed) {
    assertCode(
      () => authorizeHybridKeyPair(query({ entries: [entry({ validatorId: "validator-z", ed25519KeyId: ED_2, mldsa65KeyId: ML_2 }), bad] })),
      "REGISTRY_STATE_INVALID",
    );
  }
});

test("validateRegistryEntry rejects non-plain and incomplete objects", () => {
  assertCode(() => validateRegistryEntry(null), "REGISTRY_ENTRY_INVALID");
  assertCode(() => validateRegistryEntry([entry()]), "REGISTRY_ENTRY_INVALID");
  const { status, ...missing } = entry();
  assertCode(() => validateRegistryEntry(missing), "REGISTRY_ENTRY_INVALID");
  const withSymbol = entry();
  withSymbol[Symbol("hidden")] = true;
  assertCode(() => validateRegistryEntry(withSymbol), "REGISTRY_ENTRY_INVALID");
});

test("query inputs are type-checked before any lookup", () => {
  assertCode(() => authorizeHybridKeyPair(query({ height: -1 })), "REGISTRY_QUERY_INVALID");
  assertCode(() => authorizeHybridKeyPair(query({ height: "100" })), "REGISTRY_QUERY_INVALID");
  assertCode(() => authorizeHybridKeyPair(query({ entries: entry() })), "REGISTRY_QUERY_INVALID");
  assertCode(() => authorizeHybridKeyPair({ ...query(), extra: 1 }), "REGISTRY_QUERY_INVALID");
  assertCode(() => authorizeHybridKeyPair(query({ ed25519KeyId: "zz" })), "REGISTRY_QUERY_INVALID");
});

test("returned entry is an immutable copy that cannot change the registry", () => {
  const source = entry();
  const result = authorizeHybridKeyPair(query({ entries: [source] }));
  assert.equal(Object.isFrozen(result), true);
  assert.notEqual(result, source);
  source.status = "revoked";
  assert.equal(result.status, "active");
});
