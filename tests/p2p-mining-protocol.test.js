import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-mining-messages.js";
import { MiningAntiCheat } from "../node/p2p-mining-anti-cheat.js";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";

const CHAIN = "test-chain";
const GEN = "a" + "0".repeat(63);

test("createWorkMessage builds valid announce", () => {
  const issuedAt = Date.now();
  const msg = M.createWorkMessage("WORK_ANNOUNCE", {
    jobId: "b".repeat(64),
    height: 2,
    parentHash: "c".repeat(64),
    merkleRoot: "d".repeat(64),
    timestamp: 1_700_000_000_000,
    target: "f".repeat(8),
    issuedAtJob: issuedAt,
    expiresAtJob: issuedAt + 60000,
  }, { chainId: CHAIN, genesisHash: GEN, senderNodeId: "node1", sequence: 1, now: 1000 });
  assert.equal(msg.type, "WORK_ANNOUNCE");
  assert.equal(M.isExpired(msg, 1000), false);
  M.validateWorkMessage(msg, { now: 1000, chainId: CHAIN, genesisHash: GEN });
});

test("validateWorkMessage rejects expired", () => {
  const msg = M.createWorkMessage("WORK_ANNOUNCE", {
    jobId: "b".repeat(64), height: 2, parentHash: "c".repeat(64),
    merkleRoot: "d".repeat(64), timestamp: 1_700_000_000_000, target: "f".repeat(8), issuedAtJob: 1000, expiresAtJob: 2000,
  }, { chainId: CHAIN, genesisHash: GEN, senderNodeId: "node1", now: 1000 });
  assert.throws(() => M.validateWorkMessage(msg, { now: 3000 }), (e) => e.code === "MINING_MSG_EXPIRED");
});

test("validateWorkMessage rejects wrong chain", () => {
  const msg = M.createWorkMessage("WORK_ANNOUNCE", {
    jobId: "b".repeat(64), height: 2, parentHash: "c".repeat(64),
    merkleRoot: "d".repeat(64), timestamp: 1_700_000_000_000, target: "f".repeat(8), issuedAtJob: 1000, expiresAtJob: 2000,
  }, { chainId: CHAIN, genesisHash: GEN, senderNodeId: "node1", now: 1000 });
  assert.throws(() => M.validateWorkMessage(msg, { now: 1000, chainId: "other" }), (e) => e.code === "MINING_MSG_WRONG_CHAIN");
});

test("incrementHop bounds", () => {
  const msg = M.createWorkMessage("WORK_ANNOUNCE", {
    jobId: "b".repeat(64), height: 2, parentHash: "c".repeat(64),
    merkleRoot: "d".repeat(64), timestamp: 1_700_000_000_000, target: "f".repeat(8), issuedAtJob: 1000, expiresAtJob: 2000,
  }, { chainId: CHAIN, genesisHash: GEN, senderNodeId: "node1", now: 1000, hopCount: M.MAX_HOP_COUNT });
  assert.throws(() => M.incrementHop(msg), (e) => e.code === "MINING_MSG_HOP_EXCEEDED");
});

test("anti-cheat replay detection", () => {
  const ac = new MiningAntiCheat();
  assert.equal(ac.checkReplay("m1"), true);
  assert.throws(() => ac.checkReplay("m1"), (e) => e.code === "MINING_AC_REPLAY_DETECTED");
});

test("anti-cheat target tampering", () => {
  const ac = new MiningAntiCheat();
  const msg = { chainId: CHAIN, genesisHash: GEN, height: 2, parentHash: "c".repeat(64), merkleRoot: "d".repeat(64), target: "f".repeat(8) };
  assert.equal(ac.verifyAnnouncement(msg, { chainId: CHAIN, genesisHash: GEN, height: 2, parentHash: "c".repeat(64), target: "f".repeat(8), merkleRoot: "d".repeat(64) }), true);
  assert.throws(() => ac.verifyAnnouncement({ ...msg, target: "0".repeat(8) }, { chainId: CHAIN, genesisHash: GEN, height: 2, parentHash: "c".repeat(64), target: "f".repeat(8), merkleRoot: "d".repeat(64) }), (e) => e.code === "MINING_AC_TARGET_TAMPERED");
});

test("anti-cheat conflict detection", () => {
  const ac = new MiningAntiCheat();
  const a = { chainId: CHAIN, genesisHash: GEN, height: 5, parentHash: "p", target: "t" };
  const b = { chainId: CHAIN, genesisHash: GEN, height: 5, parentHash: "q", target: "t" };
  assert.equal(ac.detectConflict(a, b), true);
});

test("distributor idempotent announce", () => {
  const d = new MiningDistributor({ fanout: 2 });
  d.addPeer("p1"); d.addPeer("p2"); d.addPeer("p3");
  const msg = M.createWorkMessage("WORK_ANNOUNCE", {
    jobId: "b".repeat(64), height: 2, parentHash: "c".repeat(64),
    merkleRoot: "d".repeat(64), timestamp: 1_700_000_000_000, target: "f".repeat(8), issuedAtJob: 1000, expiresAtJob: 2000,
  }, { chainId: CHAIN, genesisHash: GEN, senderNodeId: "node1", now: 1000 });
  const r1 = d.announce(msg);
  assert.equal(r1.duplicate, false);
  const r2 = d.announce(msg);
  assert.equal(r2.duplicate, true);
});
