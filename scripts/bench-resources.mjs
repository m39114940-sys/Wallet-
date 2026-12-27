// Measures memory and CPU use of four real validator processes while idle, under a
// transaction burst, and after the burst (to expose memory that is not released).
// Run: node scripts/bench-resources.mjs [transactions=400] [idleSeconds=15] [outDir=docs/perf/resources]
// Linux only (reads /proc). Not part of npm test. Uses a temporary local Hybrid
// Testnet; no real network or funds are touched.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, release, arch, type } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { initNetwork } from "../node/tools.js";
import { peerRequest } from "../node/tls.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";

const TRANSACTIONS = Number(process.argv[2] ?? 400);
const IDLE_SECONDS = Number(process.argv[3] ?? 15);
const OUT = process.argv[4] ?? "docs/perf/resources";
const VALIDATORS = 4;
const SENDERS = 8;
const PASS = "snn-resource-benchmark-passphrase";
const EASY_TARGET = "0000" + "f".repeat(60);
const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const SAMPLE_MS = 500;
const COMMIT_TIMEOUT_MS = 180_000;

if (process.platform !== "linux") {
  console.error("bench-resources reads /proc and runs on Linux only");
  process.exit(1);
}
if (!Number.isSafeInteger(TRANSACTIONS) || TRANSACTIONS < SENDERS || TRANSACTIONS > 4000 ||
    !Number.isSafeInteger(IDLE_SECONDS) || IDLE_SECONDS < 3 || IDLE_SECONDS > 300) {
  console.error(`transactions must be ${SENDERS}..4000 and idleSeconds 3..300`);
  process.exit(1);
}

