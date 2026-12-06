// Measures end-to-end transaction gossip and certified-block convergence across four real validator processes.
// Run: node scripts/bench-network.mjs [blocks=10] [repeats=3] [outDir=docs/perf/network]
// Not part of npm test. Uses a temporary local Hybrid Testnet; no real network or funds are touched.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, release, arch, type } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { initNetwork } from "../node/tools.js";
import { peerRequest } from "../node/tls.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";

const BLOCKS = Number(process.argv[2] ?? 10);
const REPEATS = Number(process.argv[3] ?? 3);
const OUT = process.argv[4] ?? "docs/perf/network";
const VALIDATORS = 4;
const PASS = "snn-network-benchmark-passphrase";
const EASY_TARGET = "0000" + "f".repeat(60);
const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const POLL_MS = 25;
const BLOCK_TIMEOUT_MS = 90_000;

if (!Number.isSafeInteger(BLOCKS) || BLOCKS < 1 || BLOCKS > 100 ||
    !Number.isSafeInteger(REPEATS) || REPEATS < 1 || REPEATS > 10) {
  console.error("blocks must be 1..100 and repeats must be 1..10");
  process.exit(1);
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (n) => Math.round(n * 1000) / 1000;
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

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((err) => err ? reject(err) : resolve(port));
    });
  });
}

async function runOnce(runIndex) {
  const dir = mkdtempSync(join(tmpdir(), "snn-network-bench-"));
  const children = [];
  const logs = [];
  try {
    const chainId = `snn-network-benchmark-${runIndex}-${Date.now()}`;
    const sender = await makeAccount(chainId);
    const receiver = await makeAccount(chainId);
    const { validators } = await initNetwork(
      dir,
      chainId,
      [sender.address, receiver.address],
      { count: VALIDATORS, passphrase: PASS, rules: "hybrid-v1", powTarget: EASY_TARGET },
    );
    const ports = await Promise.all(Array.from({ length: VALIDATORS }, () => freePort()));
    const urls = ports.map((port) => `https://127.0.0.1:${port}`);
    const pins = new Set(validators.map((validator) => validator.tls.fingerprint));
    const identity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    for (let i = 0; i < VALIDATORS; i++) {
      const args = [
        CLI, "--port", String(ports[i]),
        "--data", join(dir, `node-${i + 1}`),
        "--genesis", join(dir, "genesis.json"),
        "--validator-key", join(dir, `validator-${i + 1}.json`),
        "--round-ms", "1000",
      ];
      for (const peer of urls.filter((_, index) => index !== i)) args.push("--peer", peer);
      const log = { stdout: "", stderr: "", exit: null };
      logs.push(log);
      const child = spawn(process.execPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS },
      });
      child.stdout.on("data", (chunk) => { log.stdout = (log.stdout + chunk).slice(-3000); });
      child.stderr.on("data", (chunk) => { log.stderr = (log.stderr + chunk).slice(-3000); });
      child.on("exit", (code, signal) => { log.exit = `code=${code} signal=${signal}`; });
      children.push(child);
    }

    const request = (url, path, options = {}) => peerRequest({
      url, path, pins, identity, timeoutMs: 4_000, ...options,
    });
    const readStatus = async (url) => (await request(url, "/status")).body;
    const waitForNetwork = async () => {
      const deadline = Date.now() + 30_000;
      let latest = [];
      while (Date.now() < deadline) {
        latest = await Promise.all(urls.map((url) => readStatus(url).catch(() => null)));
        if (latest.every((status) => status && status.peers.length >= VALIDATORS - 1)) return latest;
        await delay(100);
      }
      throw new Error(`four-validator mesh did not become ready: ${JSON.stringify(latest)}`);
    };
    await waitForNetwork();

    const mempoolSamples = Array.from({ length: VALIDATORS - 1 }, () => []);
    const commitSamples = Array.from({ length: VALIDATORS }, () => []);
    const submitSamples = [];
    const agreementSamples = [];
    const pollMsSamples = [];

    for (let nonce = 0; nonce < BLOCKS; nonce++) {
      const before = await Promise.all(urls.map(readStatus));
      const targetHeight = before[0].height + 1;
      if (!before.every((status) => status.height === before[0].height && status.tipHash === before[0].tipHash)) {
        throw new Error("validators did not start the measured block from one common committed tip");
      }

      const tx = await signedTransfer(sender, receiver.address, "1", nonce);
      const started = performance.now();
      const accepted = await request(urls[0], "/tx", { method: "POST", body: tx });
      if (accepted.status !== 200 || accepted.body?.status !== "accepted") {
        throw new Error(`transaction submission failed: HTTP ${accepted.status} ${JSON.stringify(accepted.body)}`);
      }
      submitSamples.push(performance.now() - started);

      const mempoolSeen = Array(VALIDATORS).fill(null);
      const committedSeen = Array(VALIDATORS).fill(null);
      const deadline = Date.now() + BLOCK_TIMEOUT_MS;
      let latest = [];
      while (Date.now() < deadline) {
        const pollStarted = performance.now();
        latest = await Promise.all(urls.map((url) => readStatus(url).catch(() => null)));
        pollMsSamples.push(performance.now() - pollStarted);
        const observedAt = performance.now() - started;
        for (let i = 0; i < VALIDATORS; i++) {
          const status = latest[i];
          if (!status) continue;
          if (i > 0 && mempoolSeen[i] === null && status.mempool > 0) {
            mempoolSeen[i] = observedAt;
          }
          if (committedSeen[i] === null && status.height >= targetHeight) {
            committedSeen[i] = observedAt;
          }
        }
        if (committedSeen.every((value) => value !== null)) break;
        await delay(POLL_MS);
      }
      if (committedSeen.some((value) => value === null)) {
        throw new Error(`block ${targetHeight} did not commit on all validators; statuses=${JSON.stringify(latest)}; logs=${JSON.stringify(logs)}`);
      }
      if (mempoolSeen.slice(1).some((value) => value === null)) {
        throw new Error(`transaction gossip was not observed by every remote validator before timeout; mempool=${JSON.stringify(mempoolSeen)}`);
      }

      const blockResponses = await Promise.all(urls.map((url) =>
        request(url, `/blocks?from=${targetHeight}&limit=1`),
      ));
      const blocks = blockResponses.map((response) => response.body?.[0]);
      if (blocks.some((block) => !block || block.height !== targetHeight) ||
          new Set(blocks.map((block) => block.hash)).size !== 1) {
        throw new Error(`validators committed different block data at height ${targetHeight}`);
      }
      if (blocks.some((block) => !Array.isArray(block.txs) ||
          !block.txs.some((included) =>
            included.from === tx.from && included.nonce === tx.nonce && included.signature === tx.signature))) {
        throw new Error(`the submitted transaction was not included in the agreed block at height ${targetHeight}`);
      }

      for (let i = 1; i < VALIDATORS; i++) mempoolSamples[i - 1].push(mempoolSeen[i]);
      for (let i = 0; i < VALIDATORS; i++) commitSamples[i].push(committedSeen[i]);
      agreementSamples.push(1);
    }

    const all = (arrays) => arrays.flat();
    return {
      transaction_submit_ms: submitSamples,
      transaction_gossip_ms: all(mempoolSamples),
      commit_convergence_ms: all(commitSamples),
      per_validator_commit_ms: commitSamples,
      status_poll_ms: pollMsSamples,
      agreed_blocks: agreementSamples.length,
    };
  } finally {
    for (const child of children) child.kill("SIGTERM");
    await delay(250);
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

const runs = [];
for (let run = 0; run < REPEATS; run++) runs.push(await runOnce(run));
const flattened = (key) => runs.flatMap((run) => run[key]);
const report = {
  generated_at: new Date().toISOString(),
  workload: {
    validators: VALIDATORS,
    blocks_per_run: BLOCKS,
    transactions_per_block: 1,
    repeats: REPEATS,
    topology: "full mesh; one transaction submitted only to validator 1",
    consensus: "temporary local Hybrid Testnet with easy PoW target",
    polling_interval_ms: POLL_MS,
  },
  measured_scope: [
    "HTTP/TLS transaction submission round-trip to validator 1",
    "transaction mempool gossip arrival at the other three validators",
    "end-to-end time from submission until all four validators report the committed height",
    "block hash agreement after commit at every validator",
  ],
  excluded_scope: [
    "public-internet latency, geographic distribution and production hardware",
    "EVM execution, disk throughput under production load and long-duration soak testing",
    "proof-of-work performance at production difficulty",
    "serialized block-size limits (measured by a separate benchmark)",
  ],
  machine: {
    os: `${type()} ${release()}`,
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memory_gb: round(totalmem() / 1024 ** 3),
    node: process.version,
  },
  metrics: {
    transaction_submit_ms: summarize(flattened("transaction_submit_ms")),
    transaction_gossip_ms: summarize(flattened("transaction_gossip_ms")),
    commit_convergence_ms: summarize(flattened("commit_convergence_ms")),
    status_poll_ms: summarize(flattened("status_poll_ms")),
  },
  per_validator_commit_ms: runs[0].per_validator_commit_ms.map((values, index) => ({
    validator: index + 1,
    ...summarize(runs.flatMap((run) => run.per_validator_commit_ms[index])),
  })),
  agreed_blocks: runs.reduce((sum, run) => sum + run.agreed_blocks, 0),
  note: "Local synthetic benchmark. Commit convergence includes consensus and block propagation; it is not a pure network-throughput or Mainnet-capacity claim.",
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "network-results.json"), JSON.stringify(report, null, 2) + "\n");
const rows = Object.entries(report.metrics)
  .map(([name, value]) => `<tr><td>${name}</td><td>${value.median}</td><td>${value.min}</td><td>${value.max}</td><td>${value.samples}</td></tr>`)
  .join("\n");
