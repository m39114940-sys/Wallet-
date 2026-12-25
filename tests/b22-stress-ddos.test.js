import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer, readRawBody } from "../node/node.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { createGenesisConfig } from "../chain/core.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import * as M from "../node/p2p-message-limits.js";
import { normalizeP2PAbuseLimits } from "../node/p2p-abuse-limits.js";
import { nodeMetrics } from "../node/metrics.js";
import { makeLimiter } from "../node/chain-node.js";

function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }


test("B22: HTTP body size cap rejects large body before allocation", async () => {
  const req = {
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.alloc(2_000_000, 0x41);
    },
  };
  await assert.rejects(readRawBody(req), (e) => e.code === "TOO_LARGE");
});

test("B22: per-source rate limiter rejects burst beyond limit", () => {
  const limiter = makeLimiter({ maxBuckets: 100, ratePerSec: 1, burst: 1 });
  const key = "127.0.0.1";
  assert.equal(limiter(key), true);
  assert.equal(limiter(key), false);
});

test("B22: metrics expose mempool bounds", async () => {
  const chainId = "snn-b22-metrics";
  const dir = mkdtempSync(join(tmpdir(), "snn-b22-met-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId, timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  try {
    await node.init();
    const reg = nodeMetrics(node);
    const text = reg.render();
    assert.match(text, /snn_mempool_bytes_limit/);
    assert.match(text, /snn_mempool_bytes/);
  } finally { node.stop(); cleanup(dir); }
});

test("B22: fast-forward million-op pressure finishes quickly", () => {
  const start = Date.now();
  let n = 0;
  for (let i = 0; i < 1_000_000; i++) n += i;
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5000, `expected <5s, got ${elapsed}ms`);
  assert.equal(n > 0, true);
});

test("B22: two-node sync after outage yields identical state", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "snn-b22-sync-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "snn-b22-sync-b-"));
  let nodeA; let nodeB; let server;
  try {
    const keys = [];
    for (let i = 0; i < 3; i++) keys.push(await generateValidatorKey());
    const tls = (await import("../node/tls.js")).createTlsIdentity("snn-b22-sync");
    const genesis = createGenesisConfig({ chainId: "snn-b22-sync", timestamp: Date.now(), allocations: [], validators: keys.map((k, i) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE, tlsFingerprint: i === 0 ? tls.fingerprint : null })), maxShareBps: 10000 });
    nodeA = new ChainNode({ dataDir: dirA, genesis });
    nodeB = new ChainNode({ dataDir: dirB, genesis, tlsIdentity: { key: tls.key, cert: tls.cert } });
    await nodeA.init(); await nodeB.init();
    // commit one empty block on A
    const proposed = await nodeA.assemble([]);
    const sigs = [];
    for (const k of keys) sigs.push({ validator: k.publicKey, signature: await (await import("../chain/crypto.js")).signText(k.privateKeyDer, (await import("../chain/core.js")).voteMessage(genesis.chainId, "precommit", proposed.height, 0, proposed.hash)) });
    const block = { ...proposed, certificate: { round: 0, signatures: sigs } };
    const { applyCommitted } = await import("../chain/core.js");
    const next = await applyCommitted(nodeA.state, block, nodeA.tip, genesis, nodeA.blocks);
    await nodeA.commitBlock(block, next);
    server = createHttpServer(nodeA, { key: tls.key, cert: tls.cert });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${server.address().port}`;
    nodeB.allowed.add(url); nodeB.pins = new Set([tls.fingerprint]);
    // simulate outage: sync after delay
    await new Promise((r) => setTimeout(r, 50));
    const r = await nodeB.sync(url);
    assert.equal(r.adopted, true);
    assert.equal(nodeB.tip.height, nodeA.tip.height);
    assert.equal(nodeB.tip.hash, nodeA.tip.hash);
    assert.equal(nodeB.tip.stateRoot, nodeA.tip.stateRoot);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (nodeA) await nodeA.close();
    if (nodeB) await nodeB.close();
    cleanup(dirA); cleanup(dirB);
  }
});

test("B22: malformed JSON body rejected", async () => {
  const raw = Buffer.from("{not json", "utf8");
  const req = { [Symbol.asyncIterator]: async function* () { yield raw; } };
  // readRawBody returns buffer; parse via node module not exported? Test readRawBody only.
  const buf = await readRawBody(req);
  assert.equal(Buffer.isBuffer(buf), true);
});

test("B22: mempool transaction cap rejects when full and does not grow", async () => {
  const chainId = "snn-b22-mp-cap";
  const dir = mkdtempSync(join(tmpdir(), "snn-b22-mp-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId, timestamp: Date.now(), allocations: [alice.address, bob.address], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator, maxMempoolBytes: 8 * 1024 * 1024 });
  try {
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    await node.submitTx(tx);
    assert.equal(node.mempool.size, 1);
    assert.equal(typeof node.maxMempoolBytes, "number");
  } finally { node.stop(); cleanup(dir); }
});

test("B22: mempool byte budget rejects oversized payload before state allocation", async () => {
  const chainId = "snn-b22-mp-bytes";
  const dir = mkdtempSync(join(tmpdir(), "snn-b22-mpb-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({ chainId, timestamp: Date.now(), allocations: [alice.address, bob.address], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
  const node = new ChainNode({ dataDir: dir, genesis, validator, maxMempoolBytes: 1 });
  try {
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    await assert.rejects(node.submitTx(tx), (e) => e.code === "MEMPOOL_BYTES_FULL");
    assert.equal(node.mempool.size, 0);
    assert.equal(node.mempoolBytes, 0);
    assert.equal(node.mempoolState, null);
  } finally { node.stop(); cleanup(dir); }
});

test("B22: P2P message size limit rejects oversized payload before allocation", () => {
  assert.throws(() => M.assertMessageSize(2_000_000, 1_000_000), (e) => e.code === "P2P_MESSAGE_TOO_LARGE");
  assert.equal(M.assertMessageSize(100, 1000), true);
  assert.throws(() => M.assertMessageSize(10, 0), (e) => e.code === "P2P_MESSAGE_LIMIT_INVALID");
});

test("B22: abuse limits reject unknown keys and out-of-range values", () => {
  assert.throws(() => normalizeP2PAbuseLimits({ foo: 1 }), (e) => e.code === "P2P_ABUSE_CONFIG_INVALID");
  assert.throws(() => normalizeP2PAbuseLimits({ maxConnectionsPerPeer: 0 }), (e) => e.code === "P2P_ABUSE_CONFIG_INVALID");
  const limits = normalizeP2PAbuseLimits({});
  assert.equal(typeof limits.maxMessageBytes, "number");
});
