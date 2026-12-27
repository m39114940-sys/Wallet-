import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../../node/tools.js";
import { makeAccount, signedTransfer } from "../helpers.js";
import { peerRequest } from "../../node/tls.js";

const CLI = fileURLToPath(new URL("../../node/cli.js", import.meta.url));
const PASS = "b50-multinode-passphrase";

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

async function startNode(dir, idx, ports, urls, validators, roundMs = 400) {
  const peers = urls.filter((_, j) => j !== idx);
  const args = [CLI, "--port", String(ports[idx]), "--data", join(dir, `n${idx + 1}`), "--genesis", join(dir, "genesis.json"),
    "--validator-key", join(dir, `validator-${idx + 1}.json`), "--round-ms", String(roundMs)];
  for (const p of peers) args.push("--peer", p);
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS },
  });
  return child;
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

async function blockHash(url, pins, identity) {
  const res = await peerRequest({ url, path: "/blocks?from=1&limit=1", pins, identity, timeoutMs: 3000 });
  return (Array.isArray(res.body) && res.body[0]) ? res.body[0].hash : null;
}

test("B50 multinode: 3 independent nodes reach identical final block hash", { timeout: 240000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b50mn-"));
  const chainId = `snn-b50mn-${Date.now()}`;
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { validators } = await initNetwork(dir, chainId, [alice.address, bob.address], { passphrase: PASS });
  const pins = new Set(validators.map((v) => v.tls.fingerprint));
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  const identity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

  const procs = [await startNode(dir, 0, ports, urls, validators), await startNode(dir, 1, ports, urls, validators), await startNode(dir, 2, ports, urls, validators)];
  try {
    const readyDeadline = Date.now() + 90_000;
    while (Date.now() < readyDeadline) {
      const states = await Promise.all(urls.map((u) => status(u, pins, identity).catch(() => null)));
      if (states.every((s) => s && Array.isArray(s.peers) && s.peers.length === 2)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const hDeadline = Date.now() + 120_000;
    while (Date.now() < hDeadline) {
      const hs = await Promise.all(urls.map((u) => status(u, pins, identity).then((s) => s.height).catch(() => -1)));
      if (hs.every((h) => h >= 1)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const hashes = await Promise.all(urls.map((u) => blockHash(u, pins, identity)));
    assert.equal(new Set(hashes).size, 1, `hashes: ${hashes.join(",")}`);
  } finally {
    await stopAll(procs);
    rmSync(dir, { recursive: true, force: true });
  }
});