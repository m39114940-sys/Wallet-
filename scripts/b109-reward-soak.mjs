#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../node/identity.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { makeAccount, signedTransfer } from "../tests/helpers.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-b109soak";
const PASS = "b109-soak-passphrase";
const dir = mkdtempSync(join(tmpdir(), "snn-b109soak-"));
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on("error", reject); }); }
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
  const relayTls = createTlsIdentity("snn-b109soak-relay");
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

  const start = (args) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_IDENTITY_PASSPHRASE: PASS } });
    children.push(child);
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    const ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("not ready")), 30_000);
      const check = () => { for (const line of stdout.split("\n")) { try { const ev = JSON.parse(line); if (ev.event === "ready") { clearTimeout(t); resolve(); } } catch {} } };
      child.stdout.on("data", check); check();
    });
    return { child, ready };
  };

  const relayArgs = [CLI, "--mode", "relay", "--host", "127.0.0.1", "--port", String(relayPort), "--data", join(dir, "relay-data"), "--genesis", join(netDir, "genesis.json"), "--identity", join(netDir, "relay-identity.json"), "--trust", join(netDir, "relay-trust.json"), ...validatorUrls.flatMap((u) => ["--peer", u])];
  const relayProc = start(relayArgs);
  await relayProc.ready;
  const nodes = [];
  for (let i = 0; i < 3; i++) {
    const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(validatorPorts[i]), "--data", join(dir, `data-${i + 1}`), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, `validator-${i + 1}.json`), "--identity", join(netDir, `validator-node-${i + 1}.json`), "--trust", join(netDir, `validator-trust-${i + 1}.json`), "--round-ms", "1000", "--peer", relayUrl, ...validatorUrls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u])];
    const h = start(args);
    nodes.push({ url: validatorUrls[i], handle: h });
  }
  await Promise.all(nodes.map((n) => n.handle.ready));

  for (const n of [0, 1, 2]) {
    const tx = await signedTransfer(alice, bob.address, "1", n);
    await peerRequest({ url: nodes[0].url, method: "POST", path: "/tx", body: tx, pins, identity: clientIdentity, timeoutMs: 5_000 });
  }

  await new Promise((resolve) => setTimeout(resolve, 20_000));
  const statuses = await Promise.all(nodes.map((n) => peerRequest({ url: n.url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
  const roots = statuses.map((s) => s.tipHash);
  const out = { generatedAt: new Date().toISOString(), nodes: 3, heights: statuses.map((s) => s.height), rootsUnique: new Set(roots).size };
  const evidenceDir = join(process.cwd(), "evidence");
  const fs = await import("node:fs");
  if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(join(evidenceDir, `b109-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
} finally {
  for (const c of children) try { c.kill("SIGTERM"); } catch {}
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);