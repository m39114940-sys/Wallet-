// Integration test: four real validator processes over real HTTP, with real signatures.
// Covers: agreement on certified blocks, a crash that the chain survives, refused forged and tampered
// blocks, double-sign evidence that slashes and jails, a halt when too few validators are alive,
// and a restarted validator catching up from its own disk and its peers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import https from "node:https";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { applyCommitted, buildBlock, genesisBlock, txId, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { peerRequest, createTlsIdentity } from "../node/tls.js";
import { ChainNode, createHttpServer, makeLimiter } from "../node/node.js";
import { StorageLock } from "../node/storage-lock.js";
import { RecordLog } from "../js/record-log.js";
import { createAccount } from "../js/signing.js";

test("node shutdown awaits an attached durable validator signer before releasing storage", async () => {
  const node = Object.create(ChainNode.prototype);
  let releaseSigner;
  let signerClosed = false;
  let storageReleased = false;
  node.closing = false;
  node.closed = false;
  node.initialized = true;
  node.activeSyncs = new Set();
  node.queue = Promise.resolve();
  node.timer = null;
  node.dialTimer = null;
  node.syncTimer = null;
  node.validator = {
    closeAsync: async () => {
      await new Promise((resolve) => { releaseSigner = resolve; });
      signerClosed = true;
    },
  };
  node.storageLock = {
    token: {},
    release: () => {
      assert.equal(signerClosed, true, "signer must finish closing before node storage is unlocked");
      storageReleased = true;
      node.storageLock.token = null;
    },
  };

  const closing = node.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(storageReleased, false, "node storage remains locked while signer shutdown is pending");
  releaseSigner();
  await closing;
  assert.equal(signerClosed, true);
  assert.equal(storageReleased, true);
  assert.equal(node.closed, true);
});

test("SNN transaction status distinguishes local pending, committed, and local not-found", async () => {
  const sender = await makeAccount();
  const committedTx = await signedTransfer(sender, "snn1recipient", "1", 0);
  const pendingTx = await signedTransfer(sender, "snn1recipient", "1", 1);
  const committedId = txId(committedTx);
  const pendingId = txId(pendingTx);
  const missingId = "f".repeat(64);
  const node = Object.create(ChainNode.prototype);
  node.storageFault = null;
  node.blocks = [
    { height: 0, hash: "genesis", txs: [] },
    { height: 1, hash: "block-one", txs: [committedTx] },
  ];
  node.mempool = new Map([[pendingId, pendingTx]]);
  node.evmReceipts = new Map();
  node.evmTransactions = new Map();
  node.snnTransactions = new Map();
  node.receiptIndex = { height: -1, hash: null };

  assert.deepEqual(node.transactionStatus(committedId), {
    txId: committedId, status: "COMMITTED", scope: "local-chain",
    included: true, finalized: false, finality: false,
    height: 1, blockHash: "block-one",
  });
  assert.deepEqual(node.transactionStatus(pendingId), {
    txId: pendingId, status: "PENDING_LOCAL", scope: "local-node",
    included: false, finalized: false, durable: false, finality: false,
  });
  assert.deepEqual(node.transactionStatus(missingId), {
    txId: missingId, status: "NOT_FOUND", scope: "local-node",
    included: false, finalized: false, finality: false,
  });
  assert.throws(() => node.transactionStatus("not-a-hash"), { code: "BAD_TX_ID" });
});

test("SNN transaction status index drops transactions orphaned by a local reorg", async () => {
  const sender = await makeAccount();
  const orphanedTx = await signedTransfer(sender, "snn1orphan", "1", 0);
  const replacementTx = await signedTransfer(sender, "snn1replacement", "1", 1);
  const orphanedId = txId(orphanedTx);
  const replacementId = txId(replacementTx);
  const node = Object.create(ChainNode.prototype);
  node.storageFault = null;
  node.blocks = [
    { height: 0, hash: "genesis", txs: [] },
    { height: 1, hash: "orphaned-block", txs: [orphanedTx] },
  ];
  node.mempool = new Map();
  node.evmReceipts = new Map();
  node.evmTransactions = new Map();
  node.snnTransactions = new Map();
  node.receiptIndex = { height: -1, hash: null };

  assert.equal(node.transactionStatus(orphanedId).status, "COMMITTED");
  node.blocks = [
    { height: 0, hash: "genesis", txs: [] },
    { height: 1, hash: "replacement-block", txs: [replacementTx] },
  ];

  assert.deepEqual(node.transactionStatus(orphanedId), {
    txId: orphanedId, status: "NOT_FOUND", scope: "local-node",
    included: false, finalized: false, finality: false,
  });
  assert.deepEqual(node.transactionStatus(replacementId), {
    txId: replacementId, status: "COMMITTED", scope: "local-chain",
    included: true, finalized: false, finality: false,
    height: 1, blockHash: "replacement-block",
  });
});

