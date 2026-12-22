import test from "node:test";
import assert from "node:assert/strict";
import { constants, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableAdmissionReplayLedger } from "../node/durable-admission-replay-ledger.js";

function fixture(options) {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-ledger-"));
  return { dir, path: join(dir, "replay.jsonl"), cleanup: () => rmSync(dir, { recursive: true, force: true }), options };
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
    let ledger = new DurableAdmissionReplayLedger(f.path);
    assert.equal(ledger.consume(item(1)).sequence, 1);
    assert.throws(() => ledger.consume(item(1)), /ADMISSION_REPLAY_DETECTED/);
    ledger.close();
    ledger = new DurableAdmissionReplayLedger(f.path);
    assert.equal(ledger.size, 1);
    assert.throws(() => ledger.consume(item(1)), /ADMISSION_REPLAY_DETECTED/);
    assert.equal(ledger.consume(item(2)).sequence, 2);
    ledger.close();
  } finally { f.cleanup(); }
});

test("fails closed on partial tail, altered record and malformed JSON", () => {
  const f = fixture();
  try {
    const ledger = new DurableAdmissionReplayLedger(f.path);
    ledger.consume(item(1));
    ledger.close();
    const contents = readFileSync(f.path, "utf8");
    writeFileSync(f.path, contents + "{partial");
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_PARTIAL_TAIL/);
    writeFileSync(f.path, contents.replace('"expiresAt":5000', '"expiresAt":5001'));
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_CORRUPT/);
    writeFileSync(f.path, "{not-json}\n");
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_CORRUPT/);
  } finally { f.cleanup(); }
});

test("fails closed on duplicate persisted nonce with a valid hash chain", () => {
  const f = fixture();
  try {
    const first = record(1, "0".repeat(64), item(1).challengeNonce);
    const second = record(2, first.body.recordHash, item(1).challengeNonce);
    writeFileSync(f.path, first.line + second.line);
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_DUPLICATE_NONCE/);
  } finally { f.cleanup(); }
});

test("sets owner-only permissions and refuses a symlink path", () => {
  const f = fixture();
  try {
    const ledger = new DurableAdmissionReplayLedger(f.path);
    ledger.consume(item(1));
    ledger.close();
    assert.equal(statSync(f.path).mode & 0o777, 0o600);
    const link = join(f.dir, "replay-link.jsonl");
    symlinkSync(f.path, link);
    assert.throws(() => new DurableAdmissionReplayLedger(link), (error) => {
      if (constants.O_NOFOLLOW) return error.code === "ELOOP";
      return true;
    });
  } finally { f.cleanup(); }
});

test("poisons the ledger after an uncertain fsync and reconciles consumed nonces on restart", () => {
  const f = fixture();
  const fs = createRequire(import.meta.url)("node:fs");
  let ledger;
  try {
    ledger = new DurableAdmissionReplayLedger(f.path);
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
    const reopened = new DurableAdmissionReplayLedger(f.path);
    try {
      assert.equal(reopened.size, 1);
      assert.throws(() => reopened.consume(item(1)), /ADMISSION_REPLAY_DETECTED/);
    } finally { reopened.close(); }
  } finally {
    if (ledger) ledger.close();
    f.cleanup();
  }
});

test("poisons the ledger and fails closed after a partial append write", () => {
  const f = fixture();
  const fs = createRequire(import.meta.url)("node:fs");
  let ledger;
  try {
    ledger = new DurableAdmissionReplayLedger(f.path);
    const originalWrite = fs.writeSync;
    let partialWritten = false;
    fs.writeSync = (fd, data, position, encoding) => {
      if (!partialWritten) {
        partialWritten = true;
        originalWrite(fd, data.slice(0, 5), position, encoding);
        throw new Error("simulated partial write failure");
      }
      return originalWrite(fd, data, position, encoding);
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
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_PARTIAL_TAIL/);
  } finally {
    if (ledger) ledger.close();
    f.cleanup();
  }
});

test("fails closed at configured capacity instead of deleting replay history", () => {
  const f = fixture();
  try {
    const ledger = new DurableAdmissionReplayLedger(f.path, { maxRecords: 1 });
    ledger.consume(item(1));
    assert.throws(() => ledger.consume(item(2)), /ADMISSION_LEDGER_CAPACITY_EXCEEDED/);
    ledger.close();
    const reopened = new DurableAdmissionReplayLedger(f.path, { maxRecords: 1 });
    assert.throws(() => reopened.consume(item(2)), /ADMISSION_LEDGER_CAPACITY_EXCEEDED/);
    reopened.close();
    assert.throws(() => new DurableAdmissionReplayLedger(f.path, { maxRecords: 0 }), /ADMISSION_LEDGER_CONFIG_INVALID/);
  } finally { f.cleanup(); }
});

test("rejects accessor-backed replay records without invoking getters", () => {
  const f = fixture();
  try {
    const ledger = new DurableAdmissionReplayLedger(f.path);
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
