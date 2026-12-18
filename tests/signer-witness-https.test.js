import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createTlsIdentity } from "../node/tls.js";
import { createSignerWitnessService } from "../node/signer-witness-service.js";
import { createSignerWitnessHttpsServer } from "../node/signer-witness-https.js";
import { createWitnessAuthorityStateIssuer } from "../node/witness-authority-state-issuer.js";
import { createWitnessAuthorityStateService } from "../node/witness-authority-state-service.js";
import { verifyWitnessAuthorityStateStatement } from "../node/witness-authority-state.js";
import { createRemoteWitnessAuthorityStateClient } from "../node/witness-authority-state-client.js";
import { createHash, generateKeyPairSync } from "node:crypto";

const identity = Object.freeze({
  chainId: "snn-witness-https-test",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-https-test",
});
const digest0 = "c".repeat(64);
const digest1 = "d".repeat(64);

function identityKey(value) {
  return createHash("sha256").update(JSON.stringify([
    value.chainId, value.validatorPublicKey, value.signerInstanceId,
  ])).digest("hex");
}

function memoryBackend() {
  const records = new Map();
  const tails = new Map();
  return {
    async read(key) {
      const tail = tails.get(key);
      if (tail) await tail;
      const record = records.get(key);
      return record ? structuredClone(record) : null;
    },
    async transact(key, callback) {
      const previous = tails.get(key) ?? Promise.resolve();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const tail = previous.then(() => gate);
      tails.set(key, tail);
      await previous;
      try {
        const current = records.get(key) ?? null;
        const { nextState, result } = await callback(current ? structuredClone(current) : null);
        if (nextState === null) records.delete(key);
        else records.set(key, structuredClone(nextState));
        return structuredClone(result);
      } finally {
        release();
        if (tails.get(key) === tail) tails.delete(key);
      }
    },
  };
}

function post({ port, client, server, path, body, contentType = "application/json" }) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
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
      headers: {
        "content-type": contentType,
        "content-length": Buffer.byteLength(payload),
      },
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

test("witness HTTPS transport authenticates mTLS and serves read, enrollment, and CAS", async () => {
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-witness-client");
  const fingerprint = clientIdentity.fingerprint;
  const backend = memoryBackend();
  const service = createSignerWitnessService({
    backend,
    clients: { [fingerprint]: [identityKey(identity)] },
    authorizeEnrollment: async ({ approval }) => approval === "operator-approval-token-0001",
  });
  const server = createSignerWitnessHttpsServer({
    service,
    key: serverIdentity.key,
    cert: serverIdentity.cert,
    clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "localhost", resolve));
  try {
    assert.equal(server.maxConnections, 64);
    assert.equal(server.maxHeaderSize, 8 * 1024);
    assert.equal(server.maxHeadersCount, 24);
    assert.equal(server.maxRequestsPerSocket, 20);
    assert.equal(server.headersTimeout, 3000);
    assert.equal(server.requestTimeout, 3000);
    assert.equal(server.keepAliveTimeout, 1000);
    let parserErrorResponse = null;
    server.emit("clientError", new Error("malformed request"), {
      destroyed: false,
      end(value) { parserErrorResponse = value; },
    });
    assert.equal(parserErrorResponse, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    let destroyedSocketWrites = 0;
    server.emit("clientError", new Error("malformed request"), {
      destroyed: true,
      end() { destroyedSocketWrites += 1; },
    });
    assert.equal(destroyedSocketWrites, 0);
    const port = server.address().port;
    const read = () => post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/read", body: { identity },
    });
    const before = await read();
    assert.equal(before.status, 200);
    assert.equal(before.body.state.status, "unenrolled");

    const enrolled = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/enroll",
      body: {
        identity, expectedAbsent: true, initialJournalDigest: digest0,
        approval: "operator-approval-token-0001",
      },
    });
    assert.equal(enrolled.status, 200);
    assert.equal(enrolled.body.receipt.operation, "enroll");
    assert.equal(enrolled.body.receipt.newGeneration, 0);

    const advanced = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/advance",
      body: {
        identity, expectedGeneration: 0, expectedDigest: digest0,
        nextGeneration: 1, nextDigest: digest1,
      },
    });
    assert.equal(advanced.status, 200);
    assert.equal(advanced.body.receipt.newGeneration, 1);

    const retry = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/advance",
      body: {
        identity, expectedGeneration: 0, expectedDigest: digest0,
        nextGeneration: 1, nextDigest: digest1,
      },
    });
    assert.deepEqual(retry, advanced);

    const conflict = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/advance",
      body: {
        identity, expectedGeneration: 0, expectedDigest: digest0,
        nextGeneration: 1, nextDigest: "e".repeat(64),
      },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, "WITNESS_CAS_CONFLICT");

    const after = await read();
    assert.equal(after.body.state.generation, 1);
    assert.equal(after.body.state.journalDigest, digest1);

    // Issue #206: a second intent is refused until the digest-only update settles the first.
    const pending = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/advance",
      body: {
        identity, expectedGeneration: 1, expectedDigest: digest1,
        nextGeneration: 2, nextDigest: "e".repeat(64),
      },
    });
    assert.equal(pending.status, 409);
    assert.equal(pending.body.error, "WITNESS_DIGEST_UPDATE_PENDING");

    const settled = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/update-digest",
      body: {
        identity, expectedGeneration: 1, expectedDigest: digest1, nextDigest: "f".repeat(64),
      },
    });
    assert.equal(settled.status, 200);
    assert.equal(settled.body.receipt.operation, "update-digest");
    assert.equal(settled.body.receipt.newGeneration, 1);
    assert.equal(settled.body.receipt.auditSequence, 3);

    const invalid = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/update-digest",
      body: {
        identity, expectedGeneration: 1, expectedDigest: "f".repeat(64), nextDigest: "f".repeat(64),
      },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "WITNESS_DIGEST_UPDATE_INVALID");

    const final = await read();
    assert.equal(final.body.state.generation, 1);
    assert.equal(final.body.state.journalDigest, "f".repeat(64));
    assert.equal(final.body.state.lastCommittedSequence, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("witness HTTPS transport rejects anonymous clients, oversized requests, duplicate JSON keys, and unknown routes", async () => {
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-witness-client-bounds");
  const service = createSignerWitnessService({
    backend: memoryBackend(),
    clients: { [clientIdentity.fingerprint]: [identityKey(identity)] },
    authorizeEnrollment: async () => false,
  });
  const server = createSignerWitnessHttpsServer({
    service,
    key: serverIdentity.key,
    cert: serverIdentity.cert,
    clientCa: clientIdentity.cert,
  });
  await new Promise((resolve) => server.listen(0, "localhost", resolve));
  try {
    const port = server.address().port;
    await assert.rejects(new Promise((resolve, reject) => {
      const req = https.request({
        hostname: "localhost", port, path: "/v1/witness/read", method: "POST",
        ca: serverIdentity.cert, minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
        headers: { "content-type": "application/json" },
      }, (res) => { res.resume(); res.on("end", resolve); });
      req.on("error", reject);
      req.end("{}");
    }));

    const oversized = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/read", body: "x".repeat(16 * 1024 + 1),
    });
    assert.equal(oversized.status, 413);

    const duplicate = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/read",
      body: '{"identity":{},"identity":{}}',
    });
    assert.equal(duplicate.status, 400);
    assert.equal(duplicate.body.error, "BAD_JSON");

    const unknown = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/wrong", body: {},
    });
    assert.equal(unknown.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});


