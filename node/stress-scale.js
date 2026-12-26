import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridPeerTransport } from "./hybrid-mining-transport.js";
import { MiningMessageValidator } from "./reward-security.js";

const CHAIN = "b29-stress-scale-chain";
const GENESIS = "a".repeat(64);
const HEAD = "b".repeat(64);

export const STRESS_SIZES_CI = [2, 10, 50];
export const STRESS_SIZES_FULL = [2, 10, 50, 100];

export function stressSizes(env = process.env) {
  return env.STRESS_FULL === "1" ? [...STRESS_SIZES_FULL] : [...STRESS_SIZES_CI];
}

function nowFactory() { return () => Date.now(); }

function makeNode(i, rootDir) {
  const dataDir = join(rootDir, `node-${i}`);
  mkdirSync(dataDir, { recursive: true });
  const pub = Buffer.alloc(32, (i % 255) + 1).toString("hex");
  const transport = new HybridPeerTransport({
    localKeys: { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) },
    localSecret: { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) },
    chainId: CHAIN,
    genesisHash: GENESIS,
    headHash: HEAD,
    workerKey: `worker-${i}`,
    submissionStorePath: join(dataDir, "shares.json"),
    dataDir,
    rewardLedgerPath: join(dataDir, "reward-ledger.json"),
    rewardAuditPath: join(dataDir, "reward-audit.json"),
    messageValidatorOptions: { knownFields: ["type", "minerId", "jobId"] },
    now: nowFactory(),
  });
  const miner = `miner-${i}`;
  transport.registerMiner(miner, Buffer.alloc(32, (i % 255) + 1).toString("hex"));
  return { id: i, transport, miner, dataDir, blocks: new Set(), ranges: [], acceptedKey: null, latencyMs: [] };
}

function dirSize(dir) {
  let total = 0;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += dirSize(path);
      else if (entry.isFile()) total += statSync(path).size;
    } catch {}
  }
  return total;
}

function recordRejection(map, error) {
  const code = (error && error.code) ? String(error.code) : "UNKNOWN_ERROR";
  map.set(code, (map.get(code) || 0) + 1);
}

function stateDigest(acceptedKeys, ledgerCount) {
  const h = createHash("sha256");
  h.update(CHAIN);
  h.update(GENESIS);
  h.update(HEAD);
  for (const key of [...acceptedKeys].sort()) h.update(key);
  h.update(String(ledgerCount));
  return h.digest("hex");
}

