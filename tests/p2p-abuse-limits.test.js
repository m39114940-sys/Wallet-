// P2P abuse limits: oversized messages, message floods, connection floods,
// outstanding-request floods, bounded queues, and honest low-rate peers.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { createHttpServer } from "../node/node.js";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { createTlsIdentity } from "../node/tls.js";
import {
  P2P_ABUSE_LIMIT_DEFAULTS,
  P2P_ABUSE_LIMIT_BOUNDS,
  normalizeP2PAbuseLimits,
  BoundedQueue,
} from "../node/p2p-abuse-limits.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, message, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(10);
  }
  assert.fail(message);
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

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

function request({
  port, path = "/status", method = "GET", body = null, localAddress = "127.0.0.1",
  agent = false, headers = {},
}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
    const req = http.request({
      host: "127.0.0.1", port, path, method, localAddress, agent,
      headers: {
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep raw on invalid JSON */ }
        resolve({ status: res.statusCode, body: parsed, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openSocket(port, localAddress = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port, localAddress });
    const timer = setTimeout(() => reject(new Error("socket connect timeout")), 2_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitForClose(socket) {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", resolve));
}

test("P2P abuse limits are active by default and reject values outside hard bounds", async () => {
  const defaults = normalizeP2PAbuseLimits();
  assert.deepEqual(defaults, P2P_ABUSE_LIMIT_DEFAULTS);
  assert.ok(Object.isFrozen(defaults));
  assert.equal(defaults.maxMessageBytes, 1_000_000);
  assert.equal(defaults.maxConnectionsPerPeer, 64);
  assert.equal(defaults.maxConnectionsGlobal, 512);

  assert.throws(() => normalizeP2PAbuseLimits({ maxMessageBytes: P2P_ABUSE_LIMIT_BOUNDS.maxMessageBytes + 1 }), { code: "P2P_ABUSE_CONFIG_INVALID" });
  assert.throws(() => normalizeP2PAbuseLimits({ maxConnectionsGlobal: 0 }), { code: "P2P_ABUSE_CONFIG_INVALID" });
  assert.throws(() => normalizeP2PAbuseLimits({ maxQueueLength: 1.5 }), { code: "P2P_ABUSE_CONFIG_INVALID" });
  assert.throws(() => normalizeP2PAbuseLimits({ disabled: true }), { code: "P2P_ABUSE_CONFIG_INVALID" });

  const raised = normalizeP2PAbuseLimits({ maxQueueLength: 8 });
  assert.equal(raised.maxQueueLength, 8);
  assert.equal(raised.maxMessageBytes, defaults.maxMessageBytes);

  const queue = new BoundedQueue({ maxConcurrent: 1, maxLength: 2 });
  const blockers = [];
  queue.submit(() => new Promise((resolve) => blockers.push(resolve)));
  queue.submit(() => Promise.resolve("queued-1"));
  queue.submit(() => Promise.resolve("queued-2"));
  assert.equal(queue.length, 2, "queue length stays at the configured cap");
  assert.throws(() => queue.submit(() => Promise.resolve("overflow")), { code: "P2P_QUEUE_FULL" });
  assert.equal(queue.length, 2, "a rejected task is not retained");
  await Promise.resolve();
  assert.equal(typeof blockers[0], "function", "the active task started");
  blockers.shift()();
});

test("oversized message is rejected from its headers without buffering the full body", async () => {
  const logs = [];
  const server = createHttpServer({
    status: () => ({ ok: true }),
    log: (message) => logs.push(message),
  }, null, { maxMessageBytes: 1_024 });
  const port = await listen(server);
  try {
    const socket = await openSocket(port);
    const started = Date.now();
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server waited for the oversized body")), 1_500);
      let text = "";
      socket.on("data", (chunk) => {
        text += chunk.toString("utf8");
        if (text.includes("\r\n\r\n")) {
          clearTimeout(timer);
          resolve(text);
        }
      });
      socket.once("error", reject);
      socket.write(
        "POST /tx HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
        "Content-Length: 50000000\r\n\r\n",
      );
    });
    assert.match(response, /^HTTP\/1\.1 413 /);
    assert.match(response, /"code":"P2P_MESSAGE_TOO_LARGE"/);
    assert.ok(Date.now() - started < 1_500, "the response must not wait for 50 MB of body bytes");
    socket.destroy();
    await waitFor(() => logs.some((line) => line.includes("code=P2P_MESSAGE_TOO_LARGE")), "oversized rejection was not logged");

    // Chunked bodies are also cut off at the cap before parsing.
    const chunked = await openSocket(port);
    const chunkedResponse = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("chunked oversized body timed out")), 2_000);
      let text = "";
      chunked.on("data", (chunk) => { text += chunk.toString("utf8"); });
      chunked.once("close", () => { clearTimeout(timer); resolve(text); });
      chunked.once("error", reject);
      chunked.write(
        "POST /tx HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
        "Transfer-Encoding: chunked\r\n\r\n" +
        "500\r\n" + "x".repeat(0x500) + "\r\n",
      );
    });
    assert.match(chunkedResponse, /^HTTP\/1\.1 413 /);
    assert.match(chunkedResponse, /"code":"P2P_MESSAGE_TOO_LARGE"/);
  } finally {
    await closeServer(server);
  }
});

