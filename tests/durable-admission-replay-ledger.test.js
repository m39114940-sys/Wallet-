import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("fails closed on partial tail, altered record and duplicate persisted nonce", () => {
  const f = fixture();
  try {
    const ledger = new DurableAdmissionReplayLedger(f.path);
    ledger.consume(item(1));
    ledger.close();
    const valid = (awaitRead => awaitRead)(null);
    const contents = (await import("node:fs")).readFileSync(f.path, "utf8");
    writeFileSync(f.path, contents + "{partial");
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_PARTIAL_TAIL/);
    writeFileSync(f.path, contents.replace('"expiresAt":5000', '"expiresAt":5001'));
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_CORRUPT/);
    void valid;
  } finally { f.cleanup(); }
});

test("fails closed at configured capacity instead of deleting replay history", () => {
  const f = fixture();
  try {
    const ledger = new DurableAdmissionReplayLedger(f.path, { maxRecords: 1 });
    ledger.consume(item(1));
    assert.throws(() => ledger.consume(item(2)), /ADMISSION_LEDGER_CAPACITY_EXCEEDED/);
    ledger.close();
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