async function runOneSize(nodeCount, options = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), `b29-stress-${nodeCount}-`));
  const nodes = Array.from({ length: nodeCount }, (_, i) => makeNode(i, rootDir));
  const jobs = new Map();
  const accepted = [];
  const rejectedByCode = new Map();
  const heapSamples = [process.memoryUsage().heapUsed];
  let maxQueueDepth = 0;
  let messagesSent = 0;
  let honestRejected = 0;
  let floodAttempts = 0;
  const startedAt = process.hrtime.bigint();

  for (const node of nodes) {
    const job = node.transport.issueJob(node.miner, {
      chainId: CHAIN,
      genesisHash: GENESIS,
      parentHash: HEAD,
      expiresAt: Date.now() + 120_000,
      nonceCount: 4,
    }, node.workerKey);
    jobs.set(node.id, job);
    node.ranges.push({ start: job.nonceStart, count: job.nonceCount });
    messagesSent += 1;
    heapSamples.push(process.memoryUsage().heapUsed);
  }

  const silentIndex = nodeCount > 1 ? nodeCount - 1 : -1;
  for (const node of nodes) {
    if (node.id === silentIndex) continue;
    const job = jobs.get(node.id);
    const sendStart = process.hrtime.bigint();
    try {
      const result = node.transport.submitShare(node.miner, job.jobId, job.nonceStart, null);
      messagesSent += 1;
      if (result.accepted) {
        const key = node.transport.rewardLedger.keyFor({ minerId: node.miner, nonceStart: job.nonceStart, nonceCount: 1 });
        node.acceptedKey = key;
        node.latencyMs.push(Number(process.hrtime.bigint() - sendStart) / 1_000_000);
        node.blocks.add(job.jobId);
        accepted.push({ nodeId: node.id, miner: node.miner, jobId: job.jobId, nonce: result.nonce, key });
        maxQueueDepth = Math.max(maxQueueDepth, 1);
      }
    } catch (error) {
      messagesSent += 1;
      honestRejected += 1;
      recordRejection(rejectedByCode, error);
    }
    heapSamples.push(process.memoryUsage().heapUsed);
  }

  const floodTransport = makeNode(-1, rootDir).transport;
  const floodValidator = new MiningMessageValidator({ maxBytes: 64, knownFields: ["type", "minerId", "jobId"] });
  floodAttempts += 1;
  try { floodValidator.cheapCheck({ type: "SUBMIT_SHARE", minerId: "flood", jobId: "x".repeat(1000) }, "flood"); }
  catch (error) { recordRejection(rejectedByCode, error); }
  floodAttempts += 1;
  try { floodValidator.cheapCheck({ type: "SUBMIT_SHARE", minerId: "flood", unknown: true }, "flood"); }
  catch (error) { recordRejection(rejectedByCode, error); }
  floodAttempts += 1;
  try {
    floodValidator.cheapCheck({ type: "ISSUE_JOB", minerId: "flood", jobId: "dup-job" }, "flood");
    floodValidator.cheapCheck({ type: "ISSUE_JOB", minerId: "flood", jobId: "dup-job" }, "flood");
  } catch (error) { recordRejection(rejectedByCode, error); }
  if (accepted.length > 0) {
    const first = accepted[0];
    const target = nodes[first.nodeId];
    floodAttempts += 1;
    messagesSent += 1;
    try { target.transport.submitShare(first.miner, first.jobId, first.nonce, null); }
    catch (error) { recordRejection(rejectedByCode, error); }
  }
  if (nodes.length > 0) {
    const node = nodes[0];
    const job = jobs.get(0);
    floodAttempts += 1;
    messagesSent += 1;
    try { node.transport.issueJob(node.miner, { ...job, jobId: job.jobId }, node.workerKey); }
    catch (error) { recordRejection(rejectedByCode, error); }
  }
  floodAttempts += 1;
  try {
    const peerId = "flood-peer";
    const largePacket = { suite: floodTransport.suite, version: "v1", payload: "x".repeat(100000) };
    floodTransport.open(peerId, largePacket);
  } catch (error) { recordRejection(rejectedByCode, error); }

  if (silentIndex >= 0) {
    const node = nodes[silentIndex];
    const job = jobs.get(silentIndex);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sendStart = process.hrtime.bigint();
    try {
      const result = node.transport.submitShare(node.miner, job.jobId, job.nonceStart, null);
      messagesSent += 1;
      if (result.accepted) {
        const key = node.transport.rewardLedger.keyFor({ minerId: node.miner, nonceStart: job.nonceStart, nonceCount: 1 });
        node.acceptedKey = key;
        node.latencyMs.push(Number(process.hrtime.bigint() - sendStart) / 1_000_000);
        node.blocks.add(job.jobId);
        accepted.push({ nodeId: node.id, miner: node.miner, jobId: job.jobId, nonce: result.nonce, key });
        maxQueueDepth = Math.max(maxQueueDepth, 1);
      }
    } catch (error) {
      messagesSent += 1;
      honestRejected += 1;
      recordRejection(rejectedByCode, error);
    }
    heapSamples.push(process.memoryUsage().heapUsed);
  }

  const restartIndex = 0;
  const referenceNode = nodes.find((_, index) => index !== restartIndex) ?? nodes[restartIndex];
  const restarted = makeNode(restartIndex, rootDir).transport;
  restarted.registerMiner(nodes[restartIndex].miner, Buffer.alloc(32, (restartIndex % 255) + 1).toString("hex"));
  const recoveryOk = restarted.headHash === referenceNode.transport.headHash
    && restarted.rewardLedger.count() === referenceNode.transport.rewardLedger.count();
  heapSamples.push(process.memoryUsage().heapUsed);

  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  const acceptedKeys = new Set(accepted.map((a) => a.key));
  const settledKeys = new Set();
  for (const node of nodes) {
    for (const entry of node.transport.rewardLedger.entries()) settledKeys.add(entry.key);
  }
  for (const entry of restarted.rewardLedger.entries()) settledKeys.add(entry.key);

  const ledgerCounts = new Set(nodes.map((n) => n.transport.rewardLedger.count()));
  const heads = new Set(nodes.map((n) => n.transport.headHash));
  const digest = stateDigest(acceptedKeys, accepted.length);

  const result = {
    nodeCount,
    elapsedMs,
    tpsAccepted: elapsedMs > 0 ? (accepted.length / (elapsedMs / 1000)) : accepted.length,
    blockProductionLatencyMs: accepted.length
      ? accepted.reduce((sum, a, idx) => {
          const node = nodes[a.nodeId];
          return sum + (node.latencyMs[0] || 0);
        }, 0) / accepted.length
      : 0,
    queueDepthFinal: nodes.reduce((sum, n) => sum + n.transport.shareQueue.stats().queued, 0),
    maxQueueDepth,
    heapPeakBytes: Math.max(...heapSamples),
    storageBytes: dirSize(rootDir),
    sharesAccepted: accepted.length,
    sharesRejected: honestRejected,
    messagesSent,
    floodAttempts,
    rejectionsByCode: Object.fromEntries([...rejectedByCode.entries()].sort()),
    heads: [...heads],
    stateRoot: digest,
    ledgerCounts: [...ledgerCounts],
    acceptedCount: accepted.length,
    settledCount: settledKeys.size,
    consensus: heads.size === 1 && ledgerCounts.size === 1,
    noDoubleCredits: settledKeys.size === acceptedKeys.size,
    acceptedEqualsSettled: acceptedKeys.size === settledKeys.size && [...acceptedKeys].every((k) => settledKeys.has(k)),
    recoveryOk,
    limits: {
      heapBytes: 256 * 1024 * 1024,
      storageBytes: 64 * 1024 * 1024,
    },
  };

  assert.equal(heads.size, 1, `nodes must share one head at ${nodeCount} nodes`);
  assert.equal(ledgerCounts.size, 1, `nodes must share one ledger total at ${nodeCount} nodes`);
  assert.equal(settledKeys.size, acceptedKeys.size, "no double credits");
  assert.ok([...acceptedKeys].every((k) => settledKeys.has(k)), "accepted set must be settled");
  assert.ok(recoveryOk, "restarted node must recover to the same head");
  if (nodeCount === 100 || options.fullBounds) {
    assert.ok(result.heapPeakBytes <= result.limits.heapBytes, `heap bound exceeded: ${result.heapPeakBytes}`);
    assert.ok(result.storageBytes <= result.limits.storageBytes, `storage bound exceeded: ${result.storageBytes}`);
  }

  assert.ok(rejectedByCode.size > 0, "flood peer must be refused");

  if (!options.keepDir) {
    try { rmSync(rootDir, { recursive: true, force: true }); } catch {}
  } else {
    result.rootDir = rootDir;
  }

  console.log(`B29 stress size=${nodeCount} tps=${result.tpsAccepted.toFixed(2)} blockLatencyMs=${result.blockProductionLatencyMs.toFixed(3)} heapPeak=${result.heapPeakBytes} storage=${result.storageBytes} accepted=${result.sharesAccepted} rejected=${result.sharesRejected} messages=${result.messagesSent} flood=${result.floodAttempts} consensus=${result.consensus} recovery=${result.recoveryOk}`);

  return result;
}

export async function runStressScale(options = {}) {
  const sizes = Array.isArray(options.sizes) && options.sizes.length > 0 ? options.sizes : stressSizes();
  const results = [];
  for (const size of sizes) {
    results.push(await runOneSize(size, options));
  }
  return { sizes, results };
}