test("message flood is rate limited while an honest peer keeps being served", async () => {
  const logs = [];
  const server = createHttpServer({
    status: () => ({ ok: true }),
    log: (message) => logs.push(message),
  }, null, {
    maxPerPeerRatePerSec: 1,
    maxPerPeerBurst: 2,
    maxPerConnectionRatePerSec: 1_000,
    maxPerConnectionBurst: 1_000,
  });
  const port = await listen(server);
  const floodAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const honestAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const flood = Promise.all(
      Array.from({ length: 8 }, () => request({ port, agent: floodAgent })),
    );
    const honest = request({ port, localAddress: "127.0.0.2", agent: honestAgent });
    const [flooded, honestResponse] = await Promise.all([flood, honest]);
    assert.deepEqual(flooded.slice(0, 2).map((r) => r.status), [200, 200]);
    for (const response of flooded.slice(2)) {
      assert.equal(response.status, 429);
      assert.equal(response.body.code, "RATE_LIMITED");
    }
    assert.equal(honestResponse.status, 200, "a low-rate peer from another source must still be served");
    assert.ok(logs.some((line) => line.includes("code=RATE_LIMITED")), "rate rejection was not logged");
  } finally {
    floodAgent.destroy();
    honestAgent.destroy();
    await closeServer(server);
  }
});

test("per-connection message rate cap rejects one socket without blocking a new honest connection", async () => {
  const logs = [];
  const server = createHttpServer({
    status: () => ({ ok: true }),
    log: (message) => logs.push(message),
  }, null, {
    maxPerPeerRatePerSec: 1_000,
    maxPerPeerBurst: 1_000,
    maxPerConnectionRatePerSec: 1,
    maxPerConnectionBurst: 2,
  });
  const port = await listen(server);
  const floodAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const honestAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const flooded = [];
    for (let i = 0; i < 5; i += 1) flooded.push(await request({ port, agent: floodAgent }));
    assert.deepEqual(flooded.slice(0, 2).map((r) => r.status), [200, 200]);
    for (const response of flooded.slice(2)) {
      assert.equal(response.status, 429);
      assert.equal(response.body.code, "P2P_CONNECTION_RATE_LIMITED");
    }
    assert.ok(logs.some((line) => line.includes("code=P2P_CONNECTION_RATE_LIMITED")));

    const honest = await request({ port, agent: honestAgent });
    assert.equal(honest.status, 200, "a new honest connection is not punished for the flood");
  } finally {
    floodAgent.destroy();
    honestAgent.destroy();
    await closeServer(server);
  }
});

