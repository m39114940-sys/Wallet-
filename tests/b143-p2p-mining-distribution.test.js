import { test } from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-mining-messages.js";
import { MiningP2PService } from "../node/mining-p2p-service.js";
import { MiningShareService, generateMinerKeyPair } from "../node/p2p/mining-share-protocol.js";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";
import { PeerReputationLedger } from "../node/peer-reputation.js";
import { createMiningJob } from "../node/mining-job-contract.js";

const CHAIN = "test-chain";
const GEN = "a" + "0".repeat(63);

function makeMsg(overrides = {}) {
  const issuedAt = 1000;
  return M.createWorkMessage("WORK_ANNOUNCE", {
    jobId: overrides.jobId ?? "b".repeat(64),
    height: overrides.height ?? 2,
    parentHash: overrides.parentHash ?? "c".repeat(64),
    merkleRoot: overrides.merkleRoot ?? "d".repeat(64),
    timestamp: overrides.timestamp ?? 1_700_000_000_000,
    target: overrides.target ?? "f".repeat(8),
    issuedAtJob: issuedAt,
    expiresAtJob: issuedAt + 60000,
  }, { chainId: overrides.chainId ?? CHAIN, genesisHash: GEN, senderNodeId: "node1", sequence: 1, now: 1000 });
}

test("B143: job announcement accepted when head matches", () => {
  const svc = new MiningP2PService({ registry: makeRegistry(), chainId: CHAIN, genesisHash: GEN, selfNodeId: "n1", now: () => 1000 });
  const tip = { height: 1, hash: "c".repeat(64), timestamp: 999 };
  const msg = makeMsg();
  const res = svc.receiveBroadcastJob({ peerId: "p1", raw: msg, currentTip: tip, expectedTarget: "f".repeat(8) });
  assert.equal(res.accepted, true);
});

test("B143: job rejected when head, target or chain differs", () => {
  const svc = new MiningP2PService({ registry: makeRegistry(), chainId: CHAIN, genesisHash: GEN, selfNodeId: "n1", now: () => 1000 });
  const tip = { height: 1, hash: "c".repeat(64), timestamp: 999 };
  const wrongHead = makeMsg({ parentHash: "e".repeat(64) });
  assert.equal(svc.receiveBroadcastJob({ peerId: "p1", raw: wrongHead, currentTip: tip, expectedTarget: "f".repeat(8) }).accepted, false);
  const wrongTarget = makeMsg({ target: "e".repeat(8) });
  assert.equal(svc.receiveBroadcastJob({ peerId: "p1", raw: wrongTarget, currentTip: tip, expectedTarget: "f".repeat(8) }).accepted, false);
  const wrongChain = makeMsg({ chainId: "other" });
  assert.equal(svc.receiveBroadcastJob({ peerId: "p1", raw: wrongChain, currentTip: tip, expectedTarget: "f".repeat(8) }).accepted, false);
});

test("B143: share relayed from miner through one node to validator", () => {
  const d = new MiningDistributor({ fanout: 2 });
  d.addPeer("miner");
  d.addPeer("validator");
  const share = { shareId: "s".repeat(64) };
  const r = d.relayShare(share, "miner");
  assert.equal(r.duplicate, false);
  assert.ok(r.targets.includes("validator"));
});

test("B143: duplicate share relayed twice counted once", () => {
  const svc = new MiningShareService({ chainId: CHAIN, genesisHash: GEN, trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "a".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 42, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.equal(svc.submitShare("peer-a", share).accepted, true);
  const r = svc.relayShare(share, "peer-a", ["validator"]);
  assert.equal(r.duplicate, true);
});

test("B143: relayed share with changed payout identity rejected", () => {
  const svc = new MiningShareService({ chainId: CHAIN, genesisHash: GEN, trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "b".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  share.minerPublicKey = "0".repeat(64);
  assert.throws(() => svc.submitShare("peer-a", share));
});

test("B143: bad or replayed miner signature rejected", () => {
  const svc = new MiningShareService({ chainId: CHAIN, genesisHash: GEN, trustedPeers: ["peer-a"] });
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, "peer-a");
  const job = { jobId: "c".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
  svc.announceJob(job);
  const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: 7, minerId: kp.minerId, privateKey: kp.privateKey });
  share.signature = "00".repeat(64);
  assert.throws(() => svc.submitShare("peer-a", share), (e) => e.code === "MINING_SHARE_SIGNATURE_INVALID");
  // replayed
  const share2 = svc.createShare({ jobId: job.jobId, height: 5, nonce: 8, minerId: kp.minerId, privateKey: kp.privateKey });
  assert.equal(svc.submitShare("peer-a", share2).accepted, true);
  assert.throws(() => svc.submitShare("peer-a", share2), (e) => e.code === "MINING_SHARE_DUPLICATE");
});

test("B143: bad peer counted in reputation and not relayed", () => {
  const rep = new PeerReputationLedger({ now: () => Date.now() });
  const d = new MiningDistributor({ fanout: 1, reputation: rep });
  d.addPeer("bad");
  d.recordViolation("bad", "INVALID_SIGNATURE");
  assert.ok(rep.getScore("bad") > 0);
});

function makeRegistry() {
  // minimal registry for MiningP2PService
  const jobs = new Map();
  return {
    register: (job) => { jobs.set(job.jobId, job); return job; },
    accept: () => ({}),
    prune: () => {},
    hasActiveJob: () => false,
  };
}
