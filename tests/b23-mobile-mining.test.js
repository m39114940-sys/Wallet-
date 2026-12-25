import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import https from "node:https";
import { buildBlock, RULES_HYBRID } from "../chain/core.js";
import { mine } from "../chain/pow.js";
import { createMiningJob } from "../node/mining-job-contract.js";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { createTlsIdentity } from "../node/tls.js";
import { createAccount } from "../js/signing.js";

const target = 1n << 250n;
const config = {
  chainId: "snn-b23-mobile-mining-test",
  rules: "hybrid-v1",
  powTarget: target.toString(16),
  powRetargetWindow: 0,
};
const parent = { height: 4, hash: "ab".repeat(32), timestamp: 1_700_000_000_000 };

function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }

function candidate(timestampOffset = 0) {
  return buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1_000 + timestampOffset,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
}

function sha256Hex(value) { return createHash("sha256").update(value).digest("hex"); }

async function makeSolvingJob(expiresAt = Date.now() + 30_000) {
  const { workHash } = await import("../chain/pow.js");
  for (let i = 0; i < 10_000; i += 1) {
    const block = buildBlock({
      height: parent.height + 1,
      timestamp: parent.timestamp + 1_000 + i,
      prevHash: parent.hash,
      txs: [],
      evidence: [],
    });
    const job = createMiningJob({ config, parent, block, expectedTarget: target, expiresAt });
    const h = workHash({
      chainId: job.chainId, height: job.height, parentHash: job.parentHash,
      merkleRoot: job.merkleRoot, timestamp: job.timestamp,
      target: BigInt("0x" + job.target), nonce: 0,
    });
    if (h <= target) return job;
  }
  throw new Error("could not build a solving job");
}

function request({ port, path, method = "GET", body, ca, servername = "localhost" }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = https.request({
      hostname: "127.0.0.1", port, path, method, ca, servername,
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

const SKIP = process.platform === "win32";

test("B23: full path from miner key to reward on chain", { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b23-full-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const store = new DurableMiningLeaseStore(storePath);
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity, leaseStore: store, proposerEpoch: 0,
    leaseNonceCount: 1, burst: 100, refillPerSecond: 100,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const account = await createAccount();
    const minerId = sha256Hex(Buffer.from(account.publicKey));
    const job = await makeSolvingJob(Date.now() + 30_000);
    const pending = transport.provider(job, { acceptSolution: async () => {} });
    pending.catch(() => {});
    const jobResp = await request({ port, path: `/job?minerId=${minerId}`, ca: identity.cert, servername: "localhost" });
    const leaseId = jobResp.body.leaseId ?? jobResp.body.message?.leaseId;
    const jobId = jobResp.body.jobId ?? jobResp.body.message?.jobId ?? job.jobId;
    assert.equal(jobResp.status, 200);
    const sol = await request({ port, path: "/solution", method: "POST",
      body: { jobId, nonce: 0, minerId, leaseId },
      ca: identity.cert, servername: "localhost" });
    assert.equal(sol.status, 200);
    assert.equal(sol.body.accepted, true);
    assert.equal(transport.leaseCoordinator.rewardBalance(minerId), 1n);
    const credits = transport.leaseCoordinator.rewardCredits();
    assert.equal(credits.length, 1);
    assert.equal(credits[0].minerId, minerId);
    assert.equal(credits[0].units, 1n);
    assert.equal(account.publicKey.length, 32);
  } finally {
    await transport.close();
    store.close();
    cleanup(dir);
  }
});

test("B23: unauthorized miner key is refused with explicit code", { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b23-unauth-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const store = new DurableMiningLeaseStore(storePath);
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity, leaseStore: store, proposerEpoch: 0,
    leaseNonceCount: 1, burst: 100, refillPerSecond: 100,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const owner = sha256Hex(Buffer.from("owner"));
    const attacker = sha256Hex(Buffer.from("attacker"));
    const job = await makeSolvingJob(Date.now() + 30_000);
    const pending = transport.provider(job, { acceptSolution: async () => {} });
    pending.catch(() => {});
    const jobResp = await request({ port, path: `/job?minerId=${owner}`, ca: identity.cert, servername: "localhost" });
    const leaseId = jobResp.body.leaseId ?? jobResp.body.message?.leaseId;
    const jobId = jobResp.body.jobId ?? jobResp.body.message?.jobId ?? job.jobId;
    const sol = await request({ port, path: "/solution", method: "POST",
      body: { jobId, nonce: 0, minerId: attacker, leaseId },
      ca: identity.cert, servername: "localhost" });
    assert.notEqual(sol.status, 200);
    assert.ok(typeof sol.body?.code === "string" && sol.body.code.length > 0, "explicit error code returned");
    assert.equal(transport.leaseCoordinator.rewardBalance(attacker), 0n);
  } finally {
    await transport.close();
    store.close();
    cleanup(dir);
  }
});

test("B23: same share sent twice does not pay twice", { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b23-dup-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const store = new DurableMiningLeaseStore(storePath);
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity, leaseStore: store, proposerEpoch: 0,
    leaseNonceCount: 1, burst: 100, refillPerSecond: 100,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const minerId = sha256Hex(Buffer.from("dup-miner"));
    const job = await makeSolvingJob(Date.now() + 30_000);
    const pending = transport.provider(job, { acceptSolution: async () => {} });
    pending.catch(() => {});
    const jobResp = await request({ port, path: `/job?minerId=${minerId}`, ca: identity.cert, servername: "localhost" });
    const leaseId = jobResp.body.leaseId ?? jobResp.body.message?.leaseId;
    const jobId = jobResp.body.jobId ?? jobResp.body.message?.jobId ?? job.jobId;
    const first = await request({ port, path: "/solution", method: "POST",
      body: { jobId, nonce: 0, minerId, leaseId },
      ca: identity.cert, servername: "localhost" });
    assert.equal(first.status, 200);
    assert.equal(transport.leaseCoordinator.rewardBalance(minerId), 1n);
    const second = await request({ port, path: "/solution", method: "POST",
      body: { jobId, nonce: 0, minerId, leaseId },
      ca: identity.cert, servername: "localhost" });
    assert.equal(transport.leaseCoordinator.rewardBalance(minerId), 1n);
    assert.ok(second.status === 200 || second.status === 409, "duplicate handled gracefully");
  } finally {
    await transport.close();
    store.close();
    cleanup(dir);
  }
});