test("connection flood hits per-peer and global caps while the node stays responsive", async () => {
  const perPeerLogs = [];
  const perPeerServer = createHttpServer({
    status: () => ({ ok: true }),
    log: (message) => perPeerLogs.push(message),
  }, null, { maxConnectionsPerPeer: 2, maxConnectionsGlobal: 10 });
  const perPeerPort = await listen(perPeerServer);
  const accepted = [];
  try {
    accepted.push(await openSocket(perPeerPort, "127.0.0.1"));
    accepted.push(await openSocket(perPeerPort, "127.0.0.1"));
    if (accepted[0].connecting || accepted[0].destroyed) await waitFor(() => !accepted[0].destroyed, "first connection failed");
    const third = await openSocket(perPeerPort, "127.0.0.1");
    await waitForClose(third);
    await waitFor(() => perPeerServer.p2pAbuseStats().connections.total === 2, "per-peer cap was not enforced");
    assert.ok(perPeerLogs.some((line) => line.includes("code=P2P_PEER_CONNECTION_LIMIT")));
    const honest = await request({ port: perPeerPort, localAddress: "127.0.0.2" });
    assert.equal(honest.status, 200, "the node still serves another peer during a per-peer connection flood");
  } finally {
    for (const socket of accepted) socket.destroy();
    await closeServer(perPeerServer);
  }

  const globalLogs = [];
  const globalServer = createHttpServer({
    status: () => ({ ok: true }),
    log: (message) => globalLogs.push(message),
  }, null, { maxConnectionsPerPeer: 10, maxConnectionsGlobal: 2 });
  const globalPort = await listen(globalServer);
  const open = [];
  try {
    open.push(await openSocket(globalPort, "127.0.0.1"));
    open.push(await openSocket(globalPort, "127.0.0.2"));
    const overflow = await openSocket(globalPort, "127.0.0.3");
    await waitForClose(overflow);
    await waitFor(() => globalServer.p2pAbuseStats().connections.total === 2, "global cap was not enforced");
    assert.ok(globalLogs.some((line) => line.includes("code=P2P_GLOBAL_CONNECTION_LIMIT")));
    open[0].destroy();
    await waitFor(() => globalServer.p2pAbuseStats().connections.total === 1, "closed connection was not released");
    const honest = await request({ port: globalPort, localAddress: "127.0.0.3" });
    assert.equal(honest.status, 200, "the node serves new work after a connection slot is released");
  } finally {
    for (const socket of open) socket.destroy();
    await closeServer(globalServer);
  }
});

test("outstanding-request flood is rejected per peer and globally and recovers", async () => {
  const logs = [];
  const pending = [];
  const node = {
    log: (message) => logs.push(message),
    status: () => ({ ok: true }),
    run(fn) {
      return new Promise((resolve, reject) => {
        pending.push({ release: () => Promise.resolve().then(fn).then(resolve, reject) });
      });
    },
    submitTx: () => ({ txId: "x", status: "accepted" }),
    transactionStatus: () => ({ status: "PENDING_LOCAL" }),
  };
  const server = createHttpServer(node, null, {
    maxOutstandingRequestsPerPeer: 2,
    maxOutstandingRequestsTotal: 3,
    maxConcurrentRequests: 10,
    maxQueueLength: 10,
  });
  const port = await listen(server);
  try {
    const first = request({ port, path: "/tx-status?txId=abc", localAddress: "127.0.0.1" });
    await waitFor(() => pending.length === 1, "first request did not reach node.run");
    const second = request({ port, path: "/tx-status?txId=abc", localAddress: "127.0.0.1" });
    await waitFor(() => pending.length === 2, "second request did not reach node.run");

    const peerOverflow = await request({ port, path: "/tx-status?txId=abc", localAddress: "127.0.0.1" });
    assert.equal(peerOverflow.status, 429);
    assert.equal(peerOverflow.body.code, "P2P_PEER_OUTSTANDING_LIMIT");
    assert.ok(logs.some((line) => line.includes("code=P2P_PEER_OUTSTANDING_LIMIT")));

    const third = request({ port, path: "/tx-status?txId=abc", localAddress: "127.0.0.2" });
    await waitFor(() => pending.length === 3, "third request did not reach node.run");
    const globalOverflow = await request({ port, path: "/tx-status?txId=abc", localAddress: "127.0.0.2" });
    assert.equal(globalOverflow.status, 429);
    assert.equal(globalOverflow.body.code, "P2P_GLOBAL_OUTSTANDING_LIMIT");
    assert.ok(logs.some((line) => line.includes("code=P2P_GLOBAL_OUTSTANDING_LIMIT")));

    while (pending.length > 0) pending.shift().release();
    const results = await Promise.all([first, second, third]);
    for (const result of results) {
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { status: "PENDING_LOCAL" });
    }
    await waitFor(() => server.p2pAbuseStats().outstanding.total === 0, "outstanding count did not return to zero");

    const recovered = request({ port, path: "/tx-status?txId=abc", localAddress: "127.0.0.1" });
    await waitFor(() => pending.length === 1, "recovered request did not reach node.run");
    pending.shift().release();
    assert.equal((await recovered).status, 200);
  } finally {
    while (pending.length > 0) pending.shift().release();
    await closeServer(server);
  }
});

