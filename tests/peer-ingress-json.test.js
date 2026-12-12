import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHttpServer } from "../node/node.js";

async function withServer(run) {
  const submitted = [];
  const node = {
    run: (fn) => fn(),
    submitTx: async (transaction) => {
      submitted.push(transaction);
      return { accepted: true };
    },
  };
  const server = createHttpServer(node);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    await run(server, submitted);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function postRaw(server, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port: server.address().port,
      path: "/tx",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": body.length,
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

test("peer ingress rejects escaped-equivalent duplicate JSON keys before transaction submission", async () => {
  await withServer(async (server, submitted) => {
    const body = Buffer.from('{"from":"a","metadata":{"x":1,"\\u0078":2}}', "utf8");
    const response = await postRaw(server, body);
    assert.equal(response.status, 400);
    assert.equal(response.body.code, "DUPLICATE_JSON_KEY");
    assert.deepEqual(submitted, []);
  });
});

test("peer ingress rejects malformed UTF-8 and BOM-prefixed JSON before submission", async () => {
  await withServer(async (server, submitted) => {
    const malformedUtf8 = Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]);
    const invalid = await postRaw(server, malformedUtf8);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "INVALID_UTF8");

    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"from":"a"}')]);
    const prefixed = await postRaw(server, bom);
    assert.equal(prefixed.status, 400);
    assert.equal(prefixed.body.code, "BAD_JSON");
    assert.deepEqual(submitted, []);
  });
});

test("peer ingress still accepts a valid signed-transaction JSON envelope", async () => {
  await withServer(async (server, submitted) => {
    const transaction = { from: "SNN1sender", to: "SNN1recipient", amount: "1", nonce: 0, signature: "signed" };
    const response = await postRaw(server, Buffer.from(JSON.stringify(transaction), "utf8"));
    assert.equal(response.status, 200);
    assert.deepEqual(submitted, [transaction]);
  });
});
