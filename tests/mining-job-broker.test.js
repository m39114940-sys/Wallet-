import { test } from "node:test";
import assert from "node:assert/strict";
import { MiningJobBroker } from "../node/mining-job-broker.js";

// The registry is stubbed on purpose: these checks cover the broker contract, which is the layer
// that bounds and binds external mining work. Proof-of-work validation and durable single-use
// acceptance are covered by tests/mining-job-contract.test.js and tests/mining-submission-store.test.js.

const JOB_A = "a".repeat(64);
const JOB_B = "b".repeat(64);
const JOB_C = "c".repeat(64);

function future() {
  return Date.now() + 60_000;
}

function stubRegistry() {
  const calls = { register: 0, accept: 0, prune: 0 };
  const active = new Set();
  const registry = {
    calls,
    register(job) {
      calls.register += 1;
      active.add(job.jobId);
      return Object.freeze({ jobId: job.jobId, expiresAt: job.expiresAt });
    },
    accept(args) {
      calls.accept += 1;
      active.delete(args.jobId);
      return Object.freeze({ submissionId: "s".repeat(64), jobId: args.jobId });
    },
    hasActiveJob(jobId) {
      return active.has(jobId);
    },
    prune() {
      calls.prune += 1;
    },
    // Test-only hook representing the registry's expiry/tip pruning result.
    remove(jobId) {
      active.delete(jobId);
    },
  };
  return registry;
}

const envelope = (jobId, overrides = {}) => ({
  jobId,
  nonce: 7,
  config: { chainId: "test" },
  currentTip: { height: 1, hash: "d".repeat(64), timestamp: 1 },
  expectedTarget: 1n,
  ...overrides,
});

test("a job is issued to one peer and cannot be submitted by another", () => {
  const registry = stubRegistry();
  const broker = new MiningJobBroker({ registry });
  const job = broker.issue("peer-a", { jobId: JOB_A, expiresAt: future() });
  assert.equal(job.jobId, JOB_A);
  assert.throws(() => broker.submit("peer-b", envelope(JOB_A)), { code: "MINING_BROKER_JOB_UNKNOWN" });
  assert.equal(registry.calls.accept, 0);
  assert.equal(broker.stats().jobs, 1);
});

test("an accepted submission releases the job binding", () => {
  const registry = stubRegistry();
  const broker = new MiningJobBroker({ registry });
  broker.issue("peer-a", { jobId: JOB_A, expiresAt: future() });
  const result = broker.submit("peer-a", envelope(JOB_A));
  assert.equal(result.jobId, JOB_A);
  assert.equal(registry.calls.accept, 1);
  assert.equal(broker.stats().jobs, 0);
  assert.throws(() => broker.submit("peer-a", envelope(JOB_A)), { code: "MINING_BROKER_JOB_UNKNOWN" });
});

test("submissions are rate limited per peer", () => {
  const registry = stubRegistry();
  const broker = new MiningJobBroker({ registry, maxSubmissionsPerWindow: 2, windowMs: 1000 });
  broker.issue("peer-a", { jobId: JOB_A, expiresAt: future() });
  broker.submit("peer-a", envelope(JOB_A));
  broker.issue("peer-a", { jobId: JOB_B, expiresAt: future() });
  broker.submit("peer-a", envelope(JOB_B));
  broker.issue("peer-a", { jobId: JOB_C, expiresAt: future() });
  assert.throws(() => broker.submit("peer-a", envelope(JOB_C)), { code: "MINING_BROKER_RATE_LIMITED" });
});

test("in-flight work is bounded per peer and overall", () => {
  const registry = stubRegistry();
  const broker = new MiningJobBroker({ registry, maxJobsPerPeer: 1, maxJobsTotal: 2, maxPeers: 2 });
  broker.issue("peer-a", { jobId: JOB_A, expiresAt: future() });
  assert.throws(() => broker.issue("peer-a", { jobId: JOB_B, expiresAt: future() }), { code: "MINING_BROKER_BACKPRESSURE" });
  broker.issue("peer-b", { jobId: JOB_B, expiresAt: future() });
  assert.throws(() => broker.issue("peer-c", { jobId: JOB_C, expiresAt: future() }), { code: "MINING_BROKER_BACKPRESSURE" });
});

