import { test } from "node:test";
import * as fsSync from "node:fs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableFileProposalIntentPrototype } from "../tools/proposal-intent/durable-file-prototype.mjs";

const request = (overrides = {}) => ({
  chainId: "snn-proposal-durable-test",
  validatorId: "a".repeat(64),
  keyEpoch: 2,
  height: 19,
  round: 4,
  operation: "proposal",
  canonicalMessageDigest: "b".repeat(64),
  blockHash: "c".repeat(64),
  polkaRound: -1,
  polkaCertificateDigest: null,
  protocolVersion: "snn-v1",
  suite: "ed25519-test",
  requestId: "d".repeat(64),
  ...overrides,
});

function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "snn-proposal-intent-"));
  const filePath = join(directory, "proposal-intents.json");
  const store = new DurableFileProposalIntentPrototype({ filePath, policyGeneration: 9, ...options });
  return { directory, filePath, store, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("durable proposal intent recovers exact unresolved request after restart", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    f.store.reserve(request());
    f.store.beginSigning(request());
    f.store.markUnknownOutcome(request());
    const restarted = new DurableFileProposalIntentPrototype({ filePath: f.filePath, policyGeneration: 9 });
    restarted.initialize();
    assert.equal(restarted.reconcile(request()).state, "UNKNOWN_OUTCOME");
    assert.throws(() => restarted.reserve(request({
      blockHash: "e".repeat(64), canonicalMessageDigest: "f".repeat(64), requestId: "1".repeat(64),
    })), { code: "PROPOSAL_INTENT_SLOT_CONFLICT" });
  } finally { f.cleanup(); }
});

test("conflict evidence is persisted before conflicting request is rejected", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    f.store.reserve(request());
    assert.throws(() => f.store.reserve(request({
      blockHash: "e".repeat(64), canonicalMessageDigest: "f".repeat(64), requestId: "1".repeat(64),
    })), { code: "PROPOSAL_INTENT_SLOT_CONFLICT" });
    const restarted = new DurableFileProposalIntentPrototype({ filePath: f.filePath, policyGeneration: 9 });
    restarted.initialize();
    assert.equal(restarted.snapshotForTest().conflicts.length, 1);
    assert.equal(restarted.snapshotForTest().records[0][1].state, "CONFLICT");
  } finally { f.cleanup(); }
});

test("signature lifecycle is persisted before publication is acknowledged", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    f.store.reserve(request());
    f.store.beginSigning(request());
    f.store.recordVerifiedSignature(request(), "e".repeat(64));
    const restarted = new DurableFileProposalIntentPrototype({ filePath: f.filePath, policyGeneration: 9 });
    restarted.initialize();
    assert.equal(restarted.reconcile(request()).state, "SIGNED");
    assert.equal(restarted.publish(request()).state, "PUBLISHED");
  } finally { f.cleanup(); }
});

test("missing or corrupt file is not silently initialized", () => {
  const f = fixture();
  try {
    assert.throws(() => f.store.initialize(), { code: "PROPOSAL_INTENT_FILE_MISSING" });
    writeFileSync(f.filePath, "{broken");
    const corrupt = new DurableFileProposalIntentPrototype({ filePath: f.filePath, policyGeneration: 9 });
    assert.throws(() => corrupt.initialize({ createIfMissing: true }), { code: "PROPOSAL_INTENT_FILE_CORRUPT" });
    assert.equal(readFileSync(f.filePath, "utf8"), "{broken");
  } finally { f.cleanup(); }
});

test("wrong policy generation and symbolic-link path fail closed", () => {
  const f = fixture();
  try {
    f.store.initialize({ createIfMissing: true });
    const wrong = new DurableFileProposalIntentPrototype({ filePath: f.filePath, policyGeneration: 10 });
    assert.throws(() => wrong.initialize(), { code: "PROPOSAL_INTENT_FILE_INVALID" });
    const linkPath = join(f.directory, "link.json");
    fsSync.symlinkSync(f.filePath, linkPath);
    const linked = new DurableFileProposalIntentPrototype({ filePath: linkPath, policyGeneration: 9 });
    assert.throws(() => linked.initialize(), { code: "PROPOSAL_INTENT_FILE_INVALID" });
  } finally { f.cleanup(); }
});

test("persistence failure poisons instance and blocks subsequent operations", () => {
  const f = fixture({
    io: {
      openSync: () => { throw new Error("simulated disk failure"); },
      writeSync: () => 0, fsyncSync: () => {}, closeSync: () => {}, renameSync: () => {},
    },
  });
  try {
    assert.throws(() => f.store.initialize({ createIfMissing: true }));
    assert.throws(() => f.store.reserve(request()), { code: "PROPOSAL_INTENT_DURABILITY_UNKNOWN" });
  } finally { f.cleanup(); }
});

test("oversized snapshot is rejected before parsing", () => {
  const f = fixture();
  try {
    writeFileSync(f.filePath, "x".repeat(1024 * 1024 + 1));
    const oversized = new DurableFileProposalIntentPrototype({ filePath: f.filePath, policyGeneration: 9 });
    assert.throws(() => oversized.initialize(), { code: "PROPOSAL_INTENT_FILE_INVALID" });
  } finally { f.cleanup(); }
});

test("dangling symbolic-link path is not treated as a missing journal", () => {
  const f = fixture();
  try {
    fsSync.symlinkSync(join(f.directory, "missing-target"), f.filePath);
    assert.throws(() => f.store.initialize({ createIfMissing: true }), {
      code: "PROPOSAL_INTENT_FILE_INVALID",
    });
    assert.equal(fsSync.lstatSync(f.filePath).isSymbolicLink(), true);
  } finally { f.cleanup(); }
});
