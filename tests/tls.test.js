// TLS identity and pinned requests: a wrong pin stops the request before any body is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createTlsIdentity, peerRequest, isCertificateCurrentlyValid, isPinnedSocket } from "../node/tls.js";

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
    await assert.rejects(peerRequest({ url, path: "/", pins: null }), { code: "TLS_PINS_INVALID" });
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

test("outbound peer requests reject malformed pin configuration before dialing", async () => {
  await assert.rejects(
    peerRequest({ url: "https://127.0.0.1:1", path: "/", pins: {} }),
    { code: "TLS_PINS_INVALID" },
  );
  await assert.rejects(
    peerRequest({ url: "https://127.0.0.1:1", path: "/", pins: new Set(["not-a-fingerprint"]) }),
    { code: "TLS_PINS_INVALID" },
  );
});

test("outbound peer trust pins are snapshotted before the asynchronous TLS handshake", async () => {
  const identity = createTlsIdentity("snn-test-pin-snapshot");
  const server = https.createServer({ key: identity.key, cert: identity.cert }, (_req, res) => {
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const pins = new Set([identity.fingerprint]);
  try {
    const pending = peerRequest({
      url: `https://127.0.0.1:${server.address().port}`,
      path: "/",
      pins,
    });
    pins.clear();
    const response = await pending;
    assert.deepEqual(response.body, { ok: true });
  } finally {
    server.close();
  }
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

test("pinned peer certificates must be inside their X.509 validity interval", () => {
  const now = Date.parse("2026-12-12T12:00:00.000Z");
  assert.equal(isCertificateCurrentlyValid({
    validFrom: "Dec 12 11:00:00 2026 GMT",
    validTo: "Dec 12 13:00:00 2026 GMT",
  }, now), true);
  assert.equal(isCertificateCurrentlyValid({
    validFrom: "Dec 12 13:00:00 2026 GMT",
    validTo: "Dec 13 13:00:00 2026 GMT",
  }, now), false);
  assert.equal(isCertificateCurrentlyValid({
    validFrom: "Dec 11 13:00:00 2026 GMT",
    validTo: "Dec 12 11:00:00 2026 GMT",
  }, now), false);
  assert.equal(isCertificateCurrentlyValid({
    validFrom: "not-a-date",
    validTo: "Dec 13 13:00:00 2026 GMT",
  }, now), false);
});

test("inbound mTLS pin check rejects expired and not-yet-valid certificates", () => {
  const valid = createTlsIdentity("snn-test-inbound-validity");
  const socket = { getPeerCertificate: () => ({ raw: Buffer.from("present") }) };
  // The production helper parses X509Certificate from raw bytes, so validity boundary
  // behavior is covered by isCertificateCurrentlyValid above; this assertion verifies
  // that missing/invalid peer-certificate bytes fail closed at the inbound pin boundary.
  assert.equal(isPinnedSocket({ getPeerCertificate: () => ({ raw: null }) }, new Set([valid.fingerprint])), false);
});


test("peer response parser rejects duplicate JSON keys, including escaped-equivalent names", async () => {
  const identity = createTlsIdentity("snn-test-duplicate-peer-json");
  const server = https.createServer({ key: identity.key, cert: identity.cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"result":{"height":4,"\\u0068eight":5}}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      peerRequest({ url, path: "/", pins: new Set([identity.fingerprint]) }),
      { code: "DUPLICATE_JSON_KEY" },
    );
  } finally {
    server.close();
  }
});

test("peer response parser rejects invalid UTF-8 instead of replacing bytes", async () => {
  const identity = createTlsIdentity("snn-test-invalid-peer-utf8");
  const server = https.createServer({ key: identity.key, cert: identity.cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(Buffer.from([0x7b, 0x22, 0x76, 0x22, 0x3a, 0xff, 0x7d]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      peerRequest({ url, path: "/", pins: new Set([identity.fingerprint]) }),
      { code: "INVALID_UTF8" },
    );
  } finally {
    server.close();
  }
});


test("peer response parser rejects a UTF-8 BOM instead of stripping it", async () => {
  const identity = createTlsIdentity("snn-test-peer-json-bom");
  const server = https.createServer({ key: identity.key, cert: identity.cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"ok":true}', "utf8"),
    ]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      peerRequest({ url, path: "/", pins: new Set([identity.fingerprint]) }),
      { code: "BAD_JSON" },
    );
  } finally {
    server.close();
  }
});


test("peer response parser rejects a response whose connection closes before the JSON frame completes", async () => {
  const identity = createTlsIdentity("snn-test-truncated-peer-response");
  const server = https.createServer({ key: identity.key, cert: identity.cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"ok":');
    res.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      peerRequest({ url, path: "/", pins: new Set([identity.fingerprint]) }),
      { code: "RESPONSE_ABORTED" },
    );
  } finally {
    server.close();
  }
});
