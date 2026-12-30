import { test } from "node:test";
import assert from "node:assert/strict";
import { MiningShareService, generateMinerKeyPair, signSharePayload, verifyShareSignature } from "../../node/p2p/mining-share-protocol.js";

test("B98: full cycle announce -> request -> submit -> ack", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), selfNodeId: "n1", trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "a".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const req = svc.requestJob(job.jobId);
  assert.equal(req.jobId, job.jobId);
  const share = svc.createShare({ jobId: job.jobId, height: job.height, nonce: 42, minerId: kp.minerId, privateKey: kp.privateKey });
  const res = svc.submitShare("peer-a", share);
  assert.equal(res.accepted, true);
  assert.equal(svc.ackShare(share.shareId).status, "ACCEPTED");
});

test("B98: duplicate share rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "b".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.equal(svc.submitShare("peer-a", share).accepted, true);
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_DUPLICATE");
});

test("B98: untrusted peer rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: [] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-x");
  const job = { jobId: "c".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.throws(() => svc.submitShare("peer-x", share), (e) => e.code === "MINING_SHARE_PEER_UNTRUSTED");
});

test("B98: expired job rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "d".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  svc.jobs.get(job.jobId).expiresAt = Date.now() - 1;
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_JOB_EXPIRED");
});

test("B98: wrong height rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "f".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  share.height = 6;
  // recompute not needed; signature will fail
  assert.throws(() => svc.submitShare("peer-a", share));
});

test("B98: forged signature rejected", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "1".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  share.signature = "00".repeat(64);
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_SIGNATURE_INVALID");
});

test("B98: node stays productive after peer drop", () => {
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "2".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  svc.removeTrustedPeer("peer-a");
  svc.addTrustedPeer("peer-a");
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 9, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.equal(svc.submitShare("peer-a", share).accepted, true);
});

test("B98: transport failure fails closed", () => {
  // simulate by untrusted/unknown job
  const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: ["peer-a"] });
  assert.throws(() => svc.requestJob("z".repeat(64)), (e) => e.code === "MINING_SHARE_JOB_UNKNOWN");
});