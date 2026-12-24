// Backup and recovery drill with four real validator processes: a cold backup of one validator's data
// directory is restored after the chain has moved on, and another validator is rebuilt from an empty disk.
// Both must catch up through their peers, report exact balances, and stay on one chain with the network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { fetchAccount, fetchHistory, fetchNodeStatus, submitTransfer, NodeApiError } from "../js/node-client.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-backup-restore-itest";
const ROUND_MS = 1000;
const KEY_PASSPHRASE = "backup-restore-test-passphrase";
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

async function waitFor(predicate, label, timeoutMs = 60_000) {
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
  dir = mkdtempSync(join(tmpdir(), "snn-backup-restore-"));
  alice = await makeAccount(CHAIN);
  bob = await makeAccount(CHAIN);
  await initNetwork(dir, CHAIN, [alice.address, bob.address], { passphrase: KEY_PASSPHRASE });
});

after(async () => {
  await Promise.all([...procs.keys()].map(stopNode));
  rmSync(dir, { recursive: true, force: true });
});

// Clean validator shutdown and storage-lock release depend on SIGTERM handling that Windows does not provide.
test("a validator restored from a cold backup, and one rebuilt from an empty disk, rejoin one chain with exact balances", { timeout: 300_000, skip: process.platform === "win32" }, async () => {
  const ports = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const [w1, w2] = await Promise.all([freePort(), freePort()]);
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  const walletPorts = [w1, w2, null, null];
  const peersOf = (i) => urls.filter((_, j) => j !== i);
  ports.forEach((port, i) => startNode(`v${i + 1}`, port, i + 1, peersOf(i), walletPorts[i]));
  const api1 = walletFetch(w1);
  const api2 = walletFetch(w2);
  const status = await waitFor(() => fetchNodeStatus(api1), "wallet API on v1");
  await waitFor(() => fetchNodeStatus(api2), "wallet API on v2");
  const fee = status.feeUnits;

  // 1. A first transfer becomes final on every node.
  await submitTransfer(api1, await signedTransfer(alice, bob.address, "2", 0));
  await waitFor(async () => (await fetchAccount(api2, bob.address)).units === START_UNITS + 2_000_000n, "first transfer on v2");

  // 2. Cold backup: stop v2 cleanly, copy its whole data directory, start it again.
  await stopNode("v2");
  const backup = join(dir, "v2-backup");
  cpSync(join(dir, "v2"), backup, { recursive: true });
  assert.equal(existsSync(join(backup, ".snn-node-lock")), false, "a clean stop leaves no storage lock in the backup");
  startNode("v2", ports[1], 2, peersOf(1), w2);
  await waitFor(() => fetchNodeStatus(api2), "v2 back after backup");

  // 3. The chain moves past the backup.
  await submitTransfer(api1, await signedTransfer(bob, alice.address, "1", 0));
  await waitFor(async () => (await fetchAccount(api2, bob.address)).nonce === 1, "second transfer on v2");
  const expectAlice = START_UNITS - 2_000_000n - fee + 1_000_000n;
  const expectBob = START_UNITS + 2_000_000n - 1_000_000n - fee;

  // 4. Disaster: v2 loses its disk and is restored from the older backup into a new directory.
  await stopNode("v2");
  rmSync(join(dir, "v2"), { recursive: true, force: true });
  cpSync(backup, join(dir, "v2-restored"), { recursive: true });
  startNode("v2-restored", ports[1], 2, peersOf(1), w2);
  await waitFor(async () => (await fetchAccount(api2, bob.address)).nonce === 1, "restored v2 catches up past its backup", 120_000);
  assert.equal((await fetchAccount(api2, alice.address)).units, expectAlice);
  assert.equal((await fetchAccount(api2, bob.address)).units, expectBob);

  // 5. A validator whose data directory is gone entirely resyncs from genesis through its peers.
  await stopNode("v1");
  rmSync(join(dir, "v1"), { recursive: true, force: true });
  startNode("v1", ports[0], 1, peersOf(0), w1);
  await waitFor(async () => (await fetchAccount(api1, bob.address)).nonce === 1, "v1 resynced from empty disk", 120_000);
  assert.equal((await fetchAccount(api1, alice.address)).units, expectAlice);

  // 6. The network keeps finalizing, and both restored nodes agree on one chain.
  await submitTransfer(api2, await signedTransfer(alice, bob.address, "1", 1));
  await waitFor(async () => (await fetchAccount(api1, alice.address)).nonce === 2, "transfer after restore on v1", 120_000);
  await waitFor(async () => {
    const [a, b] = await Promise.all([fetchNodeStatus(api1), fetchNodeStatus(api2)]);
    return a.height === b.height && a.tipHash === b.tipHash;
  }, "restored nodes share one tip", 60_000);
});
