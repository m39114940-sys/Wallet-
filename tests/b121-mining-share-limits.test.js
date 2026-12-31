import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

async function makeTransport(opts = {}) {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const kem = mlkem.keygen();
  const t = new HybridPeerTransport({
    localKeys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey },
    localSecret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey },
    now: () => 1000,
    ...opts,
  });
  return t;
}

function makeMiner(t) {
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner("miner1", pubHex);
  const job = t.issueJob("miner1", { expiresAt: 10_000, nonceCount: 4, nonceStart: 0 }, { minerPublicKey: pubHex });
  return { kp, pubHex, job };
}

test("B121 unsigned share is rejected", async () => {
  const t = await makeTransport();
  const { job } = makeMiner(t);
  assert.throws(() => t.submitShare("miner1", job.jobId, 0), { code: "HYBRID_TRANSPORT_SIGNATURE_REQUIRED" });
});

test("B121 duplicate share is rejected", async () => {
  const t = await makeTransport();
  const { kp, job } = makeMiner(t);
  const sig = sign(null, Buffer.from(`miner1:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.equal(t.submitShare("miner1", job.jobId, 0, sig).accepted, true);
  assert.throws(() => t.submitShare("miner1", job.jobId, 0, sig), { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" });
});

test("B121 nonce out of range is rejected", async () => {
  const t = await makeTransport();
  const { kp, job } = makeMiner(t);
  const sig = sign(null, Buffer.from(`miner1:${job.jobId}:999`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare("miner1", job.jobId, 999, sig), { code: "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE" });
});

test("B121 queue full is rejected", async () => {
  const { MiningShareQueue } = await import("../node/reward-security.js");
  const q = new MiningShareQueue({ capacity: 1 });
  q.submit("filler");
  const t = await makeTransport({ shareQueue: q });
  const { kp, job } = makeMiner(t);
  const sig = sign(null, Buffer.from(`miner1:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare("miner1", job.jobId, 0, sig), { code: "MINING_BACKPRESSURE_QUEUE_FULL" });
});

test("B121 client cap is enforced", async () => {
  const t = await makeTransport({ maxIdentitiesPerPeer: 1 });
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner("miner-a", pubHex, { peerId: "peer-1" });
  const kp2 = generateKeyPairSync("ed25519");
  const pubHex2 = kp2.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  assert.throws(() => t.registerMiner("miner-b", pubHex2, { peerId: "peer-1" }), { code: "HYBRID_TRANSPORT_SYBIL_IDENTITY" });
});

test("B121 signed share is accepted", async () => {
  const t = await makeTransport();
  const { kp, job } = makeMiner(t);
  const sig = sign(null, Buffer.from(`miner1:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  const res = t.submitShare("miner1", job.jobId, 0, sig);
  assert.equal(res.accepted, true);
});