test("a full dispatch queue rejects with P2P_QUEUE_FULL and its length stays capped", async () => {
  const logs = [];
  const pending = [];
  const node = {
    log: (message) => logs.push(message),
    status: () => ({ ok: true }),
    run(fn) {
      return new Promise((resolve, reject) => {
        pending.push({ release: () => Promise.resolve().then(fn).then(resolve, reject) });
      });
    },
    submitTx: () => ({ txId: "y", status: "accepted" }),
    transactionStatus: () => ({ status: "PENDING_LOCAL" }),
  };
  const server = createHttpServer(node, null, {
    maxConcurrentRequests: 1,
    maxQueueLength: 2,
    maxOutstandingRequestsPerPeer: 10,
    maxOutstandingRequestsTotal: 20,
  });
  const port = await listen(server);
  try {
    const active = request({ port, path: "/tx-status?txId=abc" });
    await waitFor(() => pending.length === 1, "active request did not reach node.run");
    const queuedOne = request({ port, path: "/tx-status?txId=abc" });
    const queuedTwo = request({ port, path: "/tx-status?txId=abc" });
    await waitFor(() => server.p2pAbuseStats().queue.queued === 2, "queue did not fill");
    assert.ok(server.p2pAbuseStats().queue.queued <= 2);

    const overflow = await request({ port, path: "/tx-status?txId=abc" });
    assert.equal(overflow.status, 503);
    assert.equal(overflow.body.code, "P2P_QUEUE_FULL");
    assert.ok(logs.some((line) => line.includes("code=P2P_QUEUE_FULL")));
    assert.ok(server.p2pAbuseStats().queue.queued <= 2, "the queue never grows past its cap");

    pending.shift().release();
    await waitFor(() => pending.length === 1, "first queued request did not start");
    pending.shift().release();
    await waitFor(() => pending.length === 1, "second queued request did not start");
    pending.shift().release();
    const results = await Promise.all([active, queuedOne, queuedTwo]);
    for (const result of results) assert.equal(result.status, 200);
    assert.equal(server.p2pAbuseStats().queue.queued, 0);
  } finally {
    while (pending.length > 0) pending.shift().release();
    await closeServer(server);
  }
});

test("honest low-rate peer is not throttled or disconnected", async () => {
  const logs = [];
  const server = createHttpServer({
    status: () => ({ ok: true }),
    log: (message) => logs.push(message),
  }, null, {
    maxPerPeerRatePerSec: 20,
    maxPerPeerBurst: 5,
    maxPerConnectionRatePerSec: 20,
    maxPerConnectionBurst: 5,
  });
  const port = await listen(server);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (let i = 0; i < 5; i += 1) {
      const response = await request({ port, agent });
      assert.equal(response.status, 200);
      await sleep(10);
    }
    assert.equal(logs.filter((line) => line.includes("p2p-reject")).length, 0, "no honest request may be rejected");
    assert.equal(server.p2pAbuseStats().outstanding.total, 0);
  } finally {
    agent.destroy();
    await closeServer(server);
  }
});

