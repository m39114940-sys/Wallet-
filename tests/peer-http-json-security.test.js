// Peer HTTP must reject ambiguous JSON encodings before route handlers can act on them.
import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createHttpServer } from "../node/node.js";
import { createTlsIdentity } from "../node/tls.js";

function postRaw({ port, serverIdentity, clientIdentity, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "127.0.0.1",
      port,
      path: "/tx",
      method: "POST",
      key: clientIdentity.key,
      cert: clientIdentity.cert,
      rejectUnauthorized: false,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      headers: {
        "content-type": "application/json",
        "content-length": body.length,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function withPeerServer(run) {
  const serverIdentity = createTlsIdentity("snn-peer-json-server");
  const clientIdentity = createTlsIdentity("snn-peer-json-client");
  const accepted = [];
  const node = {
    pins: new Set([clientIdentity.fingerprint]),
    status: () => ({ ok: true }),
    run: (fn) => fn(),
    submitTx: async (tx) => {
      accepted.push(tx);
      return { accepted: true };
    },
  };
  const server = createHttpServer(node, {
    key: serverIdentity.key,
    cert: serverIdentity.cert,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    await run({ port: server.address().port, serverIdentity, clientIdentity, accepted });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("peer HTTP rejects duplicate JSON keys at every nesting level", async () => {
  await withPeerServer(async ({ port, serverIdentity, clientIdentity, accepted }) => {
    const bodies = [
      Buffer.from('{"chainId":"snn-test","chainId":"attacker"}', "utf8"),
      Buffer.from('{"tx":{"amount":"1","amount":"999"}}', "utf8"),
    ];
    for (const body of bodies) {
      const response = await postRaw({ port, serverIdentity, clientIdentity, body });
      assert.equal(response.status, 400);
      assert.equal(response.body?.code, "BAD_JSON");
    }
    assert.equal(accepted.length, 0, "no ambiguous transaction reaches the route handler");
  });
});

test("peer HTTP rejects malformed UTF-8 instead of silently replacing bytes", async () => {
  await withPeerServer(async ({ port, serverIdentity, clientIdentity, accepted }) => {
    const body = Buffer.from([0x7b, 0x22, 0x74, 0x78, 0x22, 0x3a, 0xff, 0x7d]);
    const response = await postRaw({ port, serverIdentity, clientIdentity, body });
    assert.equal(response.status, 400);
    assert.equal(response.body?.code, "BAD_JSON");
    assert.equal(accepted.length, 0);
  });
});

test("peer HTTP continues to accept valid UTF-8 JSON", async () => {
  await withPeerServer(async ({ port, serverIdentity, clientIdentity, accepted }) => {
    const body = Buffer.from('{"chainId":"snn-test","memo":"مرحبا"}', "utf8");
    const response = await postRaw({ port, serverIdentity, clientIdentity, body });
    assert.equal(response.status, 200);
    assert.equal(response.body?.accepted, true);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].memo, "مرحبا");
  });
});
