import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBlock, RULES_HYBRID } from "../chain/core.js";
import { mine, workHash } from "../chain/pow.js";
import { MiningJobRegistry } from "../node/mining-job-contract.js";
import { mineCandidateWithProvider } from "../node/external-mining-provider.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { createFileMinerCheckpointStore, detectExternalMinerProfile, runExternalMiner } from "../node/external-miner-client.js";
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

function candidate() {
  return buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1_000,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
}

function requestText({ port, path, ca, servername = "localhost" }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "127.0.0.1",
      port,
      path,
      method: "GET",
      ca,
      servername,
      rejectUnauthorized: true,
    }, (res) => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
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


test("ChainNode explicitly manages a dedicated external-miner listener and closes it before releasing storage", async () => {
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

test("standalone HTTPS miners fetch a bounded job and submit only a verified nonce", async () => {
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

    const duplicate = await request({
      port,
      path: "/solution",
      method: "POST",
      body: { jobId: fetched.body.jobId, nonce: proof.nonce },
      ca: identity.cert,
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    const status = await request({
      port,
      path: `/solution-status?jobId=${fetched.body.jobId}`,
      ca: identity.cert,
    });
    assert.equal(status.status, 200);
    assert.equal(status.body.status, "accepted");
    assert.equal(status.body.nonce, proof.nonce);

    const completed = await pending;
    assert.equal(completed.work.nonce, proof.nonce);
    assert.equal(completed.prevHash, parent.hash);
    assert.equal(completed.merkleRoot, fetched.body.merkleRoot);
  } finally {
    await transport.close();
  }
});


test("miner success acknowledgement waits for durable local replay acceptance", async () => {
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


test("concurrent duplicate submissions cannot cancel an in-flight durable acceptance", async () => {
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

test("transport rejects extra submission fields and stale job IDs", async () => {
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

test("transport requires dedicated TLS credentials and closes active work on shutdown", async () => {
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
    expiresAt: Date.now() + 5_000,
    jobId: "ef".repeat(32),
  }, { signal: controller.signal });
  await transport.close();
  await assert.rejects(pending, { code: "MINER_TRANSPORT_CLOSED" });
});

test("reference miner client completes a real HTTPS job with normal certificate verification", async () => {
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
    assert.equal(completed.prevHash, parent.hash);
  } finally {
    controller.abort();
    await transport.close();
  }
});

test("transport bounds oversized bodies, request rates, and connection configuration", async () => {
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


test("expired matching submissions reject provider work with the typed expiry error", async () => {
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


test("transport rejects malformed request targets without escaping the handler", async () => {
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


test("external miner HTTPS listener serves a same-origin browser miner with restrictive security headers", async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = server.address().port;
  try {
    const page = await requestText({ port, path: "/", ca: identity.cert });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /text\/html/);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
    assert.match(page.body, /browser-miner-ui\.js/);
    const ui = await requestText({ port, path: "/browser-miner-ui.js", ca: identity.cert });
    assert.equal(ui.status, 200);
    assert.match(ui.body, /browser-miner-worker\.js/);
    const worker = await requestText({ port, path: "/browser-miner-worker.js", ca: identity.cert });
    assert.equal(worker.status, 200);
    assert.match(worker.headers["content-type"], /javascript/);
    assert.match(worker.body, /browser-pow\.js/);
    const pow = await requestText({ port, path: "/browser-pow.js", ca: identity.cert });
    assert.equal(pow.status, 200);
    assert.match(pow.body, /browserWorkHash/);
    const checkpoint = await requestText({ port, path: "/browser-miner-checkpoint.js", ca: identity.cert });
    assert.equal(checkpoint.status, 200);
    assert.match(checkpoint.body, /saveMiningCheckpoint/);
    const unknown = await requestText({ port, path: "/package.json", ca: identity.cert });
    assert.equal(unknown.status, 404);
  } finally {
    await transport.close();
  }
});


test("browser and external devices receive stable non-overlapping nonce leases", async () => {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const job = {
    version: 1,
    chainId: config.chainId,
    height: 5,
    parentHash: parent.hash,
    merkleRoot: "cd".repeat(32),
    timestamp: parent.timestamp + 1,
    target: target.toString(16),
    expiresAt: Date.now() + 5_000,
    jobId: "ef".repeat(32),
  };
  const pending = transport.provider(job);
  const firstId = "11".repeat(16);
  const secondId = "22".repeat(16);
  try {
    const first = await request({ port: server.address().port, path: `/job?minerId=${firstId}`, ca: identity.cert });
    const firstAgain = await request({ port: server.address().port, path: `/job?minerId=${firstId}`, ca: identity.cert });
    const second = await request({ port: server.address().port, path: `/job?minerId=${secondId}`, ca: identity.cert });
    assert.equal(first.status, 200);
    assert.equal(first.body.leaseId, firstAgain.body.leaseId);
    assert.equal(first.body.nonceStart, firstAgain.body.nonceStart);
    assert.equal(first.body.nonceCount, 1_000_000);
    assert.equal(second.body.nonceStart, first.body.nonceStart + first.body.nonceCount);
    const renewed = await request({ port: server.address().port, path: `/job?minerId=${firstId}&renew=1`, ca: identity.cert });
    assert.notEqual(renewed.body.leaseId, first.body.leaseId);
    assert.equal(renewed.body.nonceStart, second.body.nonceStart + second.body.nonceCount);
    const wrongLease = await request({
      port: server.address().port,
      path: "/solution",
      method: "POST",
      body: { jobId: job.jobId, nonce: first.body.nonceStart, minerId: firstId, leaseId: second.body.leaseId },
      ca: identity.cert,
    });
    assert.equal(wrongLease.status, 409);
    assert.equal(wrongLease.body.code, "MINER_LEASE_INVALID");
  } finally {
    await transport.close();
    await assert.rejects(pending, { code: "MINER_TRANSPORT_CLOSED" });
  }
});


test("external Node miner checkpoint store survives client reconstruction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-miner-checkpoints-"));
  const jobId = "aa".repeat(32);
  try {
    const first = createFileMinerCheckpointStore(dir);
    const minerId = await first.getMinerId();
    await first.save(jobId, {
      minerId,
      leaseId: "bb".repeat(16),
      nonceStart: 0,
      nonceCount: 1_000,
      nextNonce: 128,
      expiresAt: Date.now() + 60_000,
      pendingProof: { nonce: 64 },
    });
    const restored = createFileMinerCheckpointStore(dir);
    assert.equal(await restored.getMinerId(), minerId);
    const checkpoint = await restored.load(jobId);
    assert.equal(checkpoint.nextNonce, 128);
    assert.equal(checkpoint.pendingProof.nonce, 64);
    assert.equal((await restored.listPending()).length, 1);
    await restored.delete(jobId);
    assert.equal(await restored.load(jobId), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("native external miner profile selects a conservative single-worker batch", () => {
  const profile = detectExternalMinerProfile();
  assert.ok(profile.logicalCores >= 1);
  assert.ok(profile.memoryGb > 0);
  assert.equal(profile.workerCount, 1);
  assert.ok([256, 1_024, 2_048].includes(profile.recommendedChunkSize));
  assert.equal(profile.thermalStatus, "not-measured");
  assert.equal(profile.batteryStatus, "unavailable-in-node-runtime");
});