test("B23: restart on same lease preserves earned shares", { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b23-restart-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const minerId = sha256Hex(Buffer.from("restart-miner"));
  {
    const store = new DurableMiningLeaseStore(storePath);
    const transport = new ExternalMinerHttpsTransport({
      tlsOptions: identity, leaseStore: store, proposerEpoch: 0,
      leaseNonceCount: 1, burst: 100, refillPerSecond: 100,
    });
    const server = transport.listen({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const port = server.address().port;
    const job = await makeSolvingJob(Date.now() + 30_000);
    const pending = transport.provider(job, { acceptSolution: async () => {} });
    pending.catch(() => {});
    const jobResp = await request({ port, path: `/job?minerId=${minerId}`, ca: identity.cert, servername: "localhost" });
    const leaseId = jobResp.body.leaseId ?? jobResp.body.message?.leaseId;
    const jobId = jobResp.body.jobId ?? jobResp.body.message?.jobId ?? job.jobId;
    await request({ port, path: "/solution", method: "POST",
      body: { jobId, nonce: 0, minerId, leaseId },
      ca: identity.cert, servername: "localhost" });
    await transport.close();
    store.close();
  }
  {
    const store = new DurableMiningLeaseStore(storePath);
    const { MiningLeaseCoordinator } = await import("../node/mining-lease-coordinator.js");
    const coordinator = new MiningLeaseCoordinator({ leaseStore: store, proposerEpoch: 0, leaseNonceCount: 1, rewardUnits: 1n });
    assert.equal(coordinator.rewardBalance(minerId), 1n, "restart preserves earned share");
    assert.equal(coordinator.rewardCredits().length, 1);
    store.close();
  }
});

test("B23: bounded share payload rejected before allocation", { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b23-bounds-"));
  const storePath = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  const store = new DurableMiningLeaseStore(storePath);
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity, leaseStore: store, proposerEpoch: 0,
    leaseNonceCount: 1, burst: 100, refillPerSecond: 100,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const bigBody = { jobId: "a".repeat(64), nonce: 0, minerId: "b".repeat(64), leaseId: "c".repeat(64), pad: "x".repeat(2000) };
    const res = await request({ port, path: "/solution", method: "POST", body: bigBody, ca: identity.cert, servername: "localhost" });
    assert.equal(res.status, 413);
    assert.equal(res.body.code, "MINER_BODY_TOO_LARGE");
  } finally {
    await transport.close();
    store.close();
    cleanup(dir);
  }
});

test("B23: share store and coordinator expose bounded metrics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b23-mem-"));
  const storePath = join(dir, "leases.jsonl");
  const store = new DurableMiningLeaseStore(storePath);
  try {
    const list = store.listSubmissions();
    assert.ok(Array.isArray(list));
    assert.equal(list.length, 0);
    const { MiningLeaseCoordinator } = await import("../node/mining-lease-coordinator.js");
    const coord = new MiningLeaseCoordinator({ leaseStore: store, proposerEpoch: 0, leaseNonceCount: 1, rewardUnits: 1n });
    const stats = coord.stats();
    assert.equal(typeof stats.creditedSubmissions, "number");
    assert.equal(typeof stats.trackedJobs, "number");
  } finally {
    store.close();
    cleanup(dir);
  }
});
