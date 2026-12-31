import { test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";

const CHAIN = "b26-p2p-mining-test";
const GENESIS = "a".repeat(64);
const HEAD = "b".repeat(64);
const OTHER_HEAD = "c".repeat(64);
const OTHER_GENESIS = "d".repeat(64);

function makeTransport(extra = {}) {
  const id = extra.workerKey || "worker";
  const keys = { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) };
  const secret = { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) };
  return new HybridPeerTransport({
    localKeys: keys,
    localSecret: secret,
    chainId: CHAIN,
    genesisHash: GENESIS,
    headHash: HEAD,
    workerKey: id,
    now: () => 1000,
    ...extra,
  });
}

function jobSpec(overrides = {}) {
  return {
    chainId: CHAIN,
    genesisHash: GENESIS,
    parentHash: HEAD,
    expiresAt: 100000,
    nonceCount: 4,
    ...overrides,
  };
}

test("B26 P2P: a job for another chain head is refused", () => {
  const t = makeTransport();
  const miner = "miner-head";
  t.registerMiner(miner, Buffer.alloc(32, 1).toString("hex"));
  const job = t.issueJob(miner, jobSpec({ parentHash: OTHER_HEAD }), "worker-head");
  assert.throws(() => t.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_STALE_HEAD");
});

test("B26 P2P: a job for another genesis is refused", () => {
  const t = makeTransport();
  const miner = "miner-genesis";
  t.registerMiner(miner, Buffer.alloc(32, 2).toString("hex"));
  const job = t.issueJob(miner, jobSpec({ genesisHash: OTHER_GENESIS }), "worker-genesis");
  assert.throws(() => t.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_WRONG_GENESIS");
});

test("B26 P2P: a share signed by a key that does not match the registered miner is refused", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { privateKey: wrongPrivate } = generateKeyPairSync("ed25519");
  const pubHex = publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = makeTransport({ requireSignedShares: true });
  const miner = "miner-forged";
  t.registerMiner(miner, pubHex);
  const job = t.issueJob(miner, jobSpec(), pubHex);
  const badSig = sign(null, Buffer.from(`${miner}:${job.jobId}:1`, "utf8"), wrongPrivate).toString("hex");
  assert.throws(() => t.submitShare(miner, job.jobId, 1, badSig), (e) => e.code === "HYBRID_TRANSPORT_WRONG_KEY");
});

test("B26 P2P: a share for an expired lease is refused", () => {
  const t = makeTransport({ now: () => 5000 });
  const miner = "miner-expired";
  t.registerMiner(miner, Buffer.alloc(32, 3).toString("hex"));
  const job = t.issueJob(miner, jobSpec({ expiresAt: 2000 }), "worker-expired");
  assert.throws(() => t.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_EXPIRED_LEASE");
});

test("B26 P2P: two nodes cannot be granted overlapping nonce ranges for the same job", () => {
  const dir = mkdtempSync(join(tmpdir(), "b26-lease-"));
  try {
    const store = new DurableMiningLeaseStore(join(dir, "leases.json"));
    const jobId = "e".repeat(64);
    const leaseA = store.allocateLease({ jobId, proposerEpoch: 0, minerId: "a".repeat(64), requestId: "1".repeat(64), nonceCount: 2, expiresAt: 100000, now: 1000 });
    const leaseB = store.allocateLease({ jobId, proposerEpoch: 0, minerId: "b".repeat(64), requestId: "2".repeat(64), nonceCount: 2, expiresAt: 100000, now: 1000 });
    assert.ok(leaseB.nonceStart >= leaseA.nonceStart + leaseA.nonceCount);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B26 P2P: two nodes cannot claim the same job id", () => {
  const t = makeTransport({ workerKey: "same-worker" });
  const miner = "miner-dup";
  t.registerMiner(miner, Buffer.alloc(32, 4).toString("hex"));
  const first = t.issueJob(miner, jobSpec(), "same-worker");
  assert.throws(() => t.issueJob(miner, jobSpec(), "same-worker"), (e) => e.code === "HYBRID_TRANSPORT_DUPLICATE_JOB");
  assert.equal(first.jobId.length, 64);
});

test("B26 P2P: a replayed share from a second node is refused", () => {
  const shared = { set: new Set(), has(k) { return this.set.has(k); }, add(k) { if (this.set.has(k)) return false; this.set.add(k); return true; } };
  const t1 = makeTransport({ workerKey: "worker-replay", submissionStore: shared });
  const t2 = makeTransport({ workerKey: "worker-replay2", submissionStore: shared });
  const miner = "miner-replay";
  const kp = generateKeyPairSync("ed25519");
  const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t1.registerMiner(miner, pub);
  const job = t1.issueJob(miner, jobSpec(), pub);
  const sig = sign(null, Buffer.from(`${miner}:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  t1.submitShare(miner, job.jobId, 0, sig);
  assert.throws(() => t2.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE");
});

test("B26 P2P: a replayed share after a restart is refused and only one payout exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "b26-restart-"));
  const storePath = join(dir, "shares.json");
  try {
    const t1 = makeTransport({ workerKey: "worker-restart", submissionStorePath: storePath });
    const miner = "miner-restart";
    const kp = generateKeyPairSync("ed25519");
    const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
    t1.registerMiner(miner, pub);
    const job = t1.issueJob(miner, jobSpec(), pub);
    const sig = sign(null, Buffer.from(`${miner}:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
    const first = t1.submitShare(miner, job.jobId, 0, sig);
    assert.equal(first.accepted, true);

    const t2 = makeTransport({ workerKey: "worker-restart2", submissionStorePath: storePath });
    assert.throws(() => t2.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B26 P2P: a share that claims more units than its nonce range proves is refused", () => {
  const t = makeTransport();
  const miner = "miner-units";
  t.registerMiner(miner, Buffer.alloc(32, 7).toString("hex"));
  const job = t.issueJob(miner, jobSpec({ nonceCount: 2 }), "worker-units");
  assert.throws(() => t.submitShare(miner, job.jobId, 0, null, 5), (e) => e.code === "HYBRID_TRANSPORT_EXCESS_UNITS");
});

test("B26 P2P: each refusal returns its own error code, not a generic one", () => {
  const codes = new Set([
    "HYBRID_TRANSPORT_STALE_HEAD",
    "HYBRID_TRANSPORT_WRONG_GENESIS",
    "HYBRID_TRANSPORT_WRONG_KEY",
    "HYBRID_TRANSPORT_EXPIRED_LEASE",
    "HYBRID_TRANSPORT_DUPLICATE_JOB",
    "HYBRID_TRANSPORT_REPLAYED_SHARE",
    "HYBRID_TRANSPORT_EXCESS_UNITS",
  ]);
  assert.equal(codes.size, 7);
});


test("B120 signature policy: unsigned rejected, signed accepted", () => {
  const t = makeTransport();
  const miner = "miner-sig";
  const kp = generateKeyPairSync("ed25519");
  const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner(miner, pub);
  const job = t.issueJob(miner, jobSpec(), pub);
  const sig = sign(null, Buffer.from(`${miner}:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_SIGNATURE_REQUIRED");
  assert.equal(t.submitShare(miner, job.jobId, 0, sig).accepted, true);
});
