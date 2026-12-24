#!/usr/bin/env node
// Real multi-node testnet drill: three validator processes on localhost, shared
// genesis, kill one mid-run, restart it, and assert chain continuity, no double
// spend, and no lost committed block. Writes docs/evidence/stage9-testnet-drill.json.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, release, arch, type } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../node/main-module.js";
import { performance } from "node:perf_hooks";
import { execSync } from "node:child_process";
import { initNetwork } from "../node/tools.js";
import { peerRequest } from "../node/tls.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";

const VALIDATORS = 3;
const PASS = "snn-drill-passphrase";
const EASY_TARGET = "0000" + "f".repeat(60);
const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const POLL_MS = 25;
const BLOCK_TIMEOUT_MS = 120_000;
const ROUND_MS = 500;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n) => Math.round(n * 1000) / 1000;

async function startProc(args, env, log) {
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  child.stdout.on("data", (c) => { log.stdout = (log.stdout + c).slice(-4000); });
  child.stderr.on("data", (c) => { log.stderr = (log.stderr + c).slice(-4000); });
  child.on("exit", (code, signal) => { log.exit = `code=${code} signal=${signal}`; });
  const ready = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`not ready: ${log.stderr}`)), 30_000);
    const check = () => {
      for (const line of log.stdout.split("\n")) {
        try {
          const e = JSON.parse(line);
          if (e.event === "ready") { clearTimeout(t); resolve(e); return; }
        } catch {}
      }
    };
    child.stdout.on("data", check);
    child.on("exit", () => { clearTimeout(t); reject(new Error(`exited: ${log.stderr}`)); });
    check();
  });
  return { child, ready, log };
}

async function stopProc(p) {
  if (!p || p.child.exitCode !== null) return;
  p.child.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { p.child.kill("SIGKILL"); } catch {} resolve(); }, 8_000);
    p.child.once("exit", () => { clearTimeout(t); resolve(); });
  });
}

