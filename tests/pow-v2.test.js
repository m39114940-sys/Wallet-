import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mineV2,
  powHeaderCommitmentV2,
  powWorkHashV2,
  validateWorkV2,
} from "../chain/pow-v2.js";

const CHAIN = "snn-pow-v2-inactive-test";
const TARGET = 1n << 250n;
const header = (overrides = {}) => ({
  powVersion: 2,
  headerSchemaVersion: 2,
  chainId: CHAIN,
  height: 12,
  parentHash: "11".repeat(32),
  timestamp: 1_800_000_000,
  merkleRoot: "22".repeat(32),
  evidenceRoot: "33".repeat(32),
  evmCommitment: "44".repeat(32),
  stateRoot: "55".repeat(32),
  target: TARGET,
  ...overrides,
});

test("v2 work validates only against the exact complete header commitment", () => {
  const proof = mineV2(header(), { maxAttempts: 1_000_000 });
  assert.equal(validateWorkV2(proof.header, TARGET, CHAIN, proof.nonce), powWorkHashV2(proof.header, proof.nonce));
});

test("each consensus-relevant header field changes the v2 commitment and work hash", () => {
  const proof = mineV2(header(), { maxAttempts: 1_000_000 });
  const mutations = [
    { chainId: "snn-other-chain" },
    { height: 13 },
    { parentHash: "aa".repeat(32) },
    { timestamp: 1_800_000_001 },
    { merkleRoot: "bb".repeat(32) },
    { evidenceRoot: "cc".repeat(32) },
    { evmCommitment: "dd".repeat(32) },
    { stateRoot: "ee".repeat(32) },
    { target: TARGET / 2n },
  ];
  const originalCommitment = powHeaderCommitmentV2(proof.header);
  const originalWork = powWorkHashV2(proof.header, proof.nonce);
  for (const mutation of mutations) {
    const changed = { ...proof.header, ...mutation };
    assert.notEqual(powHeaderCommitmentV2(changed), originalCommitment);
    assert.notEqual(powWorkHashV2(changed, proof.nonce), originalWork);
  }
});

test("reference miner rejects unbounded search requests", () => {
  assert.throws(() => mineV2(header(), { maxAttempts: 10_000_001 }), { code: "POW_V2_LIMIT_INVALID" });
  assert.throws(() => mineV2(header(), { startNonce: -1 }), { code: "POW_V2_LIMIT_INVALID" });
});

test("unknown work and schema versions are rejected rather than downgraded", () => {
  assert.throws(() => powHeaderCommitmentV2(header({ powVersion: 3 })), { code: "POW_V2_HEADER_INVALID" });
  assert.throws(() => powHeaderCommitmentV2(header({ headerSchemaVersion: 3 })), { code: "POW_V2_HEADER_INVALID" });
});

test("optional EVM and state commitments have one explicit null representation", () => {
  const absent = header({ evmCommitment: null, stateRoot: null });
  const explicit = header({ evmCommitment: null, stateRoot: null });
  assert.equal(powHeaderCommitmentV2(absent), powHeaderCommitmentV2(explicit));
  assert.notEqual(powHeaderCommitmentV2(absent), powHeaderCommitmentV2(header()));
});

test("unknown, missing, accessor, and malformed fields fail closed", () => {
  assert.throws(() => powHeaderCommitmentV2({ ...header(), surprise: true }), { code: "POW_V2_HEADER_FIELDS" });
  const missing = { ...header() };
  delete missing.evidenceRoot;
  assert.throws(() => powHeaderCommitmentV2(missing), { code: "POW_V2_HEADER_FIELDS" });
  const accessor = { ...header() };
  Object.defineProperty(accessor, "evidenceRoot", { enumerable: true, get() { return "33".repeat(32); } });
  assert.throws(() => powHeaderCommitmentV2(accessor), { code: "POW_V2_HEADER_INVALID" });
  assert.throws(() => powHeaderCommitmentV2(header({ evidenceRoot: "not-a-hash" })), { code: "POW_V2_HEADER_INVALID" });
  let coercionAttempted = false;
  const hostileHash = { toString() { coercionAttempted = true; return "33".repeat(32); } };
  assert.throws(() => powHeaderCommitmentV2(header({ evidenceRoot: hostileHash })), { code: "POW_V2_HEADER_INVALID" });
  assert.equal(coercionAttempted, false);
  assert.throws(() => powHeaderCommitmentV2(header({ parentHash: Symbol("hash") })), { code: "POW_V2_HEADER_INVALID" });
});

test("v2 rejects a wrong chain, miner-selected target, invalid nonce, and insufficient work", () => {
  const proof = mineV2(header(), { maxAttempts: 1_000_000 });
  assert.throws(() => validateWorkV2(proof.header, TARGET, "snn-other", proof.nonce), { code: "POW_V2_WRONG_CHAIN" });
  assert.throws(() => validateWorkV2(proof.header, TARGET / 2n, CHAIN, proof.nonce), { code: "POW_V2_TARGET_MISMATCH" });
  assert.throws(() => powWorkHashV2(proof.header, -1), { code: "POW_V2_NONCE_INVALID" });
  let invalidNonce = 0;
  while (powWorkHashV2(proof.header, invalidNonce) <= TARGET) invalidNonce += 1;
  assert.throws(() => validateWorkV2(proof.header, TARGET, CHAIN, invalidNonce), { code: "POW_V2_INVALID" });
});