test("HTTP transaction status route reports committed and pending local states and rejects malformed IDs", async () => {
  const sender = await makeAccount();
  const committedTx = await signedTransfer(sender, "snn1committed", "1", 0);
  const pendingTx = await signedTransfer(sender, "snn1pending", "1", 1);
  const committedId = txId(committedTx);
  const pendingId = txId(pendingTx);
  const node = Object.create(ChainNode.prototype);
  node.storageFault = null;
  node.blocks = [
    { height: 0, hash: "genesis", txs: [] },
    { height: 1, hash: "block-one", txs: [committedTx] },
  ];
  node.mempool = new Map([[pendingId, pendingTx]]);
  node.evmReceipts = new Map();
  node.evmTransactions = new Map();
  node.snnTransactions = new Map();
  node.receiptIndex = { height: -1, hash: null };
  node.run = (fn) => Promise.resolve().then(fn);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const committed = await fetch(`${base}/tx-status?txId=${committedId}`);
    assert.equal(committed.status, 200);
    assert.deepEqual(await committed.json(), {
      txId: committedId, status: "COMMITTED", scope: "local-chain",
      included: true, finalized: false, finality: false,
      height: 1, blockHash: "block-one",
    });
    const pending = await fetch(`${base}/tx-status?txId=${pendingId}`);
    assert.equal(pending.status, 200);
    assert.deepEqual(await pending.json(), {
      txId: pendingId, status: "PENDING_LOCAL", scope: "local-node",
      included: false, finalized: false, durable: false, finality: false,
    });
    const malformed = await fetch(`${base}/tx-status?txId=invalid`);
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).code, "BAD_TX_ID");
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});
test("block pagination clamps hostile limits and bounds serialized page size", () => {
  const node = Object.create(ChainNode.prototype);
  node.blocks = Array.from({ length: 300 }, (_, height) => ({ height, hash: String(height) }));

  assert.equal(node.blocksFrom(0, -1).length, 1, "negative limits cannot request almost the entire chain");
  assert.equal(node.blocksFrom(0, 0).length, 1, "zero limits are clamped to one block");
  assert.equal(node.blocksFrom(0, 1_000_000).length, 200, "large limits are capped");
  assert.equal(node.blocksFrom(-10, 2)[0].height, 0, "negative offsets start at genesis");

  node.blocks = Array.from({ length: 10 }, (_, height) => ({ height, payload: "x".repeat(1_000_000) }));
  const page = node.blocksFrom(0, 200);
  assert.ok(page.length > 0 && page.length < 10, "byte budget creates a shorter page");
  assert.ok(Buffer.byteLength(JSON.stringify(page), "utf8") <= 4_000_000, "serialized page stays within byte budget");
  assert.equal(node.blocksFrom(page.length, 200)[0].height, page.length, "the next page continues without gaps");
});

test("concurrent sync requests to one peer share a single in-flight operation", async () => {
  const node = Object.create(ChainNode.prototype);
  node.closing = false;
  node.closed = false;
  node.activeSyncs = new Set();
  node.syncTasks = new Map();
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  node.syncInternal = async (url) => {
    calls++;
    assert.equal(url, "https://peer.example");
    await gate;
    return { adopted: false, height: 7 };
  };

  const first = node.sync("https://peer.example");
  const second = node.sync("https://peer.example");
  assert.strictEqual(second, first, "same-peer callers receive the same promise");
  await Promise.resolve();
  assert.equal(calls, 1, "only one download/replay operation starts");
  assert.equal(node.activeSyncs.size, 1);

  release();
  assert.deepEqual(await first, { adopted: false, height: 7 });
  assert.equal(node.activeSyncs.size, 0);
  assert.equal(node.syncTasks.size, 0);
});

