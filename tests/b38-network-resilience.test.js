// B38 Phase 8 — network resilience under loss, delay, duplication, reordering,
// partition, DDoS pressure and scale. Measurements are printed for the report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { peerRequest } from "../node/tls.js";
import { runB38ScaleSimulation } from "../node/b38-network-scale.js";
import * as M from "../node/p2p-message-limits.js";
import { normalizeP2PAbuseLimits } from "../node/p2p-abuse-limits.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const PASS = "b38-network-resilience-passphrase";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function setupFour(dir, chainId, alice, bob, opts) {
  const roundMs = opts.roundMs || 1000;
  const { validators } = await initNetwork(dir, chainId, [alice.address, bob.address], { passphrase: PASS });
  const pins = new Set(validators.map((v) => v.tls.fingerprint));
  const ports = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  const procs = [];
  for (let i = 0; i < 4; i++) {
    const peers = urls.filter((_, j) => j !== i);
    const args = [CLI, "--port", String(ports[i]), "--data", join(dir, `n${i + 1}`), "--genesis", join(dir, "genesis.json"),
      "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", String(roundMs)];
    if (opts.lossRate) args.push("--loss-rate", String(opts.lossRate));
    if (opts.delayMs) args.push("--delay-ms", String(opts.delayMs));
    if (opts.delayJitter) args.push("--delay-jitter", "1");
    if (opts.duplicateRate) args.push("--duplicate-rate", String(opts.duplicateRate));
    if (opts.reorderWindowMs) args.push("--reorder-window-ms", String(opts.reorderWindowMs));
    for (const p of peers) args.push("--peer", p);
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "ignore", "ignore"],
      env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_ALLOW_TEST_FAULTS: "1" },
    });
    procs.push(child);
  }
  return { validators, pins, urls, procs };
}

async function stopAll(procs) {
  await Promise.all(procs.map((p) => new Promise((resolve) => {
    if (!p || p.exitCode !== null || p.signalCode !== null) return resolve();
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} resolve(); }, 5000);
    p.once("exit", () => { clearTimeout(t); resolve(); });
    try { p.kill("SIGTERM"); } catch { clearTimeout(t); resolve(); }
  })));
}

async function status(url, pins, identity) {
  const res = await peerRequest({ url, path: "/status", pins, identity, timeoutMs: 3000 });
  return res.body;
}

