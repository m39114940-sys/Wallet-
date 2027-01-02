import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MiningShareService, generateMinerKeyPair } from "../node/p2p/mining-share-protocol.js";
import { RewardLedger } from "../node/reward-security.js";

test("B145: replayed share is rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "a".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.equal(svc.submitShare("peer-a", share).accepted, true);
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_DUPLICATE");
});

test("B145: share with a forged signature is rejected before any credit", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "b".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  const forged = { ...share, signature: "00".repeat(64) };
  assert.equal(svc.submitShare("peer-a", share).accepted, true);
  assert.throws(() => svc.submitShare("peer-a", forged), (e) => e.code === "MINING_SHARE_SIGNATURE_INVALID");
  assert.equal(svc.creditedShares.has(share.shareId), true);
  assert.equal(svc.creditedShares.size, 1);
});

test("B145: share submitted after job expiry is rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "c".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  svc.jobs.get(job.jobId).expiresAt = Date.now() - 1;
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_JOB_EXPIRED");
});

test("B145: banned peer is rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"], bannedPeers: new Set(["peer-a"]) });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "d".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_PEER_BANNED");
});

test("B145: credited set survives restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "b145-"));
  try {
    const path = join(dir, "credited.json");
    const svc1 = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"], creditedPath: path });
    const kp = generateMinerKeyPair();
    svc1.registerMiner(kp.minerId, kp.publicKey, "peer-a");
    const job = { jobId: "e".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
    svc1.announceJob(job);
    const share = svc1.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
    assert.equal(svc1.submitShare("peer-a", share).accepted, true);
    const svc2 = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"], creditedPath: path });
    const kp2 = kp;
    svc2.registerMiner(kp2.minerId, kp2.publicKey, "peer-a");
    const job2 = { jobId: "e".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
    svc2.announceJob(job2);
    const share2 = svc2.createShare({ jobId: job2.jobId, height: 5, nonce: 7, minerId: kp2.minerId, privateKey: kp2.privateKey });
    assert.throws(() => svc2.submitShare("peer-a", share2), (e) => e.code === "MINING_SHARE_REPLAY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B145: reward ledger persists and rejects duplicate credit", () => {
  const dir = mkdtempSync(join(tmpdir(), "b145l-"));
  try {
    const path = join(dir, "ledger.json");
    const ledger = new RewardLedger({ path });
    const key = ledger.keyFor({ minerId: "m1", nonceStart: 0, nonceCount: 1 });
    ledger.credit(key, { minerId: "m1", nonceStart: 0, nonceCount: 1 });
    const ledger2 = new RewardLedger({ path });
    assert.equal(ledger2.has(key), true);
    assert.throws(() => ledger2.credit(key, { minerId: "m1", nonceStart: 0, nonceCount: 1 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B145: no double payout for same job across re-broadcast", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "f".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.equal(svc.submitShare("peer-a", share).accepted, true);
  const job2 = { ...job };
  svc.announceJob(job2);
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_REPLAY" || e.code === "MINING_SHARE_DUPLICATE");
  assert.equal(svc.shares.has(share.shareId), true);
});
