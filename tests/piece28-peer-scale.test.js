// PIECE 28: peer scale ceiling, connection/queue caps, and mass-disconnect recovery.
// Deterministic: fixed source addresses, no elapsed-time assertions, and no sleeps
// for correctness. All sockets go through the real HTTP connection listener and
// P2P admission gate in createHttpServer().
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHttpServer } from "../node/node.js";
import { P2P_ABUSE_LIMIT_DEFAULTS } from "../node/p2p-abuse-limits.js";
import { VALIDATED_PROTOCOL_CONFIG } from "../node/protocol-config.js";

async function until(predicate, message, limit = 50_000) {
  for (let i = 0; i < limit; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    // A large backlog keeps a burst of simultaneous loopback connections from
    // being refused before the admission handler runs (notably on Windows).
    server.listen(0, "127.0.0.1", 1024, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address().port;
}

// Open sockets in small batches so a single accept backlog is not overwhelmed.
// This changes scheduling only; the same sockets and assertions are used.
async function openSockets(port, localAddress, count) {
  const sockets = [];
  const batchSize = 8;
  for (let done = 0; done < count; done += batchSize) {
    const batch = Math.min(batchSize, count - done);
    const opened = await Promise.all(
      Array.from({ length: batch }, () => openSocket(port, localAddress)),
    );
    sockets.push(...opened);
  }
  return sockets;
}

function openSocket(port, localAddress) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port, localAddress, family: 4 });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

