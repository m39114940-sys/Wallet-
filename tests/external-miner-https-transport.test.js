import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBlock, RULES_HYBRID } from "../chain/core.js";
import { mine, workHash } from "../chain/pow.js";
import { createMiningJob, MiningJobRegistry } from "../node/mining-job-contract.js";
import { mineCandidateWithProvider } from "../node/external-mining-provider.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { DurableMiningLeaseStore } from "../node/mining-lease-store.js";
import {
  fetchExternalMiningJob,
  runExternalMiner,
  submitExternalMiningSolution,
} from "../node/external-miner-client.js";
import { createTlsIdentity } from "../node/tls.js";
import { ChainNode } from "../node/node.js";
import { initNetwork } from "../node/tools.js";
import { createAccount } from "../js/signing.js";

const target = 1n << 250n;
const config = {
  chainId: "snn-public-miner-transport-test",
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
      res.on("data", chunk => chunks.push(chunk));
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


test("ChainNode explicitly manages a dedicated external-miner listener and closes it before releasing storage", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-node-managed-miner-"));
  const allocation = await createAccount();
  const { genesis } = await initNetwork(
    join(dir, "network"),
    "snn-node-managed-miner-test",
    [allocation.address],
    { count: 1, maxShareBps: 10_000, rules: RULES_HYBRID, powTarget: target.toString(16), powRetargetWindow: 0 },
  );
  const peerTls = createTlsIdentity("snn-validator-peer");
  const minerTls = createTlsIdentity("snn-external-miner");
  const node = new ChainNode({ dataDir: join(dir, "node"), genesis, tlsIdentity: peerTls });
  try {
    assert.throws(
      () => node.listenExternalMiners({ tlsOptions: minerTls, port: 0 }),
      /initialized, running node/,
    );
    await node.init();
    assert.throws(
      () => node.listenExternalMiners({ tlsOptions: peerTls, port: 0 }),
      /dedicated TLS credentials/,
    );
    const server = node.listenExternalMiners({
      tlsOptions: minerTls,
      port: 0,
      host: "127.0.0.1",
      burst: 5,
      refillPerSecond: 2,
    });
    await once(server, "listening");
    assert.equal(typeof node.externalMiningProvider, "function");
    assert.equal(node.externalMinerTransport.address().port, server.address().port);
    assert.equal((await request({
      port: server.address().port,
      path: "/job",
      ca: minerTls.cert,
      servername: "snn-external-miner",
    })).status, 204);
    await node.close();
    assert.equal(node.externalMinerTransport, null);
    assert.equal(node.externalMiningProvider, null);
    assert.equal(server.listening, false);
  } finally {
    if (!node.closed) await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone HTTPS miners fetch a bounded job and submit only a verified nonce", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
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
    for (let i = 0; i < 20; i += 1) {
      fetched = await request({ port, path: "/job", ca: identity.cert });
      if (fetched.status === 200) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(fetched.status, 200);
    assert.equal(Object.isFrozen(fetched.body), false); // JSON is a transport copy, not trusted state
    assert.equal(fetched.body.chainId, config.chainId);
    assert.equal(fetched.body.target, target.toString(16));

    const jobTarget = BigInt("0x" + fetched.body.target);
    let invalidNonce = 0;
    const header = {
      chainId: fetched.body.chainId,
      height: fetched.body.height,
      parentHash: fetched.body.parentHash,
      merkleRoot: fetched.body.merkleRoot,
      timestamp: fetched.body.timestamp,
      target: jobTarget,
    };
    while (workHash({ ...header, nonce: invalidNonce }) <= jobTarget) invalidNonce += 1;
    const invalid = await request({
      port,
      path: "/solution",
      method: "POST",
      body: { jobId: fetched.body.jobId, nonce: invalidNonce },
      ca: identity.cert,
    });
    assert.equal(invalid.status, 400);

    const proof = solve(fetched.body);
    const accepted = await request({
      port,
      path: "/solution",
      method: "POST",
      body: { jobId: fetched.body.jobId, nonce: proof.nonce },
      ca: identity.cert,
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.accepted, true);
    assert.equal(accepted.body.finalized, false);

    const completed = await pending;
    assert.equal(completed.work.nonce, proof.nonce);
    assert.equal(completed.prevHash, parent.hash);
    assert.equal(completed.merkleRoot, fetched.body.merkleRoot);
  } finally {
    await transport.close();
  }
});


test("miner success acknowledgement waits for durable local replay acceptance", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const registry = {
    register() {},
    accept() {
      const error = new Error("replay journal is full");
      error.code = "MINING_STORE_FULL";
      throw error;
    },
  };
  const pending = mineCandidateWithProvider({
    provider: transport.provider,
    registry,
    config,
    parent,
    chain: [],
    block: candidate(),
    timeoutMs: 5_000,
  });
  const rejected = assert.rejects(pending, { code: "MINER_DURABLE_ACCEPTANCE_FAILED" });
  try {
    let fetched;
    for (let i = 0; i < 20; i += 1) {
      fetched = await request({ port: server.address().port, path: "/job", ca: identity.cert });
      if (fetched.status === 200) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const proof = solve(fetched.body);
    const response = await request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body: { jobId: fetched.body.jobId, nonce: proof.nonce },
      ca: identity.cert,
    });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, "MINING_STORE_FULL");
    await rejected;
    assert.equal(transport.active, null);
  } finally {
    await transport.close();
  }
});