const html = `<!doctype html>
<html lang="ar" dir="rtl"><meta charset="utf-8"><title>SNN: قياس انتشار الشبكة</title>
<style>body{font-family:system-ui,sans-serif;max-width:920px;margin:2rem auto;padding:0 1rem}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #bbb;padding:.5rem;text-align:start}
th{background:#eee}</style>
<h1>قياس انتشار المعاملات واعتماد الكتل</h1>
<p>${report.note}</p>
<p>المدققون: ${VALIDATORS} · الكتل لكل تشغيل: ${BLOCKS} · التكرارات: ${REPEATS} · الكتل المتطابقة: ${report.agreed_blocks}</p>
<p>الجهاز: ${report.machine.cpu} · الأنوية: ${report.machine.cores} · الذاكرة: ${report.machine.memory_gb} GB · Node: ${report.machine.node}</p>
<table><tr><th>المقياس</th><th>الوسيط ms</th><th>الأدنى ms</th><th>الأعلى ms</th><th>العينات</th></tr>${rows}</table>
<h2>حدود القياس</h2><ul>${report.excluded_scope.map((item) => `<li>${item}</li>`).join("")}</ul>
</html>`;
writeFileSync(join(OUT, "network-dashboard.html"), html);
console.log(`wrote ${join(OUT, "network-results.json")} and ${join(OUT, "network-dashboard.html")}`);
