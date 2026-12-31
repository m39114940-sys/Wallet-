#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { initNetwork } from "../node/tools.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";
import { submitTransfer, fetchNodeStatus } from "../js/node-client.js";
import { peerRequest } from "../node/tls.js";
import { createNodeIdentity, saveNodeIdentity } from "../node/identity.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-b116-evidence";
const PASS = "b116-test-passphrase";
const ROUND_MS = 1000;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function startProcess(args) {
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_IDENTITY_PASSPHRASE: PASS },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`not ready; stderr=${stderr.slice(-500)}`)), 60_000);
    const check = () => {
      for (const line of stdout.split("\n")) {
        try {
          const ev = JSON.parse(line);
          if (ev.event === "ready") { clearTimeout(timeout); resolve(ev); return; }
        } catch {}
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code, signal) => { clearTimeout(timeout); reject(new Error(`exited ${code}/${signal}; stderr=${stderr.slice(-500)}`)); });
    check();
  });
  return { child, ready, output: () => ({ stdout, stderr }) };
}

async function stopProcess(p) {
  if (!p || p.child.exitCode !== null || p.child.signalCode !== null) return;
  p.child.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { p.child.kill("SIGKILL"); } catch {} resolve(); }, 5_000);
    p.child.once("exit", () => { clearTimeout(t); resolve(); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, label, timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { if (await predicate()) return; } catch {}
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function getStatus(url, pins, identity) {
  const r = await peerRequest({ url, path: "/status", pins, identity, timeoutMs: 5_000 });
  return r.body;
}

async function readLockState(dataDir) {
  const p = join(dataDir, "consensus-safety.json");
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return { height: parsed.height, committedHeight: parsed.committedHeight, lock: parsed.lock ? { round: parsed.lock.round, hash: parsed.lock.hash } : null };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "snn-b116-evidence-"));
  const children = [];
  let pass = true;
  const errors = [];
  const result = {
    generatedAt: new Date().toISOString(),
    commit: null,
    command: "node scripts/b116-evidence-harness.mjs",
    scenario: "three-node long outage + restart + convergence + lock state",
    nodeCount: 3,
    pass: false,
  };
  try {
    try { result.commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const bob = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [alice.address, bob.address], { passphrase: PASS });
    const ports = await Promise.all([freePort(), freePort(), freePort()]);
    const walletPorts = await Promise.all([freePort(), freePort(), freePort()]);
    const urls = ports.map((p) => `https://127.0.0.1:${p}`);
    const identities = await Promise.all(validators.map(() => createNodeIdentity()));
    identities.forEach((id, i) => {
      saveNodeIdentity(join(netDir, `validator-node-${i + 1}.json`), id, PASS);
      const trust = validators.map((v, j) => ({
        nodeId: identities[j].nodeId,
        publicKey: identities[j].publicKey,
        tlsFingerprint: v.tls.fingerprint,
        url: urls[j],
      })).filter((_, j) => j !== i);
      writeFileSync(join(netDir, `validator-trust-${i + 1}.json`), JSON.stringify(trust));
    });
    const pins = new Set(validators.map((v) => v.tls.fingerprint));
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const dataDirs = ports.map((_, i) => join(dir, `data-${i + 1}`));
    for (let i = 0; i < 3; i++) {
      const args = [
        CLI, "--mode", "validator", "--host", "127.0.0.1",
        "--port", String(ports[i]),
        "--data", dataDirs[i],
        "--genesis", join(netDir, "genesis.json"),
        "--validator-key", join(netDir, `validator-${i + 1}.json`),
        "--identity", join(netDir, `validator-node-${i + 1}.json`),
        "--trust", join(netDir, `validator-trust-${i + 1}.json`),
        "--round-ms", String(ROUND_MS),
        "--wallet-api-port", String(walletPorts[i]),
        ...urls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u]),
      ];
      const handle = startProcess(args);
      children.push(handle);
    }
    await Promise.all(children.map((c) => c.ready));
    const walletFetch = (port) => (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init);
    const apis = walletPorts.map(walletFetch);
    await sleep(2000);
    // Submit one real transfer to give the validators pending work so they produce blocks.
    await submitTransfer(apis[0], await signedTransfer(alice, bob.address, "1", 0));
    await waitFor(async () => {
      const ss = await Promise.all(urls.map((u) => getStatus(u, pins, clientIdentity)));
      return ss.every((s) => s.height >= 1);
    }, "height >= 1", 120_000);
    await sleep(2000);
    await submitTransfer(apis[0], await signedTransfer(alice, bob.address, "1", 1));
    await waitFor(async () => {
      const ss = await Promise.all(urls.map((u) => getStatus(u, pins, clientIdentity)));
      return ss.every((s) => s.height >= 2);
    }, "height >= 2 before outage", 120_000);
    await sleep(3000);

    const statusesBefore = await Promise.all(urls.map((u) => getStatus(u, pins, clientIdentity)));
    const heightsBefore = statusesBefore.map((s) => s.height);
    const hashesBefore = statusesBefore.map((s) => s.tipHash);
    const roundsBefore = statusesBefore.map((s) => s.round);

    // Long outage: kill node 3.
    await stopProcess(children[2]);
    children[2] = null;
    await sleep(12000);

    // Restart node 3.
    const i = 2;
    const args = [
      CLI, "--mode", "validator", "--host", "127.0.0.1",
      "--port", String(ports[i]),
      "--data", dataDirs[i],
      "--genesis", join(netDir, "genesis.json"),
      "--validator-key", join(netDir, `validator-${i + 1}.json`),
      "--identity", join(netDir, `validator-node-${i + 1}.json`),
      "--trust", join(netDir, `validator-trust-${i + 1}.json`),
      "--round-ms", String(ROUND_MS),
      "--wallet-api-port", String(walletPorts[i]),
      ...urls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u]),
    ];
    const restarted = startProcess(args);
    children[2] = restarted;
    await restarted.ready;
    await sleep(25000);

    const statusesAfter = await Promise.all(urls.map((u) => getStatus(u, pins, clientIdentity)));
    const heightsAfter = statusesAfter.map((s) => s.height);
    const hashesAfter = statusesAfter.map((s) => s.tipHash);
    const roundsAfter = statusesAfter.map((s) => s.round);

    const converged = new Set(hashesAfter).size === 1 && heightsAfter.every((h) => h >= Math.min(...heightsBefore));

    const lockStates = await Promise.all(dataDirs.map((d) => readLockState(d)));

    result.heightsBefore = heightsBefore;
    result.tipsBefore = hashesBefore;
    result.hashesBefore = hashesBefore;
    result.roundsBefore = roundsBefore;
    result.heightsAfter = heightsAfter;
    result.tipsAfter = hashesAfter;
    result.hashesAfter = hashesAfter;
    result.roundsAfter = roundsAfter;
    result.converged = converged;
    result.lockStates = lockStates;
    result.pass = converged;

    if (!converged) {
      pass = false;
      errors.push("nodes did not converge");
    }
  } catch (e) {
    pass = false;
    errors.push(String(e?.stack ?? e?.message ?? e));
  } finally {
    await Promise.all(children.filter(Boolean).map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }

  result.pass = pass && result.pass;
  result.errors = errors;

  const outDir = join(process.cwd(), "evidence");
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, "b116-three-node-evidence.json");
  writeFileSync(outPath, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exit(1); });