test("miner HTTPS transport enforces outstanding-request and queue limits", async () => {
  const identity = createTlsIdentity("localhost");
  const fakeResponse = () => ({
    status: null, headers: null, body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  });
  const fakeRequest = (remoteAddress) => ({
    method: "GET", url: "/job", headers: {}, socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {},
  });

  const outstandingLogs = [];
  const outstandingTransport = new ExternalMinerHttpsTransport({
    tlsOptions: identity, burst: 100, refillPerSecond: 100,
    maxOutstandingRequestsPerPeer: 1, maxOutstandingRequestsTotal: 1,
    maxConcurrentRequests: 1, maxQueueLength: 1,
    log: (message) => outstandingLogs.push(message),
  });
  const pending = [];
  outstandingTransport.processRequest = () => new Promise((resolve) => pending.push(resolve));
  outstandingTransport.handler(fakeRequest("127.0.0.1"), fakeResponse());
  await waitFor(() => pending.length === 1, "first miner request did not start");
  const peerLimit = fakeResponse();
  outstandingTransport.handler(fakeRequest("127.0.0.1"), peerLimit);
  assert.equal(peerLimit.status, 429);
  assert.equal(JSON.parse(peerLimit.body).code, "P2P_PEER_OUTSTANDING_LIMIT");
  const globalLimit = fakeResponse();
  outstandingTransport.handler(fakeRequest("127.0.0.2"), globalLimit);
  assert.equal(globalLimit.status, 429);
  assert.equal(JSON.parse(globalLimit.body).code, "P2P_GLOBAL_OUTSTANDING_LIMIT");
  assert.ok(outstandingLogs.some((line) => line.includes("code=P2P_PEER_OUTSTANDING_LIMIT")));
  pending.shift()();
  await outstandingTransport.close();

  const queueLogs = [];
  const queueTransport = new ExternalMinerHttpsTransport({
    tlsOptions: identity, burst: 100, refillPerSecond: 100,
    maxOutstandingRequestsPerPeer: 10, maxOutstandingRequestsTotal: 10,
    maxConcurrentRequests: 1, maxQueueLength: 1,
    log: (message) => queueLogs.push(message),
  });
  const queuedPending = [];
  queueTransport.processRequest = () => new Promise((resolve) => queuedPending.push(resolve));
  queueTransport.handler(fakeRequest("127.0.0.1"), fakeResponse());
  await waitFor(() => queuedPending.length === 1, "miner active request did not start");
  queueTransport.handler(fakeRequest("127.0.0.2"), fakeResponse());
  const full = fakeResponse();
  queueTransport.handler(fakeRequest("127.0.0.3"), full);
  assert.equal(full.status, 503);
  assert.equal(JSON.parse(full.body).code, "P2P_QUEUE_FULL");
  assert.equal(queueTransport.dispatch.stats().queued, 1);
  assert.ok(queueLogs.some((line) => line.includes("code=P2P_QUEUE_FULL")));
  queuedPending.shift()();
  await waitFor(() => queuedPending.length === 1, "queued miner request did not start");
  queuedPending.shift()();
  await queueTransport.close();
});

test("miner HTTPS transport enforces per-peer connection and queue limits", async () => {
  const identity = createTlsIdentity("localhost");
  assert.throws(
    () => new ExternalMinerHttpsTransport({ tlsOptions: identity, maxConnectionsPerPeer: P2P_ABUSE_LIMIT_BOUNDS.maxConnectionsPerPeer + 1 }),
    { code: "MINER_LIMIT_CONFIG_INVALID" },
  );
  assert.throws(
    () => new ExternalMinerHttpsTransport({ tlsOptions: identity, maxQueueLength: P2P_ABUSE_LIMIT_BOUNDS.maxQueueLength + 1 }),
    { code: "MINER_LIMIT_CONFIG_INVALID" },
  );
  const logs = [];
  const transport = new ExternalMinerHttpsTransport({
    tlsOptions: identity,
    burst: 100,
    refillPerSecond: 100,
    maxConnectionsPerPeer: 1,
    maxConnectionsGlobal: 2,
    log: (message) => logs.push(message),
  });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  let first = null;
  try {
    const port = server.address().port;
    first = await new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: "127.0.0.1", port, servername: "localhost", ca: identity.cert, rejectUnauthorized: false,
      }, () => resolve(socket));
      socket.once("error", reject);
    });
    await new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: "127.0.0.1", port, servername: "localhost", ca: identity.cert, rejectUnauthorized: false,
      });
      socket.once("secureConnect", () => reject(new Error("second miner connection was unexpectedly accepted")));
      socket.once("error", (error) => {
        if (error.code === "ECONNRESET" || error.code === "ECONNREFUSED" || error.code === "EPIPE") resolve();
        else reject(error);
      });
      socket.once("close", () => resolve());
    });
    await waitFor(() => server.p2pAbuseStats().connections.total === 1, "miner per-peer connection cap was not enforced");
    assert.ok(logs.some((line) => line.includes("code=P2P_PEER_CONNECTION_LIMIT")));
    first.destroy();
    await waitFor(() => server.p2pAbuseStats().connections.total === 0, "miner connection was not released");
  } finally {
    first?.destroy();
    await transport.close();
  }
});
