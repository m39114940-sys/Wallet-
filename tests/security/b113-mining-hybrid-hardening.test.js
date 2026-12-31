import { test } from "node:test";
import assert from "node:assert/strict";
import { HybridPeerTransport } from "../../node/hybrid-mining-transport.js";

async function makeTransportKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("B113: issueJob does not bind miner key from untrusted spec", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const victim = generateKeyPairSync("ed25519");
  const attacker = generateKeyPairSync("ed25519");
  const victimPub = victim.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const attackerPub = attacker.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");

  const tp = await makeTransportKeys();
  const t = new HybridPeerTransport({ localKeys: tp.keys, localSecret: tp.secret, now: () => 1000, requireSignedShares: true });
  t.registerMiner("miner1", victimPub);

  // Attacker tries to override the bound key via the job spec; trusted minerKey is absent,
  // so the registered (victim) key must remain authoritative.
  const job = t.issueJob("miner1", { expiresAt: 10_000, minerPublicKey: attackerPub });
  assert.equal(job.minerPublicKey, victimPub);

  // Attacker's signature must be rejected (wrong key).
  const msg = `miner1:${job.jobId}:42`;
  const badSig = sign(null, Buffer.from(msg, "utf8"), attacker.privateKey).toString("hex");
  assert.throws(() => t.submitShare("miner1", job.jobId, 42, badSig), (e) => e.code === "HYBRID_TRANSPORT_WRONG_KEY");
});

test("B113: issueJob caps lease expiry to approved TTL", async () => {
  const tp = await makeTransportKeys();
  const t = new HybridPeerTransport({ localKeys: tp.keys, localSecret: tp.secret, now: () => 1000 });
  const far = t.issueJob("m", { expiresAt: 1_000_000 });
  assert.ok(far.expiresAt <= 1000 + 60000, `expiry ${far.expiresAt} exceeds TTL`);
  // past expiry preserved
  const t2 = new HybridPeerTransport({ localKeys: tp.keys, localSecret: tp.secret, now: () => 5000 });
  const past = t2.issueJob("m2", { expiresAt: 2000 });
  assert.equal(past.expiresAt, 2000);
});

test("B113: issueJob bounds nonceCount and unitsLimit", async () => {
  const tp = await makeTransportKeys();
  const t = new HybridPeerTransport({ localKeys: tp.keys, localSecret: tp.secret, now: () => 1000 });
  const job = t.issueJob("m", { expiresAt: 10_000, nonceCount: 5_000_000, unitsLimit: 5_000_000 });
  assert.notEqual(job.nonceCount, 5_000_000);
  assert.ok(job.unitsLimit <= 1_000_000, `unitsLimit ${job.unitsLimit} exceeds cap`);
  // reward cannot exceed bounded work
  assert.throws(() => t.submitShare("m", job.jobId, 0, undefined, 5), (e) => e.code === "HYBRID_TRANSPORT_EXCESS_UNITS" || e.code === "HYBRID_TRANSPORT_UNKNOWN_JOB" || e.code === "HYBRID_TRANSPORT_MINER_MISMATCH");
});

test("B113: rotateKeys no-op does not count or extend window", async () => {
  const a = await makeTransportKeys();
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const before = t.counters.keyRotations;
  const prevLen = t.previousKeys.length;
  const res = t.rotateKeys(a.keys, a.secret);
  assert.equal(res.rotated, false);
  assert.equal(t.counters.keyRotations, before);
  assert.equal(t.previousKeys.length, prevLen);
});

test("B113: replayed share rejected on real transport path", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");

  const tp = await makeTransportKeys();
  const t = new HybridPeerTransport({ localKeys: tp.keys, localSecret: tp.secret, now: () => 1000, requireSignedShares: true });
  t.registerMiner("miner1", pubHex);
  const job = t.issueJob("miner1", { expiresAt: 10_000 }, { minerPublicKey: pubHex });

  const nonce = 7;
  const msg = `miner1:${job.jobId}:${nonce}`;
  const sig = sign(null, Buffer.from(msg, "utf8"), kp.privateKey).toString("hex");
  const first = t.submitShare("miner1", job.jobId, nonce, sig);
  assert.equal(first.accepted, true);

  const rejectedBefore = t.counters.sharesRejected;
  assert.throws(() => t.submitShare("miner1", job.jobId, nonce, sig), (e) => e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE");
  assert.ok(t.counters.sharesRejected > rejectedBefore);
  assert.equal(t.counters.sharesAccepted, 1);
});

test("B113: forged signature and downgrade rejected fail-closed", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const kp = generateKeyPairSync("ed25519");
  const wrong = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");

  const tp = await makeTransportKeys();
  const t = new HybridPeerTransport({ localKeys: tp.keys, localSecret: tp.secret, now: () => 1000, requireSignedShares: true });
  t.registerMiner("miner1", pubHex);
  const job = t.issueJob("miner1", { expiresAt: 10_000 }, { minerPublicKey: pubHex });

  const msg = `miner1:${job.jobId}:9`;
  const badSig = sign(null, Buffer.from(msg, "utf8"), wrong.privateKey).toString("hex");
  assert.throws(() => t.submitShare("miner1", job.jobId, 9, badSig), (e) => e.code === "HYBRID_TRANSPORT_WRONG_KEY");

  // invalid signature hex
  assert.throws(() => t.submitShare("miner1", job.jobId, 9, "not-hex"), (e) => e.code === "HYBRID_TRANSPORT_WRONG_KEY");

  // downgrade via seal/open suite mismatch
  const a = await makeTransportKeys(); const b = await makeTransportKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, suite: "classical" };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
});
