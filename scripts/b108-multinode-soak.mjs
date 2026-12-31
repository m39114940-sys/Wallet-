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
import { makeAccount } from "../tests/helpers.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const CHAIN = "snn-b108soak";
const PASS = "b108-soak-passphrase";
const dir = mkdtempSync(join(tmpdir(), "snn-b108soak-"));
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on("error", reject); }); }
const children = [];
try {
  const netDir = join(dir, "network");
  const alice = await makeAccount(CHAIN);
  const { validators } = await initNetwork(netDir, CHAIN, [alice.address], { passphrase: PASS });
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  const urls = ports.map((p) => `https://127.0.0.1:${p}`);
  const identities = await Promise.all(validators.map(() => createNodeIdentity()));
  identities.forEach((id, i) => {
    saveNodeIdentity(join(netDir, `validator-node-${i + 1}.json`), id, PASS);
    const trust = validators.map((v, j) => ({ nodeId: identities[j].nodeId, publicKey: identities[j].publicKey, tlsFingerprint: v.tls.fingerprint, url: urls[j] })).filter((_, j) => j !== i);
    writeFileSync(join(netDir, `validator-trust-${i + 1}.json`), JSON.stringify(trust));
  });
  const pins = new Set(validators.map((v) => v.tls.fingerprint));
  const clientIdentity = { key: validators[0].tls.key, cert: validators[0].tls.cert };
  for (let i = 0; i < 3; i++) {
    const args = [CLI, "--mode", "validator", "--host", "127.0.0.1", "--port", String(ports[i]), "--data", join(dir, `data-${i + 1}`), "--genesis", join(netDir, "genesis.json"), "--validator-key", join(netDir, `validator-${i + 1}.json`), "--identity", join(netDir, `validator-node-${i + 1}.json`), "--trust", join(netDir, `validator-trust-${i + 1}.json`), "--round-ms", "1000", ...urls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u])];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: PASS, SNN_IDENTITY_PASSPHRASE: PASS } });
    children.push(child);
  }
  await new Promise((r) => setTimeout(r, 20_000));
  const statuses = await Promise.all(urls.map((url) => peerRequest({ url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 }).then((r) => r.body)));
  const roots = statuses.map((s) => s.tipHash);
  const out = { generatedAt: new Date().toISOString(), nodes: 3, heights: statuses.map((s) => s.height), rootsUnique: new Set(roots).size, rssBytes: process.memoryUsage().rss };
  const evidenceDir = join(process.cwd(), "evidence");
  const fs = await import("node:fs");
  if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(join(evidenceDir, `b108-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
} finally {
  for (const c of children) try { c.kill("SIGTERM"); } catch {}
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);