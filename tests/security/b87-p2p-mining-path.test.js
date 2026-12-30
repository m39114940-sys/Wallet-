import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkMessage, validateBroadcastJob, isStaleMiningJob, MiningMessageAdmission } from "../../node/p2p-mining-messages.js";
import { MiningP2PService } from "../../node/mining-p2p-service.js";
import { MiningJobRegistry } from "../../node/mining-job-contract.js";
import { HybridPeerTransport } from "../../node/hybrid-mining-transport.js";

const chainId = "b87-p2p-mining-path";
const genesisHash = "ab".repeat(32);
const parent = { height: 4, hash: "11".repeat(32), timestamp: 1_700_000_000_000 };
const target = (1n << 250n).toString(16);

function announce(overrides = {}, now = 1_700_000_000_000) {
  const issuedAt = now;
  return createWorkMessage("WORK_ANNOUNCE", {
    jobId: overrides.jobId || "b".repeat(64),
    height: overrides.height ?? 5,
    parentHash: overrides.parentHash ?? parent.hash,
    merkleRoot: overrides.merkleRoot ?? "d".repeat(64),
    timestamp: overrides.timestamp ?? parent.timestamp + 1000,
    target: overrides.target ?? target,
    issuedAtJob: overrides.issuedAtJob ?? issuedAt,
    expiresAtJob: overrides.expiresAtJob ?? issuedAt + 30_000,
  }, { chainId, genesisHash, senderNodeId: overrides.senderNodeId ?? "peer-a", sequence: 1, ttlMs: 30_000, now });
}

function service(logs = []) {
  return new MiningP2PService({
    registry: new MiningJobRegistry(),
    chainId,
    genesisHash,
    selfNodeId: "receiver-node",
    now: () => 1_700_000_000_000,
    log: (m) => logs.push(m),
  });
}

test("B87 P1: a valid broadcast mining job is accepted", () => {
  const logs = [];
  const s = service(logs);
  const msg = announce();
  const result = s.receiveBroadcastJob({ peerId: "peer-a", raw: msg, currentTip: parent, expectedTarget: (1n << 250n) });
  assert.equal(result.accepted, true);
  assert.equal(s.broadcastAccepted, 1);
});

test("B87 P1: a malformed broadcast job is rejected with a named code and logged", () => {
  const logs = [];
  const s = service(logs);
  const result = s.receiveBroadcastJob({ peerId: "peer-a", raw: { type: "WORK_ANNOUNCE" }, currentTip: parent });
  assert.equal(result.accepted, false);
  assert.match(result.reason, /^MINING_/);
  assert.ok(logs.some((m) => /rejected/.test(m)));
});

test("B87 P1: a tampered target broadcast is rejected", () => {
  const s = service();
  const msg = announce({ target: (1n << 254n).toString(16) });
  const result = s.receiveBroadcastJob({ peerId: "peer-a", raw: msg, currentTip: parent, expectedTarget: (1n << 250n) });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "MINING_JOB_TARGET_MISMATCH");
});

test("B87 P2: a stale broadcast job is rejected without state change", () => {
  const s = service();
  const before = s.broadcastJobs.size;
  const stale = announce({ height: parent.height, parentHash: "22".repeat(32) });
  const result = s.receiveBroadcastJob({ peerId: "peer-a", raw: stale, currentTip: parent });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "MINING_JOB_STALE");
  assert.equal(s.broadcastJobs.size, before);
});

test("B87 P2: an expired-age broadcast job is rejected", () => {
  const now = 1_700_000_000_000;
  const oldIssued = now - 5_000;
  const s = new MiningP2PService({
    registry: new MiningJobRegistry(),
    chainId,
    genesisHash,
    selfNodeId: "receiver-node",
    now: () => now,
    jobMaxAgeMs: 1_000,
  });
  const msg = announce({ issuedAtJob: oldIssued, expiresAtJob: oldIssued + 30_000 }, now);
  const result = s.receiveBroadcastJob({ peerId: "peer-a", raw: msg, currentTip: parent });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "MINING_JOB_STALE");
});

test("B87 P2: isStaleMiningJob enforces max age and height window", () => {
  const msg = announce();
  assert.equal(isStaleMiningJob(msg, parent, { now: 1_700_000_000_000 }), false);
  assert.equal(isStaleMiningJob(msg, { ...parent, height: 10 }, { now: 1_700_000_000_000 }), true);
});

test("B87 P2: validateBroadcastJob throws on stale job", () => {
  const msg = announce({ height: parent.height });
  assert.throws(() => validateBroadcastJob(msg, { now: 1_700_000_000_000, chainId, genesisHash, currentTip: parent }), (e) => e.code === "MINING_JOB_STALE");
});

test("B87 P3: hybrid transport rejects impersonation and key mismatch", () => {
  const keys = { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) };
  const secret = { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) };
  const t = new HybridPeerTransport({ localKeys: keys, localSecret: secret, strictIdentityBinding: true });
  const pub = Buffer.alloc(32, 9).toString("hex");
  t.registerMiner("miner-a", pub);
  assert.equal(t.hasMinerIdentity("miner-a"), true);
  assert.equal(t.verifyMinerIdentity("miner-a", pub).ok, true);
  assert.throws(() => t.registerMiner("miner-b", pub), (e) => e.code === "HYBRID_TRANSPORT_SYBIL_IDENTITY");
  assert.throws(() => t.verifyMinerIdentity("miner-a", Buffer.alloc(32, 10).toString("hex")), (e) => e.code === "HYBRID_TRANSPORT_IDENTITY_KEY_MISMATCH");
});

test("B87 P3: unverified miner identity is rejected", () => {
  const keys = { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) };
  const secret = { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) };
  const t = new HybridPeerTransport({ localKeys: keys, localSecret: secret, strictIdentityBinding: true });
  assert.throws(() => t.verifyMinerIdentity("ghost-miner"), (e) => e.code === "HYBRID_TRANSPORT_MINER_UNVERIFIED");
});

test("B87 P4: admission rate limiting blocks flood but allows normal traffic", () => {
  const admission = new MiningMessageAdmission({ ratePerSec: 1, burst: 2, windowMs: 10000, now: () => 1000 });
  assert.equal(admission.allow("peer-a"), true);
  assert.equal(admission.allow("peer-a"), true);
  assert.equal(admission.allow("peer-a"), false);
  assert.throws(() => admission.check("peer-a"), (e) => e.code === "MINING_MESSAGE_RATE_LIMITED");
  assert.equal(admission.allow("peer-b"), true);
});

test("B87 P4: broadcast flood hits the service admission limit", () => {
  const s = new MiningP2PService({
    registry: new MiningJobRegistry(),
    chainId,
    genesisHash,
    selfNodeId: "receiver-node",
    now: () => 1_700_000_000_000,
    admissionConfig: { ratePerSec: 1, burst: 1, windowMs: 10000 },
  });
  const msg = announce();
  const first = s.receiveBroadcastJob({ peerId: "peer-a", raw: msg, currentTip: parent });
  assert.equal(first.accepted, true);
  const second = s.receiveBroadcastJob({ peerId: "peer-a", raw: announce({ jobId: "c".repeat(64) }), currentTip: parent });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, "MINING_MESSAGE_RATE_LIMITED");
});

