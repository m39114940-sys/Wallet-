import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../node/node.js";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity, signHello } from "../node/identity.js";
import { StorageLock } from "../node/storage-lock.js";
import { DurableAdmissionReplayLedger } from "../node/durable-admission-replay-ledger.js";
import { encodeAdmissionJsonPayload } from "../node/p2p-admission-payload.js";
import { solveAdmissionChallenge } from "../node/p2p-admission-solver.js";
import { normalizePeerSourceLimits } from "../node/p2p-source-diversity.js";
import {
  ADMISSION_CHALLENGE_HEADER,
  ADMISSION_SOLUTION_HEADER,
} from "../node/p2p-request-admission.js";

const CHAIN = "snn-hashcash-coverage-test";

function request(port, {
  path, method = "GET", body = null, headers = {}, localAddress = "127.0.0.1",
}) {
  const payload = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8"));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method,
      localAddress,
      agent: false,
      headers: {
        ...(payload !== null ? { "content-type": "application/json", "content-length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep null on malformed response */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function payloadBytesFor(method, path, body) {
  return method === "GET" || method === "HEAD"
    ? Buffer.from(path, "utf8")
    : (Buffer.isBuffer(body) ? body : Buffer.from(body ?? "", "utf8"));
}

async function issueChallenge(port, purpose, bytes) {
  const response = await request(port, {
    path: "/admission/challenge",
    method: "POST",
    body: JSON.stringify({ purpose, payloadDigest: digest(bytes) }),
  });
  assert.equal(response.status, 200);
  return response.body;
}

function proofHeaders(challenge, proof) {
  return {
    [ADMISSION_CHALLENGE_HEADER]: Buffer.from(JSON.stringify(challenge), "utf8").toString("base64url"),
    [ADMISSION_SOLUTION_HEADER]: proof.solutionNonce,
  };
}

async function admittedRequest(port, { purpose, path, method = "POST", body = null, localAddress = "127.0.0.1" }) {
  const bytes = payloadBytesFor(method, path, body);
  const challenge = await issueChallenge(port, purpose, bytes);
  const proof = await solveAdmissionChallenge(challenge);
  return request(port, { path, method, body, headers: proofHeaders(challenge, proof), localAddress });
}

async function startNode(dir, genesis, options = {}) {
  const dataDir = join(dir, options.dataName ?? "data");
  const node = new ChainNode({
    dataDir,
    genesis,
    validator: null,
    tlsIdentity: null,
    storage: "json",
    ...options.nodeOptions,
  });
  await node.init();
  const server = createHttpServer(node);
  const port = await listen(server);
  return { node, server, port, dataDir };
}

async function submitHello(port, node, identity, localAddress = "127.0.0.1") {
  const nonce = node.handshake.challenge().nonce;
  const signature = await signHello(identity, {
    chainId: node.genesis.chainId,
    verifierId: node.nodeIdentity.nodeId,
    nonce,
  });
  const payload = encodeAdmissionJsonPayload({
    nodeId: identity.nodeId,
    publicKey: identity.publicKey,
    nonce,
    signature,
  });
  return admittedRequest(port, {
    purpose: "p2p-hello-v1",
    path: "/hello",
    method: "POST",
    body: payload.bodyText,
    localAddress,
  });
}

test("every covered inbound path rejects a missing proof before parsing, queueing or storage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-hashcash-coverage-"));
  let started;
  try {
    const { genesis } = await initNetwork(join(dir, "network"), CHAIN, [], { count: 1 });
    const nodeIdentity = await createNodeIdentity();
    started = await startNode(dir, genesis, { nodeOptions: { nodeIdentity } });
    const { node, server, port } = started;
    const cases = [
      { method: "POST", path: "/hello", body: "{}" },
      { method: "GET", path: "/blocks?from=0&limit=1" },
      { method: "POST", path: "/sync", body: JSON.stringify({ url: "https://127.0.0.1:1" }) },
      { method: "POST", path: "/tx", body: "{not-json" },
      { method: "POST", path: "/evm-tx", body: "{not-json" },
      { method: "POST", path: "/block", body: "{not-json" },
      { method: "POST", path: "/consensus", body: "{not-json" },
      { method: "POST", path: "/evidence", body: "{not-json" },
      { method: "POST", path: "/rpc", body: "{not-json" },
    ];
    for (const item of cases) {
      const response = await request(port, item);
      assert.equal(response.status, 400, `${item.method} ${item.path}`);
      assert.equal(response.body?.code, "ADMISSION_PROOF_REQUIRED", `${item.method} ${item.path}`);
    }
    assert.equal(node.admissionReplayLedger.size, 0);
    assert.equal(node.mempool.size, 0);
    assert.equal(node.blocks.length, 1);
    assert.equal(node.evidence.size, 0);
    assert.equal(node.authenticatedPeers.size, 0);
    assert.equal(node.peerBook.activeUrls().length, 0);
    assert.equal(server.p2pAbuseStats().queue.active, 0);
    assert.equal(server.p2pAbuseStats().queue.queued, 0);

    // Invalid proofs are rejected before parsing and leave the replay ledger untouched.
    const invalid = await request(port, {
      method: "POST",
      path: "/tx",
      body: "{not-json",
      headers: {
        [ADMISSION_CHALLENGE_HEADER]: "e30",
        [ADMISSION_SOLUTION_HEADER]: "0".repeat(32),
      },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body?.code, "ADMISSION_CHALLENGE_INVALID");
    assert.equal(node.admissionReplayLedger.size, 0);
    assert.equal(node.mempool.size, 0);
  } finally {
    if (started) await close(started.server);
    if (started) await started.node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a path-bound proof is single-use, resists cross-path reuse, and stays consumed after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-hashcash-replay-"));
  let first;
  let second;
  try {
    const { genesis } = await initNetwork(join(dir, "network"), CHAIN, [], { count: 1 });
    first = await startNode(dir, genesis);
    const body = JSON.stringify({ url: "https://127.0.0.1:1" });
    const bytes = Buffer.from(body, "utf8");
    const challenge = await issueChallenge(first.port, "chain-sync-v1", bytes);
    const proof = await solveAdmissionChallenge(challenge);
    const headers = proofHeaders(challenge, proof);

    // The same challenge, proof and body are rejected on a different path.
    const crossPath = await request(first.port, { path: "/block", method: "POST", body, headers });
    assert.equal(crossPath.status, 400);
    assert.equal(crossPath.body?.code, "ADMISSION_SCOPE_MISMATCH");
    assert.equal(first.node.admissionReplayLedger.size, 0);

    // The original path accepts the proof once, then the handler rejects the peer address normally.
    const accepted = await request(first.port, { path: "/sync", method: "POST", body, headers });
    assert.equal(accepted.status, 400);
    assert.equal(accepted.body?.code, "PEER_NOT_ALLOWED");
    assert.equal(first.node.admissionReplayLedger.size, 1);

    const replay = await request(first.port, { path: "/sync", method: "POST", body, headers });
    assert.equal(replay.status, 400);
    assert.equal(replay.body?.code, "ADMISSION_REPLAY_DETECTED");
    assert.equal(first.node.admissionReplayLedger.size, 1);

    await close(first.server);
    await first.node.close();
    first = null;

    second = await startNode(dir, genesis);
    assert.equal(second.node.admissionReplayLedger.size, 1);
    const afterRestart = await request(second.port, { path: "/sync", method: "POST", body, headers });
    assert.equal(afterRestart.status, 400);
    assert.equal(afterRestart.body?.code, "ADMISSION_REPLAY_DETECTED");
    assert.equal(second.node.admissionReplayLedger.size, 1);
  } finally {
    if (first) { await close(first.server); await first.node.close(); }
    if (second) { await close(second.server); await second.node.close(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a flood of unproven requests cannot consume parsing, queue work or storage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-hashcash-flood-"));
  const storageLock = new StorageLock(dir);
  storageLock.acquire();
  const ledger = new DurableAdmissionReplayLedger(join(dir, "replay.log"), { storageLock });
  let runCalls = 0;
  let submitCalls = 0;
  let blockCalls = 0;
  let learnCalls = 0;
  const node = {
    genesis: { chainId: CHAIN },
    admissionSecret: randomBytes(32),
    admissionReplayLedger: ledger,
    initialized: true,
    log: () => {},
    run(fn) { runCalls += 1; return fn(); },
    submitTx() { submitCalls += 1; return { status: "accepted" }; },
    blocksFrom() { blockCalls += 1; return []; },
    peerBook: { learn() { learnCalls += 1; } },
  };
  const server = createHttpServer(node, null, {
    maxPerPeerRatePerSec: 2_000,
    maxPerPeerBurst: 4_000,
    maxPerConnectionRatePerSec: 2_000,
    maxPerConnectionBurst: 4_000,
    maxConnectionsPerPeer: 1_000,
    maxOutstandingRequestsPerPeer: 256,
    maxOutstandingRequestsTotal: 512,
    maxConcurrentRequests: 100,
    maxQueueLength: 1_000,
  });
  const port = await listen(server);
  try {
    const unproven = await Promise.all(
      Array.from({ length: 60 }, () => request(port, {
        path: "/tx",
        method: "POST",
        body: "{not-json",
      })),
    );
    for (const response of unproven) {
      assert.equal(response.status, 400);
      assert.equal(response.body?.code, "ADMISSION_PROOF_REQUIRED");
    }
    const forged = await Promise.all(
      Array.from({ length: 30 }, () => request(port, {
        path: "/tx",
        method: "POST",
        body: "{not-json",
        headers: {
          [ADMISSION_CHALLENGE_HEADER]: "e30",
          [ADMISSION_SOLUTION_HEADER]: "0".repeat(32),
        },
      })),
    );
    for (const response of forged) {
      assert.equal(response.status, 400);
      assert.equal(response.body?.code, "ADMISSION_CHALLENGE_INVALID");
    }
    const blockFlood = await Promise.all(
      Array.from({ length: 30 }, () => request(port, { path: "/blocks?from=0&limit=1" })),
    );
    for (const response of blockFlood) {
      assert.equal(response.status, 400);
      assert.equal(response.body?.code, "ADMISSION_PROOF_REQUIRED");
    }
    assert.equal(runCalls, 0);
    assert.equal(submitCalls, 0);
    assert.equal(blockCalls, 0);
    assert.equal(learnCalls, 0);
    assert.equal(ledger.size, 0);
    assert.equal(server.p2pAbuseStats().queue.active, 0);
    assert.equal(server.p2pAbuseStats().queue.queued, 0);
    assert.equal(server.p2pAbuseStats().outstanding.total, 0);
  } finally {
    await close(server);
    ledger.close();
    storageLock.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inbound authenticated peers are capped per source and another source is still admitted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-inbound-source-"));
  let started;
  try {
    const { genesis } = await initNetwork(join(dir, "network"), CHAIN, [], { count: 1 });
    const nodeIdentity = await createNodeIdentity();
    started = await startNode(dir, genesis, {
      nodeOptions: {
        nodeIdentity,
        peerSourceLimits: normalizePeerSourceLimits({ maxInboundPeersPerSource: 1 }),
      },
    });
    const { node, port } = started;
    const first = await createNodeIdentity();
    const second = await createNodeIdentity();
    const third = await createNodeIdentity();

    const accepted = await submitHello(port, node, first);
    assert.equal(accepted.status, 200);
    const refused = await submitHello(port, node, second);
    assert.equal(refused.status, 429);
    assert.equal(refused.body?.code, "P2P_SOURCE_INBOUND_LIMIT");
    assert.equal(node.authenticatedPeers.size, 1);
    assert.equal(node.authenticatedPeers.has(second.nodeId), false);

    // 127.0.1.1 is a different /24 bucket on loopback.
    const otherSource = await submitHello(port, node, third, "127.0.1.1");
    assert.equal(otherSource.status, 200);
    assert.equal(node.authenticatedPeers.size, 2);
    assert.equal(node.authenticatedPeers.has(third.nodeId), true);
  } finally {
    if (started) await close(started.server);
    if (started) await started.node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
