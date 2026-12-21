import { test } from "node:test";
import assert from "node:assert/strict";
import { createMiningJob } from "../node/mining-job-contract.js";
import {
  createMiningGossipMessage,
  MiningGossipReplayGuard,
  validateMiningGossipMessage,
} from "../node/mining-gossip-message.js";

const CHAIN = "snn-test";
const GENESIS = "a".repeat(64);
const PEER = "b".repeat(64);
const OTHER_PEER = "c".repeat(64);
const NOW = 1_000;
const hash = (char) => char.repeat(64);

function job({ expiresAt = 50_000 } = {}) {
  return createMiningJob({
    config: { chainId: CHAIN },
    parent: { height: 0, hash: hash("d"), timestamp: 1 },
    block: { height: 1, prevHash: hash("d"), merkleRoot: hash("e"), timestamp: 2 },
    expectedTarget: 0x7fffffffn,
    expiresAt,
    now: NOW,
  });
}

function message(type, payload, overrides = {}) {
  return createMiningGossipMessage({
    type,
    chainId: CHAIN,
    genesisHash: GENESIS,
    senderNodeId: PEER,
    sequence: 1,
    payload,
    now: NOW,
    ttlMs: 20_000,
    ...overrides,
  });
}

function validate(value, options = {}) {
  return validateMiningGossipMessage(value, {
    chainId: CHAIN,
    genesisHash: GENESIS,
    authenticatedPeerId: PEER,
    now: NOW + 1,
    replayGuard: new MiningGossipReplayGuard(),
    ...options,
  });
}

test("WORK_ANNOUNCE carries a committed job bound to the message chain", () => {
  const input = message("WORK_ANNOUNCE", { job: job() });
  const accepted = validate(input);
  assert.equal(accepted.type, "WORK_ANNOUNCE");
  assert.equal(accepted.payload.job.jobId, input.payload.job.jobId);
  assert.ok(Object.isFrozen(accepted));
  assert.ok(Object.isFrozen(accepted.payload.job));
});

test("all non-announcement message payloads use strict versioned schemas", () => {
  const cases = [
    ["WORK_REQUEST", { requestId: hash("1"), knownTip: { height: 0, hash: hash("d") }, supportedVersions: [1] }],
    ["WORK_RESPONSE", { job: job() }],
    ["WORK_SOLUTION", { jobId: job().jobId, nonce: 7 }],
    ["WORK_STATUS", { jobId: job().jobId, status: "ACTIVE" }],
    ["WORK_REJECT", { requestId: hash("2"), code: "RATE_LIMITED" }],
  ];
  for (const [type, payload] of cases) {
    assert.equal(validate(message(type, payload)).type, type);
  }
});

test("receiver binds sender to the authenticated peer identity", () => {
  const input = message("WORK_REQUEST", {
    requestId: hash("1"), knownTip: { height: 0, hash: hash("d") }, supportedVersions: [1],
  });
  assert.throws(() => validate(input, { authenticatedPeerId: OTHER_PEER }),
    (error) => error.code === "MINING_GOSSIP_ENVELOPE_INVALID");
});

test("receiver binds both chain ID and Genesis hash", () => {
  const input = message("WORK_REQUEST", {
    requestId: hash("1"), knownTip: { height: 0, hash: hash("d") }, supportedVersions: [1],
  });
  assert.throws(() => validate(input, { chainId: "other-chain" }),
    (error) => error.code === "MINING_GOSSIP_ENVELOPE_INVALID");
  assert.throws(() => validate(input, { genesisHash: hash("9") }),
    (error) => error.code === "MINING_GOSSIP_ENVELOPE_INVALID");
});

test("unknown envelope and payload fields are rejected", () => {
  const input = message("WORK_SOLUTION", { jobId: job().jobId, nonce: 1 });
  assert.throws(() => validate({ ...input, extra: true }),
    (error) => error.code === "MINING_GOSSIP_ENVELOPE_INVALID");
  assert.throws(() => validate({ ...input, payload: { ...input.payload, payoutAddress: "attacker" } }),
    (error) => error.code === "MINING_GOSSIP_PAYLOAD_INVALID");
});

