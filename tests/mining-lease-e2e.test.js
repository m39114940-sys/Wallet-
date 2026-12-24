import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import { buildBlock, RULES_HYBRID } from "../chain/core.js";
import { mine, workHash } from "../chain/pow.js";
import { createAccount } from "../js/signing.js";
import { createMiningJob } from "../node/mining-job-contract.js";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";
import { MiningLeaseCoordinator, leaseSubmissionHash } from "../node/mining-lease-coordinator.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { LeaseMinerChainNode } from "../node/lease-miner-node.js";
import { createWorkMessage } from "../node/p2p-mining-messages.js";
import { createTlsIdentity } from "../node/tls.js";
import { initNetwork } from "../node/tools.js";

const target = 1n << 250n;
const config = {
  chainId: "snn-mining-lease-e2e-test",
  rules: "hybrid-v1",
  powTarget: target.toString(16),
  powRetargetWindow: 0,
};
const parent = { height: 4, hash: "ab".repeat(32), timestamp: 1_700_000_000_000 };
const MINER = "1".repeat(64);
const OTHER_MINER = "2".repeat(64);
const hash = (value) => value.toString(16).padStart(64, "0");

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "snn-lease-e2e-"));
  return { dir, path: join(dir, "leases.jsonl"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function candidate(timestampOffset = 0) {
  return buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1_000 + timestampOffset,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
}

function makeJob({ now = Date.now(), expiresAt = now + 30_000, timestampOffset = 0 } = {}) {
  return createMiningJob({
    config,
    parent,
    block: candidate(timestampOffset),
    expectedTarget: target,
    now,
    expiresAt,
  });
}

function solve(job, startNonce = 0) {
  return mine({
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: BigInt("0x" + job.target),
    nonce: startNonce,
  });
}

function request({ port, path, method = "GET", body, ca, servername = "localhost" }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = https.request({
      hostname: "127.0.0.1",
      port,
      path,
      method,
      ca,
      servername,
      rejectUnauthorized: true,
      headers: payload === null ? {} : {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

test("many concurrent HTTPS lease requests get disjoint ranges and a restart never reissues them", { skip: process.platform === "win32" }, async () => {
  const f = tempStore();
  const identity = createTlsIdentity("localhost");
  const job = makeJob();
  let store = new DurableMiningLeaseStore(f.path);
  let transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 4,
    leaseNonceCount: 64,
    burst: 100,
    refillPerSecond: 100,
  });
  let server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const pending = transport.provider(job, { acceptSolution: async () => {} });
  pending.catch(() => {});
  try {
    const count = 24;
    const responses = await Promise.all(Array.from({ length: count }, (_, index) =>
      request({
        port: server.address().port,
        path: `/job?minerId=${hash(index + 1)}`,
        ca: identity.cert,
      })));
    assert.equal(responses.every((response) => response.status === 200), true);
    const leases = responses.map((response) => response.body);
    assert.equal(new Set(leases.map((lease) => lease.leaseId)).size, count);
    const ordered = [...leases].sort((left, right) => left.nonceStart - right.nonceStart);
    assert.deepEqual(ordered.map((lease) => lease.nonceStart),
      Array.from({ length: count }, (_, index) => index * 64));
    for (let index = 1; index < ordered.length; index += 1) {
      assert.ok(ordered[index - 1].nonceStart + ordered[index - 1].nonceCount <= ordered[index].nonceStart);
    }
    for (const lease of ordered) {
      const stored = store.getLease(lease.leaseId);
      assert.equal(stored.nonceStart, lease.nonceStart);
      assert.equal(stored.nonceCount, 64);
      assert.equal(stored.status, "active");
    }
    await transport.close();
    transport = null;
    store.close();
    store = null;

    store = new DurableMiningLeaseStore(f.path);
    transport = new ExternalMinerHttpsTransport({
      tlsOptions: identity,
      leaseStore: store,
      proposerEpoch: 4,
      leaseNonceCount: 64,
    });
    server = transport.listen({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const restartedPending = transport.provider(job, { acceptSolution: async () => {} });
    restartedPending.catch(() => {});
    const next = await request({
      port: server.address().port,
      path: `/job?minerId=${hash(count + 1)}`,
      ca: identity.cert,
    });
    assert.equal(next.status, 200);
    assert.equal(next.body.nonceStart, count * 64);
    assert.equal(ordered.some((lease) => lease.leaseId === next.body.leaseId), false);
    assert.equal(ordered.some((lease) =>
      lease.nonceStart < next.body.nonceStart + next.body.nonceCount &&
      next.body.nonceStart < lease.nonceStart + lease.nonceCount), false);
    assert.equal(store.listSubmissions().length, 0);
  } finally {
    await transport?.close();
    try { store?.close(); } catch { /* already closed */ }
    f.cleanup();
  }
});

test("ChainNode lease mode routes both HTTPS and peer work ranges through the durable lease store and credits one proven reward", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-lease-e2e-node-"));
  const ledger = join(dir, "leases.jsonl");
  const allocation = await createAccount();
  const { genesis } = await initNetwork(
    join(dir, "network"),
    "snn-lease-e2e-node-test",
    [allocation.address],
    { count: 1, maxShareBps: 10_000, rules: RULES_HYBRID, powTarget: target.toString(16), powRetargetWindow: 0 },
  );
  const peerTls = createTlsIdentity("snn-validator-peer");
  const minerTls = createTlsIdentity("snn-external-miner");
  const node = new LeaseMinerChainNode({
    dataDir: join(dir, "node"),
    genesis,
    tlsIdentity: peerTls,
    peerMining: true,
  });
  try {
    await node.init();
    const server = node.listenExternalMiners({
      tlsOptions: minerTls,
      port: 0,
      host: "127.0.0.1",
      leaseStorePath: ledger,
      proposerEpoch: 2,
      leaseNonceCount: 128,
      leaseRewardUnits: 5n,
      leaseMaxJobs: 8,
    });
    await once(server, "listening");
    assert.ok(node.miningLeaseCoordinator instanceof MiningLeaseCoordinator);
    assert.equal(node.miningP2PService.leaseStore, node.miningLeaseStore);

    // External-miner work generator: range and reward proof go through the same store.
    const externalJob = makeJob({ timestampOffset: 0 });
    const pending = node.externalMinerTransport.provider(externalJob, { acceptSolution: async () => {} });
    pending.catch(() => {});
    const leased = await request({
      port: server.address().port,
      path: `/job?minerId=${MINER}`,
      ca: minerTls.cert,
      servername: "snn-external-miner",
    });
    assert.equal(leased.status, 200);
    assert.equal(leased.body.nonceStart, 0);
    assert.equal(leased.body.nonceCount, 128);
    assert.equal(node.miningLeaseStore.getLease(leased.body.leaseId).status, "active");
    const proof = solve(leased.body);
    const accepted = await request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body: {
        jobId: leased.body.jobId,
        nonce: proof.nonce,
        minerId: MINER,
        leaseId: leased.body.leaseId,
      },
      ca: minerTls.cert,
      servername: "snn-external-miner",
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.body, { accepted: true, finalized: false, jobId: leased.body.jobId });
    assert.equal(node.miningRewardBalance(MINER), 5n);
    assert.equal(node.miningLeaseStore.getSubmission(leased.body.leaseId).nonce, proof.nonce);

    // P2P work generator in the same node also allocates through the durable store.
    const peerJob = makeJob({ timestampOffset: 1 });
    const now = Date.now();
    const service = node.miningP2PService;
    service.broker.issue("peer-a", peerJob, { now });
    service.pending.set(peerJob.jobId, {
      peerId: "peer-a", job: peerJob, timer: null, signal: null, resolve() {}, reject() {},
    });
    const raw = createWorkMessage("WORK_REQUEST", {
      jobId: peerJob.jobId,
      preferredHeight: parent.height,
    }, {
      chainId: node.genesis.chainId,
      genesisHash: node.blocks[0].hash,
      senderNodeId: "peer-a",
      sequence: 1,
      ttlMs: 30_000,
      now,
    });
    const work = service.handleWorkRequest({
      peerId: "peer-a",
      raw,
      config: { chainId: node.genesis.chainId },
    });
    assert.equal(work.accepted, true);
    const peerLease = node.miningLeaseStore.getLease(work.response.leaseId);
    assert.equal(peerLease.jobId, peerJob.jobId);
    assert.equal(peerLease.nonceStart, 0);
    assert.equal(peerLease.nonceCount, 65_536);
    assert.equal(node.miningLeaseStore.leaseUsage(peerJob.jobId, 2).count, 1);
    service.pending.delete(peerJob.jobId);
  } finally {
    if (!node.closed) await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate leased solution is accepted once from two connections and after restart, with one reward", { skip: process.platform === "win32" }, async () => {
  const f = tempStore();
  const identity = createTlsIdentity("localhost");
  const job = makeJob();
  let store = new DurableMiningLeaseStore(f.path);
  let transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 0,
    leaseNonceCount: 1_000_000,
    leaseRewardUnits: 7n,
    burst: 100,
    refillPerSecond: 100,
  });
  let server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  let acceptCalls = 0;
  const pending = transport.provider(job, {
    acceptSolution: async () => { acceptCalls += 1; },
  });
  pending.catch(() => {});
  try {
    const port = server.address().port;
    const leased = await request({
      port,
      path: `/job?minerId=${MINER}`,
      ca: identity.cert,
    });
    assert.equal(leased.status, 200);
    const proof = solve(leased.body);
    const body = {
      jobId: leased.body.jobId,
      nonce: proof.nonce,
      minerId: MINER,
      leaseId: leased.body.leaseId,
    };
    const concurrent = await Promise.all([
      request({ port, path: "/solution", method: "POST", body, ca: identity.cert }),
      request({ port, path: "/solution", method: "POST", body, ca: identity.cert }),
    ]);
    assert.equal(concurrent.some((response) => response.status === 200), true);
    assert.equal(concurrent.every((response) => response.status === 200 || response.status === 409), true);
    assert.equal(acceptCalls, 1);
    assert.equal(store.listSubmissions().length, 1);
    assert.equal(transport.leaseCoordinator.rewardBalance(MINER), 7n);
    assert.equal(transport.leaseCoordinator.rewardCredits().length, 1);

    const retry = await request({ port, path: "/solution", method: "POST", body, ca: identity.cert });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body, { accepted: true, finalized: false, jobId: leased.body.jobId });
    assert.equal(acceptCalls, 1);
    assert.equal(transport.leaseCoordinator.rewardBalance(MINER), 7n);

    await transport.close();
    transport = null;
    store.close();
    store = null;

    store = new DurableMiningLeaseStore(f.path);
    transport = new ExternalMinerHttpsTransport({
      tlsOptions: identity,
      leaseStore: store,
      proposerEpoch: 0,
      leaseNonceCount: 1_000_000,
      leaseRewardUnits: 7n,
    });
    server = transport.listen({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    assert.equal(transport.leaseCoordinator.rewardBalance(MINER), 7n);
    const afterRestart = await request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body,
      ca: identity.cert,
    });
    assert.equal(afterRestart.status, 200);
    assert.deepEqual(afterRestart.body, { accepted: true, finalized: false, jobId: leased.body.jobId });
    assert.equal(store.listSubmissions().length, 1);
    assert.equal(transport.leaseCoordinator.rewardBalance(MINER), 7n);
    const conflict = await request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body: { ...body, nonce: proof.nonce + 1 },
      ca: identity.cert,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "MINING_SUBMISSION_CONFLICT");
    assert.equal(store.listSubmissions().length, 1);
    assert.equal(transport.leaseCoordinator.rewardBalance(MINER), 7n);
  } finally {
    await transport?.close();
    try { store?.close(); } catch { /* already closed */ }
    f.cleanup();
  }
});

test("jobs carry issue time and expiry, accept late valid work inside the window, and the job table evicts by expiry", { skip: process.platform === "win32" }, () => {
  const f = tempStore();
  let clock = 1_700_000_000_000;
  const store = new DurableMiningLeaseStore(f.path);
  try {
    const coordinator = new MiningLeaseCoordinator({
      leaseStore: store,
      proposerEpoch: 1,
      leaseNonceCount: 1_000_000,
      maxJobs: 2,
      rewardUnits: 3n,
      now: () => clock,
    });

    const futureJob = makeJob({ now: clock + 100, expiresAt: clock + 1_000 });
    assert.throws(() => coordinator.issueJob(futureJob), { code: "MINING_JOB_NOT_YET_VALID" });

    const job = makeJob({ now: clock, expiresAt: clock + 1_000, timestampOffset: 1 });
    assert.equal(job.issuedAt, clock);
    assert.equal(job.expiresAt, clock + 1_000);
    coordinator.issueJob(job, { now: clock });
    assert.equal(coordinator.getJob(job.jobId, { now: clock }).jobId, job.jobId);
    assert.equal(coordinator.getJob(job.jobId, { now: clock + 999 }).jobId, job.jobId);

    const lease = coordinator.allocateLease({
      jobId: job.jobId,
      minerId: MINER,
      requestId: hash(1),
      now: clock,
    });
    const proof = solve(job);
    clock += 900;
    const late = coordinator.acceptSolution({
      jobId: job.jobId,
      leaseId: lease.leaseId,
      minerId: MINER,
      nonce: proof.nonce,
      now: clock,
    });
    assert.equal(late.accepted, true);
    assert.equal(late.rewardCredited, true);
    assert.equal(late.rewardBalance, 3n);

    clock = job.expiresAt;
    assert.throws(() => coordinator.getJob(job.jobId, { now: clock }), { code: "MINING_JOB_EXPIRED" });

    // Bounded table: two unexpired jobs fill it; expired work is evicted before capacity is checked.
    clock = 1_700_100_000_000;
    const second = new MiningLeaseCoordinator({
      leaseStore: store,
      proposerEpoch: 1,
      leaseNonceCount: 10,
      maxJobs: 2,
      now: () => clock,
    });
    const early = makeJob({ now: clock, expiresAt: clock + 100, timestampOffset: 2 });
    const middle = makeJob({ now: clock, expiresAt: clock + 500, timestampOffset: 3 });
    const lateJob = makeJob({ now: clock, expiresAt: clock + 1_000, timestampOffset: 4 });
    second.issueJob(early);
    second.issueJob(middle);
    assert.throws(() => second.issueJob(lateJob), { code: "MINING_JOB_TABLE_FULL" });
    assert.equal(second.stats().trackedJobs, 2);
    clock += 200;
    second.issueJob(lateJob);
    assert.equal(second.stats().trackedJobs, 2);
    assert.throws(() => second.getJob(early.jobId), { code: "MINING_JOB_UNKNOWN" });
    assert.equal(second.getJob(lateJob.jobId).jobId, lateJob.jobId);
  } finally {
    store.close();
    f.cleanup();
  }
});

test("reward is credited only for a valid proof against an issued unexpired lease and matching miner identity", { skip: process.platform === "win32" }, () => {
  const f = tempStore();
  let clock = 1_700_000_000_000;
  let store = new DurableMiningLeaseStore(f.path);
  try {
    const coordinator = new MiningLeaseCoordinator({
      leaseStore: store,
      proposerEpoch: 1,
      leaseNonceCount: 10,
      rewardUnits: 9n,
      now: () => clock,
    });
    const job = makeJob({ now: clock, expiresAt: clock + 1_000, timestampOffset: 10 });
    coordinator.issueJob(job);
    const lease = coordinator.allocateLease({
      jobId: job.jobId,
      minerId: MINER,
      requestId: hash(2),
    });
    const proof = solve(job);

    assert.throws(() => coordinator.acceptSolution({
      jobId: job.jobId, leaseId: hash(999), minerId: MINER, nonce: proof.nonce, now: clock + 1,
    }), { code: "MINING_LEASE_UNKNOWN" });
    assert.throws(() => coordinator.acceptSolution({
      jobId: job.jobId, leaseId: lease.leaseId, minerId: OTHER_MINER, nonce: proof.nonce, now: clock + 1,
    }), { code: "MINING_LEASE_UNKNOWN" });

    let badNonce = 0;
    const header = {
      chainId: job.chainId,
      height: job.height,
      parentHash: job.parentHash,
      merkleRoot: job.merkleRoot,
      timestamp: job.timestamp,
      target: BigInt("0x" + job.target),
      nonce: badNonce,
    };
    while (workHash(header) <= BigInt("0x" + job.target)) {
      badNonce += 1;
      header.nonce = badNonce;
    }
    assert.throws(() => coordinator.acceptSolution({
      jobId: job.jobId, leaseId: lease.leaseId, minerId: MINER, nonce: badNonce, now: clock + 1,
    }), { code: "POW_INVALID" });
    assert.equal(store.getLease(lease.leaseId).status, "active");
    assert.equal(coordinator.rewardBalance(MINER), 0n);
    assert.equal(coordinator.rewardCredits().length, 0);

    // A lease in the store for a job this work generator never issued cannot earn reward.
    const untrackedJob = makeJob({ now: clock, expiresAt: clock + 1_000, timestampOffset: 11 });
    const forgedLease = store.allocateLease({
      jobId: untrackedJob.jobId,
      proposerEpoch: 1,
      minerId: OTHER_MINER,
      requestId: hash(3),
      nonceCount: 10,
      expiresAt: untrackedJob.expiresAt,
      now: clock,
    });
    assert.throws(() => coordinator.acceptSolution({
      jobId: untrackedJob.jobId,
      leaseId: forgedLease.leaseId,
      minerId: OTHER_MINER,
      nonce: 0,
      now: clock + 1,
    }), { code: "MINING_JOB_UNKNOWN" });
    assert.equal(coordinator.rewardBalance(OTHER_MINER), 0n);

    // Expired job proves no reward even with a valid nonce and matching lease.
    clock = job.expiresAt;
    assert.throws(() => coordinator.acceptSolution({
      jobId: job.jobId, leaseId: lease.leaseId, minerId: MINER, nonce: proof.nonce, now: clock + 1,
    }), { code: "MINING_JOB_EXPIRED" });
    assert.equal(coordinator.rewardBalance(MINER), 0n);

    // Fresh unexpired job and lease: valid proof earns exactly one reward.
    clock = 1_700_000_200_000;
    const paidJob = makeJob({ now: clock, expiresAt: clock + 1_000, timestampOffset: 12 });
    coordinator.issueJob(paidJob);
    const paidLease = coordinator.allocateLease({
      jobId: paidJob.jobId,
      minerId: MINER,
      requestId: hash(4),
    });
    const paidProof = solve(paidJob);
    const accepted = coordinator.acceptSolution({
      jobId: paidJob.jobId,
      leaseId: paidLease.leaseId,
      minerId: MINER,
      nonce: paidProof.nonce,
      now: clock + 500,
    });
    assert.equal(accepted.rewardCredited, true);
    assert.equal(accepted.rewardUnits, 9n);
    assert.equal(coordinator.rewardBalance(MINER), 9n);
    assert.equal(leaseSubmissionHash(paidJob.jobId, paidProof.nonce).length, 64);
    const retry = coordinator.acceptSolution({
      jobId: paidJob.jobId,
      leaseId: paidLease.leaseId,
      minerId: MINER,
      nonce: paidProof.nonce,
      now: clock + 600,
    });
    assert.equal(retry.rewardCredited, false);
    assert.equal(coordinator.rewardBalance(MINER), 9n);
    assert.equal(coordinator.rewardCredits().length, 1);

    store.close();
    store = new DurableMiningLeaseStore(f.path);
    const restarted = new MiningLeaseCoordinator({
      leaseStore: store,
      proposerEpoch: 1,
      leaseNonceCount: 10,
      rewardUnits: 9n,
      now: () => clock,
    });
    assert.equal(restarted.rewardBalance(MINER), 9n);
    const replay = restarted.acceptSolution({
      jobId: paidJob.jobId,
      leaseId: paidLease.leaseId,
      minerId: MINER,
      nonce: paidProof.nonce,
      now: clock + 700,
    });
    assert.equal(replay.rewardCredited, false);
    assert.equal(restarted.rewardBalance(MINER), 9n);
    assert.equal(store.listSubmissions().length, 1);
  } finally {
    try { store.close(); } catch { /* already closed */ }
    f.cleanup();
  }
});

test("lease ranges never overlap across a proposer epoch change for the same job", { skip: process.platform === "win32" }, () => {
  const f = tempStore();
  const store = new DurableMiningLeaseStore(f.path);
  const jobId = "c".repeat(64);
  try {
    const first = store.allocateLease({
      jobId,
      proposerEpoch: 3,
      minerId: MINER,
      requestId: hash(5),
      nonceCount: 8,
      expiresAt: 5_000,
      now: 1_000,
    });
    const firstAccepted = store.acceptSubmission({
      jobId,
      proposerEpoch: 3,
      leaseId: first.leaseId,
      minerId: MINER,
      nonce: first.nonceStart,
      hash: hash(50),
      response: { accepted: true },
      now: 1_100,
    });
    assert.deepEqual(firstAccepted, { accepted: true });
    const secondEpoch = store.allocateLease({
      jobId,
      proposerEpoch: 4,
      minerId: OTHER_MINER,
      requestId: hash(6),
      nonceCount: 8,
      expiresAt: 5_000,
      now: 1_200,
    });
    assert.equal(secondEpoch.nonceStart, first.nonceStart + first.nonceCount);
    assert.equal(secondEpoch.nonceStart >= 8, true);
  } finally {
    store.close();
    f.cleanup();
  }
});
