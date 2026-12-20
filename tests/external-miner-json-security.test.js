// External-miner transport rejects ambiguous and malformed JSON before job lookup or proof validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { once } from "node:events";
import { ExternalMinerHttpsTransport } from "../node/external-miner-https-transport.js";
import { createTlsIdentity } from "../node/tls.js";

function postRaw({ port, identity, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "127.0.0.1",
      port,
      path: "/solution",
      method: "POST",
      ca: identity.cert,
      servername: "localhost",
      rejectUnauthorized: true,
      headers: {
        "content-type": "application/json",
        "content-length": body.length,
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
    req.end(body);
  });
}

async function withTransport(run) {
  const identity = createTlsIdentity("localhost");
  const transport = new ExternalMinerHttpsTransport({ tlsOptions: identity });
  const server = transport.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  try {
    await run({ port: server.address().port, identity });
  } finally {
    await transport.close();
  }
}

test("external-miner transport rejects duplicate JSON keys at every nesting level", async () => {
  await withTransport(async ({ port, identity }) => {
    const bodies = [
      Buffer.from('{"jobId":"0000000000000000000000000000000000000000000000000000000000000000","jobId":"1111111111111111111111111111111111111111111111111111111111111111","nonce":0}', "utf8"),
      Buffer.from('{"jobId":"0000000000000000000000000000000000000000000000000000000000000000","nonce":0,"meta":{"nonce":1,"nonce":2}}', "utf8"),
    ];
    for (const body of bodies) {
      const response = await postRaw({ port, identity, body });
      assert.equal(response.status, 400);
      assert.equal(response.body?.code, "MINER_BAD_JSON");
    }
  });
});

test("external-miner transport rejects malformed UTF-8", async () => {
  await withTransport(async ({ port, identity }) => {
    const body = Buffer.from([0x7b, 0x22, 0x6a, 0x6f, 0x62, 0x49, 0x64, 0x22, 0x3a, 0xff, 0x7d]);
    const response = await postRaw({ port, identity, body });
    assert.equal(response.status, 400);
    assert.equal(response.body?.code, "MINER_BAD_JSON");
  });
});

test("external-miner transport still parses valid submissions", async () => {
  await withTransport(async ({ port, identity }) => {
    const body = Buffer.from('{"jobId":"' + "00".repeat(32) + '","nonce":0}', "utf8");
    const response = await postRaw({ port, identity, body });
    assert.equal(response.status, 409);
    assert.equal(response.body?.code, "JOB_NOT_ACTIVE");
  });
});
