import { test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import assert from "node:assert/strict";
import { HybridPeerTransport, HYBRID_TRANSPORT_SUITE } from "../node/hybrid-mining-transport.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("handshake stores keys and rotation counted", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  tb.handshake("A", a.keys);
  const r = tb.handshake("A", { ...a.keys, x25519PublicKey: b.keys.x25519PublicKey });
  assert.equal(r.rotated, true);
  assert.equal(tb.counters.keyRotations, 1);
});

test("two-peer round trip", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const opened = tb.open("A", pkt, { chainId: "c" });
  assert.equal(new TextDecoder().decode(opened), "hello");
});

test("tampered envelope dropped", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, envelopeB64: pkt.envelopeB64.slice(0, -2) + "AA" };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }));
});

test("suite mismatch rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, suite: "plain" };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), { code: "HYBRID_TRANSPORT_SUITE_MISMATCH" });
});

test("oversized envelope rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, maxEnvelopeBytes: 64 });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  assert.throws(() => ta.seal("B", "x".repeat(1000), { chainId: "c" }), { code: "HYBRID_TRANSPORT_TOO_LARGE" });
  assert.ok(ta.counters.oversizedEnvelope >= 1);
});

test("rate limit", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, ratePerSec: 1, rateBurst: 1 });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  ta.seal("B", "one", { chainId: "c" });
  assert.throws(() => ta.seal("B", "two", { chainId: "c" }), { code: "HYBRID_TRANSPORT_RATE_LIMITED" });
  assert.ok(ta.counters.rateLimited >= 1);
});

test("mining job replay and expiry", async () => {
  const a = await makeKeys();
  const kp1 = generateKeyPairSync("ed25519");
  const pub1 = kp1.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, now: () => 1000 });
  t.registerMiner("miner1", pub1);
  const job = t.issueJob("miner1", { expiresAt: 2000 }, pub1);
  const sig1 = sign(null, Buffer.from(`miner1:${job.jobId}:5`, "utf8"), kp1.privateKey).toString("hex");
  assert.equal(t.submitShare("miner1", job.jobId, 5, sig1).accepted, true);
  assert.throws(() => t.submitShare("miner1", job.jobId, 5, sig1), { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" });
  assert.equal(t.counters.replayedShare, 1);
  // expired lease
  const kp2 = generateKeyPairSync("ed25519");
  const pub2 = kp2.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t2 = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, now: () => 5000 });
  t2.registerMiner("miner2", pub2);
  const job2 = t2.issueJob("miner2", { expiresAt: 2000 }, pub2);
  const sig2 = sign(null, Buffer.from(`miner2:${job2.jobId}:1`, "utf8"), kp2.privateKey).toString("hex");
  assert.throws(() => t2.submitShare("miner2", job2.jobId, 1, sig2), { code: "HYBRID_TRANSPORT_EXPIRED_LEASE" });
  assert.equal(t2.counters.expiredLease, 1);
});

test("max concurrent jobs per miner", async () => {
  const a = await makeKeys();
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, maxConcurrentJobsPerMiner: 1 });
  t.issueJob("m", { expiresAt: 999999 });
  assert.throws(() => t.issueJob("m", { expiresAt: 999999 }), { code: "HYBRID_TRANSPORT_TOO_MANY_JOBS" });
});

test("unknown suite handshake rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  assert.throws(() => tb.handshake("A", { ...a.keys, suite: "plain" }), { code: "HYBRID_TRANSPORT_SUITE_MISMATCH" });
  assert.ok(tb.counters.unknownSuite >= 1);
});

test("signed share accepted, replayed/expired/wrong key rejected", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const transportKeys = { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey };
  const transportSecret = { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey };

  const kp1 = generateKeyPairSync("ed25519");
  const kp2 = generateKeyPairSync("ed25519");
  const kp3 = generateKeyPairSync("ed25519");
  const pubHex1 = kp1.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const pubHex2 = kp2.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const pubHex3 = kp3.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const wrong = generateKeyPairSync("ed25519");

  const t = new HybridPeerTransport({ localKeys: transportKeys, localSecret: transportSecret, now: () => 1000, requireSignedShares: true });
  t.registerMiner("miner1", pubHex1);
  const job = t.issueJob("miner1", { expiresAt: 10_000 }, { minerPublicKey: pubHex1 });

  const nonce = 42;
  const msg = `miner1:${job.jobId}:${nonce}`;
  const sig = sign(null, Buffer.from(msg, "utf8"), kp1.privateKey).toString("hex");
  const good = t.submitShare("miner1", job.jobId, nonce, sig);
  assert.equal(good.accepted, true);
  assert.equal(t.counters.sharesAccepted, 1);

  // replayed share
  assert.throws(() => t.submitShare("miner1", job.jobId, nonce, sig), { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" });

  // expired lease
  const t2 = new HybridPeerTransport({ localKeys: transportKeys, localSecret: transportSecret, now: () => 5000, requireSignedShares: true });
  t2.registerMiner("miner2", pubHex2);
  const job2 = t2.issueJob("miner2", { expiresAt: 2000 }, { minerPublicKey: pubHex2 });
  const msg2 = `miner2:${job2.jobId}:7`;
  const sig2 = sign(null, Buffer.from(msg2, "utf8"), kp2.privateKey).toString("hex");
  assert.throws(() => t2.submitShare("miner2", job2.jobId, 7, sig2), { code: "HYBRID_TRANSPORT_EXPIRED_LEASE" });

  // wrong key
  const t3 = new HybridPeerTransport({ localKeys: transportKeys, localSecret: transportSecret, now: () => 1000, requireSignedShares: true });
  t3.registerMiner("miner3", pubHex3);
  const job3 = t3.issueJob("miner3", { expiresAt: 10_000 }, { minerPublicKey: pubHex3 });
  const msg3 = `miner3:${job3.jobId}:9`;
  const badSig = sign(null, Buffer.from(msg3, "utf8"), wrong.privateKey).toString("hex");
  assert.throws(() => t3.submitShare("miner3", job3.jobId, 9, badSig), { code: "HYBRID_TRANSPORT_WRONG_KEY" });
  assert.ok(t3.counters.wrongKey >= 1);
});


test("B120 signature policy: unsigned rejected, signed accepted", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const a = await makeKeys();
  const kp = generateKeyPairSync("ed25519");
  const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  t.registerMiner("miner-sig", pub);
  const job = t.issueJob("miner-sig", { expiresAt: Date.now() + 100000 }, pub);
  const sig = sign(null, Buffer.from(`miner-sig:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare("miner-sig", job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_SIGNATURE_REQUIRED");
  assert.equal(t.submitShare("miner-sig", job.jobId, 0, sig).accepted, true);
});