test("sync rejects an aggregate peer response larger than its memory budget", async () => {
  const tls = createTlsIdentity("snn-sync-budget");
  const payload = JSON.stringify([{ height: 1, hash: "x", payload: "x".repeat(2_000) }]);
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(404);
      res.end();
      return;
    }
    const page = req.url === "/blocks?from=0&limit=1"
      ? [{ height: 0, hash: "genesis" }]
      : JSON.parse(payload);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(page));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const node = Object.create(ChainNode.prototype);
  node.allowed = new Set([url]);
  node.pins = new Set([tls.fingerprint]);
  node.tlsIdentity = null;
  node.genesis = {};
  node.blocks = [{ height: 0, hash: "genesis" }];
  node.maxSyncBytes = 1_024; // lower test-only budget
  node.activeSyncs = new Set(); // sync() tracks in-flight work; this test uses a prototype-only fixture.
  try {
    await assert.rejects(node.sync(url), { code: "SYNC_TOO_LARGE" });
    assert.equal(node.blocks.length, 1, "an over-budget candidate is never adopted");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("sync refuses a shorter peer chain without rolling back committed local blocks", async () => {
  const tls = createTlsIdentity("snn-sync-stale");
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(404);
      res.end();
      return;
    }
    const page = req.url === "/blocks?from=0&limit=200"
      ? [{ height: 0, hash: "genesis" }]
      : [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(page));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const localBlocks = [
    { height: 0, hash: "genesis" },
    { height: 1, hash: "locally-committed" },
  ];
  const localState = { marker: "must-not-roll-back" };
  const node = Object.create(ChainNode.prototype);
  node.allowed = new Set([url]);
  node.pins = new Set([tls.fingerprint]);
  node.tlsIdentity = null;
  node.genesis = { rules: "testnet" };
  node.blocks = localBlocks;
  node.state = localState;
  node.storageFault = null;
  node.maxSyncBytes = 1_024 * 1_024;
  node.activeSyncs = new Set();
  node.closing = false;
  node.closed = false;
  try {
    await assert.rejects(node.sync(url), { code: "REORG_BELOW_COMMITTED" });
    assert.equal(node.blocks, localBlocks, "a stale peer cannot replace the local committed prefix");
    assert.equal(node.state, localState, "a stale peer cannot replace the local state");
    assert.equal(node.blocks.at(-1).hash, "locally-committed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("sync leaves the local chain and state untouched when a peer fails after a partial page", async () => {
  const tls = createTlsIdentity("snn-sync-interrupted");
  let requests = 0;
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(404);
      res.end();
      return;
    }
    requests++;
    if (req.url === "/blocks?from=0&limit=200") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ height: 1, hash: "unverified-candidate" }]));
      return;
    }
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "simulated peer interruption" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const localBlocks = [{ height: 0, hash: "genesis" }];
  const localState = { marker: "unchanged" };
  const node = Object.create(ChainNode.prototype);
  node.allowed = new Set([url]);
  node.pins = new Set([tls.fingerprint]);
  node.tlsIdentity = null;
  node.genesis = {};
  node.blocks = localBlocks;
  node.state = localState;
  node.storageFault = null;
  node.maxSyncBytes = 1_024 * 1_024;
  node.activeSyncs = new Set();
  node.closing = false;
  node.closed = false;
  try {
    await assert.rejects(node.sync(url), { code: "SYNC_FAILED" });
    assert.equal(requests, 2, "sync requested the next page and observed the peer failure");
    assert.equal(node.blocks, localBlocks, "the local block array is not replaced by a partial response");
    assert.equal(node.state, localState, "the local state is not replaced by a partial response");
    assert.deepEqual(node.blocks, [{ height: 0, hash: "genesis" }]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("rate limiter has a hard cap on tracked remote addresses", () => {
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const allow = makeLimiter();
    for (let i = 0; i < 10_000; i++) assert.equal(allow(`remote-${i}`), true);
    assert.equal(allow("overflow-address"), false, "new addresses fail closed at capacity");
    now += 60_001;
    assert.equal(allow("overflow-address"), true, "expired buckets are reclaimed");
  } finally {
    Date.now = originalNow;
  }
});


test("rate limiter reclaims expired least-recently-used buckets without scanning active entries", () => {
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  try {
    const allow = makeLimiter({ maxBuckets: 2 });
    assert.equal(allow("a"), true);
    assert.equal(allow("b"), true);
    now += 30_000;
    assert.equal(allow("a"), true, "access refreshes a bucket and moves it to the newest position");
    now += 30_001;
    assert.equal(allow("c"), true, "the expired oldest bucket is reclaimed");
    assert.equal(allow("d"), false, "a recently active bucket is not evicted");
  } finally {
    Date.now = originalNow;
  }
});

test("rate limiter rejects an invalid capacity", () => {
  assert.throws(() => makeLimiter({ maxBuckets: 0 }), TypeError);
  assert.throws(() => makeLimiter({ maxBuckets: 1.5 }), TypeError);
});

test("rate limiter enforces the 400-request burst and refills 200 per second", () => {
  const originalNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  try {
    const allow = makeLimiter();
    for (let i = 0; i < 400; i++) {
      assert.equal(allow("remote"), true, `burst request ${i + 1} is allowed`);
    }
    assert.equal(allow("remote"), false, "the request beyond the burst is refused");
    now += 5; // 200 tokens per second -> exactly one token
    assert.equal(allow("remote"), true, "the refilled token is allowed");
    assert.equal(allow("remote"), false, "a second request at the same instant is refused");
    now += 1_000; // one second -> 200 tokens
    for (let i = 0; i < 200; i++) {
      assert.equal(allow("remote"), true, `refilled request ${i + 1} is allowed`);
    }
    assert.equal(allow("remote"), false, "refill stops at the sustained rate");
  } finally {
    Date.now = originalNow;
  }
});

test("HTTP rate limiter refuses over-limit requests deterministically and recovers after refill", async () => {
  const originalNow = Date.now;
  let now = 3_000_000;
  Date.now = () => now;
  const server = createHttpServer({ status: () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (let i = 0; i < 400; i++) {
      const response = await fetch(`${base}/status`);
      assert.equal(response.status, 200, `request ${i + 1} inside the burst is allowed`);
      await response.arrayBuffer();
    }
    const limited = await fetch(`${base}/status`);
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).code, "RATE_LIMITED");
    now += 5;
    const refilled = await fetch(`${base}/status`);
    assert.equal(refilled.status, 200, "the first request after a token refills is allowed");
    await refilled.arrayBuffer();
    const limitedAgain = await fetch(`${base}/status`);
    assert.equal(limitedAgain.status, 429, "a second request at the same instant is refused");
    await limitedAgain.arrayBuffer();
  } finally {
    Date.now = originalNow;
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});



const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-testnet-itest";
const ROUND_MS = 600;
const procs = new Map(); // name -> child process
let dir;
let alice;
let bob;
let validators;
let pins;
const KEY_PASSPHRASE = "network-test-passphrase";
let clientId; // validator 0's identity, presented as the client certificate
let nodes;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startNode(name, port, validatorIndex, peerUrls) {
  const args = [
    CLI,
    "--port", String(port),
    "--data", join(dir, name),
    "--genesis", join(dir, "genesis.json"),
    "--validator-key", join(dir, `validator-${validatorIndex}.json`),
    "--round-ms", String(ROUND_MS),
  ];
  for (const p of peerUrls) args.push("--peer", p);
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: KEY_PASSPHRASE },
  });
  child.stderr.on("data", (d) => process.env.SNN_TEST_DEBUG && process.stderr.write(d));
  procs.set(name, child);
  return { name, url: `https://127.0.0.1:${port}` };
}

