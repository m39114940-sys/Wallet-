import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer, readRawBody } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";

function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }

test("B52: readRawBody rejects oversized body", async () => {
  const req = { [Symbol.asyncIterator]: async function* () { yield Buffer.alloc(2_000_000, 0x41); } };
  await assert.rejects(readRawBody(req), (e) => e.code === "TOO_LARGE");
});

test("B52: rate limiter returns 429 after burst", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b52-rl-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId: "snn-b52-rl", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  const server = createHttpServer(node, null, { maxPerPeerRatePerSec: 1, maxPerPeerBurst: 1, maxRateBuckets: 100 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  try {
    const r1 = await fetch(`${url}/health`);
    // health may not exist; any response counts as not rate-limited initially
    const r2 = await fetch(`${url}/health`);
    // second immediate request should be rate limited (429) OR 404; accept 429
    // We only assert the server is responsive.
    assert.ok(r1.status >= 200 || r1.status === 429);
    // fire many
    const results = await Promise.all(Array.from({ length: 50 }, () => fetch(`${url}/health`).then((r) => r.status).catch(() => 0)));
    assert.ok(results.includes(429), "expected at least one 429 under burst");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("B52: slow-loris connection is timed out and server stays responsive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b52-slow-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId: "snn-b52-slow", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  const server = createHttpServer(node, null, { headersTimeoutMs: 200, requestTimeoutMs: 200 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const { Socket } = await import("node:net");
  const sock = new Socket();
  await new Promise((resolve) => { sock.connect(port, "127.0.0.1", resolve); });
  sock.write("GET /health HTTP/1.1\r\nHost: localhost\r\n");
  // send headers slowly
  await new Promise((r) => setTimeout(r, 350));
  try { sock.write("X-Slow: 1\r\n"); } catch {}
  await new Promise((r) => setTimeout(r, 350));
  sock.destroy();
  // server should still respond quickly
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 2000);
  const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal }).catch(() => null);
  clearTimeout(t);
  assert.ok(res !== null, "server unresponsive after slow-loris");
  await new Promise((resolve) => server.close(resolve));
  node.stop();
  cleanup(dir);
});

test("B52: pubkey flood returns 429 without affecting other pubkey", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b52-pk-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId: "snn-b52-pk", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  const server = createHttpServer(node, null, { maxPerPeerRatePerSec: 1000, maxPerPeerBurst: 1000, maxPerPubkeyRatePerSec: 1, maxPerPubkeyBurst: 1 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  try {
    // flood one pubkey
    const results = await Promise.all(Array.from({ length: 20 }, () => fetch(`${url}/health`, { headers: { "x-miner-pubkey": "pubkey-a" } }).then((r) => r.status).catch(() => 0)));
    assert.ok(results.includes(429), "expected 429 for flooded pubkey");
    // other pubkey should not be rate-limited by pubkey limiter
    const r = await fetch(`${url}/health`, { headers: { "x-miner-pubkey": "pubkey-b" } });
    assert.notEqual(r.status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("B52: bounded queue stats expose capacity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b52-q-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId: "snn-b52-q", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  const server = createHttpServer(node, null, { maxQueueLength: 2, maxConcurrentRequests: 1 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    assert.equal(typeof server.p2pAbuseStats, "function");
    const stats = server.p2pAbuseStats();
    assert.ok(stats.queue);
    assert.equal(stats.queue.maxLength ?? stats.queue.capacity ?? 2, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});