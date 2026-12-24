import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTlsIdentity } from "../node/tls.js";
import { createWitnessServer, startWitnessServer, validateWitnessServerConfig } from "../node/witness-server.js";
import { createWitnessFileBackend } from "../node/witness-file-backend.js";

const chainId = "snn-witness-server-test";
const validatorPublicKey = "a".repeat(64);
const signerInstanceId = "signer-server-test";
const identity = Object.freeze({ chainId, validatorPublicKey, signerInstanceId });
const clientKey = createHash("sha256")
  .update(JSON.stringify([chainId, validatorPublicKey, signerInstanceId]))
  .digest("hex");
const approval = "operator-approval-token-0001";
const approvalDigest = createHash("sha256").update(approval).digest("hex");
const digest0 = "c".repeat(64);
const digest1 = "d".repeat(64);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "snn-witness-server-"));
  const stateDirectory = join(root, "state");
  mkdirSync(stateDirectory, { mode: 0o700 });
  chmodSync(stateDirectory, 0o700);
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-witness-client");
  const keyFile = join(root, "server-key.pem");
  const certFile = join(root, "server-cert.pem");
  const clientCaFile = join(root, "client-ca.pem");
  writeFileSync(keyFile, serverIdentity.key);
  writeFileSync(certFile, serverIdentity.cert);
  writeFileSync(clientCaFile, clientIdentity.cert);
  const config = {
    version: 1,
    listen: { host: "127.0.0.1", port: 0 },
    tls: { keyFile, certFile, clientCaFile },
    stateDirectory,
    clients: { [clientIdentity.fingerprint]: [clientKey] },
    enrollmentApprovalDigests: [approvalDigest],
    timeoutMs: 3000,
    maxRequestBytes: 4096,
  };
  return {
    root,
    config,
    serverIdentity,
    clientIdentity,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function post({ port, client, server, path, body }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: "localhost",
      port,
      path,
      method: "POST",
      key: client.key,
      cert: client.cert,
      ca: server.cert,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("the witness server enrolls, enforces compare-and-set, and keeps state across a restart", { skip: process.platform === "win32" }, async () => {
  const { config, serverIdentity, clientIdentity, cleanup } = fixture();
  const call = (port, path, body) => post({ port, client: clientIdentity, server: serverIdentity, path, body });
  const started = await startWitnessServer({ config });
  try {
    const before = await call(started.port, "/v1/witness/read", { identity });
    assert.equal(before.status, 200);
    assert.equal(before.body.state.status, "unenrolled");

    const refused = await call(started.port, "/v1/witness/enroll", {
      identity, expectedAbsent: true, initialJournalDigest: digest0, approval: "wrong-approval-token",
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, "WITNESS_UNAUTHORIZED");

    const enrolled = await call(started.port, "/v1/witness/enroll", {
      identity, expectedAbsent: true, initialJournalDigest: digest0, approval,
    });
    assert.equal(enrolled.status, 200);
    assert.equal(enrolled.body.receipt.operation, "enroll");
    assert.equal(enrolled.body.receipt.auditSequence, 1);

    const advanced = await call(started.port, "/v1/witness/advance", {
      identity, expectedGeneration: 0, expectedDigest: digest0, nextGeneration: 1, nextDigest: digest1,
    });
    assert.equal(advanced.status, 200);
    assert.equal(advanced.body.receipt.auditSequence, 2);

    const stale = await call(started.port, "/v1/witness/advance", {
      identity, expectedGeneration: 0, expectedDigest: digest0, nextGeneration: 1, nextDigest: digest1,
    });
    assert.equal(stale.status, 200);
    assert.equal(stale.body.receipt.receiptId, advanced.body.receipt.receiptId);

    const current = await call(started.port, "/v1/witness/read", { identity });
    assert.equal(current.body.state.generation, 1);
    assert.equal(current.body.state.journalDigest, digest1);
  } finally {
    await started.close();
  }

  const restarted = await startWitnessServer({ config });
  try {
    const persisted = await call(restarted.port, "/v1/witness/read", { identity });
    assert.equal(persisted.body.state.status, "enrolled");
    assert.equal(persisted.body.state.generation, 1);
  } finally {
    await restarted.close();
    cleanup();
  }
});

test("a client certificate outside the configured trust anchors cannot reach the service", { skip: process.platform === "win32" }, async () => {
  const { config, serverIdentity, cleanup } = fixture();
  const started = await startWitnessServer({ config });
  try {
    const intruder = createTlsIdentity("snn-witness-intruder");
    await assert.rejects(() => post({
      port: started.port, client: intruder, server: serverIdentity,
      path: "/v1/witness/read", body: { identity },
    }));
  } finally {
    await started.close();
    cleanup();
  }
});

test("an incomplete or unlocked configuration refuses to serve", { skip: process.platform === "win32" }, async () => {
  const { config, root, cleanup } = fixture();
  try {
    assert.throws(() => validateWitnessServerConfig({ ...config, extra: true }), /WITNESS_CONFIG_INVALID/);
    assert.throws(() => validateWitnessServerConfig({ ...config, stateDirectory: "state" }), /WITNESS_CONFIG_INVALID/);
    assert.throws(() => validateWitnessServerConfig({ ...config, clients: {} }), /WITNESS_CONFIG_INVALID/);
    assert.throws(() => validateWitnessServerConfig({ ...config, listen: { host: "localhost", port: 70000 } }), /WITNESS_CONFIG_INVALID/);
    writeFileSync(join(config.stateDirectory, ".witness.lock"), "4242\n");
    await assert.rejects(() => startWitnessServer({ config }), /WITNESS_BACKEND_LOCKED/);
    await assert.rejects(
      () => startWitnessServer({ config: { ...config, tls: { ...config.tls, certFile: join(root, "missing.pem") } } }),
      /WITNESS_TLS_MATERIAL_UNAVAILABLE/,
    );
  } finally {
    cleanup();
  }
});

test("TLS server construction failure releases the witness state-directory lock", { skip: process.platform === "win32" }, async () => {
  const { config, cleanup } = fixture();
  try {
    writeFileSync(config.tls.certFile, "not a valid PEM certificate");
    await assert.rejects(() => createWitnessServer(config));

    // A second backend can acquire the same exclusive lock only if failed setup
    // released the lock it acquired before constructing the HTTPS server.
    const backend = createWitnessFileBackend({ directory: config.stateDirectory });
    backend.close();
  } finally {
    cleanup();
  }
});
