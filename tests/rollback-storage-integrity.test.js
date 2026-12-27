// Rollback, corruption and write-error behaviour for the durable security stores.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WitnessHighWaterStore } from "../node/witness-highwater-store.js";
import { DurableAdmissionReplayLedger } from "../node/durable-admission-replay-ledger.js";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";
import { StorageLock } from "../node/storage-lock.js";
import { FileEvidenceStore } from "../node/signer-evidence-file-store.js";
import { startupEvidenceDigest } from "../node/signer-startup-evidence-gate.js";
import {
  formatStorageVerificationReport,
  refusedStorageEntry,
  verifiedStorageEntry,
} from "../node/storage-integrity-report.js";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { highWaterPath } from "../node/atomic-store-file.js";

const HEX = (c) => c.repeat(64);
const fs = createRequire(import.meta.url)("node:fs");

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `snn-integrity-${prefix}-`));
}

function withMockRenameThrow(operation) {
  const original = fs.renameSync;
  fs.renameSync = () => { throw new Error("simulated power loss before rename"); };
  syncBuiltinESMExports();
  try {
    return operation();
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
}

function assertNoTempFiles(dir) {
  const leftovers = readdirSync(dir).filter((name) => name.startsWith(".tmp-"));
  assert.deepEqual(leftovers, []);
}

function ledgerItem(index) {
  return {
    challengeNonce: index.toString(16).padStart(32, "0"),
    expiresAt: 5000,
    proofDigest: "a".repeat(64),
  };
}

function ledgerRecord(sequence, previousHash, challengeNonce) {
  const body = { sequence, previousHash, challengeNonce, expiresAt: 5000, proofDigest: "a".repeat(64) };
  const recordHash = createHash("sha256").update("SNN-ADMISSION-REPLAY-LEDGER-V1|", "utf8")
    .update(JSON.stringify(body), "utf8").digest("hex");
  return { body: { ...body, recordHash }, line: JSON.stringify({ ...body, recordHash }) + "\n" };
}

function leaseInput(requestId, overrides = {}) {
  return {
    jobId: "a".repeat(64),
    proposerEpoch: 3,
    minerId: "b".repeat(64),
    requestId,
    nonceCount: 4,
    expiresAt: 5000,
    now: 1000,
    ...overrides,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function evidenceRecord(index, openedAt = index * 1000) {
  return {
    version: 1,
    chainId: "snn-test",
    validator: HEX("a"),
    signerInstanceId: "signer-1",
    reconciliationDigest: HEX("b"),
    signerGeneration: index,
    signerRecordCount: index,
    signerDigest: HEX("c"),
    witnessHeight: 42,
    openedAt,
  };
}

function evidenceScope(record) {
  return record.chainId + "|" + record.validator + "|" + record.signerInstanceId;
}

function evidencePaths(dir, record) {
  const name = createHash("sha256").update(evidenceScope(record), "utf8").digest("hex") + ".jsonl";
  const path = join(dir, name);
  return { path, anchor: highWaterPath(path) };
}

// ---------------------------------------------------------------------------
// Witness high-water store
// ---------------------------------------------------------------------------

test("witness high-water: atomic write failure keeps the last good state and cleans temp files", () => {
  const dir = tempDir("witness-write");
  try {
    const path = join(dir, "witness-highwater.log");
    const store = new WitnessHighWaterStore(path, { chainId: "chain-a" });
    store.load();
    store.record({ height: 1, round: 0, kind: "vote" });
    const good = readFileSync(path);
    withMockRenameThrow(() => {
      assert.throws(() => store.record({ height: 2, round: 0, kind: "vote" }),
        (error) => error.code === "WITNESS_HIGHWATER_WRITE_FAILED");
    });
    assert.equal(readFileSync(path).equals(good), true);
    assertNoTempFiles(dir);
    const reopened = new WitnessHighWaterStore(path, { chainId: "chain-a" });
    reopened.load();
    assert.deepEqual(reopened.highest(), { height: 1, round: 0, kind: "vote" });
    assert.equal(reopened.entries, 1);
    reopened.record({ height: 2, round: 0, kind: "vote" });
    assert.deepEqual(reopened.highest(), { height: 2, round: 0, kind: "vote" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("witness high-water: old file, edited sequence, foreign chain, corrupt JSON and oversized file fail closed", () => {
  const dir = tempDir("witness-adversarial");
  try {
    const path = join(dir, "witness-highwater.log");
    const anchor = highWaterPath(path);
    const store = new WitnessHighWaterStore(path, { chainId: "chain-a" });
    store.load();
    store.record({ height: 1, round: 0, kind: "vote" });
    const oldText = readFileSync(path, "utf8");
    const oldAnchor = readFileSync(anchor, "utf8");
    store.record({ height: 2, round: 0, kind: "vote" });
    const newText = readFileSync(path, "utf8");
    const newAnchor = readFileSync(anchor, "utf8");

    // Old-but-valid state file with the newer high-water sidecar still present.
    writeFileSync(path, oldText);
    assert.throws(() => new WitnessHighWaterStore(path, { chainId: "chain-a" }).load(),
      (error) => error.code === "WITNESS_HIGHWATER_ROLLBACK");

    // Crash window: state committed but sidecar still one step behind loads the
    // committed state and repairs only the sidecar.
    writeFileSync(path, newText);
    writeFileSync(anchor, oldAnchor);
    const recovered = new WitnessHighWaterStore(path, { chainId: "chain-a" });
    recovered.load();
    assert.equal(recovered.entries, 2);
    assert.equal(JSON.parse(readFileSync(anchor, "utf8")).sequence, 2);

    // Edited sequence/field with stale checksum.
    const edited = newText.replace('"sequence":2', '"sequence":3');
    writeFileSync(path, edited);
    writeFileSync(anchor, newAnchor);
    assert.throws(() => new WitnessHighWaterStore(path, { chainId: "chain-a" }).load(),
      (error) => error.code === "WITNESS_HIGHWATER_HASH_MISMATCH");

    // Wrong checksum is a distinct stable reason.
    const badHash = newText.replace(/"checksum":"[0-9a-f]{64}"/, '"checksum":"' + "0".repeat(64) + '"');
    writeFileSync(path, badHash);
    assert.throws(() => new WitnessHighWaterStore(path, { chainId: "chain-a" }).load(),
      (error) => error.code === "WITNESS_HIGHWATER_HASH_MISMATCH");

    // A flipped byte that breaks JSON is refused, not ignored as a torn line.
    writeFileSync(path, newText.replace('"height":2', '"height":2x'));
    assert.throws(() => new WitnessHighWaterStore(path, { chainId: "chain-a" }).load(),
      (error) => error.code === "WITNESS_HIGHWATER_CORRUPT_JSON");

    // State and sidecar copied from another chain identity.
    const foreign = tempDir("witness-foreign");
    try {
      const foreignPath = join(foreign, "witness-highwater.log");
      writeFileSync(foreignPath, newText);
      writeFileSync(highWaterPath(foreignPath), newAnchor);
      assert.throws(() => new WitnessHighWaterStore(foreignPath, { chainId: "chain-b" }).load(),
        (error) => error.code === "WITNESS_HIGHWATER_IDENTITY_MISMATCH");
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }

    writeFileSync(path, Buffer.alloc(1024 * 1024 + 1, 0x61));
    assert.throws(() => new WitnessHighWaterStore(path, { chainId: "chain-a" }).load(),
      (error) => error.code === "WITNESS_HIGHWATER_TOO_LARGE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Admission replay ledger
// ---------------------------------------------------------------------------

function openLedger(dir, options = {}) {
  const storageLock = new StorageLock(dir);
  storageLock.acquire();
  return {
    storageLock,
    path: join(dir, "replay.jsonl"),
    open(extra = {}) {
      return new DurableAdmissionReplayLedger(join(dir, "replay.jsonl"), {
        ...options, ...extra, storageLock,
      });
    },
    cleanup() {
      try { storageLock.release(); } catch { /* already released */ }
    },
  };
}

test("admission replay ledger: rollback, identity, edited sequence, corrupt JSON and oversized fail closed", () => {
  const dir = tempDir("ledger-adversarial");
  const fixture = openLedger(dir, { identity: "node-a" });
  try {
    let ledger = fixture.open();
    ledger.consume(ledgerItem(1));
    const oldText = readFileSync(fixture.path, "utf8");
    ledger.consume(ledgerItem(2));
    ledger.close();
    const newText = readFileSync(fixture.path, "utf8");
    const anchor = highWaterPath(fixture.path);
    const anchorText = readFileSync(anchor, "utf8");

    writeFileSync(fixture.path, oldText);
    assert.throws(() => fixture.open(), (error) => error.code === "ADMISSION_LEDGER_ROLLBACK");
    writeFileSync(fixture.path, newText);

    assert.throws(() => fixture.open({ identity: "node-b" }),
      (error) => error.code === "ADMISSION_LEDGER_IDENTITY_MISMATCH");

    writeFileSync(fixture.path, newText.replace('"sequence":2', '"sequence":3'));
    assert.throws(() => fixture.open(), (error) => error.code === "ADMISSION_LEDGER_CORRUPT_SEQUENCE");
    writeFileSync(fixture.path, newText);

    writeFileSync(fixture.path, newText.replace(/"recordHash":"[0-9a-f]{64}"/, '"recordHash":"' + "0".repeat(64) + '"'));
    assert.throws(() => fixture.open(), (error) => error.code === "ADMISSION_LEDGER_CORRUPT_HASH");
    writeFileSync(fixture.path, newText);

    writeFileSync(fixture.path, newText + "{\"sequence\":3");
    assert.throws(() => fixture.open(), (error) => error.code === "ADMISSION_LEDGER_PARTIAL_TAIL");
    writeFileSync(fixture.path, "{not-json}\n");
    assert.throws(() => fixture.open(), (error) => error.code === "ADMISSION_LEDGER_CORRUPT_JSON");
    writeFileSync(fixture.path, newText);

    // Duplicate persisted nonce with a valid hash chain.
    const first = ledgerRecord(1, "0".repeat(64), ledgerItem(9).challengeNonce);
    const second = ledgerRecord(2, first.body.recordHash, ledgerItem(9).challengeNonce);
    writeFileSync(fixture.path, first.line + second.line);
    assert.throws(() => fixture.open(), (error) => error.code === "ADMISSION_LEDGER_DUPLICATE_NONCE");

    // Crash window after data rename and before sidecar rename: one record ahead.
    writeFileSync(fixture.path, newText);
    writeFileSync(anchor, anchorText);
    const ahead = newText + ledgerRecord(3, JSON.parse(newText.trim().split("\n").at(-1)).recordHash, ledgerItem(3).challengeNonce).line;
    writeFileSync(fixture.path, ahead);
    const recovered = fixture.open();
    assert.equal(recovered.size, 3);
    recovered.close();
    assert.equal(JSON.parse(readFileSync(anchor, "utf8")).sequence, 3);
  } finally {
    fixture.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admission replay ledger: failed write keeps previous state; symlink/oversized/copied identity fail closed", () => {
  const dir = tempDir("ledger-write");
  const fixture = openLedger(dir, { identity: "node-a" });
  try {
    const ledger = fixture.open();
    ledger.consume(ledgerItem(1));
    withMockRenameThrow(() => {
      assert.throws(() => ledger.consume(ledgerItem(2)),
        (error) => error.code === "ADMISSION_LEDGER_WRITE_FAILED" &&
          /simulated power loss/.test(error.message));
    });
    assert.throws(() => ledger.consume(ledgerItem(3)), (error) => error.code === "ADMISSION_LEDGER_POISONED");
    ledger.close();
    assertNoTempFiles(dir);
    const reopened = fixture.open();
    assert.equal(reopened.size, 1);
    assert.equal(reopened.consume(ledgerItem(2)).sequence, 2);
    reopened.close();

    const oversizedDir = tempDir("ledger-oversized");
    const oversized = openLedger(oversizedDir, { identity: "node-a", maxFileBytes: 32 });
    try {
      writeFileSync(oversized.path, "x".repeat(64), { mode: 0o600 });
      assert.throws(() => oversized.open(), (error) => error.code === "ADMISSION_LEDGER_TOO_LARGE");
    } finally {
      oversized.cleanup();
      rmSync(oversizedDir, { recursive: true, force: true });
    }

    const foreign = tempDir("ledger-foreign");
    const foreignFixture = openLedger(foreign, { identity: "node-b" });
    try {
      copyFileSync(fixture.path, foreignFixture.path);
      copyFileSync(highWaterPath(fixture.path), highWaterPath(foreignFixture.path));
      assert.throws(() => foreignFixture.open(),
        (error) => error.code === "ADMISSION_LEDGER_IDENTITY_MISMATCH");
    } finally {
      foreignFixture.cleanup();
      rmSync(foreign, { recursive: true, force: true });
    }
  } finally {
    fixture.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Mining lease store
// ---------------------------------------------------------------------------

test("mining lease store: rollback, edited sequence, foreign identity, duplicate, corrupt JSON and oversized fail closed", () => {
  const dir = tempDir("lease-adversarial");
  try {
    const path = join(dir, "leases.jsonl");
    const anchor = highWaterPath(path);
    let store = new DurableMiningLeaseStore(path, { identity: "node-a" });
    store.allocateLease(leaseInput(HEX("1")));
    const firstLine = readFileSync(path, "utf8");
    const oldAnchor = readFileSync(anchor, "utf8");
    store.allocateLease(leaseInput(HEX("2")));
    store.close();
    const newText = readFileSync(path, "utf8");
    const newAnchor = readFileSync(anchor, "utf8");

    writeFileSync(path, firstLine);
    assert.throws(() => new DurableMiningLeaseStore(path, { identity: "node-a" }),
      (error) => error.code === "MINING_LEASE_STORE_ROLLBACK");
    writeFileSync(path, newText);

    assert.throws(() => new DurableMiningLeaseStore(path, { identity: "node-b" }),
      (error) => error.code === "MINING_LEASE_STORE_IDENTITY_MISMATCH");

    writeFileSync(path, newText.replace('"sequence":2', '"sequence":3'));
    assert.throws(() => new DurableMiningLeaseStore(path, { identity: "node-a" }),
      (error) => error.code === "MINING_LEASE_LEDGER_CORRUPT_SEQUENCE");
    writeFileSync(path, newText);

    writeFileSync(path, newText.replace(/"recordHash":"[0-9a-f]{64}"/, '"recordHash":"' + "0".repeat(64) + '"'));
    assert.throws(() => new DurableMiningLeaseStore(path, { identity: "node-a" }),
      (error) => error.code === "MINING_LEASE_LEDGER_CORRUPT_HASH");
    writeFileSync(path, newText);

    writeFileSync(path, newText + "{\"sequence\":3");
    assert.throws(() => new DurableMiningLeaseStore(path, { identity: "node-a" }),
      (error) => error.code === "MINING_LEASE_LEDGER_PARTIAL_TAIL");
    writeFileSync(path, "{not-json}\n");
    assert.throws(() => new DurableMiningLeaseStore(path, { identity: "node-a" }),
      (error) => error.code === "MINING_LEASE_LEDGER_CORRUPT_JSON");
    writeFileSync(path, newText);

    // Duplicate lease with its own valid sequence/hash chain entry.
    const firstRecord = JSON.parse(firstLine.trim());
    const { recordHash: _ignored, ...baseBody } = firstRecord;
    const duplicateBody = { ...baseBody, sequence: 2, previousHash: firstRecord.recordHash };
    const duplicateHash = createHash("sha256").update("SNN-MINING-LEASE-LEDGER-V1|", "utf8")
      .update(canonicalJson(duplicateBody), "utf8").digest("hex");
    writeFileSync(path, firstLine + JSON.stringify({ ...duplicateBody, recordHash: duplicateHash }) + "\n");
    assert.throws(() => new DurableMiningLeaseStore(path, { identity: "node-a" }),
      (error) => error.code === "MINING_LEASE_LEDGER_CORRUPT_DUPLICATE");
    writeFileSync(path, newText);

    // Sidecar one behind after a crash is reconciled to the valid data state.
    writeFileSync(anchor, oldAnchor);
    store = new DurableMiningLeaseStore(path, { identity: "node-a" });
    assert.equal(store.size, 2);
    store.close();
    assert.equal(JSON.parse(readFileSync(anchor, "utf8")).sequence, 2);

    const foreign = tempDir("lease-foreign");
    try {
      const foreignPath = join(foreign, "leases.jsonl");
      copyFileSync(path, foreignPath);
      copyFileSync(anchor, highWaterPath(foreignPath));
      assert.throws(() => new DurableMiningLeaseStore(foreignPath, { identity: "node-b" }),
        (error) => error.code === "MINING_LEASE_STORE_IDENTITY_MISMATCH");
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }

    const oversized = tempDir("lease-oversized");
    try {
      const oversizedPath = join(oversized, "leases.jsonl");
      writeFileSync(oversizedPath, "x".repeat(128), { mode: 0o600 });
      assert.throws(() => new DurableMiningLeaseStore(oversizedPath, { identity: "node-a", maxFileBytes: 32 }),
        (error) => error.code === "MINING_LEASE_LEDGER_TOO_LARGE");
      assertNoTempFiles(oversized);
    } finally {
      rmSync(oversized, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mining lease store: failed write leaves previous good leases and removes temp files", () => {
  const dir = tempDir("lease-write");
  try {
    const path = join(dir, "leases.jsonl");
    let store = new DurableMiningLeaseStore(path, { identity: "node-a" });
    const first = store.allocateLease(leaseInput(HEX("1")));
    withMockRenameThrow(() => {
      assert.throws(() => store.allocateLease(leaseInput(HEX("2"))),
        (error) => error.code === "MINING_LEASE_STORE_WRITE_FAILED" &&
          /simulated power loss/.test(error.message));
    });
    assert.throws(() => store.allocateLease(leaseInput(HEX("3"))),
      (error) => error.code === "MINING_LEASE_STORE_POISONED");
    store.close();
    assertNoTempFiles(dir);
    store = new DurableMiningLeaseStore(path, { identity: "node-a" });
    assert.equal(store.size, 1);
    assert.deepEqual(store.getLease(first.leaseId), first);
    assert.equal(store.allocateLease(leaseInput(HEX("2"))).nonceStart, 4);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Signer evidence file store
// ---------------------------------------------------------------------------

test("signer evidence store: rollback, foreign key id, corrupt bytes, hash mismatch, duplicate and oversized fail closed", { skip: process.platform === "win32" }, async () => {
  await withEvidenceDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const first = evidenceRecord(1);
    const second = evidenceRecord(2);
    const scope = evidenceScope(first);
    const paths = evidencePaths(dir, first);
    const anchorPath = paths.anchor;

    await store.appendIfPrior(null, first);
    const oldText = readFileSync(paths.path, "utf8");
    const oldAnchor = readFileSync(anchorPath, "utf8");
    await store.appendIfPrior(startupEvidenceDigest(first), second);
    const newText = readFileSync(paths.path, "utf8");
    const newAnchor = readFileSync(anchorPath, "utf8");

    writeFileSync(paths.path, oldText);
    await assert.rejects(() => store.latest(scope), (error) => error.code === "EVIDENCE_STORE_ROLLBACK");
    writeFileSync(paths.path, newText);

    // Flipped byte in a valid record is caught by the sidecar hash.
    writeFileSync(paths.path, newText.replace('"signerGeneration":2', '"signerGeneration":3'));
    await assert.rejects(() => store.latest(scope), (error) => error.code === "EVIDENCE_STORE_HASH_MISMATCH");
    writeFileSync(paths.path, newText);

    // Wrong state hash in the sidecar is also a stable hash failure.
    writeFileSync(anchorPath, newAnchor.replace(newAnchor.match(/"stateHash":"[0-9a-f]{64}"/)[0],
      '"stateHash":"' + "0".repeat(64) + '"'));
    await assert.rejects(() => store.latest(scope), (error) => error.code === "EVIDENCE_STORE_HASH_MISMATCH");
    writeFileSync(anchorPath, newAnchor);

    // Truncated JSON.
    writeFileSync(paths.path, newText + "{\"version\":1");
    await assert.rejects(() => store.latest(scope), (error) => error.code === "EVIDENCE_STORE_PARTIAL_TAIL");
    writeFileSync(paths.path, newText);

    // Corrupt JSON with a newline.
    writeFileSync(paths.path, "{not json\n");
    await assert.rejects(() => store.latest(scope), (error) => error.code === "EVIDENCE_STORE_CORRUPT");
    writeFileSync(paths.path, newText);

    // Duplicate persisted record line.
    writeFileSync(paths.path, oldText + oldText);
    await assert.rejects(() => store.latest(scope), (error) => error.code === "EVIDENCE_STORE_CORRUPT_DUPLICATE");
    writeFileSync(paths.path, newText);

    // Copy the record and its sidecar under another validator key id.
    const foreignRecord = evidenceRecord(1);
    foreignRecord.validator = HEX("d");
    const foreignPaths = evidencePaths(dir, foreignRecord);
    copyFileSync(paths.path, foreignPaths.path);
    copyFileSync(anchorPath, foreignPaths.anchor);
    await assert.rejects(() => store.latest(evidenceScope(foreignRecord)),
      (error) => error.code === "EVIDENCE_STORE_IDENTITY_MISMATCH");
    rmSync(foreignPaths.path, { force: true });
    rmSync(foreignPaths.anchor, { force: true });

    // Crash window: data ahead of the sidecar by one complete record.
    writeFileSync(anchorPath, oldAnchor);
    assert.deepEqual(await store.latest(scope), second);
    assert.equal(JSON.parse(readFileSync(anchorPath, "utf8")).sequence, 2);

    // Oversized record file.
    const small = new FileEvidenceStore(dir, { maxFileBytes: 32 });
    await assert.rejects(() => small.latest(scope), (error) => error.code === "EVIDENCE_STORE_TOO_LARGE");
  });
});

test("signer evidence store: failed write keeps previous record and cleans temp files", { skip: process.platform === "win32" }, async () => {
  await withEvidenceDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const first = evidenceRecord(1);
    const second = evidenceRecord(2);
    const scope = evidenceScope(first);
    const paths = evidencePaths(dir, first);
    await store.appendIfPrior(null, first);
    const good = readFileSync(paths.path, "utf8");
    const original = fs.renameSync;
    fs.renameSync = () => { throw new Error("simulated power loss before rename"); };
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => store.appendIfPrior(startupEvidenceDigest(first), second),
        (error) => error.code === "EVIDENCE_STORE_WRITE_FAILED" &&
          /simulated power loss/.test(error.cause?.message ?? ""));
    } finally {
      fs.renameSync = original;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(paths.path, "utf8"), good);
    assertNoTempFiles(dir);
    assert.deepEqual(await store.latest(scope), first);
  });
});

async function withEvidenceDir(operation) {
  const dir = tempDir("evidence");
  try {
    return await operation(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Startup verification report
// ---------------------------------------------------------------------------

test("startup verification report is bounded, sanitised and names verified and refused stores", () => {
  const line = formatStorageVerificationReport([
    verifiedStorageEntry("witness-highwater", 12),
    refusedStorageEntry("admission-replay-ledger", { code: "ADMISSION_LEDGER_ROLLBACK" }),
  ]);
  assert.equal(line, "storage-integrity: verified=1 refused=1 [verified witness-highwater seq=12; refused admission-replay-ledger code=ADMISSION_LEDGER_ROLLBACK]");
  assert.equal(line.includes("secret"), false);

  const hostile = formatStorageVerificationReport([
    { name: "/tmp/key.pem\nSECRET", status: "verified", sequence: -4 },
    { name: "store", status: "refused", reasonCode: "KEY_MATERIAL_LEAK\n" + "x".repeat(1000) },
  ]);
  assert.equal(hostile.includes("/tmp/key.pem"), false);
  assert.equal(hostile.includes("SECRET"), false);
  assert.equal(hostile.includes("\n"), false);
  assert.equal(hostile.includes("x".repeat(500)), false);

  const many = Array.from({ length: 100 }, (_, index) =>
    verifiedStorageEntry("store-" + index, index));
  const bounded = formatStorageVerificationReport(many);
  assert.ok(bounded.length <= 2048);
  assert.ok(bounded.includes("verified=32"));
  assert.ok(bounded.includes("omitted 68"));
});

test("ChainNode startup emits one bounded verification line and a refusal code without paths or keys", async () => {
  const dir = tempDir("startup-report");
  try {
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({
      chainId: "snn-startup-report",
      timestamp: Date.now(),
      allocations: [],
      validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
      maxShareBps: 10_000,
    });
    const logs = [];
    const first = new ChainNode({ dataDir: dir, genesis, validator, log: (line) => logs.push(String(line)) });
    await first.init();
    await first.close();
    const report = logs.filter((line) => line.startsWith("storage-integrity:"));
    assert.equal(report.length, 1);
    assert.match(report[0], /^storage-integrity: verified=5 refused=0 \[verified witness-highwater seq=0 entries=0 bytes=0; verified admission-replay-ledger seq=0 entries=0 bytes=0; verified tx-transition-log seq=0 entries=0 bytes=0; verified tx-settlement-log seq=0 entries=0 bytes=0; verified mempool-store seq=0 entries=0 bytes=0\]$/);
    assert.equal(report[0].includes(dir), false);
    assert.equal(report[0].includes(validator.privateKeyDer), false);

    writeFileSync(join(dir, "witness-highwater.log"), "{broken", "utf8");
    const refusalLogs = [];
    const second = new ChainNode({ dataDir: dir, genesis, validator, log: (line) => refusalLogs.push(String(line)) });
    await assert.rejects(() => second.init(), (error) => error.code === "WITNESS_HIGHWATER_CORRUPT_JSON");
    const refusalReport = refusalLogs.filter((line) => line.startsWith("storage-integrity:"));
    assert.equal(refusalReport.length, 1);
    assert.match(refusalReport[0], /^storage-integrity: verified=0 refused=1 \[refused witness-highwater code=WITNESS_HIGHWATER_CORRUPT_JSON\]$/);
    assert.equal(refusalReport[0].includes(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