function getconf(name, fallback) {
  try { return Number(execFileSync("getconf", [name], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim()) || fallback; }
  catch { return fallback; }
}
// USER_HZ is 100 on every mainstream Linux ABI; getconf confirms when present.
const CLK_TCK = getconf("CLK_TCK", 100);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (n) => Math.round(n * 100) / 100;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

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

// /proc/<pid>/stat fields 14/15 are utime/stime in clock ticks; parse after the
// closing parenthesis of the command name, which may itself contain spaces.
function readProc(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const cpuSeconds = (Number(fields[11]) + Number(fields[12])) / CLK_TCK;
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const rssMb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024;
  const hwmKb = Number(/VmHWM:\s+(\d+)/.exec(status)?.[1] ?? 0);
  return { cpuSeconds, rssMb, peakRssMb: hwmKb / 1024 };
}

function startSampler(children) {
  const phases = [];
  let current = null;
  const timer = setInterval(() => {
    if (!current) return;
    const at = performance.now();
    current.samples.push(children.map((child) => ({ at, ...readProc(child.pid) })));
  }, SAMPLE_MS);
  return {
    begin(name) {
      const at = performance.now();
      current = { name, startedAt: at, start: children.map((child) => readProc(child.pid)), samples: [] };
    },
    end() {
      const at = performance.now();
      const end = children.map((child) => readProc(child.pid));
      const seconds = (at - current.startedAt) / 1000;
      phases.push({
        phase: current.name,
        seconds: round(seconds),
        validators: end.map((final, index) => {
          const rss = current.samples.map((sample) => sample[index].rssMb);
          return {
            validator: index + 1,
            cpu_percent_of_one_core: round(100 * (final.cpuSeconds - current.start[index].cpuSeconds) / seconds),
            rss_mb_median: round(rss.length ? median(rss) : final.rssMb),
            rss_mb_max: round(rss.length ? Math.max(...rss, final.rssMb) : final.rssMb),
            rss_mb_end: round(final.rssMb),
            peak_rss_mb_since_start: round(final.peakRssMb),
          };
        }),
      });
      current = null;
    },
    stop() { clearInterval(timer); return phases; },
  };
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "snn-resource-bench-"));
  const children = [];
  const logs = [];
  try {
    const chainId = `snn-resource-benchmark-${Date.now()}`;
    const senders = await Promise.all(Array.from({ length: SENDERS }, () => makeAccount(chainId)));
    const receiver = await makeAccount(chainId);
    const { validators } = await initNetwork(
      dir, chainId, [...senders.map((s) => s.address), receiver.address],
      { count: VALIDATORS, passphrase: PASS, rules: "hybrid-v1", powTarget: EASY_TARGET },
    );
    const ports = await Promise.all(Array.from({ length: VALIDATORS }, () => freePort()));
    const urls = ports.map((port) => `https://127.0.0.1:${port}`);
    const pins = new Set(validators.map((validator) => validator.tls.fingerprint));
    const identity = { key: validators[0].tls.key, cert: validators[0].tls.cert };
    for (let i = 0; i < VALIDATORS; i++) {
      const args = [
        CLI, "--port", String(ports[i]), "--data", join(dir, `node-${i + 1}`),
        "--genesis", join(dir, "genesis.json"), "--validator-key", join(dir, `validator-${i + 1}.json`),
        "--round-ms", "5000",
      ];
      for (const peer of urls.filter((_, index) => index !== i)) args.push("--peer", peer);
      const log = { stderr: "", exit: null };
      logs.push(log);
      const child = spawn(process.execPath, args, {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS },
      });
      child.stderr.on("data", (chunk) => { log.stderr = (log.stderr + chunk).slice(-3000); });
      child.on("exit", (code, signal) => { log.exit = `code=${code} signal=${signal}`; });
      children.push(child);
    }
    const request = (url, path, options = {}) => peerRequest({ url, path, pins, identity, timeoutMs: 10_000, ...options });
    const readStatus = async (url) => (await request(url, "/status")).body;
    const deadline = Date.now() + 30_000;
    let latest = [];
    while (Date.now() < deadline) {
      latest = await Promise.all(urls.map((url) => readStatus(url).catch(() => null)));
      if (latest.every((status) => status && status.peers.length >= VALIDATORS - 1)) break;
      await delay(100);
    }
    if (!latest.every((status) => status && status.peers.length >= VALIDATORS - 1)) {
      throw new Error(`mesh did not become ready: ${JSON.stringify(logs)}`);
    }

    const sampler = startSampler(children);
    await delay(3_000); // let start-up allocation settle before the baseline
    sampler.begin("idle_before_load");
    await delay(IDLE_SECONDS * 1000);
    sampler.end();

    const perSender = Math.floor(TRANSACTIONS / SENDERS);
    const startHeight = (await readStatus(urls[0])).height;
    sampler.begin("transaction_burst");
    const burstStarted = performance.now();
    // Each sender always submits to the same validator so its sequential nonces never
    // race gossip. The node rate-limits per source address (every local process shares
    // 127.0.0.1), so a 429 is retried after a short back-off and counted separately.
    const rejections = {};
    let rateLimitedRetries = 0;
    await Promise.all(senders.map(async (sender, s) => {
      const url = urls[s % VALIDATORS];
      for (let nonce = 0; nonce < perSender; nonce++) {
        const tx = await signedTransfer(sender, receiver.address, "1", nonce);
        for (let attempt = 0; ; attempt++) {
          let response;
          try {
            response = await request(url, "/tx", { method: "POST", body: tx });
          } catch (err) {
            response = { status: 0, body: { code: err.code ?? "REQUEST_FAILED" } };
          }
          if (response.status === 429 && attempt < 200) { rateLimitedRetries++; await delay(100); continue; }
          if (response.status !== 200 || response.body?.status !== "accepted") {
            const code = response.body?.code ?? `HTTP_${response.status}`;
            rejections[code] = (rejections[code] ?? 0) + 1;
          }
          break;
        }
      }
    }));
    const submitSeconds = (performance.now() - burstStarted) / 1000;
    const expected = perSender * SENDERS;
    const commitDeadline = Date.now() + COMMIT_TIMEOUT_MS;
    let statuses = [];
    while (Date.now() < commitDeadline) {
      statuses = await Promise.all(urls.map((url) => readStatus(url).catch(() => null)));
      if (statuses.some((status) => status === null)) { await delay(250); continue; }
      if (statuses.every((status) => status.mempool === 0 && status.height > startHeight) &&
          new Set(statuses.map((status) => status.tipHash)).size === 1) break;
      await delay(250);
    }
    const drainSeconds = (performance.now() - burstStarted) / 1000;
    sampler.end();
    if (statuses.some((status) => status === null) || !statuses.every((status) => status.mempool === 0) || new Set(statuses.map((s) => s.tipHash)).size !== 1) {
      throw new Error(`burst did not drain to one agreed tip: ${JSON.stringify(statuses)}\nLOGS:${JSON.stringify(logs.map((l) => l.stderr))}`);
    }
    const committed = (await request(urls[3], `/blocks?from=${startHeight + 1}&limit=100`)).body ?? [];
    const committedTxs = committed.reduce((sum, block) => sum + (Array.isArray(block.txs) ? block.txs.length : 0), 0);

    sampler.begin("idle_after_load");
    await delay(IDLE_SECONDS * 1000);
    sampler.end();
    const phases = sampler.stop();
    return {
      phases,
      burst: {
        submitted: expected,
        rejected: Object.values(rejections).reduce((a, b) => a + b, 0),
        rejections,
        rate_limited_retries: rateLimitedRetries,
        submit_seconds: round(submitSeconds),
        submit_tx_per_second: round(expected / submitSeconds),
        drain_seconds: round(drainSeconds),
        committed_blocks: statuses[0].height - startHeight,
        committed_transactions: committedTxs,
      },
      exits: logs.map((log) => log.exit),
    };
  } finally {
    for (const child of children) child.kill("SIGTERM");
    await delay(300);
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

const result = await run();
const byPhase = Object.fromEntries(result.phases.map((phase) => [phase.phase, phase]));
const growth = byPhase.idle_after_load.validators.map((after, index) => ({
  validator: index + 1,
  rss_mb_idle_before: byPhase.idle_before_load.validators[index].rss_mb_median,
  rss_mb_idle_after: after.rss_mb_median,
  retained_mb: round(after.rss_mb_median - byPhase.idle_before_load.validators[index].rss_mb_median),
}));
const report = {
  generated_at: new Date().toISOString(),
  workload: {
    validators: VALIDATORS,
    senders: SENDERS,
    transactions: result.burst.submitted,
    idle_seconds_per_phase: IDLE_SECONDS,
    sample_interval_ms: SAMPLE_MS,
    consensus: "temporary local Hybrid Testnet with easy PoW target, round 1000 ms",
    submission: "concurrent per-sender sequential nonces, round-robin across the four validators",
  },
  measured_scope: [
    "per-process CPU time (user+system from /proc) as percent of one core, per phase",
    "per-process resident memory (RSS) median/max per phase and kernel peak RSS",
    "memory retained after the burst compared with the idle baseline",
    "burst submission throughput and time until every mempool drained to one agreed tip",
  ],
  excluded_scope: [
    "production hardware, public-internet latency and multi-host deployment",
    "long-duration soak (hours/days); a short run cannot prove the absence of slow leaks",
    "EVM-heavy workloads and production proof-of-work difficulty",
  ],
  machine: {
    os: `${type()} ${release()}`, arch: arch(), cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length, memory_gb: round(totalmem() / 1024 ** 3), node: process.version,
  },
  burst: result.burst,
  phases: result.phases,
  memory_retained_after_load: growth,
};
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "resource-results.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ burst: report.burst, memory_retained_after_load: growth,
  cpu: report.phases.map((p) => ({ phase: p.phase, cpu: p.validators.map((v) => v.cpu_percent_of_one_core) })) }, null, 2));
