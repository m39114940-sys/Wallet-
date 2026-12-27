// Integration test: the browser wallet client, the public wallet API and four real validator processes.
// Covers the full path a user takes: a transfer signed exactly as the wallet signs it, submitted through
// one node's wallet API, certified by validator consensus over mutual TLS, and then visible through a
// different node's wallet API. Also checks replay refusal, progress with one validator down, and that a
// restarted node serves the same wallet state from its own disk.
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
import { fetchAccount, fetchHistory, fetchNodeStatus, submitTransfer, NodeApiError } from "../js/node-client.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-wallet-net-itest";
const ROUND_MS = 600;
const KEY_PASSPHRASE = "wallet-network-test-passphrase";
const START_UNITS = 100_000_000n; // 100 SNN per Testnet allocation
const procs = new Map();
let dir;
let alice;
let bob;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startNode(name, port, validatorIndex, peerUrls, walletPort = null) {
  const args = [
    CLI,
    "--port", String(port),
    "--data", join(dir, name),
    "--genesis", join(dir, "genesis.json"),
    "--validator-key", join(dir, `validator-${validatorIndex}.json`),
    "--round-ms", String(ROUND_MS),
  ];
  for (const p of peerUrls) args.push("--peer", p);
  if (walletPort !== null) args.push("--wallet-api-port", String(walletPort));
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: KEY_PASSPHRASE },
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", (d) => process.env.SNN_TEST_DEBUG && process.stderr.write(d));
  procs.set(name, child);
}

async function stopNode(name) {
  const child = procs.get(name);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await exited;
}

// The browser client takes a fetch function for relative URLs on the page origin.
const walletFetch = (port) => (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init);

async function waitFor(predicate, label, timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const v = await predicate();
      if (v) return v;
    } catch {
      /* node not ready yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${label}`);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "snn-wallet-net-"));
  alice = await makeAccount(CHAIN);
  bob = await makeAccount(CHAIN);
  await initNetwork(dir, CHAIN, [alice.address, bob.address], { passphrase: KEY_PASSPHRASE });
});

after(async () => {
  await Promise.all([...procs.keys()].map(stopNode));
  rmSync(dir, { recursive: true, force: true });
});

test("a wallet transfer submitted to one node is certified by four validators and visible through another node", { timeout: 300_000 }, async () => {
  const ports = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const [w1, w3] = await Promise.all([freePort(), freePort()]);
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  const walletPorts = [w1, null, w3, null];
  ports.forEach((port, i) => startNode(`v${i + 1}`, port, i + 1, urls.filter((_, j) => j !== i), walletPorts[i]));
  const api1 = walletFetch(w1);
  const api3 = walletFetch(w3);

  // 1. Both wallet APIs report the same chain.
  const s1 = await waitFor(() => fetchNodeStatus(api1), "wallet API on v1");
  const s3 = await waitFor(() => fetchNodeStatus(api3), "wallet API on v3");
  assert.equal(s1.chainId, CHAIN);
  assert.equal(s3.chainId, CHAIN);
  const startA = await fetchAccount(api3, alice.address);
  assert.equal(startA.units, START_UNITS);
  assert.equal(startA.nonce, 0);

  // 2. A transfer signed exactly as the wallet signs it goes in through v1 ...
  const pay = await signedTransfer(alice, bob.address, "3", 0);
  const sent = await submitTransfer(api1, pay);
  assert.equal(sent.status, "accepted");

  // ... and becomes final on v3, which never received it from the wallet.
  const fee = s1.feeUnits;
  await waitFor(async () => (await fetchAccount(api3, bob.address)).units === START_UNITS + 3_000_000n, "bob credited on v3");
  const afterA = await fetchAccount(api3, alice.address);
  assert.equal(afterA.nonce, 1);
  assert.equal(afterA.units, START_UNITS - 3_000_000n - fee);
  const history = await fetchHistory(api3, bob.address);
  const entry = history.find((t) => t.txId === sent.txId);
  assert.ok(entry, "the transfer is in v3's wallet history");
  assert.equal(entry.status, "confirmed");
  assert.ok(entry.height >= 1);
  const t1 = await fetchNodeStatus(api1);
  const t3 = await fetchNodeStatus(api3);
  if (t1.height === t3.height) assert.equal(t1.tipHash, t3.tipHash, "both wallet APIs see one chain");

  // 3. Replaying the same signed transfer through the other node is refused.
  await assert.rejects(submitTransfer(api3, pay), (e) => e instanceof NodeApiError);
  // A changed amount breaks the signature and is refused too.
  await assert.rejects(submitTransfer(api1, { ...pay, nonce: 1, amount: "30" }), (e) => e instanceof NodeApiError);

  // 4. One validator down: three of four still finalize a wallet transfer.
  await stopNode("v4");
  const pay2 = await signedTransfer(bob, alice.address, "1", 0);
  await submitTransfer(api3, pay2);
  await waitFor(async () => (await fetchAccount(api1, alice.address)).nonce === 1 &&
    (await fetchAccount(api1, bob.address)).nonce === 1, "transfer with v4 down seen on v1");
  const aliceBefore = await fetchAccount(api1, alice.address);
  const bobBefore = await fetchAccount(api1, bob.address);

  // 5. v3 restarts from its own disk and serves the same wallet state as before.
  await stopNode("v3");
  startNode("v3", ports[2], 3, [urls[0], urls[1]], w3);
  await waitFor(() => fetchNodeStatus(api3), "wallet API on restarted v3");
  await waitFor(async () => (await fetchAccount(api3, alice.address)).units === aliceBefore.units, "alice restored on v3");
  assert.equal((await fetchAccount(api3, bob.address)).units, bobBefore.units);
  assert.equal((await fetchAccount(api3, alice.address)).nonce, aliceBefore.nonce);
});
