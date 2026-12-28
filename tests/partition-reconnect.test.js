// Reconnect: three independent validator processes. One is stopped while the other two keep
// their sockets, then restarted from disk; after it rejoins, all three agree on the same
// block hash and state root.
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

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-partition-reconnect";
const PASS = "partition-reconnect-passphrase";
const ROUND_MS = 500;
const TIMEOUT_MS = 180_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function startNode(args, env) {
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`node did not become ready; stdout=${stdout}; stderr=${stderr}`)), 30_000);
    const check = () => {
      for (const line of stdout.split("\n")) {
        try {
          const e = JSON.parse(line);
          if (e.event === "ready") { clearTimeout(t); resolve(e); return; }
        } catch { /* wait */ }
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code, signal) => { clearTimeout(t); reject(new Error(`node exited before ready (code=${code}, signal=${signal}); stderr=${stderr}`)); });
    check();
  });
  return { child, ready, output: () => ({ stdout, stderr }) };
}

async function stopNode(handle) {
  if (!handle || handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  handle.child.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 8_000);
    handle.child.once("exit", () => { clearTimeout(t); resolve(); });
  });
}

test("three nodes reconnect and agree on block hash and state root", { timeout: TIMEOUT_MS }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-partition-reconnect-"));
  try {
    const alice = await makeAccount(CHAIN);
    const bob = await makeAccount(CHAIN);
    const { validators } = await initNetwork(dir, CHAIN, [alice.address, bob.address], { passphrase: PASS });
    const pins = new Set(validators.map((v) => v.tls.fingerprint));
    const clientId = { key: validators[0].tls.key, cert: validators[0].tls.cert };
    const ports = await Promise.all([freePort(), freePort(), freePort()]);
    const urls = ports.map((p) => `https://127.0.0.1:${p}`);

    const spawnAll = () => ports.map((port, i) => {
      const peers = urls.filter((_, j) => j !== i);
      const args = [CLI, "--port", String(port), "--data", join(dir, `n${i + 1}`), "--genesis", join(dir, "genesis.json"),
        "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", String(ROUND_MS)];
      for (const p of peers) args.push("--peer", p);
      return startNode(args, { SNN_VALIDATOR_PASSPHRASE: PASS });
    });

    let handles = spawnAll();
    await Promise.all(handles.map((h) => h.ready));

    const status = async (url) => {
      const res = await peerRequest({ url, path: "/status", pins, identity: clientId, timeoutMs: 5_000 });
      return res.body;
    };
    const waitFor = async (pred, label, ms = TIMEOUT_MS) => {
      const deadline = Date.now() + ms;
      let last;
      while (Date.now() < deadline) {
        try { last = await pred(); if (last) return last; } catch { /* starting */ }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    };

    // Baseline block on all three.
    await peerRequest({ url: urls[0], method: "POST", path: "/tx", body: await signedTransfer(alice, bob.address, "1", 0), pins, identity: clientId, timeoutMs: 5_000 });
    await waitFor(async () => {
      const hs = await Promise.all(urls.map((u) => status(u).then((s) => s.height).catch(() => -1)));
      return hs.every((h) => h >= 1) ? hs : null;
    }, "baseline block on all three");

    // Stop node 3.
    await stopNode(handles[2]);
    handles[2] = null;

    // Restart node 3 from disk.
    const peers = urls.filter((_, j) => j !== 2);
    const args = [CLI, "--port", String(ports[2]), "--data", join(dir, "n3"), "--genesis", join(dir, "genesis.json"),
      "--validator-key", join(dir, "validator-3.json"), "--round-ms", String(ROUND_MS)];
    for (const p of peers) args.push("--peer", p);
    handles[2] = startNode(args, { SNN_VALIDATOR_PASSPHRASE: PASS });
    await handles[2].ready;

    // New block after reconnect.
    await peerRequest({ url: urls[0], method: "POST", path: "/tx", body: await signedTransfer(alice, bob.address, "1", 1), pins, identity: clientId, timeoutMs: 5_000 });
    await waitFor(async () => {
      const hs = await Promise.all(urls.map((u) => status(u).then((s) => s.height).catch(() => -1)));
      return hs.every((h) => h >= 2) ? hs : null;
    }, "post-reconnect block on all three");

    // Compare tip hash and state root (block.stateRoot) across all three.
    const hashes = await Promise.all(urls.map(async (u) => {
      const res = await peerRequest({ url: u, path: "/blocks?from=2&limit=1", pins, identity: clientId, timeoutMs: 5_000 });
      return res.body[0];
    }));
    const tipHashes = new Set(hashes.map((b) => b.hash));
    assert.equal(tipHashes.size, 1, `block hashes differ: ${[...tipHashes].join(",")}`);
    const stateRoots = new Set(hashes.map((b) => b.stateRoot));
    assert.equal(stateRoots.size, 1, `state roots differ: ${[...stateRoots].join(",")}`);

    // Cleanup.
    await Promise.all(handles.filter(Boolean).map(stopNode));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});