test("concurrent duplicate submissions cannot cancel an in-flight durable acceptance", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  let release;
  let enteredResolve;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  const block = candidate();
  const job = {
    version: 1,
    chainId: config.chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target: target.toString(16),
    issuedAt: Date.now(),
    expiresAt: Date.now() + 5_000,
    jobId: "ef".repeat(32),
  };
  const pending = transport.provider(job, {
    acceptSolution: async () => {
      enteredResolve();
      await gate;
    },
  });
  try {
    const proof = solve(job);
    const first = request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body: { jobId: job.jobId, nonce: proof.nonce },
      ca: identity.cert,
    });
    await entered;
    const duplicate = await request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body: { jobId: job.jobId, nonce: proof.nonce },
      ca: identity.cert,
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, "MINER_SUBMISSION_IN_PROGRESS");
    release();
    const accepted = await first;
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.accepted, true);
    assert.deepEqual(await pending, { nonce: proof.nonce });
  } finally {
    release();
    await transport.close();
  }
});

test("transport rejects extra submission fields and stale job IDs", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const response = await request({
      port,
      path: "/solution",
      method: "POST",
      body: { jobId: "00".repeat(32), nonce: 1, block: {} },
      ca: identity.cert,
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, "MINER_BAD_SUBMISSION");
    const missing = await request({ port, path: "/job", ca: identity.cert });
    assert.equal(missing.status, 204);
  } finally {
    await transport.close();
  }
});

test("transport requires dedicated TLS credentials and closes active work on shutdown", { skip: process.platform === "win32" }, async () => {
  assert.throws(() => new ExternalMinerHttpsTransport(), { code: "MINER_TLS_REQUIRED" });
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: createTlsIdentity("snn-miner-transport-close") });
  const controller = new AbortController();
  const pending = transport.provider({
    version: 1,
    chainId: config.chainId,
    height: 5,
    parentHash: parent.hash,
    merkleRoot: "cd".repeat(32),
    timestamp: parent.timestamp + 1,
    target: target.toString(16),
    issuedAt: Date.now(),
    expiresAt: Date.now() + 5_000,
    jobId: "ef".repeat(32),
  }, { signal: controller.signal });
  await transport.close();
  await assert.rejects(pending, { code: "MINER_TRANSPORT_CLOSED" });
});

test("reference miner client completes a real HTTPS job with normal certificate verification", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  const controller = new AbortController();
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
    const minerResult = await runExternalMiner({
      url: `https://127.0.0.1:${port}`,
      signal: controller.signal,
      pollIntervalMs: 10,
      maxAttempts: 1_000,
      chunkSize: 128,
      workerId: 3,
      workerCount: 4,
      ca: identity.cert,
      servername: "localhost",
      onStatus: (status) => {
        if (status.state === "accepted") controller.abort();
      },
    });
    assert.equal(minerResult.acceptedCount, 1);
    assert.equal(minerResult.aborted, true);
    const completed = await pending;
    assert.equal(completed.work.nonce >= 0, true);
    assert.equal(completed.work.nonce % 4, 3);
    assert.equal(completed.prevHash, parent.hash);
  } finally {
    controller.abort();
    await transport.close();
  }
});

test("transport bounds oversized bodies, request rates, and connection configuration", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  assert.throws(
    () => new ExternalMinerHttpsTransport({ tlsOptions: identity, maxConnections: 100_001 }),
    { code: "MINER_LIMIT_CONFIG_INVALID" },
  );

  const bodyTransport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const bodyServer = bodyTransport.listen({ port: 0, host: "127.0.0.1" });
  await once(bodyServer, "listening");
  try {
    const tooLarge = await request({
      port: bodyServer.address().port,
      path: "/solution",
      method: "POST",
      body: { jobId: "00".repeat(32), nonce: 1, padding: "x".repeat(2_000) },
      ca: identity.cert,
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.code, "MINER_BODY_TOO_LARGE");
  } finally {
    await bodyTransport.close();
  }

  const rateTransport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    burst: 1,
    refillPerSecond: 1,
  });
  const rateServer = rateTransport.listen({ port: 0, host: "127.0.0.1" });
  await once(rateServer, "listening");
  try {
    const port = rateServer.address().port;
    assert.equal((await request({ port, path: "/job", ca: identity.cert })).status, 204);
    const limited = await request({ port, path: "/job", ca: identity.cert });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "RATE_LIMITED");
  } finally {
    await rateTransport.close();
  }
});