export async function runDrill(options = {}) {
  const VALIDATORS = options.validators ?? 3;
  const ROUND_MS = options.roundMs ?? 500;
  const PASS = "snn-drill-passphrase";
  const EASY_TARGET = "0000" + "f".repeat(60);
  const WRITE = options.writeEvidence !== false;
  const dir = mkdtempSync(join(tmpdir(), "snn-drill-"));
  const children = [];
  const assertions = [];
  const record = (name, pass, detail = "") => { assertions.push({ name, pass, detail }); };
  let report;
  try {
    const chainId = `snn-drill-${Date.now()}`;
    const alice = await makeAccount(chainId);
    const bob = await makeAccount(chainId);
    const { validators } = await initNetwork(dir, chainId, [alice.address, bob.address], {
      count: VALIDATORS, passphrase: PASS, rules: "hybrid-v1", powTarget: EASY_TARGET,
    });
    const ports = await Promise.all(Array.from({ length: VALIDATORS }, () => freePort()));
    const urls = ports.map((p) => `https://127.0.0.1:${p}`);
    const pins = new Set(validators.map((v) => v.tls.fingerprint));
    const identity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const request = (url, path, options = {}) => peerRequest({ url, path, pins, identity, timeoutMs: 4_000, ...options });
    const readStatus = async (url) => (await request(url, "/status")).body;

    const logs = validators.map(() => ({ stdout: "", stderr: "", exit: null }));
    for (let i = 0; i < VALIDATORS; i++) {
      const args = [CLI, "--port", String(ports[i]), "--data", join(dir, `node-${i + 1}`), "--genesis", join(dir, "genesis.json"), "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", String(ROUND_MS)];
      for (const peer of urls.filter((_, idx) => idx !== i)) args.push("--peer", peer);
      const p = await startProc(args, { SNN_VALIDATOR_PASSPHRASE: PASS }, logs[i]);
      children.push(p);
    }
    const waitForMesh = async () => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const statuses = await Promise.all(urls.map((u) => readStatus(u).catch(() => null)));
        if (statuses.every((s) => s && s.peers && s.peers.length >= VALIDATORS - 1)) return statuses;
        await delay(100);
      }
      throw new Error("mesh not ready");
    };
    await waitForMesh();

    const submit = async (nonce, urlIndex = 0) => {
      const tx = await signedTransfer(alice, bob.address, "1", nonce);
      const r = await request(urls[urlIndex], "/tx", { method: "POST", body: tx });
      if (r.status !== 200) throw new Error(`submit failed: ${r.status} ${JSON.stringify(r.body)}`);
      return tx;
    };

    const waitForHeight = async (target, subsetUrls = urls) => {
      const deadline = Date.now() + BLOCK_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const statuses = await Promise.all(subsetUrls.map((u) => readStatus(u).catch(() => null)));
        if (statuses.every((s) => s && s.height >= target)) return statuses;
        await delay(POLL_MS);
      }
      throw new Error(`height ${target} not reached`);
    };

    const t0 = performance.now();
    await submit(0);
    const s1 = await waitForHeight(1);
    const phase1Ms = performance.now() - t0;
    const height1 = s1[0].height;
    const hash1 = s1[0].tipHash;
    record("phase1 all validators reach height 1", true, `height=${height1}`);

    const blocks1 = await Promise.all(urls.map((u) => request(u, `/blocks?from=1&limit=1`)));
    const hashes1 = blocks1.map((r) => r.body?.[0]?.hash);
    record("phase1 block hash consistent across validators", hashes1.every((h) => h === hash1), `hashes=${hashes1.join(",")}`);

    // Kill validator 2 mid-run.
    const tRestartStart = performance.now();
    await stopProc(children[1]);
    children[1] = null;
    record("killed validator 2", true, "");

    // Restart validator 2.
    const restartLogs = { stdout: "", stderr: "", exit: null };
    const args2 = [CLI, "--port", String(ports[1]), "--data", join(dir, "node-2"), "--genesis", join(dir, "genesis.json"), "--validator-key", join(dir, "validator-2.json"), "--round-ms", String(ROUND_MS)];
    for (const peer of urls.filter((_, idx) => idx !== 1)) args2.push("--peer", peer);
    const restarted = await startProc(args2, { SNN_VALIDATOR_PASSPHRASE: PASS }, restartLogs);
    children[1] = restarted;
    const restartMs = performance.now() - tRestartStart;
    await waitForMesh();
    record("restarted validator rejoins mesh", true, `restartMs=${round(restartMs)}`);

    await submit(1);
    const s2 = await waitForHeight(2);
    const height2 = s2[0].height;
    record("phase4 all validators reach height 2 after restart", true, `height=${height2}`);

    const blocks1After = await Promise.all(urls.map((u) => request(u, `/blocks?from=1&limit=1`)));
    const hashes1After = blocks1After.map((r) => r.body?.[0]?.hash);
    record("no lost committed block (height 1)", hashes1After.every((h) => h === hash1), `before=${hash1} after=${hashes1After.join(",")}`);

    let doubleSpendRejected = false;
    try {
      const tx0 = await signedTransfer(alice, bob.address, "1", 0);
      const r = await request(urls[0], "/tx", { method: "POST", body: tx0 });
      if (r.status !== 200) doubleSpendRejected = true;
      else doubleSpendRejected = false;
    } catch { doubleSpendRejected = true; }
    record("double spend rejected (replay)", doubleSpendRejected, "");

    const finalStatuses = await Promise.all(urls.map(readStatus));
    report = {
      generated_at: new Date().toISOString(),
      drill: "stage9 multi-node testnet",
      node_version: process.version,
      platform: `${type()} ${release()} ${arch()}`,
      validators: VALIDATORS,
      round_ms: ROUND_MS,
      easy_pow_target: EASY_TARGET,
      commands: {
        init: `SNN_VALIDATOR_PASSPHRASE=... node node/tools.js init <dir> ${chainId} <addr> <addr> (count=${VALIDATORS})`,
        node: `${process.execPath} ${CLI} --port <port> --data <dir> --genesis <genesis> --validator-key <key> --round-ms ${ROUND_MS} --peer <peer>`,
      },
      timings_ms: {
        phase1_commit: round(phase1Ms),
        kill_to_restart_ms: round(restartMs),
        total: round(performance.now() - t0),
      },
      heights: {
        after_phase1: height1,
        after_phase2_restart: null,
        final: finalStatuses.map((s) => s.height),
      },
      finality_rounds: finalStatuses.map((s) => s.round),
      tip_hashes: finalStatuses.map((s) => s.tipHash),
      assertions,
      pass: assertions.every((a) => a.pass),
      commit: (function(){try{return execSync("git rev-parse HEAD").toString().trim();}catch{return null;}})(),
    };
  } finally {
    for (const c of children) if (c) await stopProc(c).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }

  if (WRITE) {
    mkdirSync("docs/evidence", { recursive: true });
    writeFileSync("docs/evidence/stage9-testnet-drill.json", JSON.stringify(report, null, 2) + "\n");
  }
  if (!report.pass) process.exitCode = 1;
  return report;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runDrill().catch((e) => { console.error(e); process.exit(1); });
}
