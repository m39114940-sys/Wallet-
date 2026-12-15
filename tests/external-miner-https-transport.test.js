import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { once } from "node:events";
import { buildBlock } from "../chain/core.js";
import { mine, workHash } from "../chain/pow.js";
import { MiningJobRegistry } from "../node/mining-job-contract.js";
import { mineCandidateWithProvider } from "../node/external-mining-provider.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { runExternalMiner } from "../node/external-miner-client.js";
import { createTlsIdentity } from "../node/tls.js";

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

    const completed = await pending;
    assert.equal(completed.work.nonce, proof.nonce);
    assert.equal(completed.prevHash, parent.hash);
    assert.equal(completed.merkleRoot, fetched.body.merkleRoot);
  } finally {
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
