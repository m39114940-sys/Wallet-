import test from "node:test";
import assert from "node:assert/strict";
import { computeStartupReconciliationDigest } from "../node/signer-startup-reconciliation.js";

const base = Object.freeze({
  version: 1,
  chainId: "snn-startup-test",
  validator: "11".repeat(32),
  signerInstanceId: "signer-v3",
  genesisHash: "22".repeat(32),
  chainGeneration: 4,
  chainDigest: "33".repeat(32),
  chainRecordsDigest: "44".repeat(32),
  chainTipHeight: 12,
  chainTipHash: "55".repeat(32),
  nodeSafetyGeneration: 7,
  nodeSafetyDigest: "66".repeat(32),
  nodeSafetyRecordsDigest: "77".repeat(32),
  nodeSafetyHeight: 13,
  committedHeight: 11,
  committedHash: "88".repeat(32),
  signerGeneration: 3,
  signerDigest: "99".repeat(32),
  signerRecordsDigest: "aa".repeat(32),
  signerRecordCount: 3,
  challenge: "bb".repeat(32),
});

test("Node.js reconciliation digest matches the Go golden vector", () => {
  assert.equal(
    computeStartupReconciliationDigest(base),
    "67f6e8c23103f2419cb2639c293c7d857c9d2e9b9c4b7d2f4081ff99968dd8ff",
  );
});

test("every committed snapshot field changes the reconciliation digest", () => {
  const fields = [
    ["chainId", "other-chain"], ["validator", "12".repeat(32)],
    ["signerInstanceId", "old-owner"], ["genesisHash", "23".repeat(32)],
    ["chainGeneration", 5], ["chainDigest", "34".repeat(32)],
    ["chainRecordsDigest", "45".repeat(32)], ["chainTipHeight", 13],
    ["chainTipHash", "56".repeat(32)], ["nodeSafetyGeneration", 8],
    ["nodeSafetyDigest", "67".repeat(32)], ["nodeSafetyRecordsDigest", "78".repeat(32)],
    ["nodeSafetyHeight", 14], ["committedHeight", 10], ["committedHash", "89".repeat(32)],
    ["signerGeneration", 4], ["signerDigest", "9a".repeat(32)],
    ["signerRecordsDigest", "ab".repeat(32)], ["signerRecordCount", 4],
    ["challenge", "bc".repeat(32)],
  ];
  const original = computeStartupReconciliationDigest(base);
  for (const [key, value] of fields) {
    const candidate = { ...base, [key]: value };
    if (key === "signerGeneration") candidate.signerRecordCount = value;
    if (key === "signerRecordCount") candidate.signerGeneration = value;
    assert.notEqual(computeStartupReconciliationDigest(candidate), original, key);
  }
});

test("zero challenge, inconsistent signer generation, and invalid committed marker fail closed", () => {
  assert.throws(() => computeStartupReconciliationDigest({
    ...base, challenge: "00".repeat(32),
  }));
  assert.throws(() => computeStartupReconciliationDigest({
    ...base, signerGeneration: 2,
  }));
  assert.throws(() => computeStartupReconciliationDigest({
    ...base, committedHeight: 0,
  }));
  assert.throws(() => computeStartupReconciliationDigest({
    ...base, version: 2,
  }));
});
