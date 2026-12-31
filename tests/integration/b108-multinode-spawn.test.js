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
import { makeAccount } from "../helpers.js";

const CLI = fileURLToPath(new URL("../../node/cli.js", import.meta.url));
const CHAIN = "snn-b108";
const PASS = "b108-test-passphrase";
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
    const timeout = setTimeout(() => reject(new Error(`not ready; stderr=${stderr}`)), 30_000);
    const check = () => {
      for (const line of stdout.split("\n")) {
        try {
          const ev = JSON.parse(line);
          if (ev.event === "ready") { clearTimeout(timeout); resolve(ev); return; }
        } catch {}
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code, signal) => { clearTimeout(timeout); reject(new Error(`exited ${code}/${signal}; stderr=${stderr}`)); });
    check();
  });
  return { child, ready, output: () => ({ stdout, stderr }) };
}

async function stopProcess(p) {
  if (!p || p.child.exitCode !== null || p.child.signalCode !== null) return;
  p.child.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 5_000);
    p.child.once("exit", () => { clearTimeout(t); resolve(); });
  });
}

test("B108: three real nodes spawn and report status", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b108-"));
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
    const nodes = [];
    for (let i = 0; i < 3; i++) {
      const args = [
        CLI, "--mode", "validator", "--host", "127.0.0.1",
        "--port", String(ports[i]),
        "--data", join(dir, `data-${i + 1}`),
        "--genesis", join(netDir, "genesis.json"),
        "--validator-key", join(netDir, `validator-${i + 1}.json`),
        "--identity", join(netDir, `validator-node-${i + 1}.json`),
        "--trust", join(netDir, `validator-trust-${i + 1}.json`),
        "--round-ms", String(ROUND_MS),
        ...urls.filter((_, j) => j !== i).flatMap((u) => ["--peer", u]),
      ];
      const handle = startProcess(args);
      children.push(handle);
      nodes.push({ url: urls[i], handle });
    }
    await Promise.all(nodes.map((n) => n.handle.ready));
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    const getStatus = async (url) => {
      const r = await peerRequest({ url, path: "/status", pins, identity: clientIdentity, timeoutMs: 5_000 });
      return r.body;
    };
    const statuses = await Promise.all(nodes.map((n) => getStatus(n.url)));
    const roots = statuses.map((s) => s.tipHash);
    assert.equal(new Set(roots).size, 1, "tip hashes differ");
  } finally {
    await Promise.all(children.map(stopProcess));
    rmSync(dir, { recursive: true, force: true });
  }
});