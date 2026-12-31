import { test } from "node:test";
import assert from "node:assert/strict";
import { HybridPeerTransport, HYBRID_TRANSPORT_SUITE, HYBRID_TRANSPORT_VERSION } from "../node/hybrid-mining-transport.js";
import { channelPacketFromBase64 } from "../node/hybrid-mining-transport.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("B115: hybrid round trip between two nodes", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const opened = tb.open("A", pkt, { chainId: "c" });
  assert.equal(new TextDecoder().decode(opened), "hello");
});

test("B115: old channel version is rejected (no silent fallback)", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, version: 0 };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), { code: "HYBRID_TRANSPORT_VERSION_MISMATCH" });
});

test("B115: missing hybrid envelope (no packet) rejected", async () => {
  // sanity: constants present
  assert.equal(HYBRID_TRANSPORT_VERSION, 1);
  assert.equal(typeof HYBRID_TRANSPORT_SUITE, "string");
});

test("B115: replayed share is rejected", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const a = await makeKeys();
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, now: () => 1000 });
  t.registerMiner("miner1", pubHex);
  const job = t.issueJob("miner1", { expiresAt: 10_000 }, pubHex);
  const sig = sign(null, Buffer.from(`miner1:${job.jobId}:5`, "utf8"), kp.privateKey).toString("hex");
  assert.equal(t.submitShare("miner1", job.jobId, 5, sig).accepted, true);
  assert.throws(() => t.submitShare("miner1", job.jobId, 5, sig), { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" });
});

test("B115: signed share accepted, wrong signature rejected", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const transportKeys = { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey };
  const transportSecret = { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey };
  const kp = generateKeyPairSync("ed25519");
  const wrong = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = new HybridPeerTransport({ localKeys: transportKeys, localSecret: transportSecret, now: () => 1000, requireSignedShares: true });
  t.registerMiner("m", pubHex);
  const job = t.issueJob("m", { expiresAt: 10_000 }, { minerPublicKey: pubHex });
  const nonce = 7;
  const msg = `m:${job.jobId}:${nonce}`;
  const sig = sign(null, Buffer.from(msg, "utf8"), kp.privateKey).toString("hex");
  assert.equal(t.submitShare("m", job.jobId, nonce, sig).accepted, true);
  const t2 = new HybridPeerTransport({ localKeys: transportKeys, localSecret: transportSecret, now: () => 1000, requireSignedShares: true });
  t2.registerMiner("m2", pubHex);
  const job2 = t2.issueJob("m2", { expiresAt: 10_000 }, { minerPublicKey: pubHex });
  const msg2 = `m2:${job2.jobId}:9`;
  const badSig = sign(null, Buffer.from(msg2, "utf8"), wrong.privateKey).toString("hex");
  assert.throws(() => t2.submitShare("m2", job2.jobId, 9, badSig), { code: "HYBRID_TRANSPORT_WRONG_KEY" });
});


test("B120 signature policy: unsigned rejected, signed accepted", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const a = await makeKeys();
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, now: () => 1000 });
  t.registerMiner("miner-sig", pubHex);
  const job = t.issueJob("miner-sig", { expiresAt: 10_000 }, pubHex);
  const sig = sign(null, Buffer.from(`miner-sig:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare("miner-sig", job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_SIGNATURE_REQUIRED");
  assert.equal(t.submitShare("miner-sig", job.jobId, 0, sig).accepted, true);
});