test("expired matching submissions reject provider work with the typed expiry error", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const pending = transport.provider({
    version: 1,
    chainId: config.chainId,
    height: 5,
    parentHash: parent.hash,
    merkleRoot: "cd".repeat(32),
    timestamp: parent.timestamp + 1,
    target: target.toString(16),
    issuedAt: Date.now() - 5_000,
    expiresAt: Date.now() - 1,
    jobId: "ef".repeat(32),
  });
  const rejected = assert.rejects(pending, { code: "MINER_JOB_EXPIRED" });
  try {
    const response = await request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body: { jobId: "ef".repeat(32), nonce: 1 },
      ca: identity.cert,
    });
    assert.equal(response.status, 410);
    assert.equal(response.body.code, "JOB_EXPIRED");
    await rejected;
  } finally {
    await transport.close();
  }
});


function leaseJobWithInitialRangeMiss(expiresAt) {
  for (let i = 0; i < 10_000; i += 1) {
    const block = buildBlock({
      height: parent.height + 1,
      timestamp: parent.timestamp + 1_000 + i,
      prevHash: parent.hash,
      txs: [],
      evidence: [],
    });
    const header = {
      chainId: config.chainId,
      height: block.height,
      parentHash: block.prevHash,
      merkleRoot: block.merkleRoot,
      timestamp: block.timestamp,
      target,
    };
    if (workHash({ ...header, nonce: 0 }) > target && workHash({ ...header, nonce: 1 }) <= target) {
      return createMiningJob({ config, parent, block, expectedTarget: target, expiresAt });
    }
  }
  throw new Error("could not build a lease job with a range miss on nonce 0");
}

