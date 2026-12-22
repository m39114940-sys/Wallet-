// Live partition and heal: four validator processes split into two isolated pairs.
// Neither side has a quorum (2 of 4), so no block is committed on either side. After the operator
// restarts the four with the full peer list, the network heals: one transfer is certified and all
// four nodes agree on the same block, with the same tip hash and the same balances.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { parseAmount } from "../js/ledger.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { peerRequest } from "../node/tls.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-partition-heal";
const PASS = "partition-heal-passphrase";
const ROUND_MS = 1000;
const TIMEOUT_MS = 120_000;
const ROUNDS_WITHOUT_QUORUM = 8;

let dir;
let alice;
let bob;
let validators;
let pins;
let clientId;
let ports;
let urls;
let procs = [];
let nodes = [];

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

function startNode(index, peerUrls) {
  const args = [
    CLI,
    "--port", String(ports[index]),
    "--data", join(dir, `n${index + 1}`),
    "--genesis", join(dir, "genesis.json"),
    "--validator-key", join(dir, `validator-${index + 1}.json`),
    "--round-ms", String(ROUND_MS),
  ];
  for (const p of peerUrls) args.push("--peer", p);
  const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS } });
  procs[index] = child;
  nodes[index] = { name: `v${index + 1}`, url: urls[index], index };
  return nodes[index];
}

async function stopAll() {
  await Promise.all(procs.map((child) => new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", resolve);
    child.kill("SIGTERM");
  })));
  procs = [];
  nodes = [];
}

const get = async (node, path) => {
  const res = await peerRequest({ url: node.url, path, pins, identity: clientId });
  return res.body;
};

const height = async (node) => (await get(node, "/status")).height;
const tipHash = async (node) => (await get(node, "/status")).tipHash;