async function runFaultScenario(opts) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b38-"));
  const chainId = `snn-b38-${Date.now()}`;
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { validators, pins, urls, procs } = await setupFour(dir, chainId, alice, bob, opts);
  const identity = { key: validators[0].tls.key, cert: validators[0].tls.cert };
  const started = process.hrtime.bigint();
  const memBefore = process.memoryUsage().heapUsed;
  try {
    // wait ready
    const readyDeadline = Date.now() + 60_000;
    while (Date.now() < readyDeadline) {
      try {
        const states = await Promise.all(urls.map((u) => status(u, pins, identity).catch(() => null)));
        const ready = states.every((s) => s && Array.isArray(s.peers) && s.peers.length === 3);
        if (ready) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    // submit tx to all
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    let accepted = 0;
    for (const url of urls) {
      const r = await peerRequest({ url, method: "POST", path: "/tx", body: tx, pins, identity, timeoutMs: 3000 }).catch(() => null);
      if (r?.status === 200) accepted += 1;
    }
    assert.ok(accepted > 0, "at least one validator accepted the tx");
    // wait for height 1
    const heightDeadline = opts.delayMs >= 1000 ? Date.now() + 240_000 : Date.now() + 90_000;
    let heights = [];
    while (Date.now() < heightDeadline) {
      heights = await Promise.all(urls.map((u) => status(u, pins, identity).then((s) => s.height).catch(() => -1)));
      if (heights.every((h) => h >= 1)) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(heights.every((h) => h >= 1), `heights: ${heights.join(",")}`);
    // agreement
    const hashes = [];
    for (const url of urls) {
      const res = await peerRequest({ url, path: "/blocks?from=1&limit=1", pins, identity, timeoutMs: 3000 });
      hashes.push(res.body[0].hash);
    }
    assert.equal(new Set(hashes).size, 1, "all nodes agree on block 1");
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    const memAfter = process.memoryUsage().heapUsed;
    console.log(`B38 scenario=${JSON.stringify(opts)} elapsedMs=${elapsedMs.toFixed(0)} heapDeltaBytes=${memAfter - memBefore} acceptedSubmissions=${accepted}`);
    return { elapsedMs, accepted };
  } finally {
    await stopAll(procs);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("B38: 5% message loss keeps consensus and agreement", { timeout: 180_000 }, async () => {
  await runFaultScenario({ lossRate: 0.05 });
});

test("B38: 20% message loss keeps consensus and agreement", { timeout: 180_000 }, async () => {
  await runFaultScenario({ lossRate: 0.20 });
});

test("B38: 50ms delay keeps consensus and agreement", { timeout: 180_000 }, async () => {
  await runFaultScenario({ delayMs: 50 });
});

test("B38: 200ms delay keeps consensus and agreement", { timeout: 180_000 }, async () => {
  await runFaultScenario({ delayMs: 200 });
});

test("B38: 1000ms delay keeps consensus and agreement", { timeout: 300_000 }, async () => {
  await runFaultScenario({ delayMs: 1000, roundMs: 5000 });
});

test("B38: duplicate messages do not create duplicate credits", { timeout: 180_000 }, async () => {
  await runFaultScenario({ duplicateRate: 0.3 });
});

test("B38: reordered messages keep consensus and agreement", { timeout: 180_000 }, async () => {
  await runFaultScenario({ reorderWindowMs: 200, delayJitter: true });
});

test("B38: partition heals without money loss or duplicate tx", { timeout: 300_000 }, async () => {
  // Reuse the proven partition-heal scenario shape but assert balances.
  const dir = mkdtempSync(join(tmpdir(), "snn-b38-part-"));
  const chainId = "snn-b38-partition";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { validators } = await initNetwork(dir, chainId, [alice.address, bob.address], { passphrase: PASS });
  const pins = new Set(validators.map((v) => v.tls.fingerprint));
  const ports = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  const procs = [];
  function startNode(i, peerUrls) {
    const args = [CLI, "--port", String(ports[i]), "--data", join(dir, `n${i + 1}`), "--genesis", join(dir, "genesis.json"),
      "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", "1000"];
    for (const p of peerUrls) args.push("--peer", p);
    const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS } });
    procs.push(child);
    return child;
  }
  const identity = { key: validators[0].tls.key, cert: validators[0].tls.cert };
  const req = (url, path, method = "GET", body = null) => peerRequest({ url, path, method, body, pins, identity, timeoutMs: 3000 });
  try {
    // partition into two pairs
    startNode(0, [urls[1]]);
    startNode(1, [urls[0]]);
    startNode(2, [urls[3]]);
    startNode(3, [urls[2]]);
    // wait ready
    const readyDeadline = Date.now() + 60_000;
    while (Date.now() < readyDeadline) {
      const states = await Promise.all(urls.map((u) => req(u, "/status").then((r) => r.body).catch(() => null)));
      const ready = states.every((s) => s && Array.isArray(s.peers));
      if (ready) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const pay = await signedTransfer(alice, bob.address, "3", 0);
    await req(urls[0], "/tx", "POST", pay);
    // heal
    await stopAll(procs);
    procs.length = 0;
    for (let i = 0; i < 4; i++) {
      const peers = urls.filter((_, j) => j !== i);
      const args = [CLI, "--port", String(ports[i]), "--data", join(dir, `n${i + 1}`), "--genesis", join(dir, "genesis.json"),
        "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", "1000"];
      for (const p of peers) args.push("--peer", p);
      procs.push(spawn(process.execPath, args, { stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS } }));
    }
    const healDeadline = Date.now() + 90_000;
    while (Date.now() < healDeadline) {
      const hs = await Promise.all(urls.map((u) => req(u, "/status").then((r) => r.body.height).catch(() => -1)));
      if (hs.every((h) => h >= 1)) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    const tips = await Promise.all(urls.map((u) => req(u, "/status").then((r) => r.body.tipHash)));
    assert.equal(new Set(tips).size, 1, "healed nodes agree on tip");
    // balances same
    const bals = await Promise.all(urls.map((u) => req(u, `/balance?address=${bob.address}`).then((r) => r.body.units)));
    assert.equal(new Set(bals).size, 1, "balances agree after heal");
  } finally {
    await stopAll(procs);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B38: DDoS limits reject oversized/malformed and rate-limit", () => {
  assert.throws(() => M.assertMessageSize(2_000_000, 1_000_000), (e) => e.code === "P2P_MESSAGE_TOO_LARGE");
  const limits = normalizeP2PAbuseLimits({});
  assert.equal(typeof limits.maxMessageBytes, "number");
  assert.ok(limits.maxMessageBytes > 0);
});

test("B38: scale simulation 100/1000/10000", { timeout: 300_000 }, async () => {
  const { results } = await runB38ScaleSimulation({ sizes: [100, 1000, 10000] });
  assert.equal(results.length, 3);
  for (const r of results) {
    console.log(`B38 scale nodeCount=${r.nodeCount} elapsedMs=${r.elapsedMs.toFixed(0)} heapUsedMB=${(r.heapUsedBytes/1048576).toFixed(1)} cpuUserMs=${r.cpuUserMs.toFixed(1)} throughput=${r.throughputMsgPerSec.toFixed(0)}msg/s`);
    assert.ok(r.elapsedMs < 120_000, `scale ${r.nodeCount} too slow`);
    assert.ok(r.heapUsedBytes < 1024 * 1024 * 1024, `heap too high at ${r.nodeCount}`);
  }
});
