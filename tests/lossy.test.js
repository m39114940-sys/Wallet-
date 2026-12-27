// Liveness under message loss: four validator processes, each dropping 30% of outbound peer requests.
// Consensus must still advance, and every node must agree on the blocks it has committed.
import { test, before, after } from "node:test";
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
const PASS = "lossy-test-passphrase";
const LOSS = "0.3";
const TARGET_HEIGHT = 2;
const TIMEOUT_MS = 180_000;

let dir;
let validators;
let alice;
let bob;
let pins;
const procs = [];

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

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "snn-lossy-"));
  alice = await makeAccount("snn-lossy");
  bob = await makeAccount("snn-lossy");
  ({ validators } = await initNetwork(dir, "snn-lossy", [alice.address], { passphrase: PASS }));
  pins = new Set(validators.map((v) => v.tls.fingerprint));
  const ports = [await freePort(), await freePort(), await freePort(), await freePort()];
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  for (let i = 0; i < 4; i++) {
    const peers = urls.filter((_, j) => j !== i);
    const args = [CLI, "--port", String(ports[i]), "--data", join(dir, `n${i + 1}`), "--genesis", join(dir, "genesis.json"),
      "--validator-key", join(dir, `validator-${i + 1}.json`), "--round-ms", "1000", "--loss-rate", LOSS, "--loss-seed", "42"];
    for (const p of peers) args.push("--peer", p);
    procs.push(spawn(process.execPath, args, { stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_ALLOW_TEST_FAULTS: "1" } }));
  }
  globalThis.urls = urls;
});

after(async () => {
  await Promise.all(procs.map((p) => new Promise((resolve) => {
    if (p.exitCode !== null || p.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      resolve();
    }, 5000);
    p.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    p.kill("SIGTERM");
  })));
  rmSync(dir, { recursive: true, force: true });
});

async function status(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await peerRequest({ url, path: "/status", pins, identity: { key: validators[0].tls.key, cert: validators[0].tls.cert }, timeoutMs: 5000 });
      if (res?.body) return res.body;
    } catch (err) { last = err; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw last ?? new Error("status failed");
}

const identity = () => ({ key: validators[0].tls.key, cert: validators[0].tls.cert });

// Wait until every validator serves /status and knows every configured peer. A fixed delay
// can expire before four validator processes finish starting on a slow machine.
async function waitForReadyNodes(deadline) {
  let last = null;
  while (Date.now() < deadline) {
    last = await Promise.all(globalThis.urls.map((u) => status(u).catch((err) => ({ error: err.message }))));
    const ready = last.every((s) => Array.isArray(s.peers) &&
      s.peers.length === globalThis.urls.length - 1 &&
      s.peers.every((p) => globalThis.urls.includes(p)));
    if (ready) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`validators did not become ready: ${JSON.stringify(last)}`);
}

// A validator only proposes when it has pending work, so one transaction is submitted per height.
// Each transaction goes to every node, because loss can drop any single submission.
async function submitEverywhere(nonce) {
  const tx = await signedTransfer(alice, bob.address, "1", nonce);
  let accepted = 0;
  for (const url of globalThis.urls) {
    const res = await peerRequest({ url, method: "POST", path: "/tx", body: tx, pins, identity: identity(), timeoutMs: 5000 }).catch(() => null);
    if (res?.status === 200) accepted += 1;
  }
  assert.ok(accepted > 0, `nonce ${nonce} was not accepted by any validator`);
  return accepted;
}

async function waitForHeight(target, deadline) {
  let heights = [];
  while (Date.now() < deadline) {
    heights = await Promise.all(globalThis.urls.map((u) => status(u).then((s) => s.height).catch(() => -1)));
    if (heights.every((h) => h >= target)) return heights;
    await new Promise((r) => setTimeout(r, 200));
  }
  return heights;
}

test("four nodes with 30% message loss still commit blocks and agree on them", { timeout: TIMEOUT_MS * 2 + 10_000 }, async () => {
  await waitForReadyNodes(Date.now() + 60_000);
  await submitEverywhere(0);
  let heights = await waitForHeight(1, Date.now() + TIMEOUT_MS);
  assert.ok(heights.every((h) => h >= 1), `heights after block 1: ${heights}`);

  await submitEverywhere(1);
  heights = await waitForHeight(2, Date.now() + TIMEOUT_MS);
  assert.ok(heights.every((h) => h >= 2), `heights after block 2: ${heights}`);

  for (const height of [1, 2]) {
    const hashes = [];
    for (const url of globalThis.urls) {
      const res = await peerRequest({ url, path: `/blocks?from=${height}&limit=1`, pins, identity: identity() });
      hashes.push(res.body[0].hash);
    }
    assert.equal(new Set(hashes).size, 1, `all nodes agree on the block at height ${height}`);
  }
});