async function waitFor(predicate, label, timeoutMs = TIMEOUT_MS) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last) return last;
    } catch { /* node not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${label}`);
}

after(async () => {
  await stopAll();
  rmSync(dir, { recursive: true, force: true });
});

test("a 2-2 live partition commits nothing; after healing the network agrees on one chain", { timeout: 300_000 }, async () => {
  dir = mkdtempSync(join(tmpdir(), "snn-partition-heal-"));
  alice = await makeAccount(CHAIN);
  bob = await makeAccount(CHAIN);
  ({ validators } = await initNetwork(dir, CHAIN, [alice.address, bob.address], { passphrase: PASS }));
  pins = new Set(validators.map((v) => v.tls.fingerprint));
  clientId = { key: validators[0].tls.key, cert: validators[0].tls.cert };
  ports = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  urls = ports.map((p) => `https://127.0.0.1:${p}`);

  // 1. Partition: pair A = {v1, v2}, pair B = {v3, v4}. Each node only knows its own pair.
  const pairA = [urls[1], urls[0]];
  const pairB = [urls[3], urls[2]];
  startNode(0, [pairA[0]]);
  startNode(1, [pairA[1]]);
  startNode(2, [pairB[1]]);
  startNode(3, [pairB[0]]);
  for (const n of nodes.slice()) await waitFor(() => get(n, "/status"), `${n.name} up`);

  // A transfer submitted to v1 only reaches v2. Two of four is not a quorum, so neither side commits.
  const pay = await signedTransfer(alice, bob.address, "3", 0);
  const sent = await peerRequest({ url: urls[0], method: "POST", path: "/tx", body: pay, pins, identity: clientId, timeoutMs: 3000 });
  assert.equal(sent.status, 200);

  // Wait for the transfer to reach both members of pair A and for that side to finish several
  // rounds without a quorum. Pair B has no pending work, so it stays at its round instead of
  // timing out while idle (chain/consensus.js isIdle).
  await waitFor(async () => {
    const states = await Promise.all(nodes.slice().map((n) => get(n, "/status")));
    return states.slice(0, 2).every((s) => s.mempool >= 1 &&
      Number.isSafeInteger(s.round) && s.round >= ROUNDS_WITHOUT_QUORUM) &&
      states.slice(2).every((s) => Number.isSafeInteger(s.round));
  }, `partition transfer in pair A and ${ROUNDS_WITHOUT_QUORUM} rounds without a quorum`, 60_000);
  for (const n of nodes.slice()) {
    assert.equal(await height(n), 0, `${n.name} must not commit without a quorum (split side)`);
  }
  // v1's peer book contains only its own pair (itself and v2); it never learns of v3 or v4.
  const seenPeers = (await get(nodes[0], "/peers")).peers;
  assert.ok(seenPeers.every((p) => p === urls[0] || p === urls[1]), `v1 sees only its own pair: ${seenPeers.join(", ")}`);
  assert.ok(!seenPeers.includes(urls[2]) && !seenPeers.includes(urls[3]), "no cross-pair peer is known during the partition");

  // 2. Heal: the operator restarts all four with the full mesh peer list.
  await stopAll();
  for (let i = 0; i < 4; i++) {
    startNode(i, urls.filter((_, j) => j !== i));
  }
  for (const n of nodes.slice()) await waitFor(() => get(n, "/status"), `${n.name} up after heal`);
  for (const n of nodes.slice()) {
    const expectedPeers = urls.filter((_, j) => j !== n.index);
    await waitFor(async () => {
      const s = await get(n, "/status");
      return expectedPeers.every((u) => s.peers.includes(u));
    }, `${n.name} full peer mesh after heal`, 30_000);
  }

  // 3. The healed network certifies a fresh transfer.
  const pay2 = await signedTransfer(bob, alice.address, "1", 0);
  const sent2 = await peerRequest({ url: urls[0], method: "POST", path: "/tx", body: pay2, pins, identity: clientId, timeoutMs: 3000 });
  assert.equal(sent2.status, 200);
  await waitFor(async () => (await height(nodes[3])) >= 1, "block 1 on v4 after heal");
  for (const n of nodes.slice()) await waitFor(async () => (await height(n)) >= 1, `block 1 on ${n.name}`);

  // 4. All four agree on the same settled tip. Require two consecutive polls with the same tip
  //    and empty mempools on all four nodes, so a block still landing cannot change the snapshot.
  let previousTip = null;
  let settledStates = null;
  await waitFor(async () => {
    const states = await Promise.all(nodes.slice().map((n) => get(n, "/status")));
    if (!states.every((s) => s.height >= 1 && s.mempool === 0)) {
      previousTip = null;
      return null;
    }
    const tips = states.map((s) => s.tipHash);
    if (new Set(tips).size !== 1) {
      previousTip = null;
      return null;
    }
    if (previousTip === tips[0]) {
      settledStates = states;
      return true;
    }
    previousTip = tips[0];
    return null;
  }, "all four nodes to settle on one tip", 60_000);
  const settledTips = settledStates.map((s) => s.tipHash);
  assert.equal(new Set(settledTips).size, 1, `all four agree on the tip: ${settledTips.join(", ")}`);
  const block1 = (await get(nodes[0], "/blocks?from=1&limit=1"))[0];
  assert.ok(block1.certificate.signatures.length >= 3, "the healed block carries a quorum certificate");
  for (const n of nodes.slice()) {
    const seen = (await get(n, "/blocks?from=1&limit=1"))[0];
    assert.equal(seen.hash, block1.hash, `${n.name} has the same block 1`);
  }

  // 5. Balances agree on every node, and they match the committed blocks exactly.
  //    The partition-time transfer may or may not be re-gossiped after the restart (the mempool is
  //    local), so the expectation is derived from what actually got into the chain, not hard-coded.
  const allBlocks = await get(nodes[0], "/blocks?from=1&limit=200");
  const blockTxs = allBlocks.flatMap((b) => b.txs ?? []);
  // Block transactions carry the amount as an SNN decimal string; parseAmount turns it into units.
  const received = blockTxs.filter((t) => t.to === bob.address).reduce((sum, t) => sum + parseAmount(t.amount), 0n);
  const paidOut = blockTxs.filter((t) => t.from === bob.address).reduce((sum, t) => sum + parseAmount(t.amount), 0n);
  // Genesis gives 100 SNN (100,000,000 units) to bob and 1 SNN = 1,000,000 units.
  const expected = 100_000_000n + received - paidOut;
  for (const n of nodes.slice()) {
    const b = await get(n, `/balance?address=${bob.address}`);
    assert.equal(b.units, expected.toString(), `${n.name} bob balance after heal`);
  }
});
