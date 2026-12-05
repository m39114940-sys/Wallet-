// Integration coverage for the standalone non-validator relay process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../node/identity.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { makeAccount } from "./helpers.js";

const RELAY_CLI = fileURLToPath(new URL("../node/relay-cli.js", import.meta.url));
const PASS = "relay-integration-test-passphrase";
const CHAIN = "snn-relay-integration";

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

test("standalone relay starts without a validator key and serves its verified genesis", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-relay-"));
  let child;
  try {
    const account = await makeAccount(CHAIN);
    const { validators } = await initNetwork(dir, CHAIN, [account.address], { passphrase: PASS });
    const nodeIdentity = await createNodeIdentity();
    const identityPath = join(dir, "relay-identity.json");
    saveNodeIdentity(identityPath, nodeIdentity, PASS);
    const tls = createTlsIdentity("snn-relay-test");
    const tlsKeyPath = join(dir, "relay-key.pem");
    const tlsCertPath = join(dir, "relay-cert.pem");
    const trustPath = join(dir, "trust.json");
    writeFileSync(tlsKeyPath, tls.key, { mode: 0o600 });
    writeFileSync(tlsCertPath, tls.cert, { mode: 0o600 });
    writeFileSync(trustPath, "[]", { mode: 0o600 });

    const port = await freePort();
    const url = `https://127.0.0.1:${port}`;
    const args = [
      RELAY_CLI, "--port", String(port), "--host", "127.0.0.1",
      "--data", join(dir, "relay-data"),
      "--genesis", join(dir, "genesis.json"),
      "--identity", identityPath, "--trust", trustPath,
      "--tls-key", tlsKeyPath, "--tls-cert", tlsCertPath,
      "--store", "log",
    ];
    child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, SNN_IDENTITY_PASSPHRASE: PASS },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-8000); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });

    const deadline = Date.now() + 15_000;
    while (!stdout.includes('"event":"ready"') && Date.now() < deadline && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(child.exitCode, null, `relay exited during startup: ${stderr}`);
    assert.ok(stdout.includes('"role":"relay"'), `relay did not report its non-validator role: ${stdout} ${stderr}`);

    const response = await peerRequest({
      url,
      path: "/status",
      pins: new Set([validators[0].tls.fingerprint]),
      identity: { key: validators[0].tls.key, cert: validators[0].tls.cert },
      timeoutMs: 3000,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.height, 0);
    assert.equal(response.body.validator, false);
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
