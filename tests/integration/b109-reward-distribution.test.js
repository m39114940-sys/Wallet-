import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../../node/identity.js";
import { createTlsIdentity, peerRequest } from "../../node/tls.js";
import { makeAccount, signedTransfer } from "../helpers.js";

const CLI = fileURLToPath(new URL("../../node/cli.js", import.meta.url));
const CHAIN = "snn-b109";
const PASS = "b109-test-passphrase";
const ROUND_MS = 1000;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

function startProcess(args) {
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_IDENTITY_PASSPHRASE: PASS } });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`not ready; stderr=${stderr}`)), 30_000);
    const check = () => { for (const line of stdout.split("\n")) { try { const ev = JSON.parse(line); if (ev.event === "ready") { clearTimeout(t); resolve(ev); } } catch {} } };
    child.stdout.on("data", check); check();
    child.once("exit", (code, signal) => { clearTimeout(t); reject(new Error(`exited ${code}/${signal}; stderr=${stderr}`)); });
  });
  return { child, ready, output: () => ({ stdout, stderr }) };
}

async function waitForHeight(nodes, pins, identity, target, budgetMs) {
  const deadline = Date.now() + budgetMs;
  let last = [];
  while (Date.now() < deadline) {
    try {
      last = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity, timeoutMs: 5_000 }).then((r) => r.body)));
      if (last.every((s) => (s.height ?? 0) >= target)) return last;
    } catch (err) {
      last = last.length ? last : [];
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const report = nodes.map((n, i) => {
    const out = n.handle.output ? n.handle.output() : { stdout: "", stderr: "" };
    const status = last[i] ? JSON.stringify({ height: last[i].height, tipHash: last[i].tipHash, round: last[i].round, mempool: last[i].mempool, peers: last[i].peers }) : "no status";
    return `node ${i}: ${status}; stderr=${(out.stderr || "").slice(-1_500)}`;
  }).join("\n");
  throw new Error(`nodes did not reach height ${target} within ${budgetMs}ms\n${report}`);
}

async function stopProcess(p) {
  if (!p || p.child.exitCode !== null || p.child.signalCode !== null) return;
  p.child.kill("SIGTERM");
  await new Promise((resolve) => { const t = setTimeout(resolve, 5_000); p.child.once("exit", () => { clearTimeout(t); resolve(); }); });
}

test("B109: three nodes produce blocks and share state root", { timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b109-"));
  const children = [];
  try {
    const netDir = join(dir, "network");
    const alice = await makeAccount(CHAIN);
    const bob = await makeAccount(CHAIN);
    const { validators } = await initNetwork(netDir, CHAIN, [alice.address], { passphrase: PASS });
    const validatorPorts = await Promise.all([freePort(), freePort(), freePort()]);
    const validatorUrls = validatorPorts.map((p) => `https://127.0.0.1:${p}`);
    const relayPort = await freePort();
    const relayUrl = `https://127.0.0.1:${relayPort}`;
    const relayIdentity = await createNodeIdentity();
    const relayTls = createTlsIdentity("snn-b109-relay");
    saveNodeIdentity(join(netDir, "relay-identity.json"), { ...relayIdentity, tls: { ...relayTls } }, PASS);
    const validatorIdentities = await Promise.all(validators.map(() => createNodeIdentity()));
    validatorIdentities.forEach((id, i) => {
      saveNodeIdentity(join(netDir, `validator-node-${i + 1}.json`), id, PASS);
      const trust = [
        { nodeId: relayIdentity.nodeId, publicKey: relayIdentity.publicKey, tlsFingerprint: relayTls.fingerprint, url: relayUrl },
        ...validators.map((v, j) => ({ nodeId: validatorIdentities[j].nodeId, publicKey: validatorIdentities[j].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[j] })).filter((_, j) => j !== i),
      ];
      writeFileSync(join(netDir, `validator-trust-${i + 1}.json`), JSON.stringify(trust));
    });
    const relayTrust = validators.map((v, i) => ({ nodeId: validatorIdentities[i].nodeId, publicKey: validatorIdentities[i].publicKey, tlsFingerprint: v.tls.fingerprint, url: validatorUrls[i] }));
    writeFileSync(join(netDir, "relay-trust.json"), JSON.stringify(relayTrust));
    const pins = new Set([...validators.map((v) => v.tls.fingerprint), relayTls.fingerprint]);
    const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };

    const relayArgs = [CLI, "--mode", "relay", "--host", "127.0.0.1", "--port", String(relayPort), "--data", join(dir, "relay-data"), "--genesis", join(netDir, "genesis.json"), "--identity", join(netDir, "relay-identity.json"), "--trust", join(netDir, "relay-trust.json"), ...validatorUrls.flatMap((u) => ["--peer", u])];
    const relayProc = startProcess(relayArgs);
    children.push(relayProc);
    await relayProc.ready;

    const nodes = [];
    for (let i = 0; i < 3; i++) {
      const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPorts[i]), "--data", join(dir, `data-${i + 1}`), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, `validator-${i + 1}.json`), "--identity", join(netDir, `validator-node-${i + 1}.json`), "--trust", join(netDir, `validator-trust-${i + 1}.json`), "--round-ms", String(ROUND_MS), "--peer", relayUrl, ...validatorUrls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u])];
      const handle = startProcess(args);
      children.push(handle);
      nodes.push({ url: validatorUrls[i], handle });
    }
    await Promise.all(nodes.map((n) => n.handle.ready));

    // Submit one transfer, wait until a block carries it, then submit the next one.
    // Validators only propose when there is pending work (Consensus.isIdle), so two
    // transfers posted back to back can both land in block 1 and then the chain sits
    // idle at height 1. Waiting for height 1 first makes the second block certain.
    for (const n of [0, 1]) {
      const tx = await signedTransfer(alice, bob.address, "1", n);
      const res = await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: tx, pins, identity: clientIdentity, timeoutMs: 5_000 });
      assert.ok(res.status === 200 || res.status === 202, `transfer ${n} rejected: ${res.status} ${JSON.stringify(res.body)}`);
      // Bounded wait with diagnostics: an unbounded poll only surfaced as a
      // 180s test timeout with no information about why the nodes stopped.
      await waitForHeight(nodes, pins, clientIdentity, n + 1, 60_000);
    }

    const statuses = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
    const roots = statuses.map((s) => s.tipHash);
    assert.equal(new Set(roots).size, 1, "tip hashes differ");
  } finally {
    await Promise.all(children.map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }
});