#!/usr/bin/env node
// Real Stage 9 performance bench: mempool submit latency/throughput, block import with
// state-root, VRF prove/verify, DHT lookup, and resource bounds (mempool limits + rate
// limiters). Writes docs/evidence/stage9-bench.json unless writeEvidence is false.
// Run: node scripts/bench.mjs [txs=200] [nodes=50] [vrf=50]
// Uses only local, temporary state; no real network or funds are touched.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, release, arch, type } from "node:os";
import { join, dirname } from "node:path";
import { isMainModule } from "../node/main-module.js";
import { execSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { ChainNode } from "../node/node.js";
import { applyCommitted, buildBlock, createGenesisConfig, genesisBlock, genesisState, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { DEFAULT_STAKE, generateValidatorKey, initNetwork } from "../node/tools.js";
import { prove, verify, publicKeyFromSecret } from "../consensus/vrf.js";
import { DHT, DHTNetwork } from "../node/dht.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";

const round = (n) => Math.round(n * 1e6) / 1e6;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const summarize = (values) => ({
  median: round(median(values)),
  min: round(Math.min(...values)),
  max: round(Math.max(...values)),
  samples: values.length,
});

function currentCommit() {
  try {
    return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "0".repeat(40);
  }
}

function machineInfo() {
  return {
    os: `${type()} ${release()}`,
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memory_gb: Math.round(totalmem() / (1024 ** 3)),
    node: process.version,
  };
}

async function benchMempool(txs) {
  const chainId = "snn-bench-mempool";
  const dir = mkdtempSync(join(tmpdir(), "snn-bench-mempool-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  try {
    await node.init();
    const txsList = [];
    for (let nonce = 0; nonce < txs; nonce++) {
      txsList.push(await signedTransfer(alice, bob.address, "0.000001", nonce));
    }
    const heapBefore = process.memoryUsage().heapUsed;
    const timings = [];
    for (const tx of txsList) {
      const started = performance.now();
      await node.submitTx(tx);
      timings.push(performance.now() - started);
    }
    const heapAfter = process.memoryUsage().heapUsed;
    return {
      timings,
      heapGrowthBytes: Math.max(0, heapAfter - heapBefore),
      mempoolSize: node.mempool.size,
      mempoolBytes: node.mempoolBytes,
      mempoolLimitBytes: node.maxMempoolBytes,
      mempoolMaxEntries: 5000,
    };
  } finally {
    node.stop();
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

async function benchMempoolLimit(txs) {
  const chainId = "snn-bench-mempool-limit";
  const dir = mkdtempSync(join(tmpdir(), "snn-bench-mempool-limit-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const limit = 4096;
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator, maxMempoolBytes: limit });
  try {
    await node.init();
    let accepted = 0;
    let error = null;
    for (let nonce = 0; nonce < txs; nonce++) {
      const tx = await signedTransfer(alice, bob.address, "0.000001", nonce);
      try {
        await node.submitTx(tx);
        accepted += 1;
      } catch (e) {
        error = e.code ?? e.message;
        break;
      }
    }
    const respects = node.mempoolBytes <= node.maxMempoolBytes && accepted < txs;
    return { accepted, error, respects, bytes: node.mempoolBytes, limit: node.maxMempoolBytes };
  } finally {
    node.stop();
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function benchRateLimiter() {
  const rateLimit = 4;
  const dht = new DHT({ nodeId: "bench-rate", rateLimit });
  let accepted = 0;
  let rejected = 0;
  for (let i = 0; i < 20; i++) {
    if (dht.addPeer({ id: `peer-${i}` })) accepted += 1;
    else rejected += 1;
  }
  return { accepted, rejected, holds: accepted <= rateLimit && rejected > 0 };
}

function benchDht(nodes) {
  const net = new DHTNetwork();
  const ids = [];
  for (let i = 0; i < nodes; i++) ids.push(i.toString(16).padStart(8, "0"));
  for (const id of ids) net.add(new DHT({ nodeId: id, rateLimit: 1_000_000 }));
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) net.connect(ids[i], ids[j]);
  }
  const first = net.nodes.get(ids[0]);
  const last = net.nodes.get(ids[ids.length - 1]);
  first.store("stage9-key", "stage9-value", net.nodes);
  const timings = [];
  const sizes = [];
  for (let i = 0; i < nodes; i++) {
    const started = performance.now();
    const value = last.findValue("stage9-key", net.nodes);
    timings.push(performance.now() - started);
    if (value !== "stage9-value") throw new Error("DHT lookup returned the wrong value");
    sizes.push(last.findNode(ids[i], net.nodes).length);
  }
  return { timings, sizes };
}

function benchVrf(samples) {
  const secretKey = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
  const publicKey = publicKeyFromSecret(secretKey);
  const proveTimings = [];
  const verifyTimings = [];
  const selectTimings = [];
  for (let i = 0; i < samples; i++) {
    const alpha = `snn-bench|0|${i}|seed`;
    const t0 = performance.now();
    const { proof } = prove(secretKey, alpha);
    proveTimings.push(performance.now() - t0);
    const t1 = performance.now();
    verify(publicKey, alpha, proof);
    verifyTimings.push(performance.now() - t1);
    const t2 = performance.now();
    prove(secretKey, alpha);
    verify(publicKey, alpha, proof);
    selectTimings.push(performance.now() - t2);
  }
  return { proveTimings, verifyTimings, selectTimings };
}

async function benchBlockImport(count) {
  const chainId = "snn-bench-blocks";
  const dir = mkdtempSync(join(tmpdir(), "snn-bench-blocks-"));
  try {
    const sender = await makeAccount(chainId);
    const receiver = await makeAccount(chainId);
    const { genesis, validators } = await initNetwork(dir, chainId, [sender.address, receiver.address]);
    const signers = validators.slice(0, 3);
    const txsList = [];
    for (let nonce = 0; nonce < count; nonce++) {
      txsList.push(await signedTransfer(sender, receiver.address, "0.000001", nonce));
    }
    let parent = genesisBlock(genesis);
    const blocks = [];
    for (let index = 0; index < count; index++) {
      const block = buildBlock({
        height: index + 1,
        timestamp: parent.timestamp + 1,
        prevHash: parent.hash,
        txs: [txsList[index]],
      });
      const message = voteMessage(chainId, "precommit", block.height, 0, block.hash);
      const signatures = [];
      for (const validator of signers) {
        signatures.push({ validator: validator.publicKey, signature: await signText(validator.privateKeyDer, message) });
      }
      blocks.push({ ...block, certificate: { round: 0, signatures } });
      parent = block;
    }
    let state = genesisState(genesis);
    parent = genesisBlock(genesis);
    const timings = [];
    for (const block of blocks) {
      const started = performance.now();
      state = await applyCommitted(state, block, parent, genesis);
      timings.push(performance.now() - started);
      parent = block;
    }
    return { timings, finalHeight: state.height ?? count };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

export async function runBench({ txs = 200, nodes = 50, vrf = 50, writeEvidence = true, outDir = "docs/evidence" } = {}) {
  if (!Number.isSafeInteger(txs) || txs < 1) throw new TypeError("txs must be a positive integer");
  if (!Number.isSafeInteger(nodes) || nodes < 2) throw new TypeError("nodes must be an integer >= 2");
  if (!Number.isSafeInteger(vrf) || vrf < 1) throw new TypeError("vrf must be a positive integer");

  const mempool = await benchMempool(txs);
  const limit = await benchMempoolLimit(txs);
  const rate = benchRateLimiter();
  const dht = benchDht(nodes);
  const vrfResult = benchVrf(vrf);
  const blocks = await benchBlockImport(txs);

  const metrics = {
    mempool_submit_ms: summarize(mempool.timings),
    mempool_tx_per_sec: round(1000 / median(mempool.timings)),
    block_import_ms: summarize(blocks.timings),
    vrf_select_ms: summarize(vrfResult.selectTimings),
    vrf_prove_verify_ms: summarize(vrfResult.proveTimings.map((value, index) => value + vrfResult.verifyTimings[index])),
    vrf_prove_ms: summarize(vrfResult.proveTimings),
    vrf_verify_ms: summarize(vrfResult.verifyTimings),
    dht_lookup_ms: summarize(dht.timings),
    dht_result_size: summarize(dht.sizes),
  };
  const bounds = {
    memory_growth_bytes: mempool.heapGrowthBytes,
    mempool_size: mempool.mempoolSize,
    mempool_bytes: mempool.mempoolBytes,
    mempool_limit_bytes: mempool.mempoolLimitBytes,
    mempool_max_entries: mempool.mempoolMaxEntries,
    mempool_limit_test_accepted: limit.accepted,
    mempool_limit_test_bytes: limit.bytes,
    mempool_limit_test_limit_bytes: limit.limit,
    rate_limiter_accepted: rate.accepted,
    rate_limiter_rejected: rate.rejected,
    rate_limiter_holds: rate.holds,
    mempool_error: limit.error,
    mempool_respects_limit: limit.respects,
  };
  const evidence = {
    generated_at: new Date().toISOString(),
    commit: currentCommit(),
    node_version: process.version,
    machine: machineInfo(),
    params: { txs, nodes, vrf },
    metrics,
    bounds,
  };

  if (writeEvidence) {
    const target = join(outDir, "stage9-bench.json");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(evidence, null, 2));
    console.log(`Wrote ${target}`);
  }
  console.log("Stage 9 bench summary:");
  for (const [name, value] of Object.entries(metrics)) {
    if (value && typeof value === "object" && "median" in value) {
      console.log(`  ${name}: median ${value.median} ms (min ${value.min}, max ${value.max}, n=${value.samples})`);
    } else {
      console.log(`  ${name}: ${value}`);
    }
  }
  return { metrics, bounds };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const txs = Number(process.argv[2] ?? 200);
  const nodes = Number(process.argv[3] ?? 50);
  const vrf = Number(process.argv[4] ?? 50);
  await runBench({ txs, nodes, vrf, writeEvidence: true });
}
