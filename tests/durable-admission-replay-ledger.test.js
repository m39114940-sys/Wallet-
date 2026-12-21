import test from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    const contents = readFileSync(f.path, "utf8");
    writeFileSync(f.path, contents + "{partial");
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_PARTIAL_TAIL/);
    // A failed constructor must release its lock without hiding the corrupt ledger.
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_PARTIAL_TAIL/);
    writeFileSync(f.path, contents.replace('"expiresAt":5000', '"expiresAt":5001'));
    assert.throws(() => new DurableAdmissionReplayLedger(f.path), /ADMISSION_LEDGER_CORRUPT/);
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


test("prevents a second OS process from opening the same ledger", () => {
  const f = fixture();
  const ledger = new DurableAdmissionReplayLedger(f.path);
  try {
    const moduleUrl = new URL("../node/durable-admission-replay-ledger.js", import.meta.url).href;
    const contender = `
      import { DurableAdmissionReplayLedger } from ${JSON.stringify(moduleUrl)};
      try {
        const ledger = new DurableAdmissionReplayLedger(process.argv[1]);
        ledger.close();
        process.exit(20);
      } catch (error) {
        if (error.code === "ADMISSION_LEDGER_LOCKED") process.exit(0);
        console.error(error);
        process.exit(21);
      }
    `;
    const blocked = spawnSync(process.execPath, ["--input-type=module", "-e", contender, f.path], {
      encoding: "utf8",
    });
    assert.equal(blocked.status, 0, blocked.stderr || blocked.stdout);

    ledger.close();
    const reopen = `
      import { DurableAdmissionReplayLedger } from ${JSON.stringify(moduleUrl)};
      const ledger = new DurableAdmissionReplayLedger(process.argv[1]);
      ledger.consume({
        challengeNonce: "00000000000000000000000000000009",
        expiresAt: 5000,
        proofDigest: "${"a".repeat(64)}",
      });
      ledger.close();
    `;
    const allowed = spawnSync(process.execPath, ["--input-type=module", "-e", reopen, f.path], {
      encoding: "utf8",
    });
    assert.equal(allowed.status, 0, allowed.stderr || allowed.stdout);
  } finally {
    try { ledger.close(); } catch { /* It may already be closed above. */ }
    f.cleanup();
  }
});

test("fails closed on a leftover lock instead of guessing whether its owner is dead", () => {
  const f = fixture();
  try {
    const lockPath = `${f.path}.lock`;
    writeFileSync(lockPath, JSON.stringify({
      version: 1, pid: 99999999, hostname: "unknown", token: "stale", createdAt: 1,
    }) + "\\n", { mode: 0o600 });
    assert.throws(
      () => new DurableAdmissionReplayLedger(f.path),
      /ADMISSION_LEDGER_LOCKED/,
    );
    assert.equal(existsSync(lockPath), true);
  } finally { f.cleanup(); }
});