async function get(node, path) {
  const res = await peerRequest({ url: node.url, path, pins, identity: clientId });
  return { status: res.status, body: res.body };
}

async function post(node, path, body, headers = {}) {
  const res = await peerRequest({ url: node.url, method: "POST", path, body, headers, pins, identity: clientId });
  return { status: res.status, body: res.body };
}

async function waitFor(predicate, label, timeoutMs = 30_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last) return last;
    } catch {
      /* node not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const height = async (node) => (await get(node, "/status")).body.height;
const balanceUnits = async (node, address) => (await get(node, `/balance?address=${address}`)).body.units;

async function killNode(name) {
  const child = procs.get(name);
  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
}

test("incremental sync refuses a stale suffix if a block commits during peer download", async () => {
  const tls = createTlsIdentity("snn-sync-race");
  const genesis = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
  const genesisBlock_ = genesisBlock(genesis);
  const remoteBlock = await certifiedBlock(buildBlock({
    height: 1,
    timestamp: Math.max(Date.now(), genesisBlock_.timestamp + 1),
    prevHash: genesisBlock_.hash,
    txs: [],
  }), 0, [1, 2, 3]);
  const localBlock = await certifiedBlock(buildBlock({
    height: 1,
    timestamp: Math.max(Date.now() + 1, genesisBlock_.timestamp + 2),
    prevHash: genesisBlock_.hash,
    txs: [],
  }), 0, [1, 2, 3]);
  let releaseSuffix;
  let suffixRequested;
  const requested = new Promise((resolve) => { suffixRequested = resolve; });
  const gate = new Promise((resolve) => { releaseSuffix = resolve; });
  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ chainId: genesis.chainId, height: 1, tipHash: remoteBlock.hash }));
      return;
    }
    if (req.url === "/blocks?from=0&limit=1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([genesisBlock_]));
      return;
    }
    if (req.url === "/blocks?from=1&limit=200") {
      suffixRequested();
      await gate;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([remoteBlock]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const node = new ChainNode({
    dataDir: join(dir, "incremental-sync-race"),
    genesis,
    validator: null,
    tlsIdentity: null,
    storage: "log",
  });
  try {
    await node.init();
    node.allowed.add(url);
    node.pins = new Set([tls.fingerprint]);
    const sync = node.sync(url);
    await requested;
    const localState = await applyCommitted(node.state, localBlock, node.tip, genesis, node.blocks);
    await node.commitBlock(localBlock, localState);
    releaseSuffix();
    await assert.rejects(sync, (error) => error.code === "SYNC_STALE");
    assert.equal(node.tip.hash, localBlock.hash, "the concurrent local commit must remain the canonical tip");
    assert.equal(node.tip.height, 1);
  } finally {
    releaseSuffix();
    await node.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("incremental sync validates and appends a five-block missing suffix", async () => {
  const tls = createTlsIdentity("snn-incremental-sync-five");
  const genesis = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
  const genesisBlock_ = genesisBlock(genesis);
  const suffix = [];
  let parent = genesisBlock_;
  for (let height = 1; height <= 5; height++) {
    const block = await certifiedBlock(
      buildBlock({
        height,
        timestamp: Math.max(Date.now(), parent.timestamp + 1),
        prevHash: parent.hash,
        txs: [],
      }),
      0,
      [1, 2, 3],
    );
    suffix.push(block);
    parent = block;
  }
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ chainId: genesis.chainId, height: suffix.length, tipHash: suffix.at(-1).hash }));
      return;
    }
    const page = req.url === "/blocks?from=0&limit=1"
      ? [genesisBlock_]
      : req.url === "/blocks?from=1&limit=200" ? suffix : [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(page));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const node = new ChainNode({
    dataDir: join(dir, "incremental-sync-five-block-relay"),
    genesis,
    validator: null,
    tlsIdentity: null,
    storage: "log",
  });
  try {
    await node.init();
    node.allowed.add(url);
    node.pins = new Set([tls.fingerprint]);
    const originalBlocks = node.blocks;
    const result = await node.sync(url);
    assert.deepEqual(result, { adopted: true, height: 5 });
    assert.notStrictEqual(node.blocks, originalBlocks);
    assert.equal(node.blocks.length, 6, "the local genesis plus all five missing blocks are retained");
    assert.equal(node.blocks[0].hash, originalBlocks[0].hash);
    assert.equal(node.tip.hash, suffix.at(-1).hash);
    assert.deepEqual(node.blocks.slice(1).map((block) => block.hash), suffix.map((block) => block.hash));
    assert.equal(node.state !== null, true);
    assert.equal(node.status().validator, false, "the receiving relay never becomes a validator");
  } finally {
    await node.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

// A certificate signed by the given validator indexes, for a block the test builds itself.
async function certifiedBlock(block, round, signers) {
  const signatures = [];
  for (const i of signers) {
    const v = validators[i - 1];
    const message = voteMessage(CHAIN, "precommit", block.height, round, block.hash);
    signatures.push({ validator: v.publicKey, signature: await signText(v.privateKeyDer, message) });
  }
  return { ...block, certificate: { round, signatures } };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "snn-net-"));
  alice = await makeAccount(CHAIN);
  bob = await makeAccount(CHAIN);
  // Validator keys are encrypted, so every node must open its file with the passphrase.
  ({ validators } = await initNetwork(dir, CHAIN, [alice.address, bob.address], { passphrase: KEY_PASSPHRASE }));
  pins = new Set(validators.map((v) => v.tls.fingerprint));
  clientId = { key: validators[0].tls.key, cert: validators[0].tls.cert };
});

after(async () => {
  // Do not remove the shared fixture directory while validator child processes are
  // still closing their journals and storage files. SIGTERM is asynchronous.
  const children = [...procs.values()];
  await Promise.all(children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const onExit = () => resolve();
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      child.off("exit", onExit);
      resolve();
      return;
    }
    child.kill("SIGTERM");
  })));
  rmSync(dir, { recursive: true, force: true });
});

test("four validators agree on certified blocks, survive a crash, and punish double signing", async () => {
  const ports = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  // Full mesh: every validator knows every other one from the start.
  nodes = ports.map((port, i) =>
    startNode(`v${i + 1}`, port, i + 1, urls.filter((_, j) => j !== i)),
  );
  const [v1, v2, v3, v4] = nodes;
  for (const n of nodes) await waitFor(() => get(n, "/status"), `${n.name} up`);

  // 1. A transfer through validator 1 is gossiped, certified by a quorum, and seen by everyone.
  const pay = await signedTransfer(alice, bob.address, "3", 0);
  assert.equal((await post(v1, "/tx", pay)).status, 200);
  await waitFor(async () => (await balanceUnits(v4, bob.address)) === "103000000", "block 1 on v4");
  await waitFor(async () => (await height(v1)) === 1 && (await height(v2)) === 1 && (await height(v3)) === 1, "height 1 everywhere");
  const block1 = (await get(v3, "/blocks?from=1")).body[0];
  assert.ok(block1.certificate.signatures.length >= 3, "block carries a quorum certificate");
  assert.equal((await get(v1, "/status")).body.tipHash, (await get(v4, "/status")).body.tipHash);

  // 2. Forgeries are refused: a replayed transfer, a changed amount, and a block with one signature only.
  const replay = await post(v2, "/tx", pay);
  assert.equal(replay.status, 400);
  assert.equal(replay.body.code, "NONCE_ALREADY_USED");
  const forged = await post(v1, "/tx", { ...pay, amount: "300" });
  assert.equal(forged.body.code, "BAD_SIGNATURE");

  const tip = (await get(v1, "/status")).body;
  const honest = await certifiedBlock(
    buildBlock({ height: tip.height + 1, timestamp: Date.now(), prevHash: tip.tipHash, txs: [] }),
    0,
    [1, 2, 3],
  );
  const oneSigner = { ...honest, certificate: { round: 0, signatures: [honest.certificate.signatures[0]] } };
  const noQuorum = await post(v1, "/block", oneSigner);
  assert.equal(noQuorum.status, 400);
  assert.equal(noQuorum.body.code, "NO_QUORUM");
  assert.equal(await height(v1), tip.height, "refused blocks do not move the chain");

  // 3. Validator 4 goes down. Three of four is more than two thirds, so the chain keeps going.
  await killNode("v4");
  const pay2 = await signedTransfer(bob, alice.address, "1", 0);
  assert.equal((await post(v2, "/tx", pay2)).status, 200);
  await waitFor(async () => (await balanceUnits(v3, alice.address)) === "98000000", "payment with v4 down");
  assert.equal(await balanceUnits(v1, alice.address), "98000000");

  // 4. Double signing: validator 4 signs two different precommits for height 1. Evidence is gossiped,
  //    included in a block, and the validator loses 5% of its stake and is jailed.
  const culprit = validators[3];
  const sign = (target) => signText(culprit.privateKeyDer, voteMessage(CHAIN, "precommit", 1, 0, target));
  const blockA = "a".repeat(64);
  const blockB = "b".repeat(64);
  const evidence = {
    type: "precommit",
    validator: culprit.publicKey,
    height: 1,
    round: 0,
    blockA,
    signatureA: await sign(blockA),
    blockB,
    signatureB: await sign(blockB),
  };
  assert.equal((await post(v2, "/evidence", evidence)).status, 200);
  const jailed = async (node) => {
    const info = (await get(node, "/validators")).body.validators;
    return info.find((v) => v.publicKey === culprit.publicKey);
  };
  await waitFor(async () => (await jailed(v1))?.jailed === true, "validator 4 jailed on v1");
  await waitFor(async () => (await jailed(v3))?.jailed === true, "validator 4 jailed on v3");
  assert.equal((await jailed(v1)).stake, "950000000");

  // 5. With validator 4 jailed, three active validators remain, and all of them are needed.
  //    Stopping one of them leaves two, which is not enough, so the chain must halt, not split.
  await killNode("v3");
  const before_ = await height(v1);
  await new Promise((r) => setTimeout(r, 3_000));
  assert.equal(await height(v1), before_, "two active validators cannot finalize");

  // 6. Validator 3 restarts from its own disk and catches up with the peers.
  startNode("v3", ports[2], 3, [urls[0], urls[1]]);
  await waitFor(() => get(v3, "/status"), "v3 back up");
  const pay3 = await signedTransfer(alice, bob.address, "2", 1);
  assert.equal((await post(v1, "/tx", pay3)).status, 200);
  await waitFor(async () => (await balanceUnits(v3, bob.address)) === "104000000", "payment after restart on v3");
  await waitFor(async () => (await height(v2)) === (await height(v3)), "v2 and v3 at one height");
  assert.equal(await balanceUnits(v2, alice.address), "96000000");
  assert.equal((await get(v1, "/status")).body.tipHash, (await get(v2, "/status")).body.tipHash);

  // 7. Peers cannot be added from the network. A forged header adds nothing, /peers is gone,
  //    and /sync refuses any address that the operator did not configure.
  await peerRequest({ url: v1.url, path: "/status", headers: { "x-peer-url": "https://127.0.0.1:1" }, pins, identity: clientId });
  await assert.rejects(peerRequest({ url: v1.url, path: "/status", pins: new Set(["0".repeat(64)]) }), { code: "TLS_PIN_MISMATCH" });
  assert.ok(!(await get(v1, "/status")).body.peers.includes("https://127.0.0.1:1"));

  // Mutual TLS: a client certificate that is not a validator pin is dropped by the server, and so is
  // a client that presents no certificate at all. Both fail before any request is processed.
  const outsider = createTlsIdentity("outsider-node");
  await assert.rejects(peerRequest({ url: v1.url, path: "/status", pins, identity: outsider }));
  await assert.rejects(peerRequest({ url: v1.url, path: "/status", pins }));
  assert.equal((await post(v1, "/peers", { url: "https://127.0.0.1:1" })).status, 404);
  const foreignSync = await post(v1, "/sync", { url: "https://127.0.0.1:1" });
  assert.equal(foreignSync.status, 400);
  assert.equal(foreignSync.body.code, "PEER_NOT_ALLOWED");

  // 8. A bounded flood leaves the node serving requests. The deterministic 400-token burst,
  //    over-limit refusal, refill boundary and 429 response are covered by the direct limiter
  //    and HTTP rate-limiter tests above; this TLS integration step must not depend on client
  //    scheduling to exceed the refill rate.
  for (let batch = 0; batch < 2; batch++) {
    const statuses = await Promise.all(
      Array.from({ length: 50 }, () => get(v1, "/status").then((r) => r.status)),
    );
    assert.ok(statuses.every((status) => status === 200 || status === 429), "flood responses are only allowed or rate limited");
  }
  await waitFor(async () => (await get(v1, "/status")).status === 200, "node serves requests after the flood", 10_000);
});


test("sync rejects a longer peer fork that rewrites the local committed prefix", async () => {
  const tls = createTlsIdentity("snn-sync-long-fork");
  const fork = [
    { height: 0, hash: "genesis" },
    { height: 1, hash: "peer-conflicting-block" },
    { height: 2, hash: "peer-extension-2" },
    { height: 3, hash: "peer-extension-3" },
    { height: 4, hash: "peer-extension-4" },
  ];
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(404);
      res.end();
      return;
    }
    const from = Number(new URL(req.url, "https://peer.example").searchParams.get("from") ?? 0);
    const limit = Number(new URL(req.url, "https://peer.example").searchParams.get("limit") ?? 200);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(fork.slice(from, from + limit)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const localBlocks = [
    { height: 0, hash: "genesis" },
    { height: 1, hash: "locally-committed" },
    { height: 2, hash: "local-extension" },
  ];
  const localState = { marker: "preserve-local-committed-state" };
  const node = Object.create(ChainNode.prototype);
  node.allowed = new Set([url]);
  node.pins = new Set([tls.fingerprint]);
  node.tlsIdentity = null;
  node.genesis = { rules: "testnet" };
  node.blocks = localBlocks;
  node.state = localState;
  node.storageFault = null;
  node.maxSyncBytes = 1_024 * 1_024;
  node.activeSyncs = new Set();
  node.closing = false;
  node.closed = false;
  try {
    await assert.rejects(node.sync(url), { code: "REORG_BELOW_COMMITTED" });
    assert.equal(node.blocks, localBlocks, "a longer peer fork cannot replace the local committed chain");
    assert.equal(node.state, localState, "a longer peer fork cannot replace the local state");
    assert.equal(node.blocks.at(-1).hash, "local-extension");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});




test("sync does not adopt a longer candidate that fails full chain replay", async () => {
  const tls = createTlsIdentity("snn-sync-invalid-candidate");
  const genesis = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
  const localGenesis = genesisBlock(genesis);
  const candidate = [
    localGenesis,
    {
      height: 1,
      timestamp: Date.now(),
      prevHash: localGenesis.hash,
      txs: [],
      hash: "invalid-uncertified-candidate",
    },
  ];
  const requestedPages = [];
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(404);
      res.end();
      return;
    }
    requestedPages.push(req.url);
    const from = Number(new URL(req.url, "https://peer.example").searchParams.get("from") ?? 0);
    const limit = Number(new URL(req.url, "https://peer.example").searchParams.get("limit") ?? 200);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(candidate.slice(from, from + limit)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const localBlocks = [localGenesis];
  const localState = { marker: "preserve-state-after-invalid-replay" };
  const node = Object.create(ChainNode.prototype);
  node.allowed = new Set([url]);
  node.pins = new Set([tls.fingerprint]);
  node.tlsIdentity = null;
  node.genesis = genesis;
  node.blocks = localBlocks;
  node.state = localState;
  node.storageFault = null;
  node.maxSyncBytes = 1_024 * 1_024;
  node.activeSyncs = new Set();
  node.closing = false;
  node.closed = false;
  try {
    await assert.rejects(node.sync(url));
    assert.equal(node.blocks, localBlocks, "an invalid candidate is never installed");
    assert.equal(node.state, localState, "candidate replay failure cannot replace local state");
    assert.equal(node.blocks.length, 1);
    assert.equal(node.blocks[0].hash, localGenesis.hash);
    assert.deepEqual(requestedPages, ["/blocks?from=0&limit=200", "/blocks?from=2&limit=200"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});



test("sync fail-stops without publishing a valid candidate when local persistence fails", async () => {
  const tls = createTlsIdentity("snn-sync-persist-failure");
  const genesis = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
  const genesisBlock_ = genesisBlock(genesis);
  const block = await certifiedBlock(
    buildBlock({
      height: 1,
      timestamp: Math.max(Date.now(), genesisBlock_.timestamp + 1),
      prevHash: genesisBlock_.hash,
      txs: [],
    }),
    0,
    [1, 2, 3],
  );
  const candidate = [genesisBlock_, block];
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(404);
      res.end();
      return;
    }
    const query = new URL(req.url, "https://peer.example").searchParams;
    const from = Number(query.get("from") ?? 0);
    const limit = Number(query.get("limit") ?? 200);
    const page = candidate.slice(from, from + limit);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(page));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const localBlocks = [genesisBlock_];
  const localState = { marker: "must-remain-identical" };
  const persistenceError = new Error("simulated chain fsync failure");
  let stopped = false;
  const node = Object.create(ChainNode.prototype);
  Object.assign(node, {
    allowed: new Set([url]),
    pins: new Set([tls.fingerprint]),
    tlsIdentity: null,
    genesis,
    blocks: localBlocks,
    state: localState,
    storageFault: null,
    maxSyncBytes: 1_024 * 1_024,
    activeSyncs: new Set(),
    closing: false,
    closed: false,
    persist() { throw persistenceError; },
    stop() { stopped = true; },
  });
  try {
    await assert.rejects(node.sync(url), { code: "STORAGE_FAULT" });
    assert.equal(node.blocks, localBlocks, "the candidate block array is never published");
    assert.equal(node.state, localState, "the replayed candidate state is never published");
    assert.equal(node.storageFault, persistenceError, "the original persistence error remains available");
    assert.equal(stopped, true, "the node stops after uncertain durable storage");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});




async function verifySyncCrashRecovery(storage) {
  const tls = createTlsIdentity(`snn-sync-journal-crash-${storage}`);
  const genesis = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
  const genesisBlock_ = genesisBlock(genesis);
  const block = await certifiedBlock(
    buildBlock({
      height: 1,
      timestamp: Math.max(Date.now(), genesisBlock_.timestamp + 1),
      prevHash: genesisBlock_.hash,
      txs: [],
    }),
    0,
    [1, 2, 3],
  );
  const candidate = [genesisBlock_, block];
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/status") {
      res.writeHead(404);
      res.end();
      return;
    }
    const query = new URL(req.url, "https://peer.example").searchParams;
    const from = Number(query.get("from") ?? 0);
    const limit = Number(query.get("limit") ?? 200);
    const page = candidate.slice(from, from + limit);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(page));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const dataDir = join(dir, `sync-journal-crash-${storage}`);
  const journalError = new Error("simulated crash before consensus journal update");
  let node = new ChainNode({
    dataDir,
    genesis,
    validator: validators[0],
    tlsIdentity: null,
    storage,
  });
  let restarted = null;

  try {
    await node.init();
    node.allowed.add(url);
    node.pins = new Set([tls.fingerprint]);
    const originalBlocks = node.blocks;
    const originalState = node.state;
    node.consensusSafety.markCommitted = () => { throw journalError; };

    await assert.rejects(node.sync(url), { code: "STORAGE_FAULT" });
    assert.equal(node.blocks, originalBlocks, "the in-memory chain is not published after journal failure");
    assert.equal(node.state, originalState, "the in-memory state is not published after journal failure");
    assert.equal(node.storageFault, journalError, "the underlying journal error is retained");

    if (storage === "json") {
      const durable = JSON.parse(readFileSync(join(dataDir, "chain.json"), "utf8")).blocks;
      assert.equal(durable.at(-1).hash, block.hash, "the candidate chain reached the real chain.json file first");
      assert.equal(durable.at(-1).height, 1);
    } else {
      const durable = new RecordLog(join(dataDir, "blocks-log")).readAll();
      assert.equal(durable.at(-1).hash, block.hash, "the candidate block reached the real append-only log first");
      assert.equal(durable.at(-1).height, 1);
    }

    // Closing releases the real storage lock. A fresh ChainNode then reads the durable chain,
    // replays and verifies the candidate from Genesis, and reconciles the stale journal.
    await node.close();
    node = null;
    restarted = new ChainNode({
      dataDir,
      genesis,
      validator: validators[0],
      tlsIdentity: null,
      storage,
    });
    await restarted.init();

    assert.equal(restarted.tip.height, 1, "startup replay recovered the durable block");
    assert.equal(restarted.tip.hash, block.hash);
    assert.equal(restarted.consensusSafety.state.committedHeight, 1,
      "the real startup path reconciled the journal only after replay verification");
    assert.equal(restarted.consensusSafety.state.committedHash, block.hash);
  } finally {
    if (node) await node.close();
    if (restarted) await restarted.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("sync crash recovery uses real ChainNode startup replay (JSON storage)", async () => {
  await verifySyncCrashRecovery("json");
});

test("sync crash recovery uses real ChainNode startup replay (append-only log storage)", async () => {
  await verifySyncCrashRecovery("log");
});

test("node shutdown releases its storage lock and reports signer shutdown failure", async () => {
  const node = Object.create(ChainNode.prototype);
  const signerFailure = new Error("injected signer shutdown failure");
  let storageReleased = false;
  node.closing = false;
  node.closed = false;
  node.initialized = true;
  node.activeSyncs = new Set();
  node.queue = Promise.resolve();
  node.timer = null;
  node.dialTimer = null;
  node.syncTimer = null;
  node.validator = {
    closeAsync: async () => { throw signerFailure; },
  };
  node.storageLock = {
    token: {},
    release: () => {
      storageReleased = true;
      node.storageLock.token = null;
    },
  };

  await assert.rejects(node.close(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.includes(signerFailure));
    return true;
  });
  assert.equal(storageReleased, true, "node storage lock must be released even when signer shutdown fails");
  assert.equal(node.closed, true);
  assert.equal(node.initialized, false);
});

 
test("node refuses durable chain and consensus-safety writes after lock replacement", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-stale-node-lock-"));
  try {
    const allocation = await createAccount();
    const { genesis } = await initNetwork(join(dir, "network"), "stale-node-lock-test", [allocation.address], { count: 1, maxShareBps: 10_000 });
    const dataDir = join(dir, "node-data");
    const node = new ChainNode({ dataDir, genesis });
    await node.init();
    const committedChain = readFileSync(join(dataDir, "chain.json"), "utf8");
    renameSync(join(dataDir, ".snn-node-lock"), join(dir, "displaced-node-lock"));
    const replacementLock = new StorageLock(dataDir);
    replacementLock.acquire();
    try {
      assert.throws(() => node.persist(), /تغير مجلد قفل التخزين/);
      assert.throws(() => node.persistLog(), /تغير مجلد قفل التخزين/);
      node.consensusSafety = { markCommitted() { assert.fail("stale node must not update consensus safety state"); } };
      assert.throws(() => node.persistConsensusTip(node.blocks), /تغير مجلد قفل التخزين/);
      assert.equal(readFileSync(join(dataDir, "chain.json"), "utf8"), committedChain);
    } finally {
      replacementLock.release();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
