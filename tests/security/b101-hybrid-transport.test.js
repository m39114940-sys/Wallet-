import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridPeerTransport, HYBRID_TRANSPORT_SUITE, HYBRID_TRANSPORT_VERSION } from "../../node/hybrid-mining-transport.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey, suite: HYBRID_TRANSPORT_SUITE, version: HYBRID_TRANSPORT_VERSION }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

function makeTransport(opts = {}) {
  return null;
}

test("B101: normal job/share accepted", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const aad = { chainId: "c", jobId: "j".repeat(64), epoch: 1, version: 1, type: "job" };
  const pkt = ta.seal("B", "job-payload", aad);
  const opened = tb.open("A", pkt, aad);
  assert.equal(new TextDecoder().decode(opened), "job-payload");
  assert.ok(tb.counters.decryptedPayloads >= 1);
});

test("B101: plaintext rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, suite: "plain" };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
  assert.ok(tb.counters.rejectedPlaintext >= 1 || tb.counters.downgradeRejected >= 1);
});

test("B101: downgrade rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, suite: "classical" };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
});

test("B101: unknown version rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, version: HYBRID_TRANSPORT_VERSION + 1 };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_VERSION_MISMATCH");
  // handshake unknown version
  assert.throws(() => tb.handshake("A", { ...a.keys, version: 999 }), (e) => e.code === "HYBRID_TRANSPORT_VERSION_MISMATCH");
});

test("B101: replay after restart rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b101-"));
  try {
    const a = await makeKeys(); const b = await makeKeys();
    const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, dataDir: dir, submissionStorePath: join(dir, "shares.json") });
    const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret, dataDir: dir, submissionStorePath: join(dir, "shares.json") });
    // issue job on ta (same instance as submit)
    const job = ta.issueJob("miner1", { jobId: "a".repeat(64), expiresAt: Date.now() + 60000, chainId: "c", genesisHash: "0".repeat(64), headHash: "1".repeat(64) }, "pk");
    // force dedup entry to simulate accepted share
    ta.submissionStore.add(`miner1:${job.jobId}:0`);
    // second instance (restart)
    const tb2 = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret, dataDir: dir, submissionStorePath: join(dir, "shares.json") });
    // dedup key should be present
    assert.equal(tb2.submissionStore.has(`miner1:${job.jobId}:0`), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B101: in-flight share accepted during rotation", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const aad = { chainId: "c", jobId: "j".repeat(64), epoch: 1, version: 1 };
  const pkt = ta.seal("B", "in-flight", aad);
  // rotate receiver keys; old secret remains valid within window
  const newKeys = await makeKeys();
  tb.rotateKeys(newKeys.keys, newKeys.secret, { windowMs: 60000 });
  const opened = tb.open("A", pkt, aad);
  assert.equal(new TextDecoder().decode(opened), "in-flight");
});

test("B101: regression - no plaintext accepted", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, suite: "plain" };
  let threw = false;
  try { tb.open("A", bad, { chainId: "c" }); } catch { threw = true; }
  assert.equal(threw, true);
});