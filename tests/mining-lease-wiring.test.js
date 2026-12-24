import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import { fileURLToPath } from "node:url";
import { buildBlock, RULES_HYBRID } from "../chain/core.js";
import { mine } from "../chain/pow.js";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";
import { MiningJobRegistry, createMiningJob } from "../node/mining-job-contract.js";
import { mineCandidateWithProvider } from "../node/external-mining-provider.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { createTlsIdentity } from "../node/tls.js";
import { LeaseMinerChainNode as ChainNode } from "../node/lease-miner-node.js";
import { initNetwork } from "../node/tools.js";
import { createAccount } from "../js/signing.js";

const CLI_CHILD = fileURLToPath(new URL("./fixtures/mining-lease-wiring-child.js", import.meta.url));
const target = 1n << 250n;
const config = {
  chainId: "snn-mining-lease-wiring-test",
  rules: "hybrid-v1",
  powTarget: target.toString(16),
  powRetargetWindow: 0,
};
const parent = { height: 4, hash: "ab".repeat(32), timestamp: 1_700_000_000_000 };
const MINER = "1".repeat(64);

function candidate() {
  return buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1_000,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
}

function fixedJob(expiresAt = Date.now() + 30_000) {
  const block = candidate();
  return createMiningJob({
    config,
    parent,
    block,
    expectedTarget: target,
    now: Math.min(Date.now(), expiresAt - 1),
    expiresAt,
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

function solve(job) {
  return mine({
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: BigInt("0x" + job.target),
  });
}

async function waitForFile(path, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("opt-in lease mode validates leases and replays the exact terminal response after restart", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-lease-wiring-"));
  const ledger = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  let store = new DurableMiningLeaseStore(ledger);
  let transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 7,
    leaseNonceCount: 1_000_000,
  });
  let server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const pending = mineCandidateWithProvider({
      provider: transport.provider,
      registry: new MiningJobRegistry(),
      config,
      parent,
      chain: [],
      block: candidate(),
      timeoutMs: 5_000,
    });
    let fetched;
    for (let i = 0; i < 40; i += 1) {
      fetched = await request({ port, path: `/job?minerId=${MINER}`, ca: identity.cert });
      if (fetched.status === 200) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.leaseId.length, 64);
    assert.equal(fetched.body.nonceStart, 0);
    assert.equal(fetched.body.nonceCount, 1_000_000);
    const reused = await request({ port, path: `/job?minerId=${MINER}`, ca: identity.cert });
    assert.equal(reused.status, 200);
    assert.equal(reused.body.leaseId, fetched.body.leaseId);
    assert.equal(reused.body.nonceStart, 0);
    const renewed = await request({ port, path: `/job?minerId=${MINER}&renew=1`, ca: identity.cert });
    assert.equal(renewed.status, 200);
    assert.notEqual(renewed.body.leaseId, fetched.body.leaseId);
    assert.equal(renewed.body.nonceStart, 1_000_000);

    const proof = solve(fetched.body);
    const body = {
      jobId: fetched.body.jobId,
      nonce: proof.nonce,
      minerId: MINER,
      leaseId: fetched.body.leaseId,
    };
    const legacy = await request({
      port,
      path: "/solution",
      method: "POST",
      body: { jobId: body.jobId, nonce: body.nonce },
      ca: identity.cert,
    });
    assert.equal(legacy.status, 400);
    assert.equal(legacy.body.code, "MINER_LEASE_REQUIRED");
    const wrongMiner = await request({
      port,
      path: "/solution",
      method: "POST",
      body: { ...body, minerId: "2".repeat(64) },
      ca: identity.cert,
    });
    assert.equal(wrongMiner.status, 409);
    assert.equal(wrongMiner.body.code, "MINER_LEASE_INVALID");
    const accepted = await request({ port, path: "/solution", method: "POST", body, ca: identity.cert });
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.body, { accepted: true, finalized: false, jobId: body.jobId });
    const completed = await pending;
    assert.equal(completed.work.nonce, proof.nonce);
    const retry = await request({ port, path: "/solution", method: "POST", body, ca: identity.cert });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body, accepted.body);
    const conflict = await request({
      port,
      path: "/solution",
      method: "POST",
      body: { ...body, nonce: body.nonce + 1 },
      ca: identity.cert,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "MINING_SUBMISSION_CONFLICT");

    await transport.close();
    store.close();
    store = new DurableMiningLeaseStore(ledger);
    assert.equal(store.getLease(fetched.body.leaseId).status, "accepted");
    transport = new ExternalMinerHttpsTransport({ tlsOptions: identity, leaseStore: store, proposerEpoch: 7 });
    server = transport.listen({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const restartedPort = server.address().port;
    const retryAfterRestart = await request({
      port: restartedPort,
      path: "/solution",
      method: "POST",
      body,
      ca: identity.cert,
    });
    assert.equal(retryAfterRestart.status, 200);
    assert.deepEqual(retryAfterRestart.body, accepted.body);
    const conflictAfterRestart = await request({
      port: restartedPort,
      path: "/solution",
      method: "POST",
      body: { ...body, nonce: body.nonce + 1 },
      ca: identity.cert,
    });
    assert.equal(conflictAfterRestart.status, 409);
    assert.equal(conflictAfterRestart.body.code, "MINING_SUBMISSION_CONFLICT");
  } finally {
    await transport.close();
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("abrupt proposer stop leaves a stale lock; operator recovery reuses and renews the durable lease", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-lease-crash-"));
  const ledger = join(dir, "leases.jsonl");
  const jobPath = join(dir, "job.json");
  const readyPath = join(dir, "ready.json");
  const job = fixedJob();
  writeFileSync(jobPath, JSON.stringify(job));
  const child = spawn(process.execPath, [CLI_CHILD, ledger, jobPath, readyPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let transport = null;
  let store = null;
  try {
    const ready = await waitForFile(readyPath);
    const before = await request({ port: ready.port, path: `/job?minerId=${MINER}`, ca: ready.cert });
    assert.equal(before.status, 200);
    assert.equal(before.body.nonceStart, 0);
    child.kill("SIGKILL");
    await once(child, "exit");
    assert.equal(existsSync(`${ledger}.lock`), true);
    assert.throws(() => new DurableMiningLeaseStore(ledger), /MINING_LEASE_STORE_LOCKED/);

    unlinkSync(`${ledger}.lock`);
    store = new DurableMiningLeaseStore(ledger);
    const restored = store.getLease(before.body.leaseId);
    assert.equal(restored.status, "active");
    assert.equal(restored.nonceStart, before.body.nonceStart);
    assert.equal(restored.nonceCount, before.body.nonceCount);

    const identity = createTlsIdentity("localhost");
    transport = new ExternalMinerHttpsTransport({
      tlsOptions: identity,
      leaseStore: store,
      proposerEpoch: 0,
      leaseNonceCount: before.body.nonceCount,
    });
    const server = transport.listen({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const port = server.address().port;
    void transport.provider(job, { acceptSolution: async () => {} }).catch(() => {});
    const reused = await request({ port, path: `/job?minerId=${MINER}`, ca: identity.cert });
    assert.equal(reused.status, 200);
    assert.equal(reused.body.leaseId, before.body.leaseId);
    assert.equal(reused.body.nonceStart, before.body.nonceStart);
    const renewed = await request({ port, path: `/job?minerId=${MINER}&renew=1`, ca: identity.cert });
    assert.equal(renewed.status, 200);
    assert.notEqual(renewed.body.leaseId, before.body.leaseId);
    assert.equal(renewed.body.nonceStart, before.body.nonceStart + before.body.nonceCount);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (transport) await transport.close();
    if (store) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second proposer with the same lease store path fails closed and holds no lease", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-lease-dual-"));
  const allocation = await createAccount();
  const { genesis } = await initNetwork(
    join(dir, "network"),
    "snn-lease-dual-proposer-test",
    [allocation.address],
    { count: 1, maxShareBps: 10_000, rules: RULES_HYBRID, powTarget: target.toString(16), powRetargetWindow: 0 },
  );
  const peerTls = createTlsIdentity("snn-validator-peer");
  const minerTls = createTlsIdentity("snn-external-miner");
  const ledger = join(dir, "leases.jsonl");
  const first = new ChainNode({ dataDir: join(dir, "first"), genesis, tlsIdentity: peerTls });
  const second = new ChainNode({ dataDir: join(dir, "second"), genesis, tlsIdentity: peerTls });
  try {
    await first.init();
    await second.init();
    const server = first.listenExternalMiners({
      tlsOptions: minerTls,
      port: 0,
      host: "127.0.0.1",
      leaseStorePath: ledger,
    });
    await once(server, "listening");
    assert.equal(first.miningJobRegistry.submissionStore, null);
    assert.throws(() => second.listenExternalMiners({
      tlsOptions: minerTls,
      port: 0,
      host: "127.0.0.1",
      leaseStorePath: ledger,
    }), /MINING_LEASE_STORE_LOCKED/);
    assert.equal(second.externalMinerTransport, null);
    assert.equal(second.miningLeaseStore, null);

    const job = fixedJob();
    void first.externalMinerTransport.provider(job, { acceptSolution: async () => {} }).catch(() => {});
    const lease = await request({
      port: server.address().port,
      path: `/job?minerId=${MINER}`,
      ca: minerTls.cert,
      servername: "snn-external-miner",
    });
    assert.equal(lease.status, 200);
    assert.equal(lease.body.nonceStart, 0);
    assert.equal(lease.body.leaseId.length, 64);

    await first.close();
    await second.close();
    const reopened = new DurableMiningLeaseStore(ledger);
    assert.equal(reopened.getLease(lease.body.leaseId).status, "active");
    reopened.close();
  } finally {
    if (!first.closed) await first.close();
    if (!second.closed) await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed lease allocation commit leaves no lease record and the next range starts at zero", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-lease-fail-alloc-"));
  const ledger = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  let store = new DurableMiningLeaseStore(ledger);
  let transport = new ExternalMinerHttpsTransport({ tlsOptions: identity, leaseStore: store });
  let server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const fs = createRequire(import.meta.url)("node:fs");
  const originalWrite = fs.writeSync;
  try {
    const job = fixedJob();
    void transport.provider(job, { acceptSolution: async () => {} }).catch(() => {});
    fs.writeSync = () => { throw new Error("simulated write failure"); };
    syncBuiltinESMExports();
    let failed;
    try {
      failed = await request({ port: server.address().port, path: `/job?minerId=${MINER}`, ca: identity.cert });
    } finally {
      fs.writeSync = originalWrite;
      syncBuiltinESMExports();
    }
    assert.equal(failed.status, 503);
    assert.equal(failed.body.code, "MINER_LEASE_STORE_ERROR");
    await transport.close();
    store.close();
    store = new DurableMiningLeaseStore(ledger);
    assert.equal(store.size, 0);
    transport = new ExternalMinerHttpsTransport({ tlsOptions: identity, leaseStore: store });
    server = transport.listen({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    void transport.provider(job, { acceptSolution: async () => {} }).catch(() => {});
    const next = await request({ port: server.address().port, path: `/job?minerId=${MINER}`, ca: identity.cert });
    assert.equal(next.status, 200);
    assert.equal(next.body.nonceStart, 0);
    assert.equal(store.size, 1);
  } finally {
    fs.writeSync = originalWrite;
    syncBuiltinESMExports();
    await transport.close();
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed submission commit leaves the lease active with no accepted terminal response", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-lease-fail-submit-"));
  const ledger = join(dir, "leases.jsonl");
  const identity = createTlsIdentity("localhost");
  let store = new DurableMiningLeaseStore(ledger);
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity, leaseStore: store });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  const fs = createRequire(import.meta.url)("node:fs");
  const originalWrite = fs.writeSync;
  try {
    const job = fixedJob();
    let acceptanceCalls = 0;
    const pending = transport.provider(job, {
      acceptSolution: async () => { acceptanceCalls += 1; },
    });
    const rejected = assert.rejects(pending, { code: "MINER_DURABLE_ACCEPTANCE_FAILED" });
    const fetched = await request({ port, path: `/job?minerId=${MINER}`, ca: identity.cert });
    assert.equal(fetched.status, 200);
    const proof = solve(fetched.body);
    const body = {
      jobId: fetched.body.jobId,
      nonce: proof.nonce,
      minerId: MINER,
      leaseId: fetched.body.leaseId,
    };
    fs.writeSync = () => { throw new Error("simulated write failure"); };
    syncBuiltinESMExports();
    let failed;
    try {
      failed = await request({ port, path: "/solution", method: "POST", body, ca: identity.cert });
    } finally {
      fs.writeSync = originalWrite;
      syncBuiltinESMExports();
    }
    assert.equal(failed.status, 503);
    assert.equal(failed.body.code, "MINER_LEASE_STORE_ERROR");
    assert.equal(acceptanceCalls, 1);
    await rejected;
    await transport.close();
    store.close();
    const reopened = new DurableMiningLeaseStore(ledger);
    assert.equal(reopened.size, 1);
    assert.equal(reopened.getLease(fetched.body.leaseId).status, "active");
    reopened.close();
    store = null;
  } finally {
    fs.writeSync = originalWrite;
    syncBuiltinESMExports();
    await transport.close();
    if (store) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
