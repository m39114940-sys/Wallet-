import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { simulateBB84, theoreticalInterceptResendQber } from "../../node/hsp/bb84-simulator.js";
import { HspC, ConsumedSessionStore } from "../../node/hsp/hsp-c.js";
import { FileMonotonicAnchor } from "../../node/monotonic-anchor.js";

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), "b96-")); }
function hkdf(sessionKey, sessionId, context) {
  return Buffer.from(crypto.hkdfSync("sha256", sessionKey, crypto.createHash("sha256").update(sessionId).digest(), Buffer.from(context), 32));
}
function sha256(b) { return crypto.createHash("sha256").update(b).digest(); }

test("B96-A: intercept-resend QBER ~25%", () => {
  const r = simulateBB84({ signalCount: 200000, seed: 7, attacker: true });
  assert.ok(r.qber > 0.22 && r.qber < 0.28, `qber=${r.qber}`);
  assert.equal(theoreticalInterceptResendQber(), 0.25);
  assert.equal(r.accepted, false);
});

test("B96-A: no attacker low QBER accepted", () => {
  const r = simulateBB84({ signalCount: 50000, seed: 9, attacker: false, errorRate: 0.01 });
  assert.ok(r.qber < 0.05);
  assert.equal(r.accepted, true);
});

test("B96-C: replay rejected", async () => {
  const dir = tmpDir();
  const store = new ConsumedSessionStore({ filePath: path.join(dir, "consumed.jsonl") });
  const hsp = new HspC({ consumedStore: store });
  const sid = "s1"; const key = crypto.randomBytes(32);
  hsp.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const S = hkdf(key, sid, "ctx");
  await hsp.verify({ sessionId: sid, T, C, proof: S, peerId: "p", height: 5, round: 1, chainId: "c", algorithmSuite: "ed25519+ml-dsa-65" });
  await assert.rejects(() => hsp.verify({ sessionId: sid, T, C, proof: S, peerId: "p", height: 5, round: 1, chainId: "c", algorithmSuite: "ed25519+ml-dsa-65" }), (e) => e.code === "HSP_C_SESSION_CONSUMED" || e.code === "HSP_C_CHALLENGE_REPLAY");
});

test("B96-C: restart keeps consumed", async () => {
  const dir = tmpDir();
  const f = path.join(dir, "consumed.jsonl");
  const store1 = new ConsumedSessionStore({ filePath: f });
  const hsp1 = new HspC({ consumedStore: store1 });
  const sid = "s2"; const key = crypto.randomBytes(32);
  hsp1.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp1.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const S = hkdf(key, sid, "ctx");
  await hsp1.verify({ sessionId: sid, T, C, proof: S, peerId: "p", height: 5, round: 1, chainId: "c", algorithmSuite: "ed25519+ml-dsa-65" });
  const store2 = new ConsumedSessionStore({ filePath: f });
  assert.equal(store2.isConsumed(sid), true);
});

test("B96-C: old state restore detected", async () => {
  const dir = tmpDir();
  const f = path.join(dir, "consumed.jsonl");
  const anchorPath = path.join(dir, "anchor.json");
  const anchor = new FileMonotonicAnchor(anchorPath);
  // first consume with anchor
  const store1 = new ConsumedSessionStore({ filePath: f, anchor });
  const hsp1 = new HspC({ consumedStore: store1 });
  const sid = "s3"; const key = crypto.randomBytes(32);
  hsp1.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp1.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const S = hkdf(key, sid, "ctx");
  await hsp1.verify({ sessionId: sid, T, C, proof: S, peerId: "p", height: 5, round: 1, chainId: "c", algorithmSuite: "ed25519+ml-dsa-65" });
  // restore old (empty) consumed file but keep anchor
  fs.writeFileSync(f, "");
  const store2 = new ConsumedSessionStore({ filePath: f, anchor });
  await store2.checkAnchor();
  assert.equal(store2.rolledBack, true);
  assert.equal(store2.isConsumed(sid), true); // fail closed
});

test("B96-C: commitment tamper rejected", async () => {
  const dir = tmpDir();
  const store = new ConsumedSessionStore({ filePath: path.join(dir, "consumed.jsonl") });
  const hsp = new HspC({ consumedStore: store });
  const sid = "s4"; const key = crypto.randomBytes(32);
  hsp.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const S = hkdf(key, sid, "ctx");
  const badC = "0".repeat(64);
  await assert.rejects(() => hsp.verify({ sessionId: sid, T, C: badC, proof: S, peerId: "p", height: 5, round: 1, chainId: "c", algorithmSuite: "ed25519+ml-dsa-65" }), (e) => e.code === "HSP_C_COMMITMENT_MISMATCH");
});

test("B96-C: proof tamper rejected", async () => {
  const dir = tmpDir();
  const store = new ConsumedSessionStore({ filePath: path.join(dir, "consumed.jsonl") });
  const hsp = new HspC({ consumedStore: store });
  const sid = "s5"; const key = crypto.randomBytes(32);
  hsp.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const badProof = crypto.randomBytes(32);
  await assert.rejects(() => hsp.verify({ sessionId: sid, T, C, proof: badProof, peerId: "p", height: 5, round: 1, chainId: "c", algorithmSuite: "ed25519+ml-dsa-65" }), (e) => e.code === "HSP_C_INVALID_PROOF");
});

test("B96-C: downgrade rejected", async () => {
  const dir = tmpDir();
  const store = new ConsumedSessionStore({ filePath: path.join(dir, "consumed.jsonl") });
  const hsp = new HspC({ consumedStore: store });
  const sid = "s6"; const key = crypto.randomBytes(32);
  hsp.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const S = hkdf(key, sid, "ctx");
  await assert.rejects(() => hsp.verify({ sessionId: sid, T, C, proof: S, peerId: "p", height: 5, round: 1, chainId: "c", algorithmSuite: "ed25519" }), (e) => e.code === "HSP_C_ALGORITHM_NOT_ALLOWED" || e.code === "HSP_C_ALGORITHM_DOWNGRADE");
});

test("B96-C: height tamper rejected", async () => {
  const dir = tmpDir();
  const store = new ConsumedSessionStore({ filePath: path.join(dir, "consumed.jsonl") });
  const hsp = new HspC({ consumedStore: store });
  const sid = "s7"; const key = crypto.randomBytes(32);
  hsp.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const S = hkdf(key, sid, "ctx");
  await assert.rejects(() => hsp.verify({ sessionId: sid, T, C, proof: S, peerId: "p", height: 4, round: 1, chainId: "c", algorithmSuite: "ed25519+ml-dsa-65" }), (e) => e.code === "HSP_C_CONTEXT_MISMATCH" || e.code === "HSP_C_HEIGHT_ROLLBACK");
});

test("B96-C: network split rejected", async () => {
  const dir = tmpDir();
  const store = new ConsumedSessionStore({ filePath: path.join(dir, "consumed.jsonl") });
  const hsp = new HspC({ consumedStore: store });
  const sid = "s8"; const key = crypto.randomBytes(32);
  hsp.registerSession({ sessionId: sid, sessionKey: key, peerId: "p", context: "ctx" });
  const { T, C } = hsp.issueChallenge({ sessionId: sid, chainId: "c", height: 5, round: 1, peerId: "p" });
  const S = hkdf(key, sid, "ctx");
  await assert.rejects(() => hsp.verify({ sessionId: sid, T, C, proof: S, peerId: "p", height: 5, round: 1, chainId: "c2", algorithmSuite: "ed25519+ml-dsa-65" }), (e) => e.code === "HSP_C_CONTEXT_MISMATCH");
});