test("reference miner client acquires a lease, renews its nonce range, and submits a leased solution over HTTPS", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-miner-client-lease-"));
  const store = new DurableMiningLeaseStore(join(dir, "leases.jsonl"));
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 0,
    leaseNonceCount: 1,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  const controller = new AbortController();
  try {
    const job = leaseJobWithInitialRangeMiss(Date.now() + 30_000);
    const pending = transport.provider(job, { acceptSolution: async () => {} });
    const statuses = [];
    const result = await runExternalMiner({
      url: `https://127.0.0.1:${port}`,
      signal: controller.signal,
      pollIntervalMs: 10,
      maxAttempts: 1,
      chunkSize: 1,
      ca: identity.cert,
      servername: "localhost",
      lease: { minerId: MINER },
      onStatus: (status) => {
        statuses.push(status);
        if (status.state === "accepted") controller.abort();
      },
    });
    assert.equal(result.acceptedCount, 1);
    assert.equal(result.aborted, true);
    const completed = await pending;
    assert.equal(completed.nonce, 1);
    const mining = statuses.filter((status) => status.state === "mining");
    assert.equal(mining.length, 2);
    assert.equal(mining[0].nonceStart, 0);
    assert.equal(mining[0].nonceCount, 1);
    assert.equal(mining[1].nonceStart, 1);
    assert.notEqual(mining[0].leaseId, mining[1].leaseId);
    const initial = store.getLease(mining[0].leaseId);
    const renewed = store.getLease(mining[1].leaseId);
    assert.equal(initial.status, "active");
    assert.equal(renewed.status, "accepted");
    assert.equal(renewed.nonceStart, 1);
    assert.equal(store.size, 3);
  } finally {
    controller.abort();
    await transport.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lease expiry rejection fails closed over HTTPS without accepting work", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-miner-client-expiry-"));
  const store = new DurableMiningLeaseStore(join(dir, "leases.jsonl"));
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 0,
    leaseNonceCount: 1_000_000,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  let acceptCalls = 0;
  try {
    const job = createMiningJob({
      config,
      parent,
      block: candidate(),
      expectedTarget: target,
      expiresAt: Date.now() + 2_000,
    });
    const pending = transport.provider(job, { acceptSolution: async () => { acceptCalls += 1; } });
    pending.catch(() => {});
    const url = `https://127.0.0.1:${port}`;
    const leased = await fetchExternalMiningJob(url, {
      ca: identity.cert,
      servername: "localhost",
      lease: { minerId: MINER },
    });
    assert.equal(leased.jobId, job.jobId);
    const realNow = Date.now;
    Date.now = () => realNow() + 60_000;
    try {
      await assert.rejects(
        submitExternalMiningSolution(url, job.jobId, 0, {
          ca: identity.cert,
          servername: "localhost",
          lease: { minerId: MINER, leaseId: leased.leaseId },
        }),
        (error) => error.code === "MINER_LEASE_EXPIRED" && error.status === 410 &&
          error.serverCode === "MINING_LEASE_EXPIRED",
      );
    } finally {
      Date.now = realNow;
    }
    assert.equal(acceptCalls, 0);
  } finally {
    await transport.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reference client surfaces a lost lease from the real HTTPS transport", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-miner-client-lost-"));
  const store = new DurableMiningLeaseStore(join(dir, "leases.jsonl"));
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    leaseStore: store,
    proposerEpoch: 0,
    leaseNonceCount: 1_000_000,
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const job = createMiningJob({
      config,
      parent,
      block: candidate(),
      expectedTarget: target,
      expiresAt: Date.now() + 30_000,
    });
    const pending = transport.provider(job, { acceptSolution: async () => {} });
    pending.catch(() => {});
    const url = `https://127.0.0.1:${port}`;
    const leased = await fetchExternalMiningJob(url, {
      ca: identity.cert,
      servername: "localhost",
      lease: { minerId: MINER },
    });
    await assert.rejects(
      submitExternalMiningSolution(url, job.jobId, 0, {
        ca: identity.cert,
        servername: "localhost",
        lease: { minerId: "2".repeat(64), leaseId: leased.leaseId },
      }),
      (error) => error.code === "MINER_LEASE_LOST" && error.status === 409 &&
        error.serverCode === "MINER_LEASE_INVALID",
    );
  } finally {
    await transport.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("leased miner surfaces a lost lease and never retries the solution as a plain submission", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const easyTarget = (1n << 256n) - 1n;
  const job = createMiningJob({
    config,
    parent,
    block: candidate(),
    expectedTarget: easyTarget,
    expiresAt: Date.now() + 30_000,
  });
  const leaseId = "a".repeat(64);
  const posts = [];
  const server = https.createServer({ key: identity.key, cert: identity.cert }, async (req, res) => {
    const url = new URL(req.url, "https://localhost");
    if (req.method === "GET" && url.pathname === "/job") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...job, leaseId, nonceStart: 0, nonceCount: 10 }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/solution") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "solution is outside the assigned miner lease", code: "MINER_LEASE_INVALID" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "NOT_FOUND" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  try {
    await assert.rejects(
      runExternalMiner({
        url: `https://127.0.0.1:${port}`,
        pollIntervalMs: 10,
        maxAttempts: 10,
        chunkSize: 10,
        ca: identity.cert,
        servername: "localhost",
        lease: { minerId: MINER },
      }),
      (error) => error.code === "MINER_LEASE_LOST" && error.status === 409 &&
        error.serverCode === "MINER_LEASE_INVALID",
    );
    assert.equal(posts.length, 1);
    assert.deepEqual(Object.keys(posts[0]).sort(), ["jobId", "leaseId", "minerId", "nonce"]);
    assert.equal(posts[0].minerId, MINER);
    assert.equal(posts[0].leaseId, leaseId);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("transport rejects malformed request targets without escaping the handler", { skip: process.platform === "win32" }, async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const response = { status: null, headers: null, body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
  const request = {
    method: "GET",
    url: "http://[",
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {},
  };
  await transport.handler(request, response);
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(response.body).code, "MINER_BAD_REQUEST_TARGET");
  assert.equal(transport.active, null);
  await transport.close();
});


test("two independent HTTPS miner workers search disjoint lanes and only one local solution is accepted", async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const controller = new AbortController();
  const acceptedBy = [];
  const pending = mineCandidateWithProvider({
    provider: transport.provider,
    registry: new MiningJobRegistry(),
    config,
    parent,
    chain: [],
    block: candidate(),
    timeoutMs: 5_000,
  });
  try {
    const workers = [0, 1].map((workerId) => runExternalMiner({
      url: `https://127.0.0.1:${server.address().port}`,
      signal: controller.signal,
      pollIntervalMs: 10,
      maxAttempts: 10_000,
      chunkSize: 64,
      workerId,
      workerCount: 2,
      ca: identity.cert,
      servername: "localhost",
      onStatus: (status) => {
        if (status.state === "accepted") {
          acceptedBy.push({ workerId, nonce: status.nonce });
          controller.abort();
        }
      },
    }));
    const results = await Promise.all(workers);
    assert.equal(results.reduce((sum, result) => sum + result.acceptedCount, 0), 1);
    assert.equal(acceptedBy.length, 1);
    assert.equal(acceptedBy[0].nonce % 2, acceptedBy[0].workerId);
    const completed = await pending;
    assert.equal(completed.work.nonce, acceptedBy[0].nonce);
    assert.equal(completed.prevHash, parent.hash);
  } finally {
    controller.abort();
    await transport.close();
  }
});
