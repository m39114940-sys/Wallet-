import test from "node:test";
import assert from "node:assert/strict";
import { constants, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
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
function record(sequence, previousHash, challengeNonce, expiresAt = 5000, proofDigest = "a".repeat(64)) {
  const body = { sequence, previousHash, challengeNonce, expiresAt, proofDigest };
  const recordHash = createHash("sha256").update("SNN-ADMISSION-REPLAY-LEDGER-V1|", "utf8")
    .update(JSON.stringify(body), "utf8").digest("hex");
  return { body: { ...body, recordHash }, line: JSON.stringify({ ...body, recordHash }) + "\n" };
}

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

test("fails closed on partial tail, altered record and malformed JSON", () => {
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
    writeFileSync(f.path, "{not-json}\n");
    assert.throws(() => f.open(), /ADMISSION_LEDGER_CORRUPT/);
  } finally { f.cleanup(); }
});

test("fails closed on duplicate persisted nonce with a valid hash chain", () => {
  const f = fixture();
  try {
    const first = record(1, "0".repeat(64), item(1).challengeNonce);
    const second = record(2, first.body.recordHash, item(1).challengeNonce);
    writeFileSync(f.path, first.line + second.line);
    assert.throws(() => f.open(), /ADMISSION_LEDGER_DUPLICATE_NONCE/);
  } finally { f.cleanup(); }
});

test("sets owner-only permissions and refuses a symlink path", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    const ledger = f.open();
    ledger.consume(item(1));
    ledger.close();
    if (process.platform !== "win32") assert.equal(statSync(f.path).mode & 0o777, 0o600); // Windows has no POSIX mode bits
    const link = join(f.dir, "replay-link.jsonl");
    symlinkSync(f.path, link);
    assert.throws(() => new DurableAdmissionReplayLedger(link, { storageLock: f.storageLock }), (error) => {
      if (constants.O_NOFOLLOW) return error.code === "ELOOP";
      return true;
    });
  } finally { f.cleanup(); }
});

test("an uncertain fsync poisons the writer and leaves the previous good state for restart", () => {
  const f = fixture();
  const fs = createRequire(import.meta.url)("node:fs");
  let ledger;
  try {
    ledger = f.open();
    const originalFsync = fs.fsyncSync;
    fs.fsyncSync = () => { throw new Error("simulated fsync failure"); };
    syncBuiltinESMExports();
    try {
      assert.throws(() => ledger.consume(item(1)), /simulated fsync failure/);
    } finally {
      fs.fsyncSync = originalFsync;
      syncBuiltinESMExports();
    }
    assert.throws(() => ledger.consume(item(2)), /ADMISSION_LEDGER_POISONED/);
    ledger.close();
    const reopened = f.open();
    try {
      assert.equal(reopened.size, 0);
      assert.equal(reopened.consume(item(1)).sequence, 1);
    } finally { reopened.close(); }
  } finally {
    if (ledger) ledger.close();
    f.cleanup();
  }
});

test("a partial temp write poisons the writer without exposing half-written state", () => {
  const f = fixture();
  const fs = createRequire(import.meta.url)("node:fs");
  let ledger;
  try {
    ledger = f.open();
    const originalWrite = fs.writeSync;
    let partialWritten = false;
    fs.writeSync = (fd, data, offset, length) => {
      if (!partialWritten) {
        partialWritten = true;
        if (Buffer.isBuffer(data)) originalWrite(fd, data, offset, Math.min(5, length));
        else originalWrite(fd, data.slice(0, 5), offset, length);
        throw new Error("simulated partial write failure");
      }
      return originalWrite(fd, data, offset, length);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => ledger.consume(item(1)), /simulated partial write failure/);
    } finally {
      fs.writeSync = originalWrite;
      syncBuiltinESMExports();
    }
    assert.throws(() => ledger.consume(item(2)), /ADMISSION_LEDGER_POISONED/);
    ledger.close();
    const reopened = f.open();
    try {
      assert.equal(reopened.size, 0);
      assert.equal(reopened.consume(item(1)).sequence, 1);
    } finally { reopened.close(); }
  } finally {
    if (ledger) ledger.close();
    f.cleanup();
  }
});

test("fails closed at configured capacity instead of deleting replay history", () => {
  const f = fixture();
  try {
    const ledger = f.open({ maxRecords: 1 });
    ledger.consume(item(1));
    assert.throws(() => ledger.consume(item(2)), /ADMISSION_LEDGER_CAPACITY_EXCEEDED/);
    ledger.close();
    const reopened = f.open({ maxRecords: 1 });
    assert.throws(() => reopened.consume(item(2)), /ADMISSION_LEDGER_CAPACITY_EXCEEDED/);
    reopened.close();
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
