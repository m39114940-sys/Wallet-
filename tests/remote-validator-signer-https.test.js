import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import https from "node:https";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { createTlsIdentity } from "../node/tls.js";
import { signText, verifyText } from "../chain/crypto.js";
import { createSignerRequest } from "../node/validator-signer-protocol.js";
import { RemoteValidatorSignerService } from "../node/remote-validator-signer-service.js";
import { createRemoteValidatorSignerHttpsServer } from "../node/remote-validator-signer-https.js";
import { createRemoteValidatorSignerClient } from "../node/remote-validator-signer-client.js";
import { ValidatorSignerJournal } from "../node/validator-signer-journal.js";

function signingIdentity() {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicKey: pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"),
    privateKeyDer: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex"),
  };
}

function post({ port, identity, ca, serverFingerprint, body, path = "/v1/sign", headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const req = https.request({
      hostname: "127.0.0.1",
      port,
      path,
      method: "POST",
      key: identity?.key,
      cert: identity?.cert,
      ca,
      checkServerIdentity: (_hostname, certificate) => {
        const x509 = new X509Certificate(certificate.raw);
        const spki = x509.publicKey.export({ type: "spki", format: "der" });
        const fingerprint = createHash("sha256").update(spki).digest("hex");
        return fingerprint === serverFingerprint ? undefined : new Error("server certificate pin mismatch");
      },
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      headers: { "content-type": "application/json", ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test("mTLS signer transport authenticates the socket certificate and returns a verified signature", async () => {
  const serverIdentity = createTlsIdentity("snn-signer-server");
  const clientIdentity = createTlsIdentity("snn-signer-client");
  const signer = signingIdentity();
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: clientIdentity.fingerprint,
      chainId: "snn-https-transport-test",
      validator: signer.publicKey,
      journal: { sign: (message) => signText(signer.privateKeyDer, message) },
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service, key: serverIdentity.key, cert: serverIdentity.cert, clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const request = createSignerRequest({
      chainId: "snn-https-transport-test",
      validator: signer.publicKey,
      height: 1,
      round: 0,
      operation: "prevote",
      targetHash: "a".repeat(64),
    });
    const result = await post({ port: server.address().port, identity: clientIdentity, ca: serverIdentity.cert, serverFingerprint: serverIdentity.fingerprint, body: request });
    assert.equal(result.status, 200);
    assert.equal(result.body.requestId, request.requestId);
    assert.equal(await verifyText(signer.publicKey, request.message, result.body.signature), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  }
});

test("mTLS signer transport rejects missing client certificates before request processing", async () => {
  const serverIdentity = createTlsIdentity("snn-signer-no-client");
  let signed = false;
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: "b".repeat(64),
      chainId: "snn-https-transport-test",
      validator: "a".repeat(64),
      journal: { sign: async () => { signed = true; return "c".repeat(128); } },
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service, key: serverIdentity.key, cert: serverIdentity.cert, clientCa: serverIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    // With mandatory TLS client authentication, anonymous peers fail during
    // the handshake and never reach the HTTP request handler.
    await assert.rejects(post({ port: server.address().port, ca: serverIdentity.cert, serverFingerprint: serverIdentity.fingerprint, body: "{}" }));
    assert.equal(signed, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  }
});

test("mTLS signer transport rejects oversized declared bodies and wrong routes", async () => {
  const serverIdentity = createTlsIdentity("snn-signer-bounds");
  const clientIdentity = createTlsIdentity("snn-signer-bounds-client");
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: clientIdentity.fingerprint,
      chainId: "snn-https-transport-test",
      validator: "a".repeat(64),
      journal: { sign: async () => "c".repeat(128) },
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service, key: serverIdentity.key, cert: serverIdentity.cert, clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = server.address().port;
    const tooLarge = await post({
      port, identity: clientIdentity, ca: serverIdentity.cert, serverFingerprint: serverIdentity.fingerprint, body: "x".repeat(16 * 1024 + 1),
      headers: { "content-type": "application/json" },
    });
    assert.equal(tooLarge.status, 413);
    const duplicateKeys = await post({ port, identity: clientIdentity, ca: serverIdentity.cert, serverFingerprint: serverIdentity.fingerprint, body: '{"requestId":"a","requestId":"b"}' });
    assert.equal(duplicateKeys.status, 400);
    assert.equal(duplicateKeys.body.error, "BAD_JSON");
    const wrongRoute = await post({ port, identity: clientIdentity, ca: serverIdentity.cert, serverFingerprint: serverIdentity.fingerprint, path: "/other", body: {} });
    assert.equal(wrongRoute.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  }
});


test("remote signer client plugs into the Consensus signer interface over verified mTLS", async () => {
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-remote-client");
  const signer = signingIdentity();
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: clientIdentity.fingerprint,
      chainId: "snn-remote-client-test",
      validator: signer.publicKey,
      journal: { sign: (message) => signText(signer.privateKeyDer, message) },
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service, key: serverIdentity.key, cert: serverIdentity.cert, clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "localhost", resolve));
  try {
    const client = createRemoteValidatorSignerClient({
      endpoint: `https://localhost:${server.address().port}`,
      chainId: "snn-remote-client-test",
      validator: signer.publicKey,
      identity: clientIdentity,
      ca: serverIdentity.cert,
      serverFingerprint: serverIdentity.fingerprint,
    });
    const message = "SNN-VOTE-v1|snn-remote-client-test|prevote|1|0|" + "d".repeat(64);
    const signature = await client.sign(message);
    assert.equal(await verifyText(signer.publicKey, message, signature), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  }
});


test("mTLS transport exposes only the authorized client's bounded signer history", async () => {
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-history-client");
  const signer = signingIdentity();
  const challenge = "e".repeat(64);
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: clientIdentity.fingerprint,
      chainId: "snn-history-transport-test",
      validator: signer.publicKey,
      journal: {
        sign: async () => "a".repeat(128),
        historySnapshot: ({ challenge: received, maxRecords }) => ({
          version: 1,
          chainId: "snn-history-transport-test",
          validator: signer.publicKey,
          challenge: received,
          recordCount: 0,
          returnedCount: 0,
          complete: true,
          records: [],
          stateDigest: "f".repeat(64),
          freshness: "unproven-local",
          maxRecords,
        }),
      },
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service, key: serverIdentity.key, cert: serverIdentity.cert, clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await post({
      port: server.address().port,
      identity: clientIdentity,
      ca: serverIdentity.cert,
      serverFingerprint: serverIdentity.fingerprint,
      path: "/v1/history",
      body: { challenge, maxRecords: 32 },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.challenge, challenge);
    assert.equal(result.body.validator, signer.publicKey);
    assert.equal(result.body.freshness, "unproven-local");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  }
});


test("remote signer client validates complete history snapshots over pinned mTLS", async () => {
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-history-client-api");
  const signer = signingIdentity();
  const chainId = "snn-history-client-api-test";
  const dataDir = mkdtempSync(join(tmpdir(), "snn-history-client-api-"));
  const journal = new ValidatorSignerJournal({
    dataDir,
    chainId,
    publicKey: signer.publicKey,
    privateKeyDer: signer.privateKeyDer,
  });
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: clientIdentity.fingerprint,
      chainId,
      validator: signer.publicKey,
      journal,
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service, key: serverIdentity.key, cert: serverIdentity.cert, clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "localhost", resolve));
  try {
    const client = createRemoteValidatorSignerClient({
      endpoint: `https://localhost:${server.address().port}`,
      chainId,
      validator: signer.publicKey,
      identity: clientIdentity,
      ca: serverIdentity.cert,
      serverFingerprint: serverIdentity.fingerprint,
    });
    const message = `SNN-VOTE-v1|${chainId}|prevote|1|0|${"f".repeat(64)}`;
    const secondMessage = `SNN-VOTE-v1|${chainId}|precommit|1|0|${"f".repeat(64)}`;
    await client.sign(message);
    await client.sign(secondMessage);
    // A one-record page size forces the client to follow and validate a cursor.
    const snapshot = await client.readHistory({ challenge: "f".repeat(64), maxRecords: 1 });
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.recordCount, 2);
    assert.equal(snapshot.returnedCount, 2);
    assert.equal(snapshot.records.length, 2);
    assert.deepEqual(snapshot.records.map((record) => record.message), [secondMessage, message]);
    assert.ok(snapshot.records.every((record) => record.status === "signed"));
    assert.equal(snapshot.freshness, "unproven-local");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("lost mTLS signing response can be retried without invoking the key twice", async () => {
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-lost-response-client");
  const signer = signingIdentity();
  const chainId = "snn-lost-response-test";
  const dataDir = mkdtempSync(join(tmpdir(), "snn-lost-response-"));
  let signalSigningStarted;
  const signingStarted = new Promise((resolve) => { signalSigningStarted = resolve; });
  let releaseSigning;
  const signingGate = new Promise((resolve) => { releaseSigning = resolve; });
  let keyInvocations = 0;
  const journal = new ValidatorSignerJournal({
    dataDir,
    chainId,
    publicKey: signer.publicKey,
    signMessage: async (message) => {
      keyInvocations += 1;
      signalSigningStarted();
      await signingGate;
      return signText(signer.privateKeyDer, message);
    },
  });
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: clientIdentity.fingerprint,
      chainId,
      validator: signer.publicKey,
      journal,
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service, key: serverIdentity.key, cert: serverIdentity.cert, clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const request = createSignerRequest({
      chainId,
      validator: signer.publicKey,
      height: 1,
      round: 0,
      operation: "prevote",
      targetHash: "9".repeat(64),
    });

    // Drop the first response after the server has durably recorded the intent
    // and entered the key provider. The server may finish signing despite the
    // disconnected client; the retry must recover the exact durable signature.
    const disconnected = new Promise((resolve) => {
      const req = https.request({
        hostname: "127.0.0.1",
        port: server.address().port,
        path: "/v1/sign",
        method: "POST",
        key: clientIdentity.key,
        cert: clientIdentity.cert,
        ca: serverIdentity.cert,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(JSON.stringify(request))),
          connection: "close",
        },
      });
      req.on("error", () => resolve());
      req.on("close", () => resolve());
      req.end(JSON.stringify(request));
      signingStarted.then(() => req.destroy());
    });
    await signingStarted;
    releaseSigning();
    await disconnected;

    const retry = await post({
      port: server.address().port,
      identity: clientIdentity,
      ca: serverIdentity.cert,
      serverFingerprint: serverIdentity.fingerprint,
      body: request,
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.requestId, request.requestId);
    assert.equal(await verifyText(signer.publicKey, request.message, retry.body.signature), true);
    assert.equal(keyInvocations, 1, "the retry must reuse the durable signature rather than invoke the key again");
  } finally {
    releaseSigning();
    await new Promise((resolve) => server.close(resolve));
    await service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