// A capped connection is destroyed by the server. Resolve when the client side
// sees close/error. The timer is only a failure guard; correctness uses events.
function expectRejected(port, localAddress) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port, localAddress, family: 4 });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`connection from ${localAddress} stayed open past a cap`));
    }, 2_000);
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    socket.once("close", finish);
    socket.once("error", (error) => {
      if (error.code === "ECONNRESET" || error.code === "EPIPE" || error.code === "ECONNREFUSED") finish();
      else {
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

function closePromise(socket) {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", resolve));
}

function rawStatus(socket) {
  return new Promise((resolve, reject) => {
    let text = "";
    socket.on("data", (chunk) => { text += chunk.toString("utf8"); });
    socket.once("error", reject);
    socket.once("close", () => resolve(text));
    socket.write("GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
  });
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

function request({ port, path = "/tx-status?txId=abc", localAddress = "127.0.0.1" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", localAddress, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.once("error", reject);
    req.end();
  });
}

test("P28: default connection caps reject per-peer and global overflow, stay bounded, and recover after mass disconnect", async () => {
  const logs = [];
  const server = createHttpServer({
    status: () => ({ ok: true }),
    log: (message) => logs.push(message),
  });
  assert.equal(server.p2pAbuseLimits.maxConnectionsPerPeer, P2P_ABUSE_LIMIT_DEFAULTS.maxConnectionsPerPeer);
  assert.equal(server.p2pAbuseLimits.maxConnectionsGlobal, P2P_ABUSE_LIMIT_DEFAULTS.maxConnectionsGlobal);
  const port = await listen(server);
  const accepted = [];
  try {
    const perPeer = server.p2pAbuseLimits.maxConnectionsPerPeer;
    const global = server.p2pAbuseLimits.maxConnectionsGlobal;
    const sources = global / perPeer;
    assert.equal(sources, 8);
    assert.equal(global, 512);

    // Fill one source to the per-peer cap (64), then prove the next socket from
    // the same source is rejected before it takes a slot.
    const firstBatch = await openSockets(port, "127.0.0.1", perPeer);
    accepted.push(...firstBatch);
    await until(() => server.p2pAbuseStats().connections.total === perPeer, "per-peer batch was not admitted");
    await expectRejected(port, "127.0.0.1");
    await until(() => logs.some((line) => line.includes("code=P2P_PEER_CONNECTION_LIMIT")), "per-peer cap code was not logged");
    assert.equal(server.p2pAbuseStats().connections.total, perPeer);
    assert.equal(server.p2pAbuseStats().connections.peers, 1);

    // Fill the remaining seven sources to reach the default global ceiling 512.
    for (let source = 2; source <= sources; source += 1) {
      const batch = await openSockets(port, `127.0.0.${source}`, perPeer);
      accepted.push(...batch);
    }
    await until(
      () => {
        const stats = server.p2pAbuseStats().connections;
        return stats.total === global && stats.peers === sources;
      },
      "global connection cap was not reached",
    );

    // Overflow sockets from fresh sources are rejected with the global code.
    // Repeated overflow must not raise the retained connection count.
    const globalOverflows = [];
    for (let source = sources + 1; source <= sources + 4; source += 1) {
      await expectRejected(port, `127.0.0.${source}`);
      globalOverflows.push(`127.0.0.${source}`);
    }
    await until(
      () => logs.filter((line) => line.includes("code=P2P_GLOBAL_CONNECTION_LIMIT")).length >= globalOverflows.length,
      "global cap code was not logged for every overflow",
    );
    const capped = server.p2pAbuseStats().connections;
    assert.equal(capped.total, global);
    assert.equal(capped.peers, sources);
    assert.equal(capped.maxGlobal, global);
    assert.equal(capped.maxPerPeer, perPeer);

    // Mass disconnect: every admitted socket closes at once and all slots return.
    const closed = accepted.map(closePromise);
    for (const socket of accepted) socket.destroy();
    await Promise.all(closed);
    await until(
      () => {
        const stats = server.p2pAbuseStats().connections;
        return stats.total === 0 && stats.peers === 0;
      },
      "connection slots were not released after mass disconnect",
    );

    // Recovery through the same real admission path: new connections are
    // accepted and an HTTP request succeeds after the mass disconnect.
    const recovered = [];
    for (let source = 2; source <= 9; source += 1) {
      recovered.push(await openSocket(port, `127.0.0.${source}`));
    }
    accepted.push(...recovered);
    await until(() => server.p2pAbuseStats().connections.total === 8, "recovered connections were not admitted");
    const statusText = rawStatus(recovered[0]);
    assert.match(await statusText, /^HTTP\/1\.1 200 /);
    assert.match(await statusText, /"ok":true/);

    const recoveredClosed = accepted.map(closePromise);
    for (const socket of accepted) socket.destroy();
    await Promise.all(recoveredClosed);
    await until(() => server.p2pAbuseStats().connections.total === 0, "recovered connection slots were not released");
  } finally {
    for (const socket of accepted) socket.destroy();
    await closeServer(server);
  }
});

test("P28: per-peer queue cap and global queue cap fail closed with stable codes and no queue growth", async () => {
  const logs = [];
  const pending = [];
  const waiters = [];
  const wake = () => {
    while (waiters.length > 0) waiters.shift()();
  };
  const node = {
    log: (message) => logs.push(message),
    status: () => ({ ok: true }),
    run(fn) {
      return new Promise((resolve, reject) => {
        pending.push({ fn, resolve, reject });
        wake();
      });
    },
    transactionStatus: () => ({ status: "PENDING_LOCAL" }),
  };
  const maxQueueLength = 10; // below the default 64; per-peer protocol cap stays 8.
  const server = createHttpServer(node, null, {
    maxConcurrentRequests: 1,
    maxQueueLength,
  });
  assert.equal(server.p2pAbuseLimits.maxQueueLength, maxQueueLength);
  assert.equal(VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer, 8);
  const port = await listen(server);
  const acceptedRequests = [];
  try {
    const waitForPending = async () => {
      while (pending.length === 0) await new Promise((resolve) => waiters.push(resolve));
    };
    const releaseNext = async () => {
      await waitForPending();
      const job = pending.shift();
      Promise.resolve().then(job.fn).then(job.resolve, job.reject);
    };

    // One active request starts immediately.
    const active = request({ port, localAddress: "127.0.0.1" });
    acceptedRequests.push(active);
    await waitForPending();

    // Fill the per-peer queue to its protocol cap (8) while the active task holds.
    const samePeer = [];
    for (let i = 1; i <= VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer; i += 1) {
      const queued = request({ port, localAddress: "127.0.0.1" });
      samePeer.push(queued);
      acceptedRequests.push(queued);
      await until(() => server.p2pAbuseStats().queue.queued === i, `peer queue did not reach ${i}`);
    }
    const peerOverflow = await request({ port, localAddress: "127.0.0.1" });
    assert.equal(peerOverflow.status, 503);
    assert.equal(peerOverflow.body.code, "P2P_PEER_QUEUE_FULL");
    assert.ok(logs.some((line) => line.includes("code=P2P_PEER_QUEUE_FULL")));
    assert.equal(server.p2pAbuseStats().queue.queued, VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer);

    // Two other peers fill the remaining global queue slots to 10.
    const otherPeerRequests = [];
    for (const [source, expected] of [["127.0.0.2", 9], ["127.0.0.3", 10]]) {
      const queued = request({ port, localAddress: source });
      otherPeerRequests.push(queued);
      acceptedRequests.push(queued);
      await until(() => server.p2pAbuseStats().queue.queued === expected, `global queue did not reach ${expected}`);
    }

    const globalOverflow = await request({ port, localAddress: "127.0.0.4" });
    assert.equal(globalOverflow.status, 503);
    assert.equal(globalOverflow.body.code, "P2P_QUEUE_FULL");
    assert.ok(logs.some((line) => line.includes("code=P2P_QUEUE_FULL")));
    assert.equal(server.p2pAbuseStats().queue.queued, maxQueueLength);
    assert.equal(server.p2pAbuseStats().queue.rejected, 2);
    assert.ok(server.p2pAbuseStats().queue.queued <= maxQueueLength);
    assert.ok(server.p2pAbuseStats().queue.active <= 1);

    // Release active and queued work in order; every accepted request completes,
    // and both queue counters return to zero.
    for (const responsePromise of acceptedRequests) {
      await releaseNext();
      const response = await responsePromise;
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { status: "PENDING_LOCAL" });
    }
    await until(
      () => {
        const stats = server.p2pAbuseStats();
        return stats.queue.queued === 0 && stats.queue.active === 0 && stats.outstanding.total === 0;
      },
      "queue or outstanding counters did not return to zero",
    );

    // A fresh request is served after the overflow instead of staying stuck.
    const recovered = request({ port, localAddress: "127.0.0.5" });
    await releaseNext();
    const recoveredResponse = await recovered;
    assert.equal(recoveredResponse.status, 200);
    await until(() => server.p2pAbuseStats().outstanding.total === 0, "recovered request did not release");
  } finally {
    while (pending.length > 0) {
      const job = pending.shift();
      Promise.resolve().then(job.fn).then(job.resolve, job.reject);
    }
    await closeServer(server);
  }
});