test("job commitment, expiry and chain are independently checked", () => {
  const validJob = job();
  const input = message("WORK_ANNOUNCE", { job: validJob });
  const altered = { ...validJob, merkleRoot: hash("f") };
  assert.throws(() => validate({ ...input, payload: { job: altered } }),
    (error) => error.code === "MINING_GOSSIP_JOB_COMMITMENT_INVALID");

  const longLivedJob = { ...validJob, expiresAt: 80_000 };
  assert.throws(() => validate({ ...input, payload: { job: longLivedJob } }),
    (error) => error.code === "MINING_GOSSIP_JOB_INVALID");

  const wrongChainJob = { ...validJob, chainId: "other-chain" };
  assert.throws(() => validate({ ...input, payload: { job: wrongChainJob } }),
    (error) => error.code === "MINING_GOSSIP_JOB_INVALID");
});

test("message TTL, clock skew and relay hop count are bounded", () => {
  const input = message("WORK_REQUEST", {
    requestId: hash("1"), knownTip: { height: 0, hash: hash("d") }, supportedVersions: [1],
  });
  assert.throws(() => validate({ ...input, expiresAt: NOW + 60_001 }),
    (error) => error.code === "MINING_GOSSIP_ENVELOPE_INVALID");
  assert.throws(() => validate({ ...input, issuedAt: NOW + 5_002 }),
    (error) => error.code === "MINING_GOSSIP_ENVELOPE_INVALID");
  assert.throws(() => validate({ ...input, hopCount: 9 }),
    (error) => error.code === "MINING_GOSSIP_ENVELOPE_INVALID");
});

test("replay guard rejects the same message from the same peer", () => {
  const input = message("WORK_REQUEST", {
    requestId: hash("1"), knownTip: { height: 0, hash: hash("d") }, supportedVersions: [1],
  });
  const replayGuard = new MiningGossipReplayGuard();
  const options = {
    chainId: CHAIN, genesisHash: GENESIS, authenticatedPeerId: PEER,
    now: NOW + 1, replayGuard,
  };
  validateMiningGossipMessage(input, options);
  assert.throws(() => validateMiningGossipMessage(input, options),
    (error) => error.code === "MINING_GOSSIP_REPLAY");
});

test("replay guard is bounded and expires entries monotonically", () => {
  const guard = new MiningGossipReplayGuard({ maxEntries: 1 });
  const base = {
    chainId: CHAIN, genesisHash: GENESIS, senderNodeId: PEER,
    expiresAt: 10_000, now: 1_000,
  };
  guard.consume({ ...base, messageId: hash("1") });
  assert.throws(() => guard.consume({ ...base, messageId: hash("2") }),
    (error) => error.code === "MINING_GOSSIP_REPLAY_BACKPRESSURE");
  guard.consume({ ...base, messageId: hash("2"), now: 10_000, expiresAt: 20_000 });
  assert.equal(guard.seen.size, 1);
  assert.throws(() => guard.consume({
    ...base, messageId: hash("3"), now: 5_000, expiresAt: 9_000,
  }), (error) => error.code === "MINING_GOSSIP_REPLAY_EXPIRED");
});

test("accessor properties and malformed version arrays fail closed", () => {
  const input = message("WORK_SOLUTION", { jobId: job().jobId, nonce: 1 });
  const payload = {};
  Object.defineProperty(payload, "jobId", { enumerable: true, get() { throw new Error("getter invoked"); } });
  Object.defineProperty(payload, "nonce", { enumerable: true, value: 1 });
  assert.throws(() => validate({ ...input, payload }),
    (error) => error.code === "MINING_GOSSIP_PAYLOAD_INVALID");

  const request = message("WORK_REQUEST", {
    requestId: hash("1"), knownTip: { height: 0, hash: hash("d") }, supportedVersions: [1],
  });
  const versions = [];
  Object.defineProperty(versions, "0", { enumerable: true, get() { throw new Error("getter invoked"); } });
  versions.length = 1;
  assert.throws(() => validate({ ...request, payload: { ...request.payload, supportedVersions: versions } }),
    (error) => error.code === "MINING_GOSSIP_PAYLOAD_INVALID");
});

test("replay protection is mandatory at the receiver boundary", () => {
  const input = message("WORK_REQUEST", {
    requestId: hash("1"), knownTip: { height: 0, hash: hash("d") }, supportedVersions: [1],
  });
  assert.throws(() => validateMiningGossipMessage(input, {
    chainId: CHAIN, genesisHash: GENESIS, authenticatedPeerId: PEER, now: NOW + 1,
  }), (error) => error.code === "MINING_GOSSIP_REPLAY_GUARD_REQUIRED");
});