test("malformed peers and envelopes are refused before any registry call", () => {
  const registry = stubRegistry();
  const broker = new MiningJobBroker({ registry });
  for (const peerId of ["", " ", "peer with space", "x".repeat(129), 42, null]) {
    assert.throws(() => broker.issue(peerId, { jobId: JOB_A, expiresAt: future() }), { code: "MINING_BROKER_PEER_INVALID" });
  }
  assert.throws(() => broker.submit("peer-a", envelope("not-a-hash")), { code: "MINING_BROKER_SUBMISSION_INVALID" });
  assert.throws(() => broker.submit("peer-a", envelope(JOB_A, { nonce: -1 })), { code: "MINING_BROKER_SUBMISSION_INVALID" });
  assert.throws(() => broker.submit("peer-a", envelope(JOB_A, { nonce: 1.5 })), { code: "MINING_BROKER_SUBMISSION_INVALID" });
  assert.equal(registry.calls.register, 0);
  assert.equal(registry.calls.accept, 0);
});

test("an expired job stops being submittable and the binding is dropped", () => {
  const registry = stubRegistry();
  const broker = new MiningJobBroker({ registry });
  const now = 5000;
  broker.issue("peer-a", { jobId: JOB_A, expiresAt: now + 10 }, { now });
  assert.equal(broker.stats().jobs, 1);
  assert.throws(() => broker.submit("peer-a", envelope(JOB_A, { now: now + 11 })), { code: "MINING_BROKER_JOB_UNKNOWN" });
  assert.equal(broker.stats().jobs, 0);
  assert.equal(registry.calls.accept, 0);
});

test("a registry refusal propagates and keeps the quota spent", () => {
  const registry = stubRegistry();
  registry.accept = () => {
    throw Object.assign(new Error("bad proof"), { code: "MINING_JOB_INVALID" });
  };
  const broker = new MiningJobBroker({ registry, maxSubmissionsPerWindow: 1 });
  broker.issue("peer-a", { jobId: JOB_A, expiresAt: future() });
  assert.throws(() => broker.submit("peer-a", envelope(JOB_A)), { code: "MINING_JOB_INVALID" });
  assert.throws(() => broker.submit("peer-a", envelope(JOB_A)), { code: "MINING_BROKER_RATE_LIMITED" });
  assert.equal(broker.stats().jobs, 1);
});

test("registry-pruned stale jobs release broker ownership immediately", () => {
  const registry = stubRegistry();
  const broker = new MiningJobBroker({ registry, maxJobsPerPeer: 1, maxJobsTotal: 1 });
  broker.issue("peer-a", { jobId: JOB_A, expiresAt: future() });
  assert.equal(broker.stats().jobs, 1);

  // Simulate a chain-tip change: the registry removes the now-stale job before
  // the broker performs its ownership reconciliation.
  registry.remove(JOB_A);
  broker.prune({ now: Date.now(), currentTip: { height: 2, hash: "e".repeat(64), timestamp: 2 } });
  assert.equal(broker.stats().jobs, 0);
  assert.equal(broker.stats().peers, 1);

  // The released capacity is reusable immediately, without waiting for expiry.
  broker.issue("peer-a", { jobId: JOB_B, expiresAt: future() });
  assert.equal(broker.stats().jobs, 1);
});

test("invalid construction is refused", () => {
  const registry = stubRegistry();
  assert.throws(() => new MiningJobBroker({ registry: {} }), { code: "MINING_BROKER_REGISTRY_INVALID" });
  assert.throws(() => new MiningJobBroker({ registry, maxPeers: 0 }), { code: "MINING_BROKER_LIMIT_INVALID" });
  assert.throws(() => new MiningJobBroker({ registry, maxJobsTotal: 5000 }), { code: "MINING_BROKER_LIMIT_INVALID" });
  assert.throws(() => new MiningJobBroker({ registry, windowMs: 1.5 }), { code: "MINING_BROKER_LIMIT_INVALID" });
});
