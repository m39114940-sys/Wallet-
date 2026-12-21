import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableAdmissionReplayLedger } from "../node/durable-admission-replay-ledger.js";
import { StorageLock } from "../node/storage-lock.js";

function fixture(options) {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-ledger-"));
  const storageLock = new StorageLock(dir);
  storageLock.acquire();
  return {
    dir,
    path: join(dir, "replay.jsonl"),
    storageLock,
    open(ledgerOptions = {}) {
      return new DurableAdmissionReplayLedger(join(dir, "replay.jsonl"), {
        ...ledgerOptions, storageLock,
      });
    },
    cleanup() {
      try { storageLock.release(); } catch { /* Test may intentionally invalidate lock ownership. */ }
      rmSync(dir, { recursive: true, force: true });
    },
    options,
  };
}
const item = (nonce) => ({
  challengeNonce: nonce.toString(16).padStart(32, "0"),
  expiresAt: 5000,
  proofDigest: "a".repeat(64),
});

test("durably consumes each challenge nonce once, including after restart", () => {
  const f = fixture();
  try {
    let ledger = f.open();
    assert.equal(ledger.consume(item(1)).sequence, 1);
    assert.throws(() => ledger.consume(item(1)), /ADMISSION_REPLAY_DETECTED/);
    ledger.close();
    ledger = f.open();
    assert.equal(ledger.size, 1);
    assert.throws(() => ledger.consume(item(1)), /ADMISSION_REPLAY_DETECTED/);
    assert.equal(ledger.consume(item(2)).sequence, 2);
    ledger.close();
  } finally { f.cleanup(); }
});

test("fails closed on partial tail, altered record and duplicate persisted nonce", () => {
  const f = fixture();
  try {
    const ledger = f.open();
    ledger.consume(item(1));
    ledger.close();
    const contents = readFileSync(f.path, "utf8");
    writeFileSync(f.path, contents + "{partial");
    assert.throws(() => f.open(), /ADMISSION_LEDGER_PARTIAL_TAIL/);
    writeFileSync(f.path, contents.replace('"expiresAt":5000', '"expiresAt":5001'));
    assert.throws(() => f.open(), /ADMISSION_LEDGER_CORRUPT/);
  } finally { f.cleanup(); }
});

test("fails closed at configured capacity instead of deleting replay history", () => {
  const f = fixture();
  try {
    const ledger = f.open({ maxRecords: 1 });
    ledger.consume(item(1));
    assert.throws(() => ledger.consume(item(2)), /ADMISSION_LEDGER_CAPACITY_EXCEEDED/);
    ledger.close();
    assert.throws(() => f.open({ maxRecords: 0 }), /ADMISSION_LEDGER_CONFIG_INVALID/);
  } finally { f.cleanup(); }
});

test("rejects accessor-backed replay records without invoking getters", () => {
  const f = fixture();
  try {
    const ledger = f.open();
    let invoked = false;
    const hostile = item(3);
    Object.defineProperty(hostile, "proofDigest", {
      enumerable: true,
      get() { invoked = true; throw new Error("getter executed"); },
    });
    assert.throws(() => ledger.consume(hostile), /ADMISSION_LEDGER_INPUT_INVALID/);
    assert.equal(invoked, false);
    ledger.close();
  } finally { f.cleanup(); }
});


test("requires an active StorageLock for the exact data directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-no-lock-"));
  try {
    assert.throws(
      () => new DurableAdmissionReplayLedger(join(dir, "replay.jsonl")),
      /ADMISSION_LEDGER_STORAGE_LOCK_REQUIRED/,
    );
    const otherDir = mkdtempSync(join(tmpdir(), "snn-admission-other-lock-"));
    const wrongLock = new StorageLock(otherDir);
    wrongLock.acquire();
    try {
      assert.throws(
        () => new DurableAdmissionReplayLedger(join(dir, "replay.jsonl"), { storageLock: wrongLock }),
        /ADMISSION_LEDGER_STORAGE_LOCK_REQUIRED/,
      );
    } finally {
      wrongLock.release();
      rmSync(otherDir, { recursive: true, force: true });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("refuses consumption if the shared node StorageLock ownership is replaced", () => {
  const f = fixture();
  try {
    const ledger = f.open();
    const ownerPath = join(f.dir, ".snn-node-lock", "owner.json");
    const displacedPath = join(f.dir, "displaced-owner.json");
    renameSync(ownerPath, displacedPath);
    writeFileSync(ownerPath, JSON.stringify({
      version: 1,
      token: "replacement",
      dataDirectory: f.dir,
    }));
    assert.throws(
      () => ledger.consume(item(9)),
      /ADMISSION_LEDGER_STORAGE_LOCK_LOST/,
    );
    assert.throws(() => ledger.consume(item(10)), /ADMISSION_LEDGER_POISONED/);
    ledger.close();
    assert.equal(readFileSync(displacedPath, "utf8").includes(f.storageLock.token), true);
  } finally { f.cleanup(); }
});
