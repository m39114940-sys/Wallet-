import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAccount, toHex } from "../js/signing.js";
import { initNetwork } from "../node/tools.js";
import { createNodeIdentity, saveNodeIdentity } from "../node/identity.js";
import { createTlsIdentity, fingerprintOfPem } from "../node/tls.js";
import { createRemoteValidatorSignerClient } from "../node/remote-validator-signer-client.js";
import { verifyText } from "../chain/crypto.js";
import { openValidatorKey } from "../node/keyfile.js";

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
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("signer CLI startup timed out: " + stderr));
    }, 15_000);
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
  chmodSync(root, 0o700);
  const networkDir = join(root, "network");
  const signerData = join(root, "signer-data");
  const providerSignerData = join(root, "provider-signer-data");
  mkdirSync(networkDir, { mode: 0o700 });
  mkdirSync(signerData, { mode: 0o700 });
  mkdirSync(providerSignerData, { mode: 0o700 });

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
  saveNodeIdentity(join(root, "signer-client-identity.json"), clientIdentity, identityPassphrase);
  const clientCaPath = join(root, "signer-client-ca.pem");
  writeFileSync(clientCaPath, clientIdentity.tls.cert, { flag: "wx", mode: 0o600 });

  // This deterministic fixture exercises the startup-gate contract only. It is
  // not a production Witness quorum verifier and must never be used with real keys.
  const reconciliationModulePath = join(root, "test-startup-reconciliation.mjs");
  const cryptoModuleUrl = new URL("../chain/crypto.js", import.meta.url).href;
  writeFileSync(reconciliationModulePath, `
    import { createHash } from "node:crypto";
    import { canonicalJson } from ${JSON.stringify(cryptoModuleUrl)};
    const hash = (value) => createHash("sha256").update(value).digest("hex");
    export async function createStartupReconciliationProvider({ chainId, validator, genesis, journal }) {
      const identity = { chainId, validator };
      const recordsDigest = hash("[]");
      const chain = {
        available: true, complete: true, identity, generation: 1,
        digest: "c".repeat(64), records: [], recordsDigest,
        genesisHash: hash(canonicalJson(genesis)), tipHeight: 0,
        tipHash: "b".repeat(64), hashAtCommittedHeight: null,
      };
      const nodeSafety = {
        available: true, complete: true, identity, generation: 1,
        digest: "d".repeat(64), records: [], recordsDigest,
        height: 1, committedHeight: 0, committedHash: null,
      };
      return {
        async readChainReplay() { return structuredClone(chain); },
        async readNodeSafety() { return structuredClone(nodeSafety); },
        async readWitnessProof(expected) {
          return {
            ...expected, signerGeneration: 0, witnessHeight: 1,
            witnessAppHash: "f".repeat(64),
            witnessValidatorSetHash: "1".repeat(64),
            quorumCertificate: { testOnly: true },
          };
        },
        async readTrustedWitnessValidatorSet() {
          return {
            version: 1, chainId, source: "out-of-band-pinned",
            validFromHeight: 1, validatorSetHash: "1".repeat(64),
          };
        },
        async readSignerAntiRollbackWitness({ signerDigest }) {
          return {
            chainId, validatorPublicKey: validator,
            signerInstanceId: "cli-integration-signer",
            status: "enrolled", generation: 0,
            journalDigest: signerDigest, lastCommittedSequence: 1,
          };
        },
        async verifyWitnessProof(proof, expected, trustedWitnessSet, antiRollbackState) {
          return trustedWitnessSet?.source === "out-of-band-pinned" &&
            trustedWitnessSet?.validatorSetHash === proof.witnessValidatorSetHash &&
            antiRollbackState?.status === "enrolled" &&
            antiRollbackState?.generation === proof.signerGeneration &&
            antiRollbackState?.journalDigest === expected.signerDigest &&
            proof.challenge === expected.challenge &&
            proof.signerDigest === expected.signerDigest &&
            proof.chainDigest === expected.chainDigest &&
            proof.nodeSafetyDigest === expected.nodeSafetyDigest;
        },
        async readCurrent() {
          return {
            chain: { generation: chain.generation, digest: chain.digest, recordsDigest: chain.recordsDigest },
            nodeSafety: {
              generation: nodeSafety.generation,
              digest: nodeSafety.digest,
              recordsDigest: nodeSafety.recordsDigest,
            },
          };
        },
      };
    }
  `, { flag: "wx", mode: 0o600 });

  const port = await freePort();
  const args = [
    "--host", "localhost",
    "--port", String(port),
    "--data", signerData,
    "--genesis", join(networkDir, "genesis.json"),
    "--validator-key", validatorKeyPath,
    "--identity", serverIdentityPath,
    "--client-ca", clientCaPath,
    "--startup-reconciliation-module", reconciliationModulePath,
    "--client-fingerprint", fingerprintOfPem(clientIdentity.tls.cert),
  ];
  const env = {
    ...process.env,
    SNN_VALIDATOR_PASSPHRASE: validatorPassphrase,
    SNN_SIGNER_IDENTITY_PASSPHRASE: identityPassphrase,
    // Test-only mock provider. Production providers must keep key material in an
    // approved external keystore/HSM and must not expose it through environment variables.
    SNN_TEST_PROVIDER_PRIVATE_KEY: openValidatorKey(
      JSON.parse(readFileSync(validatorKeyPath, "utf8")),
      validatorPassphrase,
    ).privateKeyDer,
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
  let providerRuntime;
  let providerRestart;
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

    // Exercise the provider-module path without passing --validator-key or
    // SNN_VALIDATOR_PASSPHRASE to the signer CLI. This fixture is software-backed
    // only for integration testing; it is not an HSM implementation.
    await stopSigner(restarted);
    restarted = null;
    const providerEnv = { ...env };
    delete providerEnv.SNN_VALIDATOR_PASSPHRASE;
    const providerModulePath = join(root, "test-signer-provider.mjs");
    const cryptoModuleUrl = new URL("../chain/crypto.js", import.meta.url).href;
    writeFileSync(providerModulePath, `
      import { signText } from ${JSON.stringify(cryptoModuleUrl)};
      export async function createSignerProvider({ validator }) {
        const privateKeyDer = process.env.SNN_TEST_PROVIDER_PRIVATE_KEY;
        return {
          publicKey: validator,
          async signMessage(preimage) { return signText(privateKeyDer, preimage); },
        };
      }
    `, { flag: "wx", mode: 0o600 });
    const providerArgs = [
      "--host", "localhost",
      "--port", String(port),
      "--data", providerSignerData,
      "--genesis", join(networkDir, "genesis.json"),
      "--provider-module", providerModulePath,
      "--validator-public-key", genesis.validators[0].publicKey,
      "--identity", serverIdentityPath,
      "--client-ca", clientCaPath,
      "--startup-reconciliation-module", reconciliationModulePath,
      "--client-fingerprint", fingerprintOfPem(clientIdentity.tls.cert),
    ];
    providerRuntime = await startSigner({ args: providerArgs, env: providerEnv });
    const providerMessage = `SNN-VOTE-v1|${genesis.chainId}|prevote|2|0|${"f".repeat(64)}`;
    const providerSignature = await client.sign(providerMessage);
    assert.equal(await verifyText(genesis.validators[0].publicKey, providerMessage, providerSignature), true);
    await stopSigner(providerRuntime);
    providerRuntime = null;

    providerRestart = await startSigner({ args: providerArgs, env: providerEnv });
    assert.equal(await client.sign(providerMessage), providerSignature,
      "external provider mode must recover the durable signature after restart");
    await stopSigner(providerRestart);
    providerRestart = null;
  } finally {
    try {
      if (runtime) await stopSigner(runtime);
      if (restarted) await stopSigner(restarted);
      if (providerRuntime) await stopSigner(providerRuntime);
      if (providerRestart) await stopSigner(providerRestart);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