test("mTLS HTTPS authority-state route returns a challenge-bound Ed25519 statement", async () => {
  const serverIdentity = createTlsIdentity("localhost");
  const clientIdentity = createTlsIdentity("snn-authority-state-client");
  const unauthorizedIdentity = createTlsIdentity("snn-authority-state-unauthorized-client");
  const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
  const authoritySet = {
    version: 8,
  communityAuthorityId: "authority-1",
    authorities: pairs.map((pair, index) => ({
      authorityId: `authority-${index + 1}`,
      keyId: `authority-key-${index + 1}`,
      publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
      revoked: false,
    })),
  };
  const request = {
    challenge: "a".repeat(64),
    chainId: "snn-authority-state-test",
    validatorPublicKey: "b".repeat(64),
    signerInstanceId: "signer-state-01",
    consensusHeight: 4,
    consensusRound: 1,
    consensusOperationType: "prevote",
    operationId: "c".repeat(64),
    requestDigest: "d".repeat(64),
  };
  const state = {
    ...request,
    generation: 3,
    journalDigest: "e".repeat(64),
    fenceEpoch: 2,
    signerStatus: "ACTIVE",
    operationPhase: "ABSENT",
    resultDigest: null,
    auditCheckpoint: "audit-checkpoint-3",
    resultCode: "STATE_OK",
  };
  let sequence = 0;
  const issuer = createWitnessAuthorityStateIssuer({
    authorityId: "authority-1",
    keyId: "authority-key-1",
    authoritySetVersion: authoritySet.version,
    privateKey: pairs[0].privateKey,
    readAndAllocateStatementSequence: async (identity) => {
      assert.deepEqual(identity, {
        chainId: request.chainId,
        validatorPublicKey: request.validatorPublicKey,
        signerInstanceId: request.signerInstanceId,
        operationId: request.operationId,
        requestDigest: request.requestDigest,
        consensusHeight: request.consensusHeight,
        consensusRound: request.consensusRound,
        consensusOperationType: request.consensusOperationType,
      });
      return { state: structuredClone(state), statementSequence: ++sequence };
    },
  });
  const authorizedIdentityKey = createHash("sha256").update(JSON.stringify([
    request.chainId, request.validatorPublicKey, request.signerInstanceId,
  ])).digest("hex");
  const service = createWitnessAuthorityStateService({
    issuer,
    clients: { [clientIdentity.fingerprint]: [authorizedIdentityKey] },
  });
  const server = createSignerWitnessHttpsServer({
    service,
    key: serverIdentity.key,
    cert: serverIdentity.cert,
    clientCa: [clientIdentity.cert, unauthorizedIdentity.cert],
  });
  await new Promise((resolve) => server.listen(0, "localhost", resolve));
  try {
    const port = server.address().port;
    const remoteClient = createRemoteWitnessAuthorityStateClient({
      endpoint: `https://localhost:${port}`,
      clientIdentity,
      serverFingerprint: serverIdentity.fingerprint,
    });
    const signedStatement = await remoteClient.state(request);
    const verified = verifyWitnessAuthorityStateStatement({
      statement: signedStatement,
      authoritySet,
      expected: {
        protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
        authoritySetVersion: authoritySet.version,
        ...request,
      },
      highestAcceptedSequence: 0,
    });
    assert.equal(verified.authorityId, "authority-1");
    assert.equal(verified.generation, 3);
    assert.equal(verified.statementSequence, 1);

    const unauthorized = await post({
      port, client: unauthorizedIdentity, server: serverIdentity,
      path: "/v1/authority/state", body: request,
    });
    assert.equal(unauthorized.status, 403);
    assert.equal(unauthorized.body.error, "WITNESS_AUTHORITY_UNAUTHORIZED");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
