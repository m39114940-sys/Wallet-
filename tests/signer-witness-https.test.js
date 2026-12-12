import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createTlsIdentity } from "../node/tls.js";
import { createSignerWitnessService } from "../node/signer-witness-service.js";
import { createSignerWitnessHttpsServer } from "../node/signer-witness-https.js";
import { createHash } from "node:crypto";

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
    const payload = Buffer.isBuffer(body) ? body : (typeof body === "string" ? body : JSON.stringify(body));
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
        "content-length": Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(payload),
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

    const invalidUtf8 = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/read", body: Buffer.from([0x7b, 0xff, 0x7d]),
    });
    assert.equal(invalidUtf8.status, 400);
    assert.equal(invalidUtf8.body.error, "BAD_JSON");

    const utf8Bom = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/v1/witness/read", body: Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
    });
    assert.equal(utf8Bom.status, 400);
    assert.equal(utf8Bom.body.error, "BAD_JSON");

    const unknown = await post({
      port, client: clientIdentity, server: serverIdentity,
      path: "/wrong", body: {},
    });
    assert.equal(unknown.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
