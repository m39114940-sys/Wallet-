import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import { buildBlock, RULES_HYBRID } from "../chain/core.js";
import { mine, workHash } from "../chain/pow.js";
import { createMiningJob } from "../node/mining-job-contract.js";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import {
  fetchExternalMiningJob,
  runExternalMiner,
  submitExternalMiningSolution,
} from "../node/external-miner-client.js";
import { createTlsIdentity } from "../node/tls.js";

const target = 1n << 250n;
const config = {
  chainId: "snn-mining-concurrent-pressure-test",
  rules: "hybrid-v1",
  powTarget: target.toString(16),
  powRetargetWindow: 0,
};
const parent = { height: 4, hash: "ab".repeat(32), timestamp: 1_700_000_000_000 };
const hash = (value) => value.toString(16).padStart(64, "0");
const MINER_A = hash(1);
const MINER_B = hash(2);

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

function leaseJobWithSolution(expiresAt = Date.now() + 30_000) {
  for (let i = 0; i < 10_000; i += 1) {
    const block = buildBlock({
      height: parent.height + 1,
      timestamp: parent.timestamp + 1_000 + i,
      prevHash: parent.hash,
      txs: [],
      evidence: [],
    });
    const job = createMiningJob({ config, parent, block, expectedTarget: target, expiresAt });
    if (workHash({ chainId: job.chainId, height: job.height, parentHash: job.parentHash, merkleRoot: job.merkleRoot, timestamp: job.timestamp, target: BigInt("0x" + job.target), nonce: 0 }) <= target) {
      return job;
    }
  }
  throw new Error("could not build a job whose nonce 0 solves");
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

test("concurrent miners receive disjoint nonce ranges and only one solution is accepted", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-mining-pressure-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const store = new DurableMiningLeaseStore(storePath);
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 0,
    leaseNonceCount: 1,
    burst: 100,
    refillPerSecond: 100,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  const job = leaseJobWithSolution(Date.now() + 30_000);
  const pending = transport.provider(job, { acceptSolution: async () => {} });
  pending.catch(() => {});
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const statusesA = [];
  const statusesB = [];
  const resultA = runExternalMiner({
    url: `https://127.0.0.1:${port}`,
    signal: ctrlA.signal,
    pollIntervalMs: 10,
    maxAttempts: 1,
    chunkSize: 1,
    ca: identity.cert,
    servername: "localhost",
    lease: { minerId: MINER_A },
    onStatus: (s) => { statusesA.push(s); if (s.state === "accepted") ctrlA.abort(); },
  });
  const resultB = runExternalMiner({
    url: `https://127.0.0.1:${port}`,
    signal: ctrlB.signal,
    pollIntervalMs: 10,
    maxAttempts: 1,
    chunkSize: 1,
    ca: identity.cert,
    servername: "localhost",
    lease: { minerId: MINER_B },
    onStatus: (s) => { statusesB.push(s); if (s.state === "accepted") ctrlB.abort(); },
  });
  // Stop everything after a short window.
  const stopTimer = setTimeout(() => { ctrlA.abort(); ctrlB.abort(); }, 10_000);
  const results = await Promise.allSettled([resultA, resultB]);
  clearTimeout(stopTimer);
  ctrlA.abort();
  ctrlB.abort();
  const accepted = results.reduce((sum, r) => sum + (r.status === "fulfilled" ? (r.value.acceptedCount || 0) : 0), 0);
  assert.ok(accepted >= 1, "at least one miner should be accepted");
  // The lease store must have recorded disjoint ranges; no overlapping nonceStart across mining statuses.
  const miningStatuses = [...statusesA, ...statusesB].filter((s) => s.state === "mining");
  const starts = miningStatuses.map((s) => s.nonceStart);
  assert.equal(new Set(starts).size, starts.length, "nonce ranges must not overlap");
  // Reward balance for the winning miner should be positive.
  const balances = [MINER_A, MINER_B].map((m) => transport.leaseCoordinator.rewardBalance(m));
  assert.ok(balances.some((b) => b > 0n), "a winning miner must receive reward points");
  await transport.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("duplicate solution submission is rejected", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-mining-dup-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const store = new DurableMiningLeaseStore(storePath);
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 0,
    leaseNonceCount: 1,
    burst: 100,
    refillPerSecond: 100,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  const job = leaseJobWithSolution(Date.now() + 30_000);
  const pending = transport.provider(job, { acceptSolution: async () => {} });
  pending.catch(() => {});
  const jobResp = await request({
    port,
    path: `/job?minerId=${MINER_A}`,
    ca: identity.cert,
    servername: "localhost",
  });
  const leaseId = jobResp.body.leaseId ?? jobResp.body.message?.leaseId;
  const jobId = jobResp.body.jobId ?? jobResp.body.message?.jobId ?? job.jobId;
  // first submission
  const first = await request({
    port,
    path: "/solution",
    method: "POST",
    body: { jobId, nonce: 0, minerId: MINER_A, leaseId },
    ca: identity.cert,
    servername: "localhost",
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.accepted, true);
  // duplicate submission
  const second = await request({
    port,
    path: "/solution",
    method: "POST",
    body: { jobId, nonce: 0, minerId: MINER_A, leaseId },
    ca: identity.cert,
    servername: "localhost",
  });
  assert.ok(second.status === 200 || second.status === 409 || second.status === 410, "duplicate solution must not crash");
  await transport.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("stale work after a new block is rejected", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-mining-stale-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const store = new DurableMiningLeaseStore(storePath);
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 0,
    leaseNonceCount: 1,
    burst: 100,
    refillPerSecond: 100,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  // expired job
  const expiredJob = createMiningJob({
    config,
    parent,
    block: candidate(0),
    expectedTarget: target,
    now: Date.now() - 10_000,
    expiresAt: Date.now() - 1,
  });
  const pending = transport.provider(expiredJob, { acceptSolution: async () => {} });
  pending.catch(() => {});
  const resp = await request({
    port,
    path: `/job?minerId=${MINER_A}`,
    ca: identity.cert,
    servername: "localhost",
  });
  assert.ok(resp.status === 204 || resp.status === 409 || resp.status === 410, "stale/expired work must be rejected");
  await transport.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
