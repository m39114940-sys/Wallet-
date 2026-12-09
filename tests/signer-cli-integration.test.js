import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAccount } from "../js/signing.js";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../node/identity.js";
import { createTlsIdentity, fingerprintOfPem } from "../node/tls.js";
import { createRemoteValidatorSignerClient } from "../node/remote-validator-signer-client.js";
import { verifyText } from "../chain/crypto.js";

const CLI = fileURLToPath(new URL("../node/signer-cli.js", import.meta.url));

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startSigner({ args, env }) {
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  const ready = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("signer CLI startup timed out: " + stderr)), 15_000);
    const inspect = () => {
      const line = stdout.split("\n").find((value) => value.includes('"event":"signer-ready"'));
      if (!line) return;
      clearTimeout(timeout);
      try { resolve(JSON.parse(line)); }
      catch (error) { reject(error); }
    };
    child.stdout.on("data", inspect);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`signer CLI exited before ready (code=${code}): ${stderr}`));
    });
    inspect();
  });
  return { child, ready, get stderr() { return stderr; } };
}

async function stopSigner(runtime) {
  if (!runtime?.child || runtime.child.exitCode !== null) return;
  runtime.child.kill("SIGTERM");
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("signer CLI did not stop cleanly: " + runtime.stderr)), 10_000);
    runtime.child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (code === 0 || signal === "SIGTERM") resolve();
      else reject(new Error(`signer CLI exited unexpectedly (code=${code}, signal=${signal}): ${runtime.stderr}`));
    });
  });
}

test("standalone signer CLI serves verified mTLS signatures and preserves anti-equivocation across restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "snn-signer-cli-e2e-"));
  chmodDirectory(root);
  const networkDir = join(root, "network");
  const signerData = join(root, "signer-data");
  mkdirSync(networkDir, { mode: 0o700 });
  mkdirSync(signerData, { mode: 0o700 });

  const validatorPassphrase = "validator-cli-integration-passphrase";
  const identityPassphrase = "signer-cli-integration-passphrase";
  const account = await createAccount();
  const { genesis } = await initNetwork(networkDir, "snn-signer-cli-e2e", [account.address], {
    count: 1,
    maxShareBps: 10_000,
    passphrase: validatorPassphrase,
  });
  const validatorKeyPath = join(networkDir, "validator-1.json");

  const serverIdentity = await createNodeIdentity();
  serverIdentity.tls = createTlsIdentity("localhost");
  const serverIdentityPath = join(root, "signer-server-identity.json");
  saveNodeIdentity(serverIdentityPath, serverIdentity, identityPassphrase);

  const clientIdentity = await createNodeIdentity();
  clientIdentity.tls = createTlsIdentity("snn-signer-client");
  const clientIdentityPath = join(root, "signer-client-identity.json");
  saveNodeIdentity(clientIdentityPath, clientIdentity, identityPassphrase);
  const clientCaPath = join(root, "signer-client-ca.pem");
  writeFileSync(clientCaPath, clientIdentity.tls.cert, { flag: "wx", mode: 0o600 });

  const port = await freePort();
  const args = [
    "--host", "127.0.0.1",
    "--port", String(port),
    "--data", signerData,
    "--genesis", join(networkDir, "genesis.json"),
    "--validator-key", validatorKeyPath,
    "--identity", serverIdentityPath,
    "--client-ca", clientCaPath,
    "--client-fingerprint", fingerprintOfPem(clientIdentity.tls.cert),
  ];
  const env = {
    ...process.env,
    SNN_VALIDATOR_PASSPHRASE: validatorPassphrase,
    SNN_SIGNER_IDENTITY_PASSPHRASE: identityPassphrase,
  };
  const client = createRemoteValidatorSignerClient({
    endpoint: `https://localhost:${port}`,
    chainId: genesis.chainId,
    validator: genesis.validators[0].publicKey,
    identity: { key: clientIdentity.tls.key, cert: clientIdentity.tls.cert },
    ca: serverIdentity.tls.cert,
    serverFingerprint: fingerprintOfPem(serverIdentity.tls.cert),
  });

  let runtime;
  let restarted;
  try {
    runtime = await startSigner({ args, env });
    assert.equal(runtime.ready.chainId, genesis.chainId);
    const message = `SNN-VOTE-v1|${genesis.chainId}|prevote|1|0|${"d".repeat(64)}`;
    const first = await client.sign(message);
    assert.equal(await verifyText(genesis.validators[0].publicKey, message, first), true);
    const replay = await client.sign(message);
    assert.equal(replay, first);

    await stopSigner(runtime);
    runtime = null;
    restarted = await startSigner({ args, env });
    const afterRestart = await client.sign(message);
    assert.equal(afterRestart, first);

    const conflicting = `SNN-VOTE-v1|${genesis.chainId}|prevote|1|0|${"e".repeat(64)}`;
    await assert.rejects(client.sign(conflicting), /remote signer request failed/);
  } finally {
    if (runtime) await stopSigner(runtime);
    if (restarted) await stopSigner(restarted);
    rmSync(root, { recursive: true, force: true });
  }
});

function chmodDirectory(path) {
  // mkdtemp creates a private 0700 directory on supported platforms; this explicit
  // chmod keeps the signer journal's private-directory precondition deterministic.
  import("node:fs").then(({ chmodSync }) => chmodSync(path, 0o700));
}
