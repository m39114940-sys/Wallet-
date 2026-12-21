// TLS identity and pinned requests: a wrong pin stops the request before any body is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createTlsIdentity, peerRequest } from "../node/tls.js";

test("a pinned request succeeds, and a request with a wrong or missing pin never sends its body", async () => {
  const identity = createTlsIdentity("snn-test-pin");
  let requestsReached = 0;
  const server = https.createServer({ key: identity.key, cert: identity.cert }, (req, res) => {
    requestsReached++;
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  try {
    const ok = await peerRequest({ url, path: "/", pins: new Set([identity.fingerprint]) });
    assert.deepEqual(ok.body, { ok: true });
    await assert.rejects(peerRequest({ url, path: "/", pins: new Set(["0".repeat(64)]) }), {
      code: "TLS_PIN_MISMATCH",
    });
    await assert.rejects(peerRequest({ url, path: "/", pins: null }), { code: "TLS_PIN_MISMATCH" });
    assert.equal(requestsReached, 1, "only the pinned request reached the server");
  } finally {
    server.close();
  }
});

test("peer response limit counts UTF-8 bytes, not decoded characters", async () => {
  const identity = createTlsIdentity("snn-test-response-limit");
  const payload = JSON.stringify("é".repeat(4_100_000)); // >8 MB in UTF-8, but <8 million JS characters
  const server = https.createServer({ key: identity.key, cert: identity.cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(payload);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      peerRequest({ url, path: "/", pins: new Set([identity.fingerprint]) }),
      { code: "TOO_LARGE" },
    );
  } finally {
    server.close();
  }
});

test("a plain HTTP peer is refused before anything is sent", async () => {
  await assert.rejects(peerRequest({ url: "http://127.0.0.1:1", path: "/", pins: new Set() }), {
    code: "INSECURE_PEER",
  });
});

test("the fingerprint of a fresh identity is a 64-character hex digest", () => {
  const identity = createTlsIdentity("snn-test-format");
  assert.match(identity.fingerprint, /^[0-9a-f]{64}$/);
});

// Mutual TLS on the node server: only a client presenting a pinned certificate reaches the handler.
test("mutual TLS: the server reaches its handler only for a pinned client certificate", async () => {
  const { createHttpServer } = await import("../node/node.js");
  const serverId = createTlsIdentity("snn-test-mtls-server");
  const client = createTlsIdentity("snn-test-mtls-client");
  const outsider = createTlsIdentity("snn-test-mtls-outsider");
  const stub = { pins: new Set([client.fingerprint]), status: () => ({ ok: true }) };
  const server = createHttpServer(stub, { key: serverId.key, cert: serverId.cert });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const pins = new Set([serverId.fingerprint]);
  try {
    const ok = await peerRequest({ url, path: "/status", pins, identity: client });
    assert.deepEqual(ok.body, { ok: true });
    await assert.rejects(peerRequest({ url, path: "/status", pins, identity: outsider }));
    await assert.rejects(peerRequest({ url, path: "/status", pins }));
  } finally {
    server.close();
  }
});

test("TLS 1.2 clients are refused by the node server", async () => {
  const { createHttpServer } = await import("../node/node.js");
  const identity = createTlsIdentity("snn-test-tls13");
  const stub = { pins: new Set(), status: () => ({ ok: true }) };
  const server = createHttpServer(stub, { key: identity.key, cert: identity.cert });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await assert.rejects(
      new Promise((resolve, reject) => {
        const req = https.request(
          { hostname: "127.0.0.1", port, path: "/status", rejectUnauthorized: false, maxVersion: "TLSv1.2", minVersion: "TLSv1" },
          resolve,
        );
        req.on("error", reject);
        req.end();
      }),
    );
  } finally {
    server.close();
  }
});


test("peerRequest transmits raw admission payload bytes unchanged after TLS pinning", async () => {
  const identity = createTlsIdentity("snn-test-raw-body");
  let received = null;
  const server = https.createServer({ key: identity.key, cert: identity.cert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = Buffer.concat(chunks);
    const response = JSON.stringify({ body: received.toString("utf8") });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(response) });
    res.end(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const exactBody = Buffer.from('{ "memo":"é", "amount":1 }', "utf8");
  try {
    const result = await peerRequest({
      url, path: "/hello", method: "POST",
      rawBody: exactBody,
      headers: { "x-snn-admission-challenge": "challenge-id" },
      pins: new Set([identity.fingerprint]),
    });
    assert.equal(result.body.body, exactBody.toString("utf8"));
    assert.deepEqual(received, exactBody, "transport must preserve every original byte");
    await assert.rejects(peerRequest({
      url, path: "/", body: { ok: true }, rawBody: "{}",
      pins: new Set([identity.fingerprint]),
    }), { code: "AMBIGUOUS_REQUEST_BODY" });
    await assert.rejects(peerRequest({
      url, path: "/", rawBody: { not: "bytes" },
      pins: new Set([identity.fingerprint]),
    }), { code: "RAW_BODY_INVALID" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
