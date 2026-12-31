import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

async function makeTransport() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const kem = mlkem.keygen();
  const t = new HybridPeerTransport({ localKeys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, localSecret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey }, now: () => 1000 });
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner("miner1", pubHex);
  const job = t.issueJob("miner1", { expiresAt: 10_000, nonceCount: 10, nonceStart: 0 }, { minerPublicKey: pubHex });
  return { t, job, kp, pubHex };
}

test("B120 duplicate share is rejected", async () => {
  const { t, job, kp } = await makeTransport();
  const nonce = 0;
  const msg = `miner1:${job.jobId}:${nonce}`;
  const sig = sign(null, Buffer.from(msg, "utf8"), kp.privateKey).toString("hex");
  assert.equal(t.submitShare("miner1", job.jobId, nonce, sig).accepted, true);
  assert.throws(() => t.submitShare("miner1", job.jobId, nonce, sig), { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" });
});

test("B120 nonce out of range is rejected", async () => {
  const { t, job, kp } = await makeTransport();
  const nonce = 999999;
  const msg = `miner1:${job.jobId}:${nonce}`;
  const sig = sign(null, Buffer.from(msg, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare("miner1", job.jobId, nonce, sig), { code: "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE" });
});

test("B120 unsigned share is rejected", async () => {
  const { t, job } = await makeTransport();
  assert.throws(() => t.submitShare("miner1", job.jobId, 0), { code: "HYBRID_TRANSPORT_SIGNATURE_REQUIRED" });